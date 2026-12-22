#!/usr/bin/env node
/**
 * [Antigravity-Comment]
 * @file pg_sync.mjs
 * @description
 * PostgreSQL(운영 원장 DB)과 로컬 SQLite(`data/auto_stock_trade.db`) 간 주기적 스냅샷 백업 및
 * 스키마/연결 상태 점검을 수행하는 데이터 동기화 및 페일오버 백업 모듈입니다.
 *
 * [아키텍처 내 위치]
 * - 독립 워커 프로세스(`runStandaloneSyncWorker`)로 실행되어 60초마다 PostgreSQL 헬스체크를 수행하고,
 *   5분마다 핵심 원장 테이블을 로컬 SQLite(WAL 모드)로 단방향 미러링하여 PostgreSQL 장애 시 즉시 폴백할 수 있게 합니다.
 * - `syncPgToSqliteBackup()` 함수는 외부 스크립트나 테스트에서 직접 import하여 호출할 수도 있습니다.
 *
 * [주요 의존 모듈]
 * - `./index.mjs`: `loadDbConfig`(DB 모드/접속정보 로드), `PG_SCHEMA_SQL`(PG DDL), `initSqliteSchema`(SQLite 스키마 보정)
 * - `pg` (동적 import): SQLITE_ONLY 모드일 때 패키지 로드/연결 자체를 회피하기 위해 필요 시점에만 로드
 * - `node:sqlite`: Node.js 내장 동기식 SQLite 드라이버 (`DatabaseSync`)
 *
 * pg_sync.mjs - SQLite ⨉ PostgreSQL 실시간/주기적 데이터 동기화 & 페일오버 백업 워커
 * - USE_POSTGRES=false 또는 DB_MODE=SQLITE_ONLY: PostgreSQL 연결 시도 0건, 완전 격리
 * - USE_POSTGRES=true / POSTGRESQL 모드:
 *   1) PostgreSQL 16 스키마(CREATE TABLE IF NOT EXISTS) 점검
 *   2) 로컬 SQLite(data/auto_stock_trade.db) 최신 스키마 보정 + 5분 주기 증분 스냅샷 백업(syncPgToSqliteBackup)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadDbConfig, PG_SCHEMA_SQL, initSqliteSchema } from './index.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
/** [Antigravity-Comment] 프로젝트 루트 절대 경로 (`backend/db` 기준 2단계 상위 디렉터리) */
const PROJECT_ROOT = path.resolve(__dirname, '../..');

/**
 * [Antigravity-Comment]
 * PostgreSQL -> SQLite 페일오버 백업 대상 테이블 명세
 * - `table`: 동기화할 대상 테이블명
 * - `conflictKey`: SQLite `ON CONFLICT(...) DO UPDATE` 기준이 되는 PK 또는 UNIQUE 키
 * - `selectSql`: PostgreSQL에서 읽어올 쿼리 (이력/로그성 대용량 테이블은 최신 100~500건만 유지해 백업 부하 제한)
 * - `mirrorDeletes`: `true`이면 PG에서 삭제된 레코드를 로컬 SQLite에서도 `NOT IN`으로 제거해 완전 미러링
 */
