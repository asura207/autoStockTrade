/**
 * [Antigravity-Comment]
 * @file index.mjs
 * @description
 * 백엔드 전체의 데이터베이스 추상화 계층(DAL), SQLite/PostgreSQL 이중 어댑터, SQL 방언(Dialect) 변환기,
 * 전체 스키마(DDL) 정의, 초기 시드 데이터 및 스키마/데이터 마이그레이션을 총괄하는 핵심 DB 모듈입니다.
 *
 * [아키텍처 내 위치]
 * - API 라우터, 매매 엔진, 봇 스케줄러, AI 분석기 등 모든 백엔드 모듈은 `getDb()`, `runTransaction()`,
 *   `safeNum()` 등을 통해 DB에 접근합니다.
 * - 상위 코드는 동기식 SQLite 관용 문법(`?` 바인딩, `.prepare().all/get/run`, `INSERT OR IGNORE`, `IFNULL`,
 *   스칼라 `MAX/MIN`)으로 작성되며, 본 모듈의 `PostgresSyncAdapter` + `pg_worker.mjs`가 이를 PostgreSQL 문법 및
 *   동기 호출로 투명하게 변환합니다.
 * - 연결 장애 대비: `DB_MODE`가 명시적 `POSTGRESQL`/`POSTGRES`가 아닌 상태에서 PG 연결 실패 시
 *   내장 SQLite(WAL 모드)로 자동 폴백합니다.
 *
 * [주요 의존 모듈]
 * - `node:worker_threads` (`Worker`, `MessageChannel`, `receiveMessageOnPort`): PG 동기 어댑터용 워커 통신
 * - `../config/env.mjs` (`PROJECT_ROOT`): 프로젝트 루트 경로 (`.env` 및 기본 SQLite DB 경로 계산용)
 * - `./pg_worker.mjs`: 별도 스레드에서 비동기 `pg.Pool`을 실행하는 워커 스크립트
 * - `node:sqlite` 또는 `better-sqlite3`: 내장/네이티브 SQLite 엔진
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { PROJECT_ROOT } from '../config/env.mjs';
import { hashGatePasscode, isHashedPasscode } from '../common/auth_session.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** [Antigravity-Comment] 프로세스 전역 싱글톤 DB 어댑터 인스턴스 (`SqliteAdapter` 또는 `PostgresSyncAdapter`) */
let dbInstance = null;

/**
 * [Antigravity-Comment]
 * PostgreSQL에서 `SERIAL PRIMARY KEY`를 사용하는 테이블 목록입니다.
 * SQLite는 `run()` 시 자동으로 `lastInsertRowid`를 반환하지만 PostgreSQL은 명시적인 `RETURNING id` 절이
 * 필요하므로, `PostgresSyncAdapter.prepare()`가 아래 테이블의 `INSERT` 구문에 `RETURNING id`를 자동 부착합니다.
 */
// Tables with SERIAL id that should return id on INSERT
const TABLES_WITH_SERIAL_ID = new Set([
  'trades',
  'bot_positions',
  'virtual_performance_logs',
  'ai_market_briefings',
  'stock_news',
  'ai_news_briefings',
  'ai_trade_decisions',
  'monthly_asset_snapshots',
  'order_intents',
  'risk_guard_logs',
  'overseas_dividends',
  'overseas_stock_purchases'
]);

/**
 * [Antigravity-Comment]
 * `.env` 파일 및 프로세스 환경변수(`process.env`)를 읽어 현재 런타임 DB 연결 설정을 결정합니다.
 *
 * [우선순위 및 분기 규칙]
 * 1. `process.env`가 `.env` 파일 파싱 결과(`env`)보다 우선합니다. (독립 CLI 스크립트 실행 시 `.env` 미로드 대비 직접 파싱)
 * 2. `USE_POSTGRES=false|0` 또는 `DB_MODE=SQLITE_ONLY|SQLITE`이면 PG 설정 여부와 무관하게 SQLite 단독 모드 반환
 * 3. `LOCATION=outer`이면 외부(원격) PostgreSQL 접속 정보(`OUTER_PG_*`) 반환
 * 4. `DB_MODE=POSTGRESQL|POSTGRES`이거나 `LOCAL_PG_PASSWORD`가 설정되어 있으면 로컬 PostgreSQL(`LOCAL_PG_*`) 반환
 * 5. 위 조건에 모두 해당하지 않으면 기본값으로 내장 SQLite(`data/auto_stock_trade.db`) 반환
 *
 * @returns {{ type: 'sqlite', filePath: string } | { type: 'postgres', location: string, host: string, port: number, database: string, user: string, password: string }}
 */
export function loadDbConfig() {
  const envPath = path.join(PROJECT_ROOT, '.env');
  const env = {};
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx !== -1) {
        const k = trimmed.slice(0, eqIdx).trim();
        const v = trimmed.slice(eqIdx + 1).trim();
        env[k] = v;
      }
    }
  }

  const dbMode = (process.env.DB_MODE || env.DB_MODE || '').toUpperCase();
  const usePostgresEnv = String(process.env.USE_POSTGRES || env.USE_POSTGRES || '').toLowerCase();

  // 4.2 USE_POSTGRES=false 또는 DB_MODE=SQLITE_ONLY 시 SQLite 단독 모드로 완전 격리
  const sqliteFilePath = process.env.SQLITE_DB_PATH || env.SQLITE_DB_PATH || path.join(PROJECT_ROOT, 'data', 'auto_stock_trade.db');
  if (usePostgresEnv === 'false' || usePostgresEnv === '0' || dbMode === 'SQLITE_ONLY' || dbMode === 'SQLITE') {
    return {
      type: 'sqlite',
      filePath: sqliteFilePath
    };
  }

  const location = (process.env.LOCATION || env.LOCATION || 'local').toLowerCase();
  if (location === 'outer') {
    return {
      type: 'postgres',
      location: 'outer',
      host: process.env.OUTER_PG_HOST || env.OUTER_PG_HOST || '',
      port: parseInt(process.env.OUTER_PG_PORT || env.OUTER_PG_PORT || process.env.PGPORT || env.PGPORT || '5432', 10),
      database: process.env.OUTER_PG_DATABASE || env.OUTER_PG_DATABASE || 'stock',
      user: process.env.OUTER_PG_USER || env.OUTER_PG_USER || 'stock_trader',
      password: process.env.OUTER_PG_PASSWORD || env.OUTER_PG_PASSWORD || '',
    };
  }

  // If DB_MODE is POSTGRESQL or explicit PG config
  const localPgPassword = process.env.LOCAL_PG_PASSWORD || env.LOCAL_PG_PASSWORD || '';
  if (dbMode === 'POSTGRESQL' || dbMode === 'POSTGRES' || localPgPassword) {
    return {
      type: 'postgres',
      location: 'local',
      host: process.env.LOCAL_PG_HOST || env.LOCAL_PG_HOST || '127.0.0.1',
      port: parseInt(process.env.LOCAL_PG_PORT || env.LOCAL_PG_PORT || process.env.PGPORT || env.PGPORT || '5432', 10),
      database: process.env.LOCAL_PG_DATABASE || env.LOCAL_PG_DATABASE || 'stock',
      user: process.env.LOCAL_PG_USER || env.LOCAL_PG_USER || 'stock_trader',
      password: localPgPassword,
    };
  }

  // Default to SQLite
  return {
    type: 'sqlite',
    filePath: sqliteFilePath
  };
}

/**
 * [Antigravity-Comment]
 * SQLite 스칼라 2개 이상 인자 MAX(a, b) / MIN(a, b) -> PostgreSQL GREATEST(a, b) / LEAST(a, b) 변환
 * - 단일 인자 집계 함수 MAX(id), MAX(COALESCE(a, 0)) 등은 절대 건드리지 않음
 * - 문자열 리터럴 내부 제외, 괄호 깊이 추적으로 중첩 식 안전 처리
 * - 추가로 `IFNULL(` 토큰도 PostgreSQL 표준 `COALESCE(`로 치환합니다.
 * - 직전 문자가 식별자/점(`[a-zA-Z0-9_.]`)인 경우(`FOO_MAX(` 등)는 함수명으로 오인하지 않도록 건너뜁니다.
 *
 * @param {string} sql - 변환할 SQL 문자열
 * @returns {string} PostgreSQL 호환 함수명으로 변환된 SQL 문자열
 */
