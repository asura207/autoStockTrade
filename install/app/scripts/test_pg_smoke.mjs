/**
 * scripts/test_pg_smoke.mjs
 * PostgreSQL 16 실 DB 대상 격리 스모크 테스트 (모든 쓰기는 BEGIN ... ROLLBACK 내에서만 수행)
 * - USE_POSTGRES=false 또는 PG 미설정 시 안전하게 스킵(exit 0)
 */
import assert from 'node:assert/strict';
import pg from 'pg';
import { loadDbConfig, translateSql, splitSqlStatements } from '../backend/db/index.mjs';

const cfg = loadDbConfig();
if (cfg.type !== 'postgres') {
  console.log('[test:pg] SQLite 모드 감지 — PostgreSQL 스모크 테스트를 안전하게 스킵합니다.');
  process.exit(0);
}

const pool = new pg.Pool({
  host: cfg.host,
  port: cfg.port,
  database: cfg.database,
  user: cfg.user,
  password: cfg.password,
  connectionTimeoutMillis: 5000,
});

const client = await pool.connect();
try {
  const ver = (await client.query('SELECT version()')).rows[0].version;
  console.log(`[test:pg] Connected: ${ver}`);

  await client.query('BEGIN');

  // 1) splitSqlStatements 검증
  const stmts = splitSqlStatements("SELECT 'a;b' AS s; -- comment;ignored\nSELECT 'c;d' AS s2;");
  assert.equal(stmts.length, 2);
  assert.equal((await client.query(stmts[0])).rows[0].s, 'a;b');
  assert.equal((await client.query(stmts[1])).rows[0].s2, 'c;d');

  // 2) translateSql 스칼라 MAX/MIN(2~3인자) -> GREATEST/LEAST + IFNULL -> COALESCE + NUMERIC/INTEGER 타입 호환
  const maxSql = translateSql('UPDATE bots SET real_available_krw = MAX(0, real_available_krw - ?) WHERE bot_id = ?');
  assert.ok(maxSql.includes('GREATEST(0, real_available_krw - $1)'));
  const maxRes = await client.query(maxSql, [1353.5, 'bot_06_envelope_sniper']);
  assert.equal(maxRes.rowCount, 1);

  const multiArgSql = translateSql('SELECT MAX(10, 25, 5) AS g, MIN(10, 25, 5) AS l, IFNULL(NULL, 42) AS c');
  assert.ok(multiArgSql.includes('GREATEST(10, 25, 5)'));
  assert.ok(multiArgSql.includes('LEAST(10, 25, 5)'));
  assert.ok(multiArgSql.includes('COALESCE(NULL, 42)'));
  const multiArgRes = await client.query(multiArgSql);
  assert.equal(Number(multiArgRes.rows[0].g), 25);
  assert.equal(Number(multiArgRes.rows[0].l), 5);
  assert.equal(Number(multiArgRes.rows[0].c), 42);

  // 3) BudgetService CAST(? AS NUMERIC) 쿼리 실행 검증
  const budgetSql = translateSql(`
    UPDATE bots
    SET allocation_ratio = ?,
        allocated_capital = CASE WHEN is_real_selected = 1 THEN CAST(? AS NUMERIC) ELSE CAST(? AS NUMERIC) END,
        real_allocation_ratio = ?,
        real_allocated_capital = ?,
        real_available_krw = ?,
        updated_at = ?
    WHERE bot_id = ?
  `);
  const bRes = await client.query(budgetSql, [0.333, 5000, 3330000, 33.3, 5000, 5000, '2026-11-22T00:00:00.000Z', 'bot_06_envelope_sniper']);
  assert.equal(bRes.rowCount, 1);

  // 4) SAVEPOINT 중첩 롤백 검증
  await client.query('SAVEPOINT sp_test_nested');
  await client.query(
    translateSql("INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"),
    ['__pg_smoke_temp_key__', '123', '2026-11-22T00:00:00.000Z']
  );
  await client.query('ROLLBACK TO SAVEPOINT sp_test_nested');
  const chk = await client.query("SELECT value FROM system_settings WHERE key = '__pg_smoke_temp_key__'");
  assert.equal(chk.rows.length, 0);

  // 5) order_intents + bot_positions + trades INSERT RETURNING id 및 소수점 수량 closeTradeAndPosition UPDATE 검증
  const tradeRes = await client.query(
    translateSql(`
      INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, fee_and_tax, status, origin_bot_id, buy_reason)
      VALUES (?, 'REAL', 'AAPL', '애플', 'PG_SMOKE_ORD_1', ?, ?, ?, ?, ?, 'HOLDING', ?, ?) RETURNING id
    `),
    ['bot_06_envelope_sniper', 300000, 0.006082, 1825, '2026-11-22T00:00:00.000Z', 4, 'bot_06_envelope_sniper', 'PG smoke test']
  );
  const smokeTradeId = Number(tradeRes.rows[0].id);
  assert.ok(smokeTradeId > 0);

  const closeRes = await client.query(
    translateSql(`
      UPDATE trades
      SET bot_id = COALESCE(?, bot_id),
          origin_bot_id = COALESCE(origin_bot_id, ?),
          buy_price = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE buy_price END,
          buy_qty = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE buy_qty END,
          buy_amount = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE buy_amount END,
          sell_order_no = ?,
          sell_price = ?,
          sell_qty = ?,
          sell_amount = ?,
          sell_date = ?,
          fee_and_tax = ?,
          profit_krw = ?,
          profit_pct = ?,
          sell_reason = ?,
          status = 'CLOSED'
      WHERE id = ?
    `),
    [
      'bot_06_envelope_sniper',
      'bot_06_envelope_sniper',
      300000.5,
      300000.5,
      0.006082,
      0.006082,
      1825,
      1825,
      'PG_SMOKE_SELL_1',
      305000.25,
      0.006082,
      1855,
      '2026-11-22T01:00:00.000Z',
      8,
      22,
      1.21,
      'PG fractional close smoke test',
      smokeTradeId,
    ]
  );
  assert.equal(closeRes.rowCount, 1);

  await client.query('ROLLBACK');
  console.log('[test:pg] ✅ PostgreSQL 16 격리 스모크 테스트 전건 통과 (ROLLBACK 완료, 운영 DB 무변경)');
} finally {
  try { await client.query('ROLLBACK'); } catch (_) {}
  client.release();
  await pool.end();
}