const BACKUP_TABLES_SPEC = [
  {
    table: 'system_settings',
    conflictKey: 'key',
    selectSql: 'SELECT * FROM system_settings',
    mirrorDeletes: true,
  },
  {
    table: 'bots',
    conflictKey: 'bot_id',
    selectSql: 'SELECT * FROM bots',
    mirrorDeletes: true,
  },
  {
    table: 'bot_positions',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM bot_positions ORDER BY id ASC',
    mirrorDeletes: true,
  },
  {
    table: 'trades',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM trades ORDER BY id ASC',
    mirrorDeletes: true,
  },
  {
    table: 'market_regime_filter',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM market_regime_filter WHERE id = 1',
    mirrorDeletes: true,
  },
  {
    table: 'monthly_asset_snapshots',
    conflictKey: 'year_month',
    selectSql: 'SELECT * FROM monthly_asset_snapshots ORDER BY year_month ASC',
    mirrorDeletes: true,
  },
  {
    table: 'ai_trade_decisions',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 500',
  },
  {
    table: 'symbol_cooldowns',
    conflictKey: 'stock_code',
    selectSql: 'SELECT * FROM symbol_cooldowns',
    mirrorDeletes: true,
  },
  {
    table: 'risk_guard_logs',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM risk_guard_logs ORDER BY id DESC LIMIT 200',
  },
  {
    table: 'order_intents',
    conflictKey: 'client_order_id',
    selectSql: 'SELECT * FROM order_intents ORDER BY id DESC LIMIT 500',
  },
  {
    table: 'ai_market_briefings',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM ai_market_briefings ORDER BY id DESC LIMIT 100',
  },
  {
    table: 'ai_news_briefings',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM ai_news_briefings ORDER BY id DESC LIMIT 100',
  },
  {
    table: 'stock_news',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM stock_news ORDER BY id DESC LIMIT 200',
  },
  {
    table: 'virtual_performance_logs',
    conflictKey: 'id',
    selectSql: 'SELECT * FROM virtual_performance_logs ORDER BY id DESC LIMIT 500',
  },
  {
    table: 'overseas_dividends',
    conflictKey: 'unique_key',
    selectSql: 'SELECT unique_key, pay_date, pay_month, ticker, stock_name, currency, shares, dividend_per_share, gross_amount, tax_amount, net_amount, fx_rate, gross_amount_krw, tax_amount_krw, net_amount_krw, raw_json, synced_at, created_at FROM overseas_dividends ORDER BY pay_date ASC, id ASC',
    mirrorDeletes: true,
  },
  {
    table: 'overseas_stock_purchases',
    conflictKey: 'unique_key',
    selectSql: 'SELECT unique_key, ticker, stock_name, buy_date, qty, buy_price_usd, buy_amount_usd, fx_rate, buy_price_krw, buy_amount_krw, source, memo, created_at, updated_at FROM overseas_stock_purchases ORDER BY buy_date ASC, id ASC',
    mirrorDeletes: true,
  },
  {
    table: 'daily_antigravity_reports',
    conflictKey: 'review_date',
    selectSql: 'SELECT * FROM daily_antigravity_reports',
  },
  {
    table: 'daily_review_questions',
    conflictKey: ['review_date', 'provider', 'report_time', 'turn_no'],
    selectSql: 'SELECT * FROM daily_review_questions',
  },
  {
    table: 'daily_codex_reports',
    conflictKey: 'review_date',
    selectSql: 'SELECT * FROM daily_codex_reports',
  },
  {
    table: 'intraday_minutes',
    conflictKey: ['market','symbol','minute_ms'],
    selectSql: 'SELECT * FROM intraday_minutes ORDER BY minute_ms DESC LIMIT 50000',
  },
  {
    table: 'vwap_exit_context',
    conflictKey: 'trade_id',
    selectSql: 'SELECT * FROM vwap_exit_context ORDER BY observed_ms DESC LIMIT 2000',
  },
  {
    table: 'daily_bot_reviews',
    conflictKey: 'review_date',
    selectSql: 'SELECT * FROM daily_bot_reviews',
  },
  {
    table: 'strategy_conditions',
    conflictKey: ['trade_day', 'algo_version', 'bot_id', 'trade_mode', 'market', 'condition_name'],
    selectSql: 'SELECT * FROM strategy_conditions',
  },
  {
    table: 'strategy_signals',
    conflictKey: ['trade_day', 'algo_version', 'bot_id', 'trade_mode', 'market', 'reason'],
    selectSql: 'SELECT * FROM strategy_signals',
  },
  {
    table: 'ohlcv_candles',
    conflictKey: ['symbol', 'timeframe', 'candle_date'],
    selectSql: 'SELECT * FROM ohlcv_candles ORDER BY candle_date DESC LIMIT 10000',
  },
  {
    table: 'investor_daily_flows',
    conflictKey: ['symbol', 'trade_date'],
    selectSql: 'SELECT * FROM investor_daily_flows ORDER BY trade_date DESC LIMIT 5000',
  },
];

