/**
 * [Antigravity-Comment]
 * @file pg_worker.mjs
 * @description
 * PostgreSQL 동기식 어댑터(`PostgresSyncAdapter`)를 뒷받침하는 Node.js 워커 스레드(`worker_threads`) 실행기입니다.
 *
 * [아키텍처 내 위치 및 동작 원리]
 * - `node-postgres(pg)` 드라이버는 비동기(Promise) 기반이지만, 본 프로젝트의 상위 DB 인터페이스
 *   (`SqliteAdapter` 호환 `.prepare().all/get/run`, `.exec`, `.query`)는 동기식 호출 규약을 따릅니다.
 * - 이를 위해 메인 스레드(`backend/db/index.mjs`)는 `MessageChannel`로 SQL 요청을 보내고
 *   `SharedArrayBuffer` + `Atomics.wait()`로 블로킹 대기하며, 본 워커가 비동기 `pg.Pool` 쿼리를 수행한 뒤
 *   결과를 `MessagePort`에 적재하고 `Atomics.notify()`로 메인 스레드를 깨워 동기적 반환을 구현합니다.
 *
 * [주요 의존 모듈]
 * - `node:worker_threads` (`workerData`, `parentPort`): 메인 스레드와의 공유 메모리 및 메시지 포트 통신
 * - `pg` (`Pool`, `types`): PostgreSQL 커넥션 풀 관리 및 데이터 타입 파서 커스터마이징
 */
import { workerData, parentPort } from 'node:worker_threads';
import pg from 'pg';

const { Pool, types } = pg;
// [Antigravity-Comment] PostgreSQL 데이터 타입 파서 오버라이드 (SQLite 반환 타입과 100% 일관성 유지)
// - OID 20 (INT8/BIGINT): 기본 string 반환을 JS Number(정수)로 변환하여 COUNT(*) === 0 등 엄격 비교 지원
// - OID 1700 (NUMERIC): 기본 string 반환을 JS Number(부동소수)로 변환하여 산술 연산/문자열 결합 오류 방지
// - OID 1114 (TIMESTAMP WITHOUT TIME ZONE): Date 객체 대신 ISO-8601 UTC 문자열('...Z')로 통일
// PostgreSQL BIGINT/INT8 (OID 20), NUMERIC (OID 1700), TIMESTAMP (OID 1114)를 SQLite와 동일하게 파싱해
// COUNT(*) === 0 비교 실패, 문자열 결합 불일치, Date 객체 vs ISO 문자열 비대칭을 원천 방지
types.setTypeParser(20, (val) => (val === null ? null : parseInt(val, 10)));
types.setTypeParser(1700, (val) => (val === null ? null : parseFloat(val)));
types.setTypeParser(1114, (val) => {
  if (val === null) return null;
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
    return `${s.replace(' ', 'T')}Z`;
  }
  return s;
});

/**
 * [Antigravity-Comment] 메인 스레드로부터 전달받은 워커 초기화 컨텍스트
 * - `sab`: 4바이트 `SharedArrayBuffer` (인덱스 0은 마지막으로 완료된 요청 번호)
 * - `port`: 요청 수신 및 응답 반환용 `MessagePort` (메인 스레드의 `port1`과 쌍을 이룸)
 * - `dbConfig`: 호스트, 포트, DB명, 사용자, 비밀번호 등 PostgreSQL 접속 정보
 */
const { sab, port, dbConfig } = workerData;
const int32 = new Int32Array(sab);

/**
 * [Antigravity-Comment] PostgreSQL 커넥션 풀
 * - `max`: 최대 동시 연결 수 10개 (단일 워커 내 일반 쿼리 + 트랜잭션 점유 고려)
 * - `idleTimeoutMillis`: 유휴 연결 유지 시간 30,000ms (30초)
 * - `connectionTimeoutMillis`: 신규 연결 수립 제한 시간 5,000ms (5초)
 */
