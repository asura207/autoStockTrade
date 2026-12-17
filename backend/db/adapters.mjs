/**
 * SQLite / PostgreSQL 동기 호환 DB 어댑터 (SqliteAdapter, PostgresSyncAdapter)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { translateSql, splitSqlStatements, shouldAppendReturningId } from "./sql_dialect.mjs";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class PostgresSyncAdapter {
  /**
   * @param {Object} dbConfig - `loadDbConfig()`가 반환한 PostgreSQL 접속 설정
   * @throws {Error} 워커 기동 직후 연결 테스트 쿼리(`SELECT current_database(), current_user`) 실패 시
   */
  constructor(dbConfig) {
    this.dbConfig = dbConfig;
    this._txDepth = 0;
    // 공유 메모리에 마지막으로 완료된 요청 번호를 기록한다.
    this.requestId = 0;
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
    const requestId = this.requestId = (this.requestId + 1) | 0;
    this.port1.postMessage({ ...payload, requestId });
    // 이전 store를 본 직후 다음 요청을 보냈다면 이전 notify가 지금 도착할 수 있다.
    // 깨어난 사실만으로 완료를 판단하지 않고 해당 번호가 기록될 때까지 기다린다.
    for (;;) {
      const completed = Atomics.load(this.int32, 0);
      if (completed === requestId) break;
      Atomics.wait(this.int32, 0, completed);
    }
    // 쓰기를 재실행하지 않는다. 이전 요청의 응답은 현재 요청에 반환하지 않는다.
    let packet;
    while ((packet = receiveMessageOnPort(this.port1))) {
      if (packet.message?.requestId === requestId) return packet.message;
    }
    throw new Error('[DB] 현재 요청과 일치하는 워커 응답이 없습니다.');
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