/**
 * [Antigravity-Comment]
 * PostgreSQL 조회 결과 값을 SQLite 바인딩 호환 원시 타입으로 직렬화합니다.
 * - `undefined`/`null` -> `null`
 * - `Date` -> ISO-8601 문자열
 * - `boolean` -> 정수 `1` 또는 `0` (SQLite에 네이티브 BOOLEAN 없음)
 * - 일반 객체/배열(JSON/JSONB) -> `JSON.stringify` 문자열
 *
 * @param {unknown} val - PostgreSQL 컬럼 값
 * @returns {string|number|null} SQLite 바인딩 가능한 스칼라 값
 */
function serializeSqliteValue(val) {
  if (val === undefined || val === null) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'object') return JSON.stringify(val);
  return val;
}

/**
 * [Antigravity-Comment]
 * PostgreSQL 핵심 원장 테이블을 로컬 SQLite(WAL)로 무중단 페일오버 스냅샷 미러링합니다.
 *
 * [동작 흐름]
 * 1. `USE_POSTGRES=false/0` 또는 `sqlite` 모드일 때는 테스트용 주입(`pgQueryFn`/`pgClient`)이 없으면 PG 접속 없이 즉시 스킵
 * 2. 주입된 쿼리 함수가 없으면 `pg.Client`를 임시 생성해 연결(타임아웃 5초)
 * 3. SQLite DB 오픈 후 WAL 모드, `synchronous=NORMAL`, `busy_timeout=5000ms` 설정 및 최신 스키마 보정(`initSqliteSchema`)
 * 4. `BACKUP_TABLES_SPEC` 순회: PG에서 행을 읽고, SQLite 실제 컬럼과의 교집합(`validCols`)만으로 안전하게 UPSERT
 *    - `mirrorDeletes: true`인 원장 테이블은 PG에서 사라진 행을 SQLite에서도 삭제해 정합성 일치
 *    - 각 테이블 단위로 SQLite `BEGIN ... COMMIT/ROLLBACK` 트랜잭션을 묶어 부분 반영 방지
 * 5. `finally` 블록에서 SQLite 파일 핸들과 자체 생성한 `ownPgClient`를 반드시 정리
 *
 * @param {Object} [options] - 백업 실행 옵션
 * @param {Function|null} [options.pgQueryFn=null] - 단위 테스트용 커스텀 PG 쿼리 실행 함수
 * @param {Object|null} [options.pgClient=null] - 재사용할 기존 `pg.Client` 인스턴스
 * @param {string} [options.sqlitePath] - 백업 대상 SQLite 파일 경로 (기본값: `data/auto_stock_trade.db`)
 * @param {Object|null} [options.dbConfigOverride=null] - `loadDbConfig()` 대신 사용할 접속 설정
 * @returns {Promise<Object>} 동기화 결과 객체 (`{ skipped, reason, syncedCounts }` 또는 `{ ok, skipped, sqlitePath, syncedCounts, syncedAt }`)
 */