function translateScalarMaxMinToPg(sql) {
  let out = '';
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" && !inDoubleQuote) {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i += 2;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      if (inDoubleQuote && sql[i + 1] === '"') {
        out += '""';
        i += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      out += ch;
      i += 1;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      // SQL 주석(-- ... \n, /* ... */) 내부는 원형 보존
      if (ch === '-' && sql[i + 1] === '-') {
        const nl = sql.indexOf('\n', i + 2);
        const end = nl === -1 ? sql.length : nl + 1;
        out += sql.slice(i, end);
        i = end;
        continue;
      }
      if (ch === '/' && sql[i + 1] === '*') {
        const closeIdx = sql.indexOf('*/', i + 2);
        const end = closeIdx === -1 ? sql.length : closeIdx + 2;
        out += sql.slice(i, end);
        i = end;
        continue;
      }

      const prevCh = i > 0 ? sql[i - 1] : ' ';
      if (!/[a-zA-Z0-9_.]/.test(prevCh)) {
        const rest = sql.slice(i);
        const ifnullMatch = rest.match(/^IFNULL\s*\(/i);
        if (ifnullMatch) {
          out += 'COALESCE(';
          i += ifnullMatch[0].length;
          continue;
        }
        const fnMatch = rest.match(/^(MAX|MIN)\s*\(/i);
        if (fnMatch) {
          const fnName = fnMatch[1].toUpperCase();
          const openParenIdx = i + fnMatch[0].length - 1;
          let depth = 1;
          let j = openParenIdx + 1;
          let innerSingle = false;
          let innerDouble = false;
          let hasTopLevelComma = false;

          // [Antigravity-Comment] 괄호 depth === 1 수준에 콤마(,)가 존재하면 다중 인자 스칼라 함수, 없으면 단일 인자 집계 함수로 판별
          while (j < sql.length && depth > 0) {
            const c = sql[j];
            if (c === "'" && !innerDouble) {
              if (innerSingle && sql[j + 1] === "'") {
                j += 2;
                continue;
              }
              innerSingle = !innerSingle;
            } else if (c === '"' && !innerSingle) {
              if (innerDouble && sql[j + 1] === '"') {
                j += 2;
                continue;
              }
              innerDouble = !innerDouble;
            } else if (!innerSingle && !innerDouble) {
              if (c === '(') depth += 1;
              else if (c === ')') depth -= 1;
              else if (c === ',' && depth === 1) hasTopLevelComma = true;
            }
            j += 1;
          }

          if (depth === 0) {
            const innerSql = sql.slice(openParenIdx + 1, j - 1);
            // 중첩된 MAX(a, MIN(b, c)) 식까지 재귀적으로 변환
            const transformedInner = translateScalarMaxMinToPg(innerSql);
            if (hasTopLevelComma) {
              out += `${fnName === 'MAX' ? 'GREATEST' : 'LEAST'}(${transformedInner})`;
            } else {
              out += `${sql.slice(i, openParenIdx + 1)}${transformedInner})`;
            }
            i = j;
            continue;
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * [Antigravity-Comment]
 * SQLite 스타일 SQL 문장을 PostgreSQL 호환 문장으로 변환하는 메인 변환기입니다.
 * 1) `?` 플레이스홀더를 `$1, $2, $3...` 로 변환 (문자열 리터럴 및 SQL 주석 내부 `?`는 제외)
 * 2) `INSERT OR REPLACE INTO` 사용 시 즉시 예외를 던져 PG 런타임 오류 사전 차단
 * 3) `INSERT OR IGNORE INTO` -> `INSERT INTO ... ON CONFLICT DO NOTHING` 변환
 * 4) SQLite 스칼라 `MAX(a, b)/MIN(a, b)/IFNULL` -> PostgreSQL `GREATEST/LEAST/COALESCE` 변환
 *
 * @param {string} sql - 원본 SQLite 호환 SQL
 * @returns {string} PostgreSQL에서 실행 가능한 변환 SQL
 * @throws {Error} PostgreSQL에서 지원하지 않는 `INSERT OR REPLACE` 구문 감지 시
 */
export function translateSql(sql) {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let out = '';
  let paramIdx = 1;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (char === "'" && !inDoubleQuote) {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
        out += char;
      }
    } else if (char === '"' && !inSingleQuote) {
      if (inDoubleQuote && sql[i + 1] === '"') {
        out += '""';
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
        out += char;
      }
    } else if (!inSingleQuote && !inDoubleQuote && char === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      out += sql.slice(i, end);
      i = end - 1;
    } else if (!inSingleQuote && !inDoubleQuote && char === '/' && sql[i + 1] === '*') {
      const closeIdx = sql.indexOf('*/', i + 2);
      const end = closeIdx === -1 ? sql.length : closeIdx + 2;
      out += sql.slice(i, end);
      i = end - 1;
    } else if (char === '?' && !inSingleQuote && !inDoubleQuote) {
      out += `$${paramIdx++}`;
    } else {
      out += char;
    }
  }

  // INSERT OR REPLACE INTO는 PostgreSQL 미지원(ON CONFLICT DO UPDATE 필요) — SQLite 통과 후 PG 런타임 장애 원천 차단
  if (/INSERT\s+OR\s+REPLACE\s+INTO\s+/i.test(out)) {
    throw new Error('[DB] PostgreSQL 호환성 위반: INSERT OR REPLACE 대신 INSERT ... ON CONFLICT DO UPDATE를 사용하세요.');
  }

  // INSERT OR IGNORE INTO tbl (cols) VALUES (...) -> INSERT INTO tbl (cols) VALUES (...) ON CONFLICT DO NOTHING
  const hadInsertOrIgnore = /INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(out);
  if (hadInsertOrIgnore) {
    out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO\s+/gi, 'INSERT INTO ');
    if (!/ON\s+CONFLICT/i.test(out)) {
      out = out.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
    }
  }

  out = translateScalarMaxMinToPg(out);
  return out;
}

/**
 * [Antigravity-Comment]
 * 다중 SQL 스크립트(`exec()`) 실행 전, 문자열 리터럴('...', "...") 및 SQL 주석(-- ..., /* ... *\/) 내부의
 * 세미콜론을 훼손하지 않으면서 개별 SQL 문장 배열로 분리합니다.
 * @param {string} sql - 세미콜론으로 구분된 복합 SQL 문자열
 * @returns {string[]} 공백이 제거된 비어 있지 않은 개별 SQL 문장 목록
 */
