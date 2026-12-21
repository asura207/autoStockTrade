/**
 * PostgreSQL 16 네이티브 DDL 스키마 (PG_SCHEMA_SQL)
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
ALTER TABLE trades ADD COLUMN IF NOT EXISTS buy_reason TEXT;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS sell_reason TEXT;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS algo_version TEXT;
ALTER TABLE trades ADD COLUMN IF NOT EXISTS strategy_entry INTEGER DEFAULT 0;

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
  filled_qty NUMERIC,
  avg_fill_price NUMERIC,
  requested_amount_krw NUMERIC DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING',
  broker_order_id TEXT,
  error_msg TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE order_intents ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE order_intents ADD COLUMN IF NOT EXISTS filled_qty NUMERIC;
ALTER TABLE order_intents ADD COLUMN IF NOT EXISTS avg_fill_price NUMERIC;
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

CREATE TABLE IF NOT EXISTS ledger_audit_logs (
  id SERIAL PRIMARY KEY,
  trade_id INTEGER,
  stock_code TEXT,
  audit_type TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ledger_audit_logs_created ON ledger_audit_logs (id DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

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