export async function syncPgToSqliteBackup({
  pgQueryFn = null,
  pgClient = null,
  sqlitePath = path.join(PROJECT_ROOT, 'data', 'auto_stock_trade.db'),
  dbConfigOverride = null,
} = {}) {
  const usePostgres = String(process.env.USE_POSTGRES || '').toLowerCase();
  const dbConfig = dbConfigOverride || loadDbConfig();

  // [Antigravity-Comment] SQLite 단독 격리 모드에서는 외부 PG 쿼리/클라이언트 주입이 없는 한 PG 연결을 전혀 시도하지 않음
  if (!pgQueryFn && !pgClient && (usePostgres === 'false' || usePostgres === '0' || dbConfig.type === 'sqlite')) {
    return { skipped: true, reason: 'SQLITE_ONLY', syncedCounts: {} };
  }

  let ownPgClient = null;
  let queryExec = pgQueryFn;
  if (!queryExec) {
    if (pgClient) {
      queryExec = async (sql) => {
        const res = await pgClient.query(sql);
        return res.rows || [];
      };
    } else {
      const { default: pg } = await import('pg');
      ownPgClient = new pg.Client({
        host: dbConfig.host,
        port: dbConfig.port,
        database: dbConfig.database,
        user: dbConfig.user,
        password: dbConfig.password,
        connectionTimeoutMillis: 5000,
      });
      await ownPgClient.connect();
      queryExec = async (sql) => {
        const res = await ownPgClient.query(sql);
        return res.rows || [];
      };
    }
  }

  const { DatabaseSync } = require('node:sqlite');
  if (sqlitePath !== ':memory:') {
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  }
  const sqliteDb = new DatabaseSync(sqlitePath);
  const syncedCounts = {};

  try {
    if (sqlitePath !== ':memory:') {
      sqliteDb.exec('PRAGMA journal_mode = WAL;');
      sqliteDb.exec('PRAGMA synchronous = NORMAL;');
    }
    // 다른 프로세스(메인 API 서버 등)가 SQLite에 잠시 락을 잡았을 때 최대 5초 대기하여 SQLITE_BUSY 완화
    sqliteDb.exec('PRAGMA busy_timeout = 5000;');
    initSqliteSchema(sqliteDb);
    const minuteCutoff = Date.now() - 30 * 86400000;
    sqliteDb.prepare("DELETE FROM intraday_minutes WHERE minute_ms<?").run(minuteCutoff);
    sqliteDb.prepare("DELETE FROM vwap_exit_context WHERE observed_ms<?").run(minuteCutoff);

    // 각 테이블별 PG 데이터 조회 후 SQLite 컬럼 교집합 기반 안전 UPSERT
    for (const spec of BACKUP_TABLES_SPEC) {
      let rows = [];
      try {
        rows = await queryExec(spec.selectSql, spec.table);
      } catch (qErr) {
        console.warn(`[PG Sync] ${spec.table} 조회 스킵: ${qErr.message}`);
        syncedCounts[spec.table] = 0;
        continue;
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        // PG 0건 응답 시 SQLite에 기존 데이터가 다수 존재하면 일시 장애 오삭제로 간주해 전체 삭제 차단
        if (spec.mirrorDeletes && Array.isArray(rows)) {
          try {
            const localCountRow = sqliteDb.prepare(`SELECT COUNT(*) AS c FROM ${spec.table}`).get();
            const localCount = Number(localCountRow?.c || 0);
            if (localCount <= 5) {
              sqliteDb.prepare(`DELETE FROM ${spec.table}`).run();
            } else {
              console.warn(`[PG Sync] ${spec.table} PG 0건 응답이나 SQLite 기존 ${localCount}건 존재 — 안전 가드로 전체 삭제 스킵`);
            }
          } catch (_) {}
        }
        syncedCounts[spec.table] = 0;
        continue;
      }

      // [Antigravity-Comment] PG-SQLite 간 스키마 버전이 일시적으로 달라도 INSERT 실패를 막기 위해 SQLite 실존 컬럼과 교집합만 선택
      const sqliteCols = new Set(
        sqliteDb.prepare(`PRAGMA table_info('${spec.table}')`).all().map((c) => c.name)
      );
      const conflictCols = Array.isArray(spec.conflictKey) ? spec.conflictKey : [spec.conflictKey];
      const conflictColSet = new Set(conflictCols);
      const validCols = Object.keys(rows[0]).filter((c) => sqliteCols.has(c));
      if (validCols.length === 0 || !conflictCols.every((c) => validCols.includes(c))) {
        syncedCounts[spec.table] = 0;
        continue;
      }

      const colList = validCols.join(', ');
      const placeholders = validCols.map(() => '?').join(', ');
      const updateCols = validCols.filter((c) => !conflictColSet.has(c));
      const conflictExpr = conflictCols.join(', ');
      const updateClause = updateCols.length > 0
        ? `ON CONFLICT (${conflictExpr}) DO UPDATE SET ${updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`
        : `ON CONFLICT (${conflictExpr}) DO NOTHING`;

      const upsertStmt = sqliteDb.prepare(
        `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ${updateClause}`
      );

      sqliteDb.exec('BEGIN');
      try {
        const activeKeys = [];
        for (const row of rows) {
          // [Antigravity-Comment] ai_trade_decisions의 NOT NULL 제약 위반 방지를 위해 공백/NULL 종목명 방어 정규화
          const normalizedRow = spec.table === 'ai_trade_decisions'
            ? {
                ...row,
                symbol: (row.symbol && String(row.symbol).trim()) || 'MARKET',
                stock_name: (row.stock_name && String(row.stock_name).trim()) || '한·미 시장종합',
              }
            : row;
          const params = validCols.map((c) => serializeSqliteValue(normalizedRow[c]));
          upsertStmt.run(...params);
          if (conflictCols.length === 1) {
            const keyVal = serializeSqliteValue(normalizedRow[conflictCols[0]]);
            if (keyVal !== null && keyVal !== undefined) {
              activeKeys.push(keyVal);
            }
          }
        }
        if (spec.mirrorDeletes && activeKeys.length > 0) {
          const keyPlaceholders = activeKeys.map(() => '?').join(', ');
          sqliteDb.prepare(`DELETE FROM ${spec.table} WHERE ${spec.conflictKey} NOT IN (${keyPlaceholders})`).run(...activeKeys);
        }
        sqliteDb.exec('COMMIT');
        syncedCounts[spec.table] = rows.length;
      } catch (txErr) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) {}
        console.warn(`[PG Sync] ${spec.table} SQLite 백업 트랜잭션 오류: ${txErr.message}`);
        syncedCounts[spec.table] = 0;
      }
    }

    return {
      ok: true,
      skipped: false,
      sqlitePath,
      syncedCounts,
      syncedAt: new Date().toISOString(),
    };
  } finally {
    try { sqliteDb.close(); } catch (_) {}
    if (ownPgClient) {
      try { await ownPgClient.end(); } catch (_) {}
    }
  }
}

