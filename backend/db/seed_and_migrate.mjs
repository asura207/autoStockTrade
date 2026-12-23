/**
 * 초기 시스템 설정 시딩 및 11대 퀀트 봇 마이그레이션/시딩
 */
import { GATE_PASSCODE } from "../config/env.mjs";
import { hashGatePasscode, isHashedPasscode } from "../common/auth_session.mjs";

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
  { key: 'kr_real_trading_enabled', value: process.env.AUTOSTOCK_TEST_MODE === '1' ? 'true' : 'false' }, // 국내 실전 신규 매수 허용 여부 ('false': 국내는 분석만 수행, 실전은 미국장 전용)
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
export function seedWeeklyRotationSettings(database, nowIso = new Date().toISOString()) {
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
export function seedInitialData(dbInstance) {
  const nowIso = new Date().toISOString();
  const todayKst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  const initSettings = [
    ...(GATE_PASSCODE ? [{ key: 'gate_passcode', value: hashGatePasscode(GATE_PASSCODE) }] : []),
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
      const targetPlain = (curVal === 'coin' && GATE_PASSCODE) ? GATE_PASSCODE : curVal;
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
export function migrateAndSeedTenBots(database) {
  // 트레일링 스탑, 최고가, 매수/매도 사유 추적 컬럼 안전 마이그레이션
  const positionAlterColumns = [
    `ALTER TABLE bot_positions ADD COLUMN highest_price REAL DEFAULT 0`,
    `ALTER TABLE bot_positions ADD COLUMN trailing_active INTEGER DEFAULT 0`,
    `ALTER TABLE bot_positions ADD COLUMN buy_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN buy_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN sell_reason TEXT`,
    `ALTER TABLE trades ADD COLUMN algo_version TEXT`,
    `ALTER TABLE trades ADD COLUMN strategy_entry INTEGER DEFAULT 0`,
    `ALTER TABLE order_intents ADD COLUMN reason TEXT`,
    `ALTER TABLE order_intents ADD COLUMN filled_qty DOUBLE PRECISION`,
    `ALTER TABLE order_intents ADD COLUMN avg_fill_price DOUBLE PRECISION`,
    `ALTER TABLE overseas_dividends ADD COLUMN gross_amount_krw INTEGER DEFAULT 0`,
    `ALTER TABLE overseas_dividends ADD COLUMN tax_amount_krw INTEGER DEFAULT 0`,
    `ALTER TABLE ai_market_briefings ADD COLUMN related_news TEXT`,
    `ALTER TABLE ai_market_briefings ADD COLUMN model_type TEXT DEFAULT 'pro'`,
    `ALTER TABLE ai_market_briefings ADD COLUMN analysis_type TEXT DEFAULT 'BRIEFING'`
  ];
  for (const sql of positionAlterColumns) {
    try { database.exec(sql); } catch (_) {}
  }

  // 스키마 마이그레이션 버전 기록 (SQLite / PG 공통)
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      )
    `);
    database.prepare(`
      INSERT INTO schema_migrations (version, applied_at)
      VALUES (2, ?)
      ON CONFLICT (version) DO NOTHING
    `).run(new Date().toISOString());
    if (database.dbType !== 'postgres') {
      try { database.exec('PRAGMA user_version = 2;'); } catch (_) {}
    }
  } catch (_) {}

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
