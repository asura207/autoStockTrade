/**
 * SQLite DDL 스키마 및 멱등성 컬럼/감사 테이블 보강 (initSqliteSchema)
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
  sell_reason TEXT,
  algo_version TEXT,
  strategy_entry INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS daily_antigravity_reports (
  review_date TEXT PRIMARY KEY,
  completed_at TEXT NOT NULL,
  result_text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_review_questions (
  review_date TEXT NOT NULL, provider TEXT NOT NULL, report_time TEXT NOT NULL,
  turn_no INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL, answered_at TEXT NOT NULL,
  PRIMARY KEY (review_date, provider, report_time, turn_no)
);
CREATE TABLE IF NOT EXISTS daily_codex_reports (
  review_date TEXT PRIMARY KEY,
  completed_at TEXT NOT NULL,
  result_text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS intraday_minutes (
  market TEXT NOT NULL, symbol TEXT NOT NULL, minute_ms BIGINT NOT NULL,
  observed_ms BIGINT NOT NULL, open DOUBLE PRECISION NOT NULL,
  high DOUBLE PRECISION NOT NULL, low DOUBLE PRECISION NOT NULL, close DOUBLE PRECISION NOT NULL,
  cumulative_volume DOUBLE PRECISION, vwap DOUBLE PRECISION, bid DOUBLE PRECISION,
  atr_pct DOUBLE PRECISION, stoch_k DOUBLE PRECISION, stoch_d DOUBLE PRECISION,
  samples INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(market,symbol,minute_ms)
);
CREATE INDEX IF NOT EXISTS idx_intraday_minutes_time ON intraday_minutes(minute_ms);
CREATE TABLE IF NOT EXISTS vwap_exit_context (
  trade_id BIGINT PRIMARY KEY, observed_ms BIGINT NOT NULL, context_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_bot_reviews (
  review_date TEXT PRIMARY KEY,
  generated_at TEXT NOT NULL,
  report_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS strategy_conditions (
  trade_day TEXT NOT NULL, algo_version TEXT NOT NULL, bot_id TEXT NOT NULL,
  trade_mode TEXT NOT NULL, market TEXT NOT NULL, condition_name TEXT NOT NULL,
  evaluated INTEGER NOT NULL, passed INTEGER NOT NULL, missing INTEGER NOT NULL,
  PRIMARY KEY(trade_day,algo_version,bot_id,trade_mode,market,condition_name)
);
CREATE TABLE IF NOT EXISTS strategy_signals (
  trade_day TEXT NOT NULL, algo_version TEXT NOT NULL, bot_id TEXT NOT NULL,
  trade_mode TEXT NOT NULL, market TEXT NOT NULL, reason TEXT NOT NULL, hits INTEGER NOT NULL,
  PRIMARY KEY(trade_day,algo_version,bot_id,trade_mode,market,reason)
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
  filled_qty REAL,
  avg_fill_price REAL,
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
    `ALTER TABLE trades ADD COLUMN algo_version TEXT`,
    `ALTER TABLE trades ADD COLUMN strategy_entry INTEGER DEFAULT 0`,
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
    `ALTER TABLE order_intents ADD COLUMN filled_qty DOUBLE PRECISION`,
    `ALTER TABLE order_intents ADD COLUMN avg_fill_price DOUBLE PRECISION`,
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