/**
 * [Antigravity-Comment]
 * 해외주식 배당 동기화 완료 시 PostgreSQL 16 <-> SQLite WAL 양방향 일관성을 보장하는 동기화 헬퍼입니다.
 * - `USE_POSTGRES=false` 또는 `SQLITE_ONLY` 모드일 때는 PostgreSQL 연결 시도 없이 즉시 `{ skipped: true }`를 반환합니다.
 * - `USE_POSTGRES=true` 모드일 때는 PostgreSQL `overseas_dividends` 스키마 생성 및 `ON CONFLICT (unique_key) DO UPDATE`
 *   동기화를 수행한 뒤, 로컬 SQLite 페일오버 백업(`syncPgToSqliteBackup`)도 함께 갱신합니다.
 *
 * @param {Object} [options={}]
 * @param {Array<Object>} [options.rows=[]] - 정규화된 해외주식 배당 레코드 배열
 * @param {string} [options.lastSyncDate=''] - 최종 동기화 일자 (`YYYY-MM-DD`)
 * @param {string} [options.lastSyncAt=''] - 최종 동기화 일시 (`YYYY-MM-DD HH:mm:ss`)
 * @returns {Promise<Object>}
 */
export async function syncOverseasDividendsDualDb({
  rows = [],
  lastSyncDate = '',
  lastSyncAt = '',
} = {}) {
  const usePostgres = String(process.env.USE_POSTGRES || '').toLowerCase();
  const dbConfig = loadDbConfig();

  if (usePostgres === 'false' || usePostgres === '0' || dbConfig.type === 'sqlite') {
    return { skipped: true, reason: 'SQLITE_ONLY', upsertedCount: 0 };
  }

  let pgClient = null;
  try {
    const { default: pg } = await import('pg');
    pgClient = new pg.Client({
      host: dbConfig.host,
      port: dbConfig.port,
      database: dbConfig.database,
      user: dbConfig.user,
      password: dbConfig.password,
      connectionTimeoutMillis: 5000,
    });
    await pgClient.connect();
    await pgClient.query(PG_SCHEMA_SQL);

    let upsertedCount = 0;
    if (Array.isArray(rows) && rows.length > 0) {
      await pgClient.query('BEGIN');
      try {
        const upsertSql = `
          INSERT INTO overseas_dividends (
            unique_key, pay_date, pay_month, ticker, stock_name, currency,
            shares, dividend_per_share, gross_amount, tax_amount, net_amount,
            fx_rate, gross_amount_krw, tax_amount_krw, net_amount_krw, raw_json, synced_at, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12, $13, $14, $15, $16, $17, $18
          )
          ON CONFLICT (unique_key) DO UPDATE SET
            pay_date = EXCLUDED.pay_date,
            pay_month = EXCLUDED.pay_month,
            ticker = EXCLUDED.ticker,
            stock_name = EXCLUDED.stock_name,
            currency = EXCLUDED.currency,
            shares = EXCLUDED.shares,
            dividend_per_share = EXCLUDED.dividend_per_share,
            gross_amount = EXCLUDED.gross_amount,
            tax_amount = EXCLUDED.tax_amount,
            net_amount = EXCLUDED.net_amount,
            fx_rate = EXCLUDED.fx_rate,
            gross_amount_krw = EXCLUDED.gross_amount_krw,
            tax_amount_krw = EXCLUDED.tax_amount_krw,
            net_amount_krw = EXCLUDED.net_amount_krw,
            raw_json = EXCLUDED.raw_json,
            synced_at = EXCLUDED.synced_at
        `;
        const nowStr = lastSyncAt || new Date().toISOString();
        for (const r of rows) {
          await pgClient.query(upsertSql, [
            String(r.unique_key),
            String(r.pay_date),
            String(r.pay_month),
            String(r.ticker),
            String(r.stock_name),
            String(r.currency || 'USD'),
            Number(r.shares || 0),
            Number(r.dividend_per_share || 0),
            Number(r.gross_amount || 0),
            Number(r.tax_amount || 0),
            Number(r.net_amount || 0),
            Number(r.fx_rate || 0),
            Math.round(Number(r.gross_amount_krw || 0)),
            Math.round(Number(r.tax_amount_krw || 0)),
            Math.round(Number(r.net_amount_krw || 0)),
            typeof r.raw_json === 'string' ? r.raw_json : JSON.stringify(r.raw_json || {}),
            String(r.synced_at || nowStr),
            String(r.created_at || nowStr),
          ]);
          upsertedCount += 1;
        }

        if (lastSyncDate) {
          const settingSql = `
            INSERT INTO system_settings (key, value, updated_at)
            VALUES ($1, $2, $3)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
          `;
          const isoNow = new Date().toISOString();
          await pgClient.query(settingSql, ['overseas_dividend_last_sync_date', String(lastSyncDate), isoNow]);
          await pgClient.query(settingSql, ['overseas_dividend_last_sync_at', String(lastSyncAt || isoNow), isoNow]);
        }

        await pgClient.query('COMMIT');
      } catch (txErr) {
        try { await pgClient.query('ROLLBACK'); } catch (_) {}
        throw txErr;
      }
    }

    await syncPgToSqliteBackup({ pgClient });
    return { ok: true, skipped: false, upsertedCount };
  } catch (err) {
    console.warn(`[PG Sync] 해외주식 배당 듀얼 DB 동기화 경고: ${err.message}`);
    return { ok: false, skipped: false, error: err.message, upsertedCount: 0 };
  } finally {
    if (pgClient) {
      try { await pgClient.end(); } catch (_) {}
    }
  }
}