export function splitSqlStatements(sql) {
  const stmts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      cur += ch;
      if (inSingle && sql[i + 1] === "'") {
        cur += "'";
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      cur += ch;
      if (inDouble && sql[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inDouble = !inDouble;
      }
    } else if (!inSingle && !inDouble && ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      cur += sql.slice(i, end);
      i = end - 1;
    } else if (!inSingle && !inDouble && ch === '/' && sql[i + 1] === '*') {
      const closeIdx = sql.indexOf('*/', i + 2);
      const end = closeIdx === -1 ? sql.length : closeIdx + 2;
      cur += sql.slice(i, end);
      i = end - 1;
    } else if (!inSingle && !inDouble && ch === ';') {
      const trimmed = cur.trim();
      if (trimmed) stmts.push(trimmed);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

/**
 * [Antigravity-Comment]
 * INSERT 문에서 대상 테이블을 추출하여 `TABLES_WITH_SERIAL_ID` 포함 여부 및 `RETURNING` 절 미존재 여부를 판별합니다.
 * @param {string} sql - 변환된 SQL 문장
 * @returns {boolean} `RETURNING id`를 자동 부착해야 하면 `true`
 */
function shouldAppendReturningId(sql) {
  const match = sql.match(/INSERT\s+INTO\s+([a-zA-Z0-9_]+)/i);
  if (!match) return false;
  const tbl = match[1].toLowerCase();
  return TABLES_WITH_SERIAL_ID.has(tbl) && !/RETURNING\s+/i.test(sql);
}

/**
 * [Antigravity-Comment]
 * PostgreSQL용 동기식 DB 어댑터 클래스입니다.
 * `SqliteAdapter`와 동일한 동기 API(`.prepare`, `.exec`, `.query`, `.transaction`, `.close`)를 제공하며,
 * 내부적으로는 `pg_worker.mjs` 워커 스레드와 `SharedArrayBuffer` + `Atomics.wait`로 동기 통신합니다.
 */
class PostgresSyncAdapter {
  /**
   * @param {Object} dbConfig - `loadDbConfig()`가 반환한 PostgreSQL 접속 설정
   * @throws {Error} 워커 기동 직후 연결 테스트 쿼리(`SELECT current_database(), current_user`) 실패 시
   */
  constructor(dbConfig) {
    this.dbConfig = dbConfig;
    this._txDepth = 0;
    // [Antigravity-Comment] 4바이트 공유 메모리: 0=워커 작업 대기, 1=워커 완료 통지
    this.sab = new SharedArrayBuffer(4);
    this.int32 = new Int32Array(this.sab);
    const { port1, port2 } = new MessageChannel();
    this.port1 = port1;

    const workerPath = path.join(__dirname, 'pg_worker.mjs');
    this.worker = new Worker(workerPath, {
      workerData: {
        sab: this.sab,
        port: port2,
        dbConfig: this.dbConfig,
      },
      transferList: [port2],
    });

    this.worker.on('error', (err) => {
      console.error('[DB] Worker error:', err);
    });

    // Test connection
    const testRes = this._sendSync({ type: 'query', sql: 'SELECT current_database(), current_user', params: [] });
    if (!testRes.ok) {
      throw new Error(`[DB] PostgreSQL 연결 실패: ${testRes.error}`);
    }
  }

  /**
   * [Antigravity-Comment]
   * 워커 스레드로 요청을 전송하고 `Atomics.wait`로 메인 스레드를 일시 정지해 응답을 동기 수신합니다.
   * @param {Object} payload - `{ type: 'query'|'exec'|'close', sql?, params? }`
   * @returns {Object} 워커가 `port.postMessage`로 보낸 응답 객체
   */
  _sendSync(payload) {
    Atomics.store(this.int32, 0, 0);
    this.port1.postMessage(payload);
    Atomics.wait(this.int32, 0, 0);
    const res = receiveMessageOnPort(this.port1);
    if (!res || !res.message) {
      throw new Error('[DB] 워커로부터 응답을 받지 못했습니다.');
    }
    return res.message;
  }

  /**
   * [Antigravity-Comment]
   * 파라미터 바인딩된 PostgreSQL 쿼리를 동기 실행합니다.
   * @param {string} sql - `$1, $2...` 플레이스홀더가 적용된 SQL
   * @param {Array} [params=[]] - 바인딩 인자 배열
   * @returns {{ ok: boolean, rows: Array, rowCount: number }}
   */
  query(sql, params = []) {
    const res = this._sendSync({ type: 'query', sql, params });
    if (!res.ok) {
      throw new Error(`[DB Query Error] ${res.error} (SQL: ${sql})`);
    }
    return res;
  }

  /**
   * [Antigravity-Comment]
   * 파라미터 없는 다중 SQL 문장(주로 DDL, 마이그레이션, 트랜잭션 제어)을 순차 실행합니다.
   * SQLite 전용 `PRAGMA` 문장은 건너뛰며, `already exists` 오류는 스키마 멱등성을 위해 무시합니다.
   * @param {string} sql - 실행할 SQL 스크립트
   */
  exec(sql) {
    // PRAGMA 등 SQLite 전용 구문 필터링 (문자열/주석 내부 세미콜론 보존)
    const lines = splitSqlStatements(sql)
      .filter(s => s && !s.toUpperCase().startsWith('PRAGMA'));

    if (lines.length === 0) return;

    for (const stmt of lines) {
      const translated = translateSql(stmt);
      const res = this._sendSync({ type: 'exec', sql: translated });
      if (!res.ok) {
        // 이미 존재하는 인덱스/테이블 오류 등은 무시 가능하게 처리
        if (res.error.includes('already exists')) continue;
        throw new Error(`[DB Exec Error] ${res.error} (SQL: ${stmt})`);
      }
    }
  }

  /**
   * [Antigravity-Comment]
   * SQLite `Statement` API(`all`, `get`, `run`)와 호환되는 Prepared Statement 래퍼를 반환합니다.
   * 생성 시점에 `translateSql`로 PG 문법 변환을 1회 수행하고, SERIAL PK 테이블의 INSERT에는 `RETURNING id`를 추가합니다.
   * @param {string} rawSql - SQLite 스타일 원본 SQL
   * @returns {{ all: Function, get: Function, run: Function }}
   */
  prepare(rawSql) {
    const adapter = this;
    let finalSql = translateSql(rawSql);
    const isInsert = /^\s*INSERT\s+INTO\s+/i.test(finalSql);
    const needsReturning = isInsert && shouldAppendReturningId(finalSql);
    if (needsReturning) {
      finalSql = finalSql.trim();
      if (finalSql.endsWith(';')) finalSql = finalSql.slice(0, -1);
      finalSql += ' RETURNING id';
    }

    return {
      all(...args) {
        const flatArgs = args.flat();
        const res = adapter.query(finalSql, flatArgs);
        return res.rows;
      },
      get(...args) {
        const flatArgs = args.flat();
        const res = adapter.query(finalSql, flatArgs);
        return res.rows[0] || undefined;
      },
      run(...args) {
        const flatArgs = args.flat();
        const res = adapter.query(finalSql, flatArgs);
        let lastInsertRowid = undefined;
        if (res.rows && res.rows[0] && res.rows[0].id !== undefined) {
          lastInsertRowid = Number(res.rows[0].id);
        }
        return {
          changes: res.rowCount,
          lastInsertRowid,
        };
      },
    };
  }

  /**
   * [Antigravity-Comment]
   * 전달받은 콜백 `fn`을 트랜잭션(중첩 시 SAVEPOINT) 내부에서 실행하는 래퍼 함수를 반환합니다.
   * @param {Function} fn - 트랜잭션 내에서 동기 실행할 작업 함수
   * @returns {Function} 실행 시 트랜잭션을 시작/커밋/롤백하는 래퍼 함수
   */
  transaction(fn) {
    return (...args) => {
      // pg_worker.mjs가 단일 txDepth 상태로 중첩 BEGIN/COMMIT/ROLLBACK을 SAVEPOINT로 일원 관리
      this.exec('BEGIN');
      try {
        const result = fn(...args);
        this.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.exec('ROLLBACK');
        } catch (_) {}
        throw err;
      }
    };
  }

  /**
   * [Antigravity-Comment] 워커의 커넥션 풀을 종료하고 워커 스레드를 정리합니다.
   */
  close() {
    this._sendSync({ type: 'close' });
    this.worker.terminate();
  }
}

/**
 * [Antigravity-Comment]
 * 내장 SQLite용 동기식 DB 어댑터 클래스입니다.
 * Node.js v22+ 내장 `node:sqlite`를 우선 사용하며, 미지원 환경에서는 `better-sqlite3`로 폴백합니다.
 * 파일 기반 DB는 동시 읽기/쓰기 경합 완화를 위해 WAL 저널 모드를 자동 활성화합니다.
 */
export class SqliteAdapter {
  /**
   * @param {string} filePath - SQLite DB 파일 경로 또는 `':memory:'`
   */
  constructor(filePath) {
    this.dbPath = filePath;
    this.dbConfig = { type: 'sqlite', file: filePath };
    this._txDepth = 0;
    if (filePath !== ':memory:') {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    try {
      const { DatabaseSync } = require('node:sqlite');
      this.db = new DatabaseSync(filePath);
      this.engine = 'node:sqlite';
    } catch (e1) {
      try {
        const BetterSqlite3 = require('better-sqlite3');
        this.db = new BetterSqlite3(filePath);
        this.engine = 'better-sqlite3';
      } catch (e2) {
        throw new Error(`[DB] SQLite 엔진 로드 실패: Node v22+ 내장 node:sqlite 또는 better-sqlite3가 필요합니다. (${e1.message})`);
      }
    }

    // Enable WAL mode for file-backed SQLite
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
  }

  /**
   * [Antigravity-Comment]
   * PostgreSQL의 대소문자 무시 `ILIKE` 연산자를 SQLite의 `LIKE`로 치환하여 Prepared Statement를 생성합니다.
   * @param {string} rawSql - 실행할 SQL 문장
   * @returns {{ all: Function, get: Function, run: Function }}
   */
  prepare(rawSql) {
    const translated = rawSql.replace(/\bILIKE\b/gi, 'LIKE');
    const stmt = this.db.prepare(translated);
    return {
      all(...args) {
        const flatArgs = args.flat();
        return stmt.all(...flatArgs);
      },
      get(...args) {
        const flatArgs = args.flat();
        return stmt.get(...flatArgs);
      },
      run(...args) {
        const flatArgs = args.flat();
        const res = stmt.run(...flatArgs);
        return {
          changes: res ? res.changes : 0,
          lastInsertRowid: res && res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
        };
      },
    };
  }

  /**
   * [Antigravity-Comment]
   * 다중 SQL 문장을 분리하여 실행하며, 중첩 트랜잭션 깊이(`_txDepth`)에 따라 `BEGIN/COMMIT/ROLLBACK`을
   * SQLite `SAVEPOINT sp_N`으로 자동 변환해 중첩 호출 시 락/에러를 방지합니다.
   * 이미 존재하는 객체/중복 컬럼 등 멱등성 마이그레이션 예외는 무시하고 계속 진행합니다.
   * @param {string} sql - 실행할 SQL 스크립트
   */
  exec(sql) {
    const lines = splitSqlStatements(sql);
    for (const stmt of lines) {
      const upper = stmt.toUpperCase();
      try {
        if (upper === 'BEGIN' || upper === 'BEGIN TRANSACTION') {
          this._txDepth++;
          if (this._txDepth > 1) {
            this.db.exec(`SAVEPOINT sp_${this._txDepth};`);
            continue;
          }
        } else if (upper === 'COMMIT') {
          if (this._txDepth > 1) {
            this.db.exec(`RELEASE SAVEPOINT sp_${this._txDepth};`);
            this._txDepth = Math.max(0, this._txDepth - 1);
            continue;
          }
          this._txDepth = 0;
        } else if (upper === 'ROLLBACK') {
          if (this._txDepth > 1) {
            this.db.exec(`ROLLBACK TO SAVEPOINT sp_${this._txDepth};`);
            this._txDepth = Math.max(0, this._txDepth - 1);
            continue;
          }
          this._txDepth = 0;
        }
        this.db.exec(stmt + ';');
      } catch (e) {
        if (e.message && (
          e.message.includes('already exists') ||
          e.message.includes('duplicate column') ||
          e.message.includes('cannot start a transaction within a transaction') ||
          e.message.includes('no transaction is active')
        )) {
          continue;
        }
        throw e;
      }
    }
  }

  /**
   * [Antigravity-Comment]
   * `exec()`의 중첩 SAVEPOINT 관리를 활용해 동기 트랜잭션 래퍼 함수를 생성합니다.
   * @param {Function} fn - 트랜잭션 블록 내부에서 실행할 함수
   * @returns {Function}
   */
  transaction(fn) {
    return (...args) => {
      // pg_worker.mjs가 단일 txDepth 상태로 중첩 BEGIN/COMMIT/ROLLBACK을 SAVEPOINT로 일원 관리
      this.exec('BEGIN');
      try {
        const result = fn(...args);
        this.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.exec('ROLLBACK');
        } catch (_) {}
        throw err;
      }
    };
  }

  /**
   * [Antigravity-Comment]
   * `SELECT` 여부에 따라 `all()` 또는 `run()`을 선택 실행해 PG 어댑터와 동일한 `{ rows, rowCount }` 형태로 반환합니다.
   * @param {string} sql - SQL 문장
   * @param {Array} [params=[]] - 바인딩 인자
   * @returns {{ rows: Array, rowCount: number }}
   */
  query(sql, params = []) {
    const flatArgs = params.flat();
    const cleanSql = sql.replace(/\bILIKE\b/gi, 'LIKE');
    if (/^\s*SELECT/i.test(cleanSql)) {
      const rows = this.db.prepare(cleanSql).all(...flatArgs);
      return { rows, rowCount: rows.length };
    }
    const info = this.db.prepare(cleanSql).run(...flatArgs);
    return { rows: [], rowCount: info.changes || 0 };
  }

  /**
   * [Antigravity-Comment] SQLite 데이터베이스 핸들을 안전하게 닫고 참조를 해제합니다.
   */
  close() {
    if (this.db && typeof this.db.close === 'function') {
      this.db.close();
      this.db = null;
    }
  }
}

/**
 * [Antigravity-Comment]
 * 내장 SQLite용 전체 DDL 스키마 문자열입니다. (`INTEGER PRIMARY KEY AUTOINCREMENT` 기반)
 *
 * [주요 테이블 구성]
 * - `system_settings`: 전역 설정(자본금, 패스코드, AI 사용량, 리스크 가드/킬스위치, 주간 로테이션 등 Key-Value)
 * - `bots`: 퀀트 봇 메타 정보 및 가상/실전(VIRTUAL/REAL) 자본·실행 상태·손절/익절·전략 설정
 * - `trades`: 매수~매도 왕복 거래 원장 (HOLDING/CLOSED 상태, 실현 손익 및 매수/매도 사유)
 * - `bot_positions`: 현재 보유/청산 개별 포지션 및 트레일링 스탑(`highest_price`, `trailing_active`) 상태
 * - `virtual_performance_logs`: 봇별 일자별 가상 아레나 성과 지표(수익률, 승률, PF, MDD, 샤프)
 * - `ai_market_briefings` / `stock_news` / `ai_news_briefings`: AI 시황 브리핑 및 뉴스 센티멘트 수집/요약
 * - `ai_trade_decisions`: AI 판단 로그 및 Soft Regime Routing(시장 국면/허용 전략군/비중 배수/회피 종목)
 * - `market_regime_filter`: 한국/미국 시장 국면 필터 단일 설정 행(`id = 1` 제약)
 * - `monthly_asset_snapshots`: 월별 자산 시작/현재 스냅샷 및 증감률
 * - `order_intents`: 주문 멱등성(`client_order_id`) 및 브로커 주문 전송 상태 추적
 * - `ohlcv_candles`: 종목·타임프레임별 일봉/분봉 OHLCV 캐시
 * - `risk_guard_logs` / `symbol_cooldowns`: 리스크 가드 차단/발동 감사 로그 및 손절·청산 후 종목 쿨다운 관리
 */
export const SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS bots (
  bot_id TEXT PRIMARY KEY,
  name TEXT,
  nickname TEXT,
  strategy_type TEXT,
  trade_mode TEXT DEFAULT 'VIRTUAL',
  description TEXT,
  allocation_ratio REAL,
  allocated_capital NUMERIC,
  virtual_krw NUMERIC,
  is_running INTEGER,
  min_volume_krw NUMERIC,
  stop_loss_pct REAL,
  take_profit_pct REAL,
  config_json TEXT,
  last_status_msg TEXT,
  updated_at TEXT,
  is_virtual_running INTEGER DEFAULT 1,
  virtual_initial_capital NUMERIC DEFAULT 10000000,
  virtual_status_msg TEXT DEFAULT '가상 아레나 상시 경쟁 가동 중',
  is_real_selected INTEGER DEFAULT 0,
  is_real_running INTEGER DEFAULT 0,
  real_allocation_ratio REAL DEFAULT 0,
  real_allocated_capital NUMERIC DEFAULT 0,
  real_available_krw NUMERIC DEFAULT 0,
  real_status_msg TEXT DEFAULT '실전 대기 중'
);

CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT,
  trade_mode TEXT DEFAULT 'VIRTUAL',
  stock_code TEXT,
  stock_name TEXT,
  buy_order_no TEXT,
  sell_order_no TEXT,
  buy_price NUMERIC,
  buy_qty NUMERIC,
  buy_amount NUMERIC,
  buy_date TEXT,
  sell_price NUMERIC,
  sell_qty NUMERIC,
  sell_amount NUMERIC,
  sell_date TEXT,
  fee_and_tax NUMERIC,
  profit_krw NUMERIC,
  profit_pct REAL,
  status TEXT DEFAULT 'HOLDING',
  origin_bot_id TEXT,
  buy_reason TEXT,
  sell_reason TEXT
);

CREATE TABLE IF NOT EXISTS bot_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT,
  trade_mode TEXT DEFAULT 'VIRTUAL',
  stock_code TEXT,
  stock_name TEXT,
  order_no TEXT UNIQUE,
  qty NUMERIC,
  avg_buy_price NUMERIC,
  buy_amount NUMERIC,
  buy_fee NUMERIC,
  trade_id INTEGER,
  status TEXT DEFAULT 'OPEN',
  highest_price REAL DEFAULT 0,
  trailing_active INTEGER DEFAULT 0,
  created_at TEXT,
  closed_at TEXT,
  origin_bot_id TEXT,
  buy_reason TEXT
);