const pool = new Pool({
  host: dbConfig.host,
  port: dbConfig.port,
  database: dbConfig.database,
  user: dbConfig.user,
  password: dbConfig.password,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

// [Antigravity-Comment] 풀 내 유휴 커넥션에서 예기치 못한 네트워크/서버 오류가 발생해도 워커 프로세스가 죽지 않도록 로깅
pool.on('error', (err) => {
  console.error('[PG-Worker] Pool error:', err.message);
});

/**
 * [Antigravity-Comment] 활성 트랜잭션 상태 관리 변수
 * - `txClient`: 트랜잭션(`BEGIN`) 시작 시 풀에서 임대해 온 단일 `PoolClient` (트랜잭션 내 모든 쿼리가 동일 세션에서 실행되어야 함)
 * - `txDepth`: 현재 중첩 트랜잭션 깊이 (`0`=트랜잭션 없음, `1`=최상위 트랜잭션, `2+`=SAVEPOINT 중첩 단계)
 */
let txClient = null;
let txDepth = 0;

/**
 * [Antigravity-Comment]
 * 활성 트랜잭션용 `PoolClient`를 커넥션 풀로 안전하게 반환하고 트랜잭션 상태를 초기화합니다.
 * 이미 해제된 커넥션에 대한 `release()` 예외는 무시하여 후속 요청이 차단되지 않도록 합니다.
 * @returns {Promise<void>}
 */
async function releaseTxClient() {
  if (txClient) {
    const client = txClient;
    txClient = null;
    txDepth = 0;
    try {
      client.release();
    } catch {}
  }
}

/**
 * [Antigravity-Comment]
 * 트랜잭션 제어 SQL(`BEGIN`, `COMMIT`, `ROLLBACK`)을 가로채어 단일 커넥션 고정 및 중첩 SAVEPOINT를 처리합니다.
 *
 * - 최초 `BEGIN`: 풀에서 전용 커넥션을 하나 할당(`pool.connect()`)받아 `BEGIN` 실행 후 `txClient`로 고정
 * - 중첩 `BEGIN`: `SAVEPOINT sp_<depth>` 생성으로 SQLite의 중첩 트랜잭션/SAVEPOINT 동작과 호환성 유지
 * - 중첩 `COMMIT` / `ROLLBACK`: 각각 `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`로 내부 블록만 처리
 * - 최상위 `COMMIT`: PostgreSQL이 트랜잭션 내부 에러로 인해 `COMMIT`을 `ROLLBACK`으로 강제 치환한 경우를
 *   `commitRes.command === 'ROLLBACK'`으로 감지해 명시적 예외를 발생시킴
 *
 * @param {string} upperSql - 세미콜론이 제거되고 대문자로 정규화된 SQL 문장
 * @returns {Promise<boolean>} 트랜잭션 제어 명령을 직접 처리했으면 `true`, 일반 SQL이면 `false`
 */
async function handleTransactionCommand(upperSql) {
  if (upperSql === 'BEGIN' || upperSql === 'BEGIN TRANSACTION') {
    if (!txClient) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        txClient = client;
        txDepth = 1;
      } catch (beginErr) {
        // BEGIN 자체가 실패한 경우 임대한 커넥션 누수를 막기 위해 즉시 반환
        try {
          client.release();
        } catch {}
        throw beginErr;
      }
    } else {
      const nextDepth = txDepth + 1;
      await txClient.query(`SAVEPOINT sp_${nextDepth}`);
      txDepth = nextDepth;
    }
    return true;
  }
  if (upperSql === 'COMMIT' || upperSql === 'COMMIT TRANSACTION') {
    if (txClient) {
      if (txDepth > 1) {
        await txClient.query(`RELEASE SAVEPOINT sp_${txDepth}`);
        txDepth -= 1;
      } else {
        try {
          const commitRes = await txClient.query('COMMIT');
          if (commitRes && String(commitRes.command || '').toUpperCase() === 'ROLLBACK') {
            throw new Error('PostgreSQL transaction was aborted and rolled back on COMMIT');
          }
        } finally {
          await releaseTxClient();
        }
      }
    }
    return true;
  }
  if (upperSql === 'ROLLBACK' || upperSql === 'ROLLBACK TRANSACTION') {
    if (txClient) {
      if (txDepth > 1) {
        try {
          await txClient.query(`ROLLBACK TO SAVEPOINT sp_${txDepth}`);
        } finally {
          txDepth -= 1;
        }
      } else {
        try {
          await txClient.query('ROLLBACK');
        } finally {
          await releaseTxClient();
        }
      }
    }
    return true;
  }
  return false;
}

/**
 * [Antigravity-Comment]
 * 메인 스레드(`PostgresSyncAdapter._sendSync`)에서 `port1.postMessage()`로 보낸 DB 작업 요청을 처리합니다.
 * - `query`: 파라미터 바인딩 조회/갱신 실행 후 `{ ok, rows, rowCount }` 반환
 * - `exec`: 단순 DDL/DML 문장 실행 후 `{ ok, rowCount }` 반환
 * - `close`: 활성 트랜잭션 커넥션 해제 및 커넥션 풀 정상 종료
 * - `finally`: 성공/실패 여부와 무관하게 `Atomics.store` + `Atomics.notify`를 호출해 메인 스레드 블로킹을 반드시 해제
 */
port.on('message', async (msg) => {
  const reply = result => port.postMessage({ ...result, requestId: msg.requestId });
  try {
    const rawSql = String(msg.sql || '').trim().replace(/;$/, '').trim();
    const upperSql = rawSql.toUpperCase();

    if (msg.type === 'query') {
      if (await handleTransactionCommand(upperSql)) {
        reply({ ok: true, rows: [], rowCount: 0 });
      } else {
        // 활성 트랜잭션 중이면 전용 txClient를, 아니면 풀에서 자동 할당되는 pool.query 사용
        const runner = txClient || pool;
        const res = await runner.query(msg.sql, msg.params || []);
        reply({
          ok: true,
          rows: res.rows || [],
          rowCount: res.rowCount || 0,
        });
      }
    } else if (msg.type === 'exec') {
      if (await handleTransactionCommand(upperSql)) {
        reply({ ok: true, rowCount: 0 });
      } else {
        const runner = txClient || pool;
        await runner.query(msg.sql);
        reply({ ok: true, rowCount: 0 });
      }
    } else if (msg.type === 'close') {
      await releaseTxClient();
      await pool.end();
      reply({ ok: true });
    } else {
      reply({ ok: false, error: 'Unknown message type: ' + msg.type });
    }
  } catch (err) {
    reply({
      ok: false,
      error: err.message,
      code: err.code,
      detail: err.detail,
    });
  } finally {
    // [Antigravity-Comment] 완료된 요청 번호 기록 후 대기 중인 메인 스레드 1개를 즉시 깨움 (데드락 방지 핵심)
    Atomics.store(int32, 0, msg.requestId);
    Atomics.notify(int32, 0, 1);
  }
});