/**
 * [Antigravity-Comment]
 * 해외주식 매수 이력(`overseas_stock_purchases`) 변경 시 PostgreSQL 16 <-> SQLite WAL 양방향 일관성을 보장합니다.
 * - `USE_POSTGRES=false` 또는 `SQLITE_ONLY` 모드일 때는 PostgreSQL 연결 시도 없이 즉시 `{ skipped: true }`를 반환합니다.
 *
 * @param {Object} [options={}]
 * @param {Array<Object>} [options.rows=[]] - UPSERT할 매수 이력 레코드 배열
 * @param {Array<string>} [options.deletedUniqueKeys=[]] - 삭제할 unique_key 배열
 * @returns {Promise<Object>}
 */
export async function syncOverseasPurchasesDualDb({
  rows = [],
  deletedUniqueKeys = [],
} = {}) {
  const usePostgres = String(process.env.USE_POSTGRES || '').toLowerCase();
  const dbConfig = loadDbConfig();

  if (usePostgres === 'false' || usePostgres === '0' || dbConfig.type === 'sqlite') {
    return { skipped: true, reason: 'SQLITE_ONLY', upsertedCount: 0, deletedCount: 0 };
  }

  let pgClient = null;
  try {
    const { default: pg } = await import('pg');
    pgClient = new pg.Client({
      host: dbConfig.host,
      port: dbConfig.port,
      database: dbConfig.database,
      user: dbConfig.user,
      password: dbConfig.password,
      connectionTimeoutMillis: 5000,
    });
    await pgClient.connect();
    await pgClient.query(PG_SCHEMA_SQL);

    let upsertedCount = 0;
    let deletedCount = 0;
    await pgClient.query('BEGIN');
    try {
      if (Array.isArray(rows) && rows.length > 0) {
        const upsertSql = `
          INSERT INTO overseas_stock_purchases (
            unique_key, ticker, stock_name, buy_date, qty,
            buy_price_usd, buy_amount_usd, fx_rate, buy_price_krw, buy_amount_krw,
            source, memo, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10,
            $11, $12, $13, $14
          )
          ON CONFLICT (unique_key) DO UPDATE SET
            ticker = EXCLUDED.ticker,
            stock_name = EXCLUDED.stock_name,
            buy_date = EXCLUDED.buy_date,
            qty = EXCLUDED.qty,
            buy_price_usd = EXCLUDED.buy_price_usd,
            buy_amount_usd = EXCLUDED.buy_amount_usd,
            fx_rate = EXCLUDED.fx_rate,
            buy_price_krw = EXCLUDED.buy_price_krw,
            buy_amount_krw = EXCLUDED.buy_amount_krw,
            source = EXCLUDED.source,
            memo = EXCLUDED.memo,
            updated_at = EXCLUDED.updated_at
        `;
        const nowStr = new Date().toISOString();
        for (const r of rows) {
          await pgClient.query(upsertSql, [
            String(r.unique_key),
            String(r.ticker).trim().toUpperCase(),
            String(r.stock_name || ''),
            String(r.buy_date),
            Number(r.qty || 0),
            Number(r.buy_price_usd || 0),
            Number(r.buy_amount_usd || 0),
            Number(r.fx_rate || 0),
            Math.round(Number(r.buy_price_krw || 0)),
            Math.round(Number(r.buy_amount_krw || 0)),
            String(r.source || 'KIWOOM_API'),
            String(r.memo || ''),
            String(r.created_at || nowStr),
            String(r.updated_at || nowStr),
          ]);
          upsertedCount += 1;
        }
      }

      if (Array.isArray(deletedUniqueKeys) && deletedUniqueKeys.length > 0) {
        for (const uk of deletedUniqueKeys) {
          const delRes = await pgClient.query(
            'DELETE FROM overseas_stock_purchases WHERE unique_key = $1',
            [String(uk)]
          );
          deletedCount += Number(delRes.rowCount || 0);
        }
      }

      await pgClient.query('COMMIT');
    } catch (txErr) {
      try { await pgClient.query('ROLLBACK'); } catch (_) {}
      throw txErr;
    }

    await syncPgToSqliteBackup({ pgClient });
    return { ok: true, skipped: false, upsertedCount, deletedCount };
  } catch (err) {
    console.warn(`[PG Sync] 해외주식 매수이력 듀얼 DB 동기화 경고: ${err.message}`);
    return { ok: false, skipped: false, error: err.message, upsertedCount: 0, deletedCount: 0 };
  } finally {
    if (pgClient) {
      try { await pgClient.end(); } catch (_) {}
    }
  }
}