CREATE TABLE IF NOT EXISTS virtual_performance_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT,
  eval_date TEXT,
  initial_capital NUMERIC,
  eval_assets NUMERIC,
  cumulative_return_pct REAL,
  win_rate REAL,
  profit_factor REAL,
  mdd_pct REAL,
  sharpe_ratio REAL,
  total_trades INTEGER,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS ai_market_briefings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL DEFAULT 'gemini',
  model TEXT NOT NULL DEFAULT 'gemini-1.5-flash',
  kr_index_price REAL,
  kr_daily_20ma REAL,
  kr_intraday_60ma REAL,
  kr_regime_status TEXT DEFAULT 'NORMAL',
  us_index_price REAL,
  us_daily_20ma REAL,
  us_intraday_60ma REAL,
  us_regime_status TEXT DEFAULT 'NORMAL',
  usd_krw_rate REAL,
  kospi_index REAL,
  kosdaq_index REAL,
  kospi_20ma REAL,
  kosdaq_60ma REAL,
  regime_status TEXT DEFAULT 'NORMAL',
  trigger_type TEXT DEFAULT 'MANUAL',
  briefing_text TEXT NOT NULL,
  analysis_type TEXT DEFAULT 'MARKET_BRIEFING',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stock_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  link TEXT UNIQUE,
  source TEXT,
  published_at TEXT,
  summary TEXT,
  sentiment TEXT DEFAULT 'NEUTRAL',
  keywords TEXT,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_news_pubdate ON stock_news (published_at DESC);

CREATE TABLE IF NOT EXISTS ai_news_briefings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT,
  model TEXT,
  news_count INTEGER,
  bullish_count INTEGER,
  bearish_count INTEGER,
  neutral_count INTEGER,
  briefing_text TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS ai_trade_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  stock_name TEXT NOT NULL,
  market TEXT NOT NULL,
  action TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  sentiment_score REAL NOT NULL,
  reasoning TEXT NOT NULL,
  related_news TEXT,
  suggested_order_type TEXT,
  executed_by TEXT,
  execution_status TEXT,
  order_no TEXT,
  model_type TEXT DEFAULT 'FLASH',
  model_tier TEXT DEFAULT 'FLASH_30M',
  market_regime TEXT DEFAULT 'NEUTRAL_BOX',
  allowed_families_json TEXT DEFAULT '["BREAKOUT","TREND","REVERSION"]',
  regime_multiplier REAL DEFAULT 1.0,
  hot_sectors_json TEXT DEFAULT '[]',
  avoid_tickers_json TEXT DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_trade_decisions_id ON ai_trade_decisions (id DESC);

CREATE TABLE IF NOT EXISTS market_regime_filter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  sentiment_score REAL DEFAULT 0.0,
  market_regime TEXT DEFAULT 'SIDEWAYS',
  risk_alert INTEGER DEFAULT 0,
  recommended_action TEXT DEFAULT 'NORMAL',
  position_size_multiplier REAL DEFAULT 1.0,
  blacklist_tickers_json TEXT DEFAULT '[]',
  reason TEXT DEFAULT '초기 정상 가동 상태',
  kr_market_regime VARCHAR(32) DEFAULT 'SIDEWAYS',
  kr_recommended_action VARCHAR(32) DEFAULT 'NORMAL',
  kr_position_size_multiplier NUMERIC DEFAULT 1.0,
  kr_risk_alert INTEGER DEFAULT 0,
  kr_reason TEXT DEFAULT '한국 초기 정상 상태',
  kr_blacklist_tickers_json TEXT DEFAULT '[]',
  us_market_regime VARCHAR(32) DEFAULT 'SIDEWAYS',
  us_recommended_action VARCHAR(32) DEFAULT 'NORMAL',
  us_position_size_multiplier NUMERIC DEFAULT 1.0,
  us_risk_alert INTEGER DEFAULT 0,
  us_reason TEXT DEFAULT '미국 초기 정상 상태',
  us_blacklist_tickers_json TEXT DEFAULT '[]',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS monthly_asset_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year_month TEXT NOT NULL UNIQUE,
  month_start_date TEXT NOT NULL,
  month_start_asset REAL NOT NULL,
  current_asset REAL NOT NULL,
  cash_krw REAL DEFAULT 0,
  stock_eval_krw REAL DEFAULT 0,
  change_krw REAL DEFAULT 0,
  change_pct REAL DEFAULT 0,
  snapshot_date TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_order_id TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  market TEXT NOT NULL,
  requested_qty REAL DEFAULT 0,
  requested_amount_krw REAL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING',
  broker_order_id TEXT,
  error_msg TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_intents_lookup ON order_intents (bot_id, symbol, side, status, created_at);

CREATE TABLE IF NOT EXISTS ohlcv_candles (
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '1d',
  candle_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, timeframe, candle_date)
);
CREATE INDEX IF NOT EXISTS idx_ohlcv_symbol_tf ON ohlcv_candles (symbol, timeframe, candle_date DESC);

CREATE TABLE IF NOT EXISTS investor_daily_flows (
  symbol TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  foreign_net_amt REAL,
  institution_net_amt REAL,
  individual_net_amt REAL,
  etc_corp_net_amt REAL,
  is_finalized INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'ka10060',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, trade_date)
);
CREATE INDEX IF NOT EXISTS idx_investor_flows_symbol_date ON investor_daily_flows (symbol, trade_date DESC);

CREATE TABLE IF NOT EXISTS risk_guard_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  bot_id TEXT,
  stock_code TEXT,
  side TEXT,
  rule_code TEXT,
  reason TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_risk_guard_logs_created ON risk_guard_logs (id DESC);

