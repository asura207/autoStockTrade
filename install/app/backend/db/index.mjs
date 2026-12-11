/**
 * 백엔드 DB 추상화 계층(DAL) Facade 진입점
 * - 기존 import 경로 호환성을 유지하면서 방언 변환/어댑터/스키마/시드를 하위 모듈로 위임합니다.
 */
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../config/env.mjs";
import { translateSql, splitSqlStatements } from "./sql_dialect.mjs";
import { PostgresSyncAdapter, SqliteAdapter } from "./adapters.mjs";
import { SQLITE_SCHEMA_SQL, initSqliteSchema } from "./schema_sqlite.mjs";
import { PG_SCHEMA_SQL } from "./schema_pg.mjs";
import {
  seedWeeklyRotationSettings as _seedWeeklyRotationSettings,
  seedInitialData as _seedInitialData,
  migrateAndSeedTenBots as _migrateAndSeedTenBots,
} from "./seed_and_migrate.mjs";

export {
  translateSql,
  splitSqlStatements,
  SqliteAdapter,
  SQLITE_SCHEMA_SQL,
  initSqliteSchema,
  PG_SCHEMA_SQL,
};

let dbInstance = null;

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
    _seedInitialData(dbInstance);
    _migrateAndSeedTenBots(dbInstance);
    console.log('[DB] SQLite 스키마 및 11대 퀀트 봇 초기 데이터 설정 완료');
    return dbInstance;
  }

  console.log(`[DB] PostgreSQL 데이터베이스 연결 중: ${dbConfig.user}@${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`);
  try {
    dbInstance = new PostgresSyncAdapter(dbConfig);
    dbInstance.exec(PG_SCHEMA_SQL);
    _seedInitialData(dbInstance);
    _migrateAndSeedTenBots(dbInstance);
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
      _seedInitialData(dbInstance);
      _migrateAndSeedTenBots(dbInstance);
      return dbInstance;
    }
    throw err;
  }
}

export function seedWeeklyRotationSettings(database = dbInstance, nowIso = new Date().toISOString()) {
  return _seedWeeklyRotationSettings(database, nowIso);
}

export function seedInitialData(database = dbInstance) {
  return _seedInitialData(database);
}

export function migrateAndSeedTenBots(database = dbInstance) {
  return _migrateAndSeedTenBots(database);
}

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