/**
 * [Antigravity-Comment]
 * `pg_sync.mjs`가 CLI 독립 데몬으로 직접 실행되었을 때의 메인 루프입니다.
 * - SQLite 전용 모드이면 즉시 프로세스를 정상 종료(exit 0)
 * - PostgreSQL 모드이면 스키마 점검(`PG_SCHEMA_SQL`) + 기동 직후 초기 백업 수행
 * - 이후 60초 간격으로 `SELECT 1` 헬스체크를 수행하며, 5회마다(5분 주기) SQLite 스냅샷 백업 반복
 * - `SIGINT`/`SIGTERM` 수신 시 타이머 및 PG 커넥션을 정리하고 종료
 * @returns {Promise<void>}
 */
async function runStandaloneSyncWorker() {
  const dbConfig = loadDbConfig();
  const usePostgres = String(process.env.USE_POSTGRES || '').toLowerCase();

  if (usePostgres === 'false' || usePostgres === '0' || dbConfig.type === 'sqlite') {
    console.log('========================================================');
    console.log('[PG Sync] USE_POSTGRES=false 또는 내장 SQLite 모드 감지');
    console.log('• PostgreSQL 연결 시도 및 에러를 완전히 차단하고 안전하게 비활성화합니다.');
    console.log('• 모든 거래 내역과 봇 상태는 data/auto_stock_trade.db (WAL 모드)에 독립 저장됩니다.');
    console.log('========================================================');
    process.exit(0);
  }

  console.log('========================================================');
  console.log(`[PG Sync] PostgreSQL 실시간 동기화 & SQLite 페일오버 백업 활성화: ${dbConfig.user}@${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`);
  console.log('========================================================');

  let pgClient = null;
  try {
    const { default: pg } = await import('pg');
    pgClient = new pg.Client({
      host: dbConfig.host,
      port: dbConfig.port,
      database: dbConfig.database,
      user: dbConfig.user,
      password: dbConfig.password,
      connectionTimeoutMillis: 5000,
    });

    await pgClient.connect();
    await pgClient.query(PG_SCHEMA_SQL);
    const res = await pgClient.query('SELECT current_database(), current_user, version()');
    console.log(`[PG Sync] PostgreSQL 정상 연결 및 스키마 동기화 확인: DB=${res.rows[0].current_database}, USER=${res.rows[0].current_user}`);

    // 기동 직후 1회 PG -> SQLite 페일오버 백업 즉시 수행
    const initialBackup = await syncPgToSqliteBackup({ pgClient });
    console.log('[PG Sync] 초기 PG -> SQLite 페일오버 백업 완료:', JSON.stringify(initialBackup.syncedCounts));
  } catch (err) {
    console.error(`[PG Sync] PostgreSQL 연결 경고: ${err.message}`);
  }

  // 60초마다 PG 헬스체크 + 5분마다 SQLite 페일오버 스냅샷 미러링
  let tickCount = 0;
  const interval = setInterval(async () => {
    if (!pgClient) return;
    tickCount += 1;
    try {
      await pgClient.query('SELECT 1');
      if (tickCount % 5 === 0) {
        const res = await syncPgToSqliteBackup({ pgClient });
        console.log('[PG Sync] 5분 주기 PG -> SQLite 페일오버 백업 완료:', JSON.stringify(res.syncedCounts));
      }
    } catch (e) {
      console.warn(`[PG Sync] 주기적 헬스체크/백업 실패: ${e.message}`);
    }
  }, 60000);

  const shutdown = () => {
    clearInterval(interval);
    if (pgClient) pgClient.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// [Antigravity-Comment] 모듈로 import될 때는 워커 루프를 실행하지 않고, CLI로 직접 실행된 경우에만 시작
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runStandaloneSyncWorker();
}