CREATE TABLE IF NOT EXISTS symbol_cooldowns (
  stock_code TEXT PRIMARY KEY,
  reason TEXT,
  trigger_bot_id TEXT,
  expires_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS overseas_dividends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unique_key TEXT NOT NULL UNIQUE,
  pay_date TEXT NOT NULL,
  pay_month TEXT NOT NULL,
  ticker TEXT NOT NULL,
  stock_name TEXT NOT NULL,
  currency TEXT DEFAULT 'USD',
  shares REAL DEFAULT 0,
  dividend_per_share REAL DEFAULT 0,
  gross_amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  net_amount REAL DEFAULT 0,
  fx_rate REAL DEFAULT 0,
  gross_amount_krw INTEGER DEFAULT 0,
  tax_amount_krw INTEGER DEFAULT 0,
  net_amount_krw INTEGER DEFAULT 0,
  raw_json TEXT DEFAULT '{}',
  synced_at TEXT DEFAULT (datetime('now', 'localtime')),
  created_at TEXT DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_overseas_dividends_pay_date ON overseas_dividends (pay_date DESC);
CREATE INDEX IF NOT EXISTS idx_overseas_dividends_pay_month ON overseas_dividends (pay_month);
CREATE INDEX IF NOT EXISTS idx_overseas_dividends_ticker ON overseas_dividends (ticker);

CREATE TABLE IF NOT EXISTS overseas_stock_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  unique_key TEXT NOT NULL UNIQUE,
  ticker TEXT NOT NULL,
  stock_name TEXT DEFAULT '',
  buy_date TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0,
  buy_price_usd REAL NOT NULL DEFAULT 0,
  buy_amount_usd REAL NOT NULL DEFAULT 0,
  fx_rate REAL NOT NULL DEFAULT 0,
  buy_price_krw INTEGER NOT NULL DEFAULT 0,
  buy_amount_krw INTEGER NOT NULL DEFAULT 0,
  source TEXT DEFAULT 'KIWOOM_API',
  memo TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_overseas_purchases_ticker ON overseas_stock_purchases(ticker);
CREATE INDEX IF NOT EXISTS idx_overseas_purchases_buy_date ON overseas_stock_purchases(buy_date);
`;

/**
 * [Antigravity-Comment]
 * SQLite 데이터베이스 인스턴스(`node:sqlite` 또는 `SqliteAdapter`)에 전체 스키마와 점진적 마이그레이션을 적용합니다.
 * 주로 `pg_sync.mjs`가 백업용 SQLite 파일을 열었을 때 최신 컬럼을 보장하기 위해 호출됩니다.
 * - `safeAlters`: 기존 DB 파일에 신규 컬럼이 없을 경우에만 추가하고, 이미 존재(`duplicate column`)하면 예외를 무시
 * - 후속 `UPDATE trades`: 과거 종료(`CLOSED`) 거래 중 매도 단가·수량·손익이 비어 있는 레코드를 매수 값 기준 0손익으로 정합성 보정
 *
 * @param {Object} database - `.exec()` 메서드를 지원하는 SQLite DB 객체
 */
export function initSqliteSchema(database) {
  if (!database) return;
  database.exec(SQLITE_SCHEMA_SQL);
  const safeAlters = [
    `ALTER TABLE bot_positions ADD COLUMN highest_price REAL DEFAULT 0`,
    `ALTER TABLE bot_positions ADD COLUMN trailing_active INTEGER DEFAULT 0`,
    `ALTER TABLE bot_positions ADD COLUMN buy_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN buy_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN sell_reason TEXT`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN related_news TEXT`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN model_type TEXT DEFAULT 'FLASH'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN model_tier TEXT DEFAULT 'FLASH_30M'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN market_regime TEXT DEFAULT 'NEUTRAL_BOX'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN allowed_families_json TEXT DEFAULT '["BREAKOUT","TREND","REVERSION"]'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN regime_multiplier REAL DEFAULT 1.0`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN hot_sectors_json TEXT DEFAULT '[]'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN avoid_tickers_json TEXT DEFAULT '[]'`,
    `ALTER TABLE ai_market_briefings ADD COLUMN analysis_type TEXT DEFAULT 'MARKET_BRIEFING'`,
    `ALTER TABLE order_intents ADD COLUMN reason TEXT`,
    `ALTER TABLE overseas_dividends ADD COLUMN gross_amount_krw INTEGER DEFAULT 0`,
    `ALTER TABLE overseas_dividends ADD COLUMN tax_amount_krw INTEGER DEFAULT 0`,
  ];
  for (const sql of safeAlters) {
    try { database.exec(sql); } catch (_) {}
  }
  try {
    database.exec(`
      UPDATE overseas_dividends
      SET gross_amount_krw = CAST(ROUND(gross_amount * CASE
            WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1
            WHEN fx_rate > 0 THEN fx_rate
            WHEN net_amount > 0 AND net_amount_krw > 0 THEN (CAST(net_amount_krw AS REAL) / net_amount)
            ELSE 1340
          END) AS INTEGER)
      WHERE COALESCE(gross_amount_krw, 0) = 0 AND COALESCE(gross_amount, 0) > 0
    `);
    database.exec(`
      UPDATE overseas_dividends
      SET tax_amount_krw = CAST(ROUND(tax_amount * CASE
            WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1
            WHEN fx_rate > 0 THEN fx_rate
            WHEN net_amount > 0 AND net_amount_krw > 0 THEN (CAST(net_amount_krw AS REAL) / net_amount)
            ELSE 1340
          END) AS INTEGER)
      WHERE COALESCE(tax_amount_krw, 0) = 0 AND COALESCE(tax_amount, 0) > 0
    `);
  } catch (_) {}
  try {
    // 손익 0원 날조 백필 대신 결손 청산 내역을 감사 테이블(ledger_audit_logs)에 기록
    database.exec(`
      CREATE TABLE IF NOT EXISTS ledger_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trade_id INTEGER,
        stock_code TEXT,
        audit_type TEXT,
        detail TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const missingPnlRows = database.prepare(`
      SELECT id, stock_code FROM trades
      WHERE status = 'CLOSED'
        AND (sell_price IS NULL OR sell_price = 0 OR sell_qty IS NULL OR sell_qty = 0 OR sell_amount IS NULL OR profit_krw IS NULL OR profit_pct IS NULL)
    `).all();
    if (missingPnlRows.length > 0) {
      const insertAudit = database.prepare(`
        INSERT INTO ledger_audit_logs (trade_id, stock_code, audit_type, detail)
        SELECT ?, ?, 'MISSING_SELL_PNL', '결손 청산 감지 — 0원 날조 백필 차단 및 감사 기록'
        WHERE NOT EXISTS (SELECT 1 FROM ledger_audit_logs WHERE trade_id = ? AND audit_type = 'MISSING_SELL_PNL')
      `);
      for (const r of missingPnlRows) {
        insertAudit.run(r.id, r.stock_code, r.id);
      }
    }
    try { database.exec('PRAGMA user_version = 18;'); } catch (_) {}
  } catch (_) {}
}

/**
 * [Antigravity-Comment]
 * PostgreSQL 16용 전체 DDL 스키마 및 멱등성 컬럼 보강(`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) 스크립트입니다.
 * `SQLITE_SCHEMA_SQL`과 동일한 논리 구조를 유지하되 `SERIAL PRIMARY KEY`, `NUMERIC`, `VARCHAR`, `TIMESTAMP` 등
 * PostgreSQL 네이티브 타입으로 매핑되어 있습니다. (`PostgresSyncAdapter.exec()` 및 `pg_sync.mjs`에서 사용)
 */
export const PG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS bots (
  bot_id TEXT PRIMARY KEY,
  name TEXT,
  nickname TEXT,
  strategy_type TEXT,
  trade_mode TEXT DEFAULT 'VIRTUAL',
  description TEXT,
  allocation_ratio REAL,
  allocated_capital NUMERIC,
  virtual_krw NUMERIC,
  is_running INTEGER,
  min_volume_krw NUMERIC,
  stop_loss_pct REAL,
  take_profit_pct REAL,
  config_json TEXT,
  last_status_msg TEXT,
  updated_at TEXT,
  is_virtual_running INTEGER DEFAULT 1,
  virtual_initial_capital NUMERIC DEFAULT 10000000,
  virtual_status_msg TEXT DEFAULT '가상 아레나 상시 경쟁 가동 중',
  is_real_selected INTEGER DEFAULT 0,
  is_real_running INTEGER DEFAULT 0,
  real_allocation_ratio REAL DEFAULT 0,
  real_allocated_capital NUMERIC DEFAULT 0,
  real_available_krw NUMERIC DEFAULT 0,
  real_status_msg TEXT DEFAULT '실전 대기 중'
);

CREATE TABLE IF NOT EXISTS trades (
  id SERIAL PRIMARY KEY,
  bot_id TEXT,
  trade_mode TEXT DEFAULT 'VIRTUAL',
  stock_code TEXT,
  stock_name TEXT,
  buy_order_no TEXT,
  sell_order_no TEXT,
  buy_price NUMERIC,
  buy_qty NUMERIC,
  buy_amount NUMERIC,
  buy_date TEXT,
  sell_price NUMERIC,
  sell_qty NUMERIC,
  sell_amount NUMERIC,
  sell_date TEXT,
  fee_and_tax NUMERIC,
  profit_krw NUMERIC,
  profit_pct REAL,
  status TEXT DEFAULT 'HOLDING',
  origin_bot_id TEXT,
  buy_reason TEXT,
  sell_reason TEXT
);
ALTER TABLE trades ADD COLUMN IF NOT EXISTS buy_reason TEXT;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS sell_reason TEXT;

CREATE TABLE IF NOT EXISTS bot_positions (
  id SERIAL PRIMARY KEY,
  bot_id TEXT,
  trade_mode TEXT DEFAULT 'VIRTUAL',
  stock_code TEXT,
  stock_name TEXT,
  order_no TEXT UNIQUE,
  qty NUMERIC,
  avg_buy_price NUMERIC,
  buy_amount NUMERIC,
  buy_fee NUMERIC,
  trade_id INTEGER,
  status TEXT DEFAULT 'OPEN',
  highest_price REAL DEFAULT 0,
  trailing_active INTEGER DEFAULT 0,
  created_at TEXT,
  closed_at TEXT,
  origin_bot_id TEXT,
  buy_reason TEXT
);
ALTER TABLE bot_positions ADD COLUMN IF NOT EXISTS buy_reason TEXT;

CREATE TABLE IF NOT EXISTS virtual_performance_logs (
  id SERIAL PRIMARY KEY,
  bot_id TEXT,
  eval_date TEXT,
  initial_capital NUMERIC,
  eval_assets NUMERIC,
  cumulative_return_pct REAL,
  win_rate REAL,
  profit_factor REAL,
  mdd_pct REAL,
  sharpe_ratio REAL,
  total_trades INTEGER,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS ai_market_briefings (
  id SERIAL PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'gemini',
  model TEXT NOT NULL DEFAULT 'gemini-1.5-flash',
  kr_index_price REAL,
  kr_daily_20ma REAL,
  kr_intraday_60ma REAL,
  kr_regime_status TEXT DEFAULT 'NORMAL',
  us_index_price REAL,
  us_daily_20ma REAL,
  us_intraday_60ma REAL,
  us_regime_status TEXT DEFAULT 'NORMAL',
  usd_krw_rate REAL,
  kospi_index REAL,
  kosdaq_index REAL,
  kospi_20ma REAL,
  kosdaq_60ma REAL,
  regime_status TEXT DEFAULT 'NORMAL',
  trigger_type TEXT DEFAULT 'MANUAL',
  briefing_text TEXT NOT NULL,
  analysis_type TEXT DEFAULT 'MARKET_BRIEFING',
  created_at TEXT NOT NULL
);
ALTER TABLE ai_market_briefings ADD COLUMN IF NOT EXISTS analysis_type TEXT DEFAULT 'MARKET_BRIEFING';

CREATE TABLE IF NOT EXISTS stock_news (
  id SERIAL PRIMARY KEY,
  title TEXT,
  link TEXT UNIQUE,
  source TEXT,
  published_at TEXT,
  summary TEXT,
  sentiment TEXT DEFAULT 'NEUTRAL',
  keywords TEXT,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_news_pubdate ON stock_news (published_at DESC);

CREATE TABLE IF NOT EXISTS ai_news_briefings (
  id SERIAL PRIMARY KEY,
  provider TEXT,
  model TEXT,
  news_count INTEGER,
  bullish_count INTEGER,
  bearish_count INTEGER,
  neutral_count INTEGER,
  briefing_text TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS ai_trade_decisions (
  id SERIAL PRIMARY KEY,
  symbol TEXT NOT NULL,
  stock_name TEXT NOT NULL,
  market TEXT NOT NULL,
  action TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  sentiment_score REAL NOT NULL,
  reasoning TEXT NOT NULL,
  related_news TEXT,
  suggested_order_type TEXT,
  executed_by TEXT,
  execution_status TEXT,
  order_no TEXT,
  model_type TEXT DEFAULT 'FLASH',
  model_tier TEXT DEFAULT 'FLASH_30M',
  market_regime TEXT DEFAULT 'NEUTRAL_BOX',
  allowed_families_json TEXT DEFAULT '["BREAKOUT","TREND","REVERSION"]',
  regime_multiplier REAL DEFAULT 1.0,
  hot_sectors_json TEXT DEFAULT '[]',
  avoid_tickers_json TEXT DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_trade_decisions_id ON ai_trade_decisions (id DESC);
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS related_news TEXT;
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS model_type TEXT DEFAULT 'FLASH';
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS model_tier TEXT DEFAULT 'FLASH_30M';
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS market_regime TEXT DEFAULT 'NEUTRAL_BOX';
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS allowed_families_json TEXT DEFAULT '["BREAKOUT","TREND","REVERSION"]';
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS regime_multiplier REAL DEFAULT 1.0;
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS hot_sectors_json TEXT DEFAULT '[]';
ALTER TABLE ai_trade_decisions ADD COLUMN IF NOT EXISTS avoid_tickers_json TEXT DEFAULT '[]';

CREATE TABLE IF NOT EXISTS market_regime_filter (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  sentiment_score REAL DEFAULT 0.0,
  market_regime TEXT DEFAULT 'SIDEWAYS',
  risk_alert INTEGER DEFAULT 0,
  recommended_action TEXT DEFAULT 'NORMAL',
  position_size_multiplier REAL DEFAULT 1.0,
  blacklist_tickers_json TEXT DEFAULT '[]',
  reason TEXT DEFAULT '초기 정상 가동 상태',
  kr_market_regime VARCHAR(32) DEFAULT 'SIDEWAYS',
  kr_recommended_action VARCHAR(32) DEFAULT 'NORMAL',
  kr_position_size_multiplier NUMERIC DEFAULT 1.0,
  kr_risk_alert INTEGER DEFAULT 0,
  kr_reason TEXT DEFAULT '한국 초기 정상 상태',
  kr_blacklist_tickers_json TEXT DEFAULT '[]',
  us_market_regime VARCHAR(32) DEFAULT 'SIDEWAYS',
  us_recommended_action VARCHAR(32) DEFAULT 'NORMAL',
  us_position_size_multiplier NUMERIC DEFAULT 1.0,
  us_risk_alert INTEGER DEFAULT 0,
  us_reason TEXT DEFAULT '미국 초기 정상 상태',
  us_blacklist_tickers_json TEXT DEFAULT '[]',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS monthly_asset_snapshots (
  id SERIAL PRIMARY KEY,
  year_month VARCHAR(7) NOT NULL UNIQUE,
  month_start_date VARCHAR(10) NOT NULL,
  month_start_asset NUMERIC NOT NULL,
  current_asset NUMERIC NOT NULL,
  cash_krw NUMERIC DEFAULT 0,
  stock_eval_krw NUMERIC DEFAULT 0,
  change_krw NUMERIC DEFAULT 0,
  change_pct NUMERIC DEFAULT 0,
  snapshot_date VARCHAR(10) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_intents (
  id SERIAL PRIMARY KEY,
  client_order_id TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  market TEXT NOT NULL,
  requested_qty NUMERIC DEFAULT 0,
  requested_amount_krw NUMERIC DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING',
  broker_order_id TEXT,
  error_msg TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE order_intents ADD COLUMN IF NOT EXISTS reason TEXT;
CREATE INDEX IF NOT EXISTS idx_order_intents_lookup ON order_intents (bot_id, symbol, side, status, created_at);

CREATE TABLE IF NOT EXISTS ohlcv_candles (
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '1d',
  candle_date TEXT NOT NULL,
  open NUMERIC NOT NULL,
  high NUMERIC NOT NULL,
  low NUMERIC NOT NULL,
  close NUMERIC NOT NULL,
  volume NUMERIC NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, timeframe, candle_date)
);
CREATE INDEX IF NOT EXISTS idx_ohlcv_symbol_tf ON ohlcv_candles (symbol, timeframe, candle_date DESC);

CREATE TABLE IF NOT EXISTS investor_daily_flows (
  symbol TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  foreign_net_amt NUMERIC,
  institution_net_amt NUMERIC,
  individual_net_amt NUMERIC,
  etc_corp_net_amt NUMERIC,
  is_finalized INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'ka10060',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, trade_date)
);
CREATE INDEX IF NOT EXISTS idx_investor_flows_symbol_date ON investor_daily_flows (symbol, trade_date DESC);

CREATE TABLE IF NOT EXISTS risk_guard_logs (
  id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  bot_id TEXT,
  stock_code TEXT,
  side TEXT,
  rule_code TEXT,
  reason TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_risk_guard_logs_created ON risk_guard_logs (id DESC);

CREATE TABLE IF NOT EXISTS symbol_cooldowns (
  stock_code TEXT PRIMARY KEY,
  reason TEXT,
  trigger_bot_id TEXT,
  expires_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS overseas_dividends (
  id SERIAL PRIMARY KEY,
  unique_key TEXT NOT NULL UNIQUE,
  pay_date TEXT NOT NULL,
  pay_month TEXT NOT NULL,
  ticker TEXT NOT NULL,
  stock_name TEXT NOT NULL,
  currency TEXT DEFAULT 'USD',
  shares REAL DEFAULT 0,
  dividend_per_share REAL DEFAULT 0,
  gross_amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  net_amount REAL DEFAULT 0,
  fx_rate REAL DEFAULT 0,
  gross_amount_krw INTEGER DEFAULT 0,
  tax_amount_krw INTEGER DEFAULT 0,
  net_amount_krw INTEGER DEFAULT 0,
  raw_json TEXT DEFAULT '{}',
  synced_at TEXT DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE overseas_dividends ADD COLUMN IF NOT EXISTS gross_amount_krw INTEGER DEFAULT 0;
ALTER TABLE overseas_dividends ADD COLUMN IF NOT EXISTS tax_amount_krw INTEGER DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_overseas_dividends_pay_date ON overseas_dividends (pay_date DESC);
CREATE INDEX IF NOT EXISTS idx_overseas_dividends_pay_month ON overseas_dividends (pay_month);
CREATE INDEX IF NOT EXISTS idx_overseas_dividends_ticker ON overseas_dividends (ticker);

CREATE TABLE IF NOT EXISTS overseas_stock_purchases (
  id SERIAL PRIMARY KEY,
  unique_key TEXT NOT NULL UNIQUE,
  ticker TEXT NOT NULL,
  stock_name TEXT DEFAULT '',
  buy_date TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0,
  buy_price_usd REAL NOT NULL DEFAULT 0,
  buy_amount_usd REAL NOT NULL DEFAULT 0,
  fx_rate REAL NOT NULL DEFAULT 0,
  buy_price_krw INTEGER NOT NULL DEFAULT 0,
  buy_amount_krw INTEGER NOT NULL DEFAULT 0,
  source TEXT DEFAULT 'KIWOOM_API',
  memo TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_overseas_purchases_ticker ON overseas_stock_purchases(ticker);
CREATE INDEX IF NOT EXISTS idx_overseas_purchases_buy_date ON overseas_stock_purchases(buy_date);
`;

/**
 * [Antigravity-Comment]
 * 초기화된 싱글톤 DB 어댑터(`SqliteAdapter` 또는 `PostgresSyncAdapter`)를 반환합니다.
 * 아직 초기화되지 않은 경우 `initDatabase()`를 지연 호출(Lazy Initialization)합니다.
 * @returns {SqliteAdapter|PostgresSyncAdapter}
 */
export function getDb() {
  if (!dbInstance) {
    initDatabase();
  }
  return dbInstance;
}

/**
 * [Antigravity-Comment]
 * 데이터베이스 연결을 수립하고, 전체 스키마 DDL 적용 + 초기 설정 시딩 + 11대 퀀트 봇 마이그레이션까지 한 번에 초기화합니다.
 *
 * [장애 폴백 동작]
 * - PostgreSQL 모드 연결/초기화 중 오류가 발생했을 때, `process.env.DB_MODE`가 명시적으로 `POSTGRESQL` 또는 `POSTGRES`로
 *   강제 고정되어 있지 않으면 서비스 중단을 막기 위해 내장 SQLite(WAL 모드)로 자동 폴백합니다.
 * - 명시적으로 `DB_MODE=POSTGRESQL|POSTGRES`가 지정된 경우에는 폴백 없이 예외를 상위로 전파합니다.
 *
 * @returns {SqliteAdapter|PostgresSyncAdapter} 초기화된 싱글톤 DB 인스턴스
 */
export function initDatabase() {
  if (dbInstance) return dbInstance;

  const dbConfig = loadDbConfig();

  if (dbConfig.type === 'sqlite') {
    console.log(`[DB] 내장 SQLite 데이터베이스 연결 중 (WAL 모드): ${dbConfig.filePath}`);
    dbInstance = new SqliteAdapter(dbConfig.filePath);
    dbInstance.exec(SQLITE_SCHEMA_SQL);
    seedInitialData();
    migrateAndSeedTenBots(dbInstance);
    console.log('[DB] SQLite 스키마 및 11대 퀀트 봇 초기 데이터 설정 완료');
    return dbInstance;
  }

  console.log(`[DB] PostgreSQL 데이터베이스 연결 중: ${dbConfig.user}@${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`);
  try {
    dbInstance = new PostgresSyncAdapter(dbConfig);
    dbInstance.exec(PG_SCHEMA_SQL);
    seedInitialData();
    migrateAndSeedTenBots(dbInstance);
    console.log('[DB] PostgreSQL 스키마 및 초기 데이터 설정 완료');
    return dbInstance;
  } catch (err) {
    console.error(`[DB] PostgreSQL 연결 실패: ${err.message}`);
    const allowFallback = String(process.env.ALLOW_SQLITE_FALLBACK || '').toLowerCase() === 'true';
    const envMode = (process.env.DB_MODE || '').toUpperCase();
    // 명시적 ALLOW_SQLITE_FALLBACK=true 옵션일 때만 SQLite 폴백 허용 (조용한 폴백 차단, SQLITE_DB_PATH 존중)
    if (allowFallback && envMode !== 'POSTGRESQL' && envMode !== 'POSTGRES') {
      const sqlitePath = process.env.SQLITE_DB_PATH || path.join(PROJECT_ROOT, 'data', 'auto_stock_trade.db');
      console.warn(`[DB] ALLOW_SQLITE_FALLBACK=true 감지 — SQLite(${sqlitePath})로 폴백합니다.`);
      dbInstance = new SqliteAdapter(sqlitePath);
      dbInstance.exec(SQLITE_SCHEMA_SQL);
      seedInitialData();
      migrateAndSeedTenBots(dbInstance);
      return dbInstance;
    }
    throw err;
  }
}

/**
 * [Antigravity-Comment]
 * 주간 봇 자동 로테이션 및 가상 고속 테스트 사이클(`virtual_fast_cycle_mode`) 기본 설정 목록입니다.
 */
const WEEKLY_ROTATION_DEFAULT_SETTINGS = [
  { key: 'weekly_auto_rotation_enabled', value: 'true' },
  { key: 'last_weekly_rotation_date', value: '' },
  { key: 'last_weekly_rotation_summary', value: '{}' },
  { key: 'virtual_fast_cycle_mode', value: 'false' },
];

/**
 * [Antigravity-Comment]
 * 미국 23시간 거래(데이·프리·정규·애프터마켓) 및 한·미 시장별 포지션 슬롯 분리 기본 설정 목록입니다.
 */
const US_23H_DEFAULT_SETTINGS = [
  { key: 'us_23h_trading_enabled', value: 'true' },
  { key: 'us_allow_ats_only_buy', value: 'false' },         // 10:00~11:00 KST (20:00~21:00 ET) 대체거래소 단독 구간 신규 매수 여부
  { key: 'us_extended_max_spread_pct', value: '0.45' },     // 데이/프리/애프터마켓 최대 허용 호가 스프레드(%)
  { key: 'us_extended_limit_buffer_pct', value: '0.35' },   // 지정가 호가 버퍼(%)
  { key: 'us_extended_size_multiplier', value: '0.65' },    // 데이/시간외 포지션 비중 축소 계수
  { key: 'us_limit_order_timeout_sec', value: '20' },       // 미체결 지정가 자동 취소 대기 시간(초)
  { key: 'max_total_positions_per_bot', value: '3' },       // 봇당 전체 최대 보유 종목 수
  { key: 'max_kr_positions_per_bot', value: '2' },          // 봇당 국내 최대 보유 종목 수
  { key: 'max_us_positions_per_bot', value: '2' },          // 봇당 미국 최대 보유 종목 수
];

/**
 * [Antigravity-Comment]
 * `system_settings` 테이블에 주간 로테이션 및 미국 23시간 거래 기본 설정 키가 없을 때만 삽입(`ON CONFLICT DO NOTHING`)합니다.
 * @param {Object} [database=dbInstance] - 대상 DB 어댑터
 * @param {string} [nowIso] - `updated_at`에 기록할 ISO 타임스탬프
 */
export function seedWeeklyRotationSettings(database = dbInstance, nowIso = new Date().toISOString()) {
  if (!database) return;
  const stmt = database.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (key) DO NOTHING
  `);
  for (const s of [...WEEKLY_ROTATION_DEFAULT_SETTINGS, ...US_23H_DEFAULT_SETTINGS]) {
    stmt.run(s.key, s.value, nowIso);
  }
}

/**
 * [Antigravity-Comment]
 * 시스템 최초 기동 시 필요한 전역 설정(`system_settings`)과 시장 국면 필터(`market_regime_filter` id=1) 기본 행을 시딩합니다.
 * - 자본금 설정(`total_capital=30,000,000`, `virtual_seed_money=1,000,000`, `virtual_total_budget=10,000,000`, `real_total_budget=10,000,000`)
 * - AI 브리핑 일일 사용량 카운터(KST 기준 날짜 `todayKst` 초기화)
 * - 일일 손실 한도/킬 스위치(`-3.5%`, `-3.0%`) 및 주문/연속에러/쿨다운 리스크 가드 기본 임계치
 * - `GATE_PASSCODE` 환경변수가 지정된 경우, 기존 DB 값이 초기 기본값(`'coin'`)인 상태일 때만 덮어써 사용자 변경 코드를 보존
 */
export function seedInitialData() {
  const nowIso = new Date().toISOString();
  const todayKst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  const configuredPasscode = process.env.GATE_PASSCODE || 'coin';
  const hashedConfiguredPasscode = hashGatePasscode(configuredPasscode);
  const initSettings = [
    { key: 'gate_passcode', value: hashedConfiguredPasscode },
    { key: 'total_capital', value: '30000000' },
    { key: 'virtual_seed_money', value: '1000000' },
    { key: 'virtual_total_budget', value: '10000000' },
    { key: 'real_total_budget', value: '10000000' },
    { key: 'purchase_priority', value: JSON.stringify(['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']) },
    { key: 'stats_start_date', value: '2026-10-01' },
    { key: 'market_regime', value: 'NORMAL' },
    { key: 'gemini_usage_date', value: todayKst },
    { key: 'gemini_manual_used', value: '0' },
    { key: 'gemini_auto_used', value: '0' },
    { key: 'ai_briefing_last_auto_slot', value: '' },
    { key: 'ai_briefing_last_trigger_type', value: 'AUTO' },
    { key: 'daily_loss_limit_pct', value: '-3.0' },
    { key: 'kill_switch_triggered_date', value: '' },
    { key: 'kill_switch_reason', value: '' },
    { key: 'guard_max_single_order_krw', value: '1000000' },
    { key: 'guard_max_daily_real_orders', value: '20' },
    { key: 'guard_daily_loss_limit_pct', value: '-3.0' },
    { key: 'guard_max_consecutive_errors', value: '3' },
    { key: 'guard_stoploss_cooldown_min', value: '60' },
    { key: 'guard_normal_exit_cooldown_min', value: '5' },
    { key: 'guard_stoploss_ban_same_day', value: 'false' },
    { key: 'guard_auto_reset_next_day', value: 'false' },
    { key: 'daily_kill_switch_active', value: 'false' },
    { key: 'daily_kill_switch_reason', value: '' },
    { key: 'daily_kill_switch_at', value: '' },
    { key: 'overseas_dividend_last_sync_date', value: '' },
    { key: 'overseas_dividend_last_sync_at', value: '' },
  ];

  const stmtSetting = dbInstance.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (key) DO NOTHING
  `);
  for (const s of initSettings) {
    stmtSetting.run(s.key, s.value, nowIso);
  }
  seedWeeklyRotationSettings(dbInstance, nowIso);

  // 기동 시 기존 평문 gate_passcode 행을 scrypt 해시로 자동 마이그레이션
  try {
    const passRow = dbInstance.prepare("SELECT value FROM system_settings WHERE key = 'gate_passcode'").get();
    const curVal = String(passRow?.value || '').trim();
    if (curVal && !isHashedPasscode(curVal)) {
      const targetPlain = (curVal === 'coin' && process.env.GATE_PASSCODE) ? process.env.GATE_PASSCODE : curVal;
      dbInstance.prepare(`
        UPDATE system_settings SET value = ?, updated_at = ? WHERE key = 'gate_passcode'
      `).run(hashGatePasscode(targetPlain), nowIso);
    }
  } catch (_) {}

  // Ensure default market_regime_filter row exists
  dbInstance.prepare(`
    INSERT INTO market_regime_filter (id, sentiment_score, market_regime, risk_alert, recommended_action, position_size_multiplier, blacklist_tickers_json, reason, updated_at)
    VALUES (1, 0.0, 'SIDEWAYS', 0, 'NORMAL', 1.0, '[]', '초기 정상 가동 상태', CURRENT_TIMESTAMP)
    ON CONFLICT (id) DO NOTHING
  `).run();
}

/**
 * [Antigravity-Comment]
 * 구버전 DB 스키마·데이터를 최신 규격으로 안전하게 마이그레이션하고, 11대 퀀트 봇 정의(`TEN_QUANT_BOTS`)를 시딩/갱신합니다.
 *
 * [수행 단계]
 * 1. `bot_positions`, `trades`, `order_intents` 신규 추적 컬럼 안전 추가 (이미 있으면 예외 무시)
 * 2. 실계좌 잔고 동기화로 포지션만 `CLOSED`되고 `trades`가 `HOLDING`으로 남은 고스트 레코드 및 NULL 정산 필드 일괄 보정
 * 3. `ai_trade_decisions`의 Soft Regime Routing 메타 컬럼 추가 및 NULL/빈값(`symbol`, `stock_name`, `model_tier`) 백필
 * 4. 기존 OPEN 포지션의 트레일링 최고가(`highest_price`)가 0/NULL인 경우 평균 매수가(`avg_buy_price`)로 초기화
 * 5. `TEN_QUANT_BOTS`(1~3번 봇은 실전 33.3%/33.3%/33.4% 기본 선택, 4~11번 봇은 가상 아레나 전용 대기) UPSERT
 *    - 기존 봇이 존재할 경우 사용자가 UI에서 수정한 `stop_loss_pct`(음수 정규화), `take_profit_pct`, `config_json`은 보존
 *
 * @param {Object} [database=dbInstance] - 대상 DB 어댑터
 */
export function migrateAndSeedTenBots(database = dbInstance) {
  // 트레일링 스탑, 최고가, 매수/매도 사유 추적 컬럼 안전 마이그레이션
  const positionAlterColumns = [
    `ALTER TABLE bot_positions ADD COLUMN highest_price REAL DEFAULT 0`,
    `ALTER TABLE bot_positions ADD COLUMN trailing_active INTEGER DEFAULT 0`,
    `ALTER TABLE bot_positions ADD COLUMN buy_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN buy_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN sell_reason TEXT`,
    `ALTER TABLE order_intents ADD COLUMN reason TEXT`,
    `ALTER TABLE overseas_dividends ADD COLUMN gross_amount_krw INTEGER DEFAULT 0`,
    `ALTER TABLE overseas_dividends ADD COLUMN tax_amount_krw INTEGER DEFAULT 0`
  ];
  for (const sql of positionAlterColumns) {
    try { database.exec(sql); } catch (_) {}
  }

  // 기존 overseas_dividends 세전/세금 원화 환산액 백필 (gross_amount_krw / tax_amount_krw)
  try {
    database.exec(`
      UPDATE overseas_dividends
      SET gross_amount_krw = CAST(ROUND(gross_amount * CASE
            WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1
            WHEN fx_rate > 0 THEN fx_rate
            WHEN net_amount > 0 AND net_amount_krw > 0 THEN (CAST(net_amount_krw AS REAL) / net_amount)
            ELSE 1340
          END) AS INTEGER)
      WHERE COALESCE(gross_amount_krw, 0) = 0 AND COALESCE(gross_amount, 0) > 0
    `);
    database.exec(`
      UPDATE overseas_dividends
      SET tax_amount_krw = CAST(ROUND(tax_amount * CASE
            WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1
            WHEN fx_rate > 0 THEN fx_rate
            WHEN net_amount > 0 AND net_amount_krw > 0 THEN (CAST(net_amount_krw AS REAL) / net_amount)
            ELSE 1340
          END) AS INTEGER)
      WHERE COALESCE(tax_amount_krw, 0) = 0 AND COALESCE(tax_amount, 0) > 0
    `);
  } catch (_) {}

  // 결손 청산 레코드는 0원 날조 백필하지 않고 ledger_audit_logs에 감사 기록
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS ledger_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trade_id INTEGER,
        stock_code TEXT,
        audit_type TEXT,
        detail TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const ghostHolding = database.prepare(`
      SELECT id, stock_code FROM trades
      WHERE status = 'HOLDING'
        AND EXISTS (SELECT 1 FROM bot_positions bp WHERE bp.trade_id = trades.id AND bp.status = 'CLOSED')
        AND NOT EXISTS (SELECT 1 FROM bot_positions bp2 WHERE bp2.trade_id = trades.id AND bp2.status = 'OPEN')
    `).all();
    const missingClosed = database.prepare(`
      SELECT id, stock_code FROM trades
      WHERE status = 'CLOSED'
        AND (sell_price IS NULL OR sell_price = 0 OR sell_qty IS NULL OR sell_qty = 0 OR sell_amount IS NULL OR profit_krw IS NULL OR profit_pct IS NULL)
    `).all();
    const insAudit = database.prepare(`
      INSERT INTO ledger_audit_logs (trade_id, stock_code, audit_type, detail)
      SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM ledger_audit_logs WHERE trade_id = ? AND audit_type = ?)
    `);
    for (const r of ghostHolding) {
      insAudit.run(r.id, r.stock_code, 'GHOST_HOLDING_CLOSED_POS', '포지션 CLOSED이나 원장 HOLDING 상태 — 0원 날조 차단', r.id, 'GHOST_HOLDING_CLOSED_POS');
    }
    for (const r of missingClosed) {
      insAudit.run(r.id, r.stock_code, 'MISSING_SELL_PNL', '결손 청산 감지 — 0원 날조 백필 차단 및 감사 기록', r.id, 'MISSING_SELL_PNL');
    }
  } catch (_) {}

  // Soft Regime Routing: ai_trade_decisions 레짐/전략군 메타 컬럼 안전 마이그레이션
  const aiAlterColumns = [
    `ALTER TABLE ai_trade_decisions ADD COLUMN model_tier TEXT DEFAULT 'FLASH_30M'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN market_regime TEXT DEFAULT 'NEUTRAL_BOX'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN allowed_families_json TEXT DEFAULT '["BREAKOUT","TREND","REVERSION"]'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN regime_multiplier REAL DEFAULT 1.0`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN hot_sectors_json TEXT DEFAULT '[]'`,
    `ALTER TABLE ai_trade_decisions ADD COLUMN avoid_tickers_json TEXT DEFAULT '[]'`
  ];
  for (const sql of aiAlterColumns) {
    try { database.exec(sql); } catch (_) {}
  }

  // 기존 ai_trade_decisions 레코드 model_tier 및 symbol/stock_name NULL 방어 백필
  try {
    database.exec(`
      UPDATE ai_trade_decisions
      SET symbol = 'MARKET'
      WHERE symbol IS NULL OR TRIM(symbol) = ''
    `);
    database.exec(`
      UPDATE ai_trade_decisions
      SET stock_name = '한·미 시장종합'
      WHERE stock_name IS NULL OR TRIM(stock_name) = ''
    `);
    database.exec(`
      UPDATE ai_trade_decisions
      SET model_tier = CASE WHEN UPPER(COALESCE(model_type, 'FLASH')) = 'PRO' THEN 'GEMINI_PRO_60M' ELSE 'GEMINI_FLASH_30M' END
      WHERE model_tier IS NULL OR model_tier = ''
    `);
  } catch (_) {}

  // 기존 OPEN 포지션의 highest_price를 avg_buy_price로 초기화
  try {
    database.exec(`UPDATE bot_positions SET highest_price = avg_buy_price WHERE highest_price IS NULL OR highest_price <= 0`);
  } catch (_) {}

  // 정밀 검증을 위해 초단기 무작위 사이클 모드는 기본 비활성화('false')
  try {
    database.prepare(`
      INSERT INTO system_settings (key, value) VALUES ('virtual_fast_cycle_mode', 'false')
      ON CONFLICT(key) DO UPDATE SET value = 'false'
      WHERE system_settings.key = 'virtual_fast_cycle_mode' AND system_settings.value = '0'
    `).run();
  } catch (_) {}

  // [Antigravity-Comment] 11대 기본 퀀트 봇 마스터 카탈로그 (초기 배분 비율 합계: #1 33.3% + #2 33.3% + #3 33.4% = 100%, 실전 자본 1,000만 원 기준)
  const TEN_QUANT_BOTS = [
    {
      bot_id: 'bot_01_volatility_breakout',
      name: '래리 윌리엄스 변동성 돌파',
      nickname: 'VOL-BREAK #1',
      strategy_type: 'VOLATILITY_BREAKOUT',
      description: '전일 변동폭(K=0.5) 돌파 및 거래량 200% 급증 시 추격 매수, 당일 종가 청산',
      stop_loss_pct: -2.0, take_profit_pct: 4.0,
      is_real_selected: 1, is_real_running: 1, real_allocation_ratio: 33.3, real_allocated_capital: 3330000, real_available_krw: 3330000,
      config_json: JSON.stringify({ k_factor: 0.5, vol_surge_ratio: 2.0 })
    },
    {
      bot_id: 'bot_02_inst_dual_momentum',
      name: '외인·기관 양매수 듀얼 모멘텀',
      nickname: 'INST-DUAL #2',
      strategy_type: 'DUAL_MOMENTUM',
      description: '20일 수익률 상위 + 외인/기관 동반 순매수 + 20일선 정배열 추세 매매',
      stop_loss_pct: -3.0, take_profit_pct: 7.0,
      is_real_selected: 1, is_real_running: 1, real_allocation_ratio: 33.3, real_allocated_capital: 3330000, real_available_krw: 3330000,
      config_json: JSON.stringify({ lookback_days: 20, min_inst_streak: 3 })
    },
    {
      bot_id: 'bot_03_bb_rsi_reversion',
      name: '볼린저 밴드 + RSI 평균회귀',
      nickname: 'BB-RSI #3',
      strategy_type: 'MEAN_REVERSION',
      description: '볼린저 하단(-2σ) 이탈 후 양봉 복귀 및 RSI(14) 30 이하 과매도 탈출 매수',
      stop_loss_pct: -2.5, take_profit_pct: 3.5,
      is_real_selected: 1, is_real_running: 1, real_allocation_ratio: 33.4, real_allocated_capital: 3340000, real_available_krw: 3340000,
      config_json: JSON.stringify({ bb_period: 20, bb_std: 2.0, rsi_low: 30 })
    },
    {
      bot_id: 'bot_04_macd_volume_surge',
      name: 'MACD 골든크로스 거래량 폭발',
      nickname: 'MACD-SURGE #4',
      strategy_type: 'MACD_VOLUME',
      description: 'MACD(12,26,9) 시그널 상향 돌파 및 평균 거래량 300% 폭발 시 진입',
      stop_loss_pct: -2.5, take_profit_pct: 5.5,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ fast: 12, slow: 26, signal: 9, vol_mult: 3.0 })
    },
    {
      bot_id: 'bot_05_supertrend_atr',
      name: '슈퍼트렌드 ATR 추세추종',
      nickname: 'SUPER-ATR #5',
      strategy_type: 'SUPERTREND',
      description: 'ATR(10)*3 변동성 채널 상향 돌파 및 ADX 강세 추세 확인 시 진입',
      stop_loss_pct: -3.0, take_profit_pct: 8.0,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ atr_period: 10, multiplier: 3.0, min_adx: 25 })
    },
    {
      bot_id: 'bot_06_envelope_sniper',
      name: '엔벨로프 낙폭과대 스나이퍼',
      nickname: 'ENV-SNIPER #6',
      strategy_type: 'ENVELOPE_REVERSAL',
      description: '20일 이평선 대비 -7% 엔벨로프 하단선 터치 후 즉각 기술적 반등 노림',
      stop_loss_pct: -2.0, take_profit_pct: 3.0,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ ma_period: 20, envelope_pct: -7.0, rsi_max: 40 })
    },
    {
      bot_id: 'bot_07_ichimoku_cloud',
      name: '일목균형표 구름대 돌파',
      nickname: 'ICHIMOKU #7',
      strategy_type: 'ICHIMOKU_BREAKOUT',
      description: '전환선/기준선 호전 및 선행스팬 양운(Cloud) 상향 돌파 시 중기 추세 진입',
      stop_loss_pct: -2.8, take_profit_pct: 6.5,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ tenkan: 9, kijun: 26, senkou: 52 })
    },
    {
      bot_id: 'bot_08_stoch_vwap_scalp',
      name: '스토캐스틱 RSI + VWAP 초단타',
      nickname: 'VWAP-SCALP #8',
      strategy_type: 'VWAP_STOCH_SCALP',
      description: '당일 VWAP 상단 지지 + Stoch RSI 과매도 골든크로스 결합 고속 스캘핑',
      stop_loss_pct: -1.2, take_profit_pct: 2.5,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ stoch_k: 14, stoch_d: 3, vwap_margin: 0.002 })
    },
    {
      bot_id: 'bot_09_keltner_squeeze',
      name: '켈트너 채널 스퀴즈 폭발',
      nickname: 'KELTNER #9',
      strategy_type: 'KELTNER_SQUEEZE',
      description: '볼린저밴드가 켈트너 채널 내 수축 후 에너지 응축 상단 돌파 시 매수',
      stop_loss_pct: -2.5, take_profit_pct: 6.0,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ ema_period: 20, atr_mult: 1.5, min_vol_ratio: 1.15 })
    },
    {
      bot_id: 'bot_10_ma_pullback_swing',
      name: '20/60일 정배열 눌림목 스윙',
      nickname: 'PULLBACK #10',
      strategy_type: 'MA_PULLBACK',
      description: '20일/60일선 정배열 상승 추세 중 20일선 지지선 눌림목 반등 매수',
      stop_loss_pct: -2.2, take_profit_pct: 5.0,
      is_real_selected: 0, is_real_running: 0, real_allocation_ratio: 0, real_allocated_capital: 0, real_available_krw: 0,
      config_json: JSON.stringify({ fast_ma: 20, slow_ma: 60, pullback_tolerance: 0.8 })
    },
    {
      bot_id: 'bot_11_jack_kellogg_vwap',
      name: '잭 켈로그 VWAP 핵심레벨 돌파',
      nickname: 'KELLOGG-VWAP #11',
      strategy_type: 'JACK_KELLOGG_VWAP',
      description: '거래량 200% 폭발 대장주 중 VWAP·시가·전일종가 지지 및 전고점 돌파 매수, VWAP·시가 이탈 시 칼손절',
      stop_loss_pct: -2.0,
      take_profit_pct: 6.0,
      is_real_selected: 0,
      is_real_running: 0,
      real_allocation_ratio: 0,
      real_allocated_capital: 0,
      real_available_krw: 0,
      config_json: JSON.stringify({
        min_vol_ratio: 2.0,
        max_dist_from_high_pct: 3.5,
        vwap_stop_buffer: 0.995,
        max_rsi: 78
      })
    }
  ];

  // 재기동 시 사용자가 UI에서 튜닝한 stop_loss_pct, take_profit_pct, min_volume_krw, config_json은 보존하고 NULL은 기본값(50억) 채움
  const upsertBot = database.prepare(`
    INSERT INTO bots (
      bot_id, name, nickname, strategy_type, description,
      is_virtual_running, virtual_initial_capital, virtual_krw,
      is_real_selected, is_real_running, real_allocation_ratio, real_allocated_capital, real_available_krw,
      min_volume_krw, stop_loss_pct, take_profit_pct, config_json, trade_mode, is_running
    ) VALUES (?, ?, ?, ?, ?, 1, 1000000, 1000000, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'VIRTUAL', 1)
    ON CONFLICT(bot_id) DO UPDATE SET
      name = EXCLUDED.name,
      nickname = EXCLUDED.nickname,
      strategy_type = EXCLUDED.strategy_type,
      description = EXCLUDED.description,
      is_virtual_running = 1,
      min_volume_krw = COALESCE(bots.min_volume_krw, EXCLUDED.min_volume_krw),
      stop_loss_pct = CASE
        WHEN bots.stop_loss_pct IS NULL OR bots.stop_loss_pct = 0 THEN EXCLUDED.stop_loss_pct
        ELSE -ABS(bots.stop_loss_pct)
      END,
      take_profit_pct = COALESCE(bots.take_profit_pct, EXCLUDED.take_profit_pct),
      config_json = CASE
        WHEN bots.config_json IS NULL OR TRIM(bots.config_json) = '' OR TRIM(bots.config_json) = '{}' THEN EXCLUDED.config_json
        ELSE bots.config_json
      END
  `);

  for (const b of TEN_QUANT_BOTS) {
    upsertBot.run(
      b.bot_id, b.name, b.nickname, b.strategy_type, b.description,
      b.is_real_selected, b.is_real_running, b.real_allocation_ratio, b.real_allocated_capital, b.real_available_krw,
      b.min_volume_krw ?? 5000000000, b.stop_loss_pct, b.take_profit_pct, b.config_json
    );
  }
  try {
    database.exec('UPDATE bots SET min_volume_krw = 5000000000 WHERE min_volume_krw IS NULL');
  } catch (_) {}
  seedWeeklyRotationSettings(database);
}

/**
 * [Antigravity-Comment]
 * 활성화된 싱글톤 DB 연결(및 PostgreSQL 워커 스레드)을 종료하고 인스턴스 참조를 초기화합니다.
 */
export function closeDatabase() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * [Antigravity-Comment]
 * 3.2 안전한 동기 트랜잭션 헬퍼 함수
 * 중첩 호출 시 자동으로 SQLite SAVEPOINT를 적용하여 DB 락/크래시 방지
 *
 * - 어댑터가 자체 `.transaction()` 메서드를 지원하면 이를 우선 사용하여 중첩 SAVEPOINT 규칙을 위임합니다.
 * - 미지원 어댑터(테스트 목 객체 등)인 경우 `BEGIN` ~ `COMMIT`/`ROLLBACK`을 직접 실행하며,
 *   예외 발생 시 롤백 후 원본 에러를 다시 던집니다.
 *
 * @template T
 * @param {(db: any) => T} fn - 트랜잭션 안에서 실행할 동기 콜백
 * @returns {T} 콜백 반환값
 */
export function runTransaction(fn) {
  const db = getDb();
  if (!db) throw new Error('DB 인스턴스가 초기화되지 않았습니다.');
  if (typeof db.transaction === 'function') {
    return db.transaction(fn)();
  }
  db.exec('BEGIN');
  try {
    const res = fn(db);
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

/**
 * [Antigravity-Comment]
 * 3.2 수치 연산 방어 헬퍼 함수 (NULL, NaN, Infinity 방어)
 * DB 집계/잔고 계산 중 `null`, `undefined`, 빈 문자열이 아닌 비유한수(`NaN`, `Infinity`)가 유입될 때
 * 자본금/수익률 계산이 오염되는 것을 막고 안전한 기본값(`fallback`)을 반환합니다.
 *
 * @param {unknown} val - 숫자로 변환할 입력 값
 * @param {number} [fallback=0] - 변환 결과가 유한한 숫자가 아닐 때 반환할 대체값
 * @returns {number} 유한한 숫자 값
 */
export function safeNum(val, fallback = 0) {
  if (val === null || val === undefined) return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}
