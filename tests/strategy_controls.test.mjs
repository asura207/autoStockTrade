import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePureQuantAlgorithm as entry, evaluatePureQuantExit as exit } from '../backend/common/quant_algorithms.mjs';
import { initDatabase } from '../backend/db/index.mjs';
import { VirtualPaperTradingEngine, virtualCooldowns } from '../backend/common/virtual_engine.mjs';
const db = await initDatabase();
const position = { avg_buy_price: 100, created_at: '2026-12-01T00:00:00Z' };
const clock = { nowMs: Date.parse('2026-12-01T01:00:00Z') };
const quote = { price: 99, ma5: 101, ma20: 105, market: 'KR' };

test('시장별 손실권 추세 이탈은 최소 보유시간과 설정을 따른다', () => {
  const bot = { strategy_type: 'DUAL_MOMENTUM', config_json: { markets: { KR: { loss_exit_pct: 0.8 } } } };
  assert.equal(exit(bot, position, quote, clock).shouldExit, true);
  assert.equal(exit(bot, position, { ...quote, market: 'US' }, clock).shouldExit, false);
  assert.equal(exit(bot, position, quote, { nowMs: clock.nowMs - 3599000 }).shouldExit, false);
});
test('최대 보유시간 경계 및 누락된 매수일', () => {
  const bot = { strategy_type: 'VWAP_STOCH_SCALP', config_json: { max_hold_min: 60 } };
  assert.equal(exit(bot, position, quote, clock).shouldExit, true);
  assert.equal(exit(bot, position, quote, { nowMs: clock.nowMs - 1 }).shouldExit, false);
  assert.equal(exit(bot, { avg_buy_price: 100 }, quote, clock).shouldExit, false);
});
test('역추세 하락 지속 차단과 시장별 분리', () => {
  const bot = { strategy_type: 'ENVELOPE_REVERSAL', config_json: { markets: { KR: { downtrend_bars: 3 } } } };
  const stock = { price: 92, low: 90, ma20: 100, rsi14: 25, candles: Array.from({ length: 20 }, (_, i) => ({ close: 111 - i })) };
  assert.equal(entry(bot, { ...stock, market: 'KR' }).shouldBuy, false);
  assert.equal(entry(bot, { ...stock, market: 'US' }).shouldBuy, true);
});
test('워크포워드 실제 데이터 부족 시 합성 시세 사용 금지', async () => {
  await assert.rejects(new VirtualPaperTradingEngine(() => db).runWalkForwardBacktest(), /일봉/);
});

import { entryLimits, signalBatch, strategyStats, qualifiedBots, validateControls } from '../backend/common/strategy_controls.mjs';
import { APP_VERSION } from '../backend/config/version.mjs';
import { openTradeAndPosition, closeTradeAndPosition } from '../backend/common/trade_ledger.mjs';

test('시장 설정 범위와 키 검증', () => {
  const allowed = new Set(['max_hold_min', 'loss_exit_pct']);
  assert.throws(() => validateControls({ markets: { KR: { max_hold_min: -1 } } }, allowed));
  assert.throws(() => validateControls({ markets: { UK: {} } }, allowed));
  assert.throws(() => validateControls({ markets: { US: { invalid: 2 } } }, allowed));
  validateControls({ markets: { US: { loss_exit_pct: 0.8 } } }, allowed);
});
test('연속 손실 및 일일 진입 제한은 봇, 모드, 현지 날짜별로 분리', () => {
  const bot = 'guard-test';
  const add = db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,status,profit_krw,buy_date,sell_date)
    VALUES (?,'VIRTUAL','005930','CLOSED',?,?,?)`);
  for (const minutes of [5, 15]) {
    const date = new Date(clock.nowMs - minutes * 60000).toISOString();
    add.run(bot, -100, date, date);
  }
  const cfg = { KR: { loss_streak_limit: 2 }, US: {} };
  assert.equal(entryLimits(db, bot, 'VIRTUAL', clock.nowMs, cfg).get('005930'), '당일 연속 손실');
  assert.equal(entryLimits(db, bot, 'REAL', clock.nowMs, cfg).size, 0);
  assert.equal(entryLimits(db, bot, 'VIRTUAL', clock.nowMs + 86400000, cfg).size, 0);
  cfg.KR = { daily_entry_limit: 2 };
  assert.equal(entryLimits(db, bot, 'VIRTUAL', clock.nowMs, cfg).get('005930'), '일일 진입 한도');
});
test('시그널 일별 누적과 구 버전 거래 분리', () => {
  const batch = signalBatch(db, { bot_id: 'signal-test' }, 'REAL', clock.nowMs);
  batch.add({ code: 'AAPL' }, 'BUY');
  batch.add({ code: 'AAPL' }, 'BUY');
  batch.add({ code: '005930' }, '재진입 대기');
  batch.flush();
  const stats = strategyStats(db);
  assert.equal(Number(stats.signals.find(s => s.market === 'US').hits), 2);
  assert.equal(stats.signals.find(s => s.market === 'KR').reason, '재진입 대기');
  assert.ok(stats.performance.some(row => row.version === 'legacy'));
});
test('자동 선출은 현 버전 정상 가상 청산 표본과 양의 손익 필요', () => {
  const add = db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,status,profit_krw,sell_date,algo_version,strategy_entry)
    VALUES ('selection','VIRTUAL','005930','CLOSED',?,?,?,?)`);
  const date = new Date(clock.nowMs).toISOString();
  for (let i = 0; i < 4; i++) add.run(100, date, APP_VERSION, 1);
  add.run(100, date, 'legacy', 1);
  add.run(100, date, APP_VERSION, 0);
  assert.equal(qualifiedBots(db, clock.nowMs).size, 0);
  add.run(100, date, APP_VERSION, 1);
  assert.equal(qualifiedBots(db, clock.nowMs).get('selection'), 500);
  add.run(-500, date, APP_VERSION, 1);
  assert.equal(qualifiedBots(db, clock.nowMs).size, 0);
});
test('분할 매도는 원래 매수 시점 버전을 상속', () => {
  const ids = openTradeAndPosition(db, { botId: 'split', stockCode: '005930', stockName: '테스트',
    orderNo: 'split', price: 100, qty: 2, amount: 200 });
  db.prepare("UPDATE trades SET algo_version='prior' WHERE id=?").run(ids.tradeId);
  closeTradeAndPosition(db, { ...ids, sellOrderNo: 'sell', sellQty: 1, sellPrice: 99, sellAmount: 99, allowPartial: true });
  assert.equal(db.prepare("SELECT algo_version FROM trades WHERE bot_id='split' AND status='CLOSED'").get().algo_version, 'prior');
});
test('전일 신호는 익일 시가에 체결하고 양방향 비용을 반영한다', () => {
  const engine = new VirtualPaperTradingEngine(() => db);
  const candles = Array.from({ length: 32 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    open: i === 30 ? 9000 : 10000, high: 10100, low: i === 30 ? 8900 : 9900,
    close: 10000, volume: i === 30 ? 800000 : 100000,
  }));
  const series = new Map([['005930', { stock: { code: '005930', market: 'KR' }, candles }]]);
  const result = engine._simulateWindow({ strategy_type: 'VOLATILITY_BREAKOUT' }, series, 2, 1);
  assert.equal(result.equityCurve[0].equity, result.initialCapital);
  assert.equal(result.totalTrades, 1);
  assert.ok(result.executionCostsKrw > 0);
  assert.equal(result.profitKrw, -result.executionCostsKrw);
});
test('자동 선출 표본 부족 시 기존 실전 배정과 보유 상태를 유지한다', async () => {
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const before = db.prepare('SELECT bot_id,is_real_selected,is_real_running FROM bots ORDER BY bot_id').all();
  const result = await BotService.rotateWeeklyTopBotsByFamily([], {
    trigger: 'AUTO_MONDAY_0830', db, skipTossSync: true, nowDate: new Date(clock.nowMs),
  });
  assert.equal(result.reason, 'INSUFFICIENT_CURRENT_VERSION_RESULTS');
  assert.deepEqual(db.prepare('SELECT bot_id,is_real_selected,is_real_running FROM bots ORDER BY bot_id').all(), before);
});

test('세부 조건은 동시 탈락·자료 부족을 구분하고 앞 단계 차단 이후에는 집계하지 않는다', () => {
  const bot = { bot_id: 'metrics-test', strategy_type: 'VOLATILITY_BREAKOUT' };
  const stock = { code: 'AAPL', market: 'US', price: 103, open: 100, prev_range: 2,
    ma20: 101, volume_ratio: 3, rsi14: 50 };
  const run = (mode, q, marketBreadth) => {
    const batch = signalBatch(db, bot, mode, clock.nowMs);
    const result = batch.evaluate(q, marketBreadth);
    assert.deepEqual(result, entry(bot, q, { marketBreadth }));
    batch.flush();
    batch.flush();
  };
  run('REAL', stock, 1);
  run('REAL', { ...stock, volume_ratio: 1, rsi14: 85 }, 1);
  run('REAL', { ...stock, rsi14: undefined }, 1);
  run('REAL', stock, 0.1);
  run('VIRTUAL', stock, 1);
  run('REAL', { ...stock, code: '005930', market: 'KR', hhmm: 1000 }, 1);
  const stats = strategyStats(db);
  const rows = stats.conditions.filter(r => r.bot_id === bot.bot_id);
  const metric = (name, market = 'US', mode = 'REAL') =>
    rows.find(r => r.condition_name === name && r.market === market && r.trade_mode === mode);
  assert.equal(metric('시장 강도').evaluated, 4);
  assert.equal(metric('시장 강도').failed, 1);
  assert.equal(metric('거래량 배수').evaluated, 3);
  assert.equal(metric('거래량 배수').failed, 1);
  assert.equal(metric('RSI 상한').missing, 1);
  assert.equal(metric('RSI 상한').failure_pct, 50);
  assert.equal(metric('RSI 상한', 'KR').passed, 1);
  assert.equal(metric('RSI 상한', 'US', 'VIRTUAL').failed, 0);
  assert.equal(stats.signals.find(r => r.bot_id === bot.bot_id && r.market === 'US' &&
    r.trade_mode === 'REAL' && r.reason === 'BUY').hits, 1);
});

test('BOT 06 미국 수익 청산 후 30분 경계와 시장·모드·봇 분리', async () => {
  const { parseBotConfig } = await import('../backend/common/quant_algorithms.mjs');
  const bot = { bot_id:'bot_06_envelope_sniper', strategy_type:'ENVELOPE_REVERSAL', config_json:'{}' };
  const sold = '2026-12-16T14:50:38.787Z';
  const add = db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,status,profit_krw,buy_date,sell_date)
    VALUES (?,?,?,'CLOSED',1070,'2026-12-14T15:02:15.831Z',?)`);
  add.run(bot.bot_id,'VIRTUAL','NVDA',sold);
  add.run(bot.bot_id,'VIRTUAL','005930',sold);
  add.run(bot.bot_id,'REAL','MSFT',sold);
  const blocked = (ms, mode='VIRTUAL', id=bot.bot_id) => entryLimits(db,id,mode,ms,{
    KR:parseBotConfig(bot,'KR'), US:parseBotConfig(bot,'US'),
  });
  const attempt = Date.parse('2026-12-16T15:09:52.831Z');
  assert.deepEqual([...blocked(attempt)], [['NVDA','재진입 대기']]);
  assert.deepEqual([...blocked(attempt,'REAL').keys()], ['MSFT']);
  assert.equal(blocked(attempt,'VIRTUAL','other').size,0);
  assert.equal(blocked(Date.parse(sold)-1).size,0);
  assert.equal(blocked(Date.parse(sold)+1800000-1).has('NVDA'),true);
  assert.equal(blocked(Date.parse(sold)+1800000).size,0);
  bot.config_json = { markets:{ US:{reentry_min:0} } };
  assert.equal(blocked(attempt).size,0);
  bot.config_json = { reentry_min:60 };
  assert.equal(blocked(Date.parse(sold)+1800000).size,2);
  assert.equal(parseBotConfig({strategy_type:'MEAN_REVERSION'},'US').reentry_min,undefined);
  for (const reentry_min of [-1, 0.5, 1441])
    assert.throws(() => validateControls({reentry_min},new Set(['reentry_min'])));
});

test('BOT 06 추가 대기가 끝나도 기존 손절 대기 60분은 유지한다', () => {
  const id = 'bot_06_envelope_sniper';
  const sold = '2026-12-15T14:30:23.954Z';
  db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,status,profit_krw,buy_date,sell_date)
    VALUES (?,'VIRTUAL','NVDA','CLOSED',-2691,'2026-12-14T15:02:15.831Z',?)`).run(id,sold);
  db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,status,profit_krw,buy_date,sell_date)
    VALUES (?,'VIRTUAL','NVDA','CLOSED',1070,'2026-12-15T15:30:36.525Z','2026-12-16T14:50:38.787Z')`).run(id);
  const now = Date.parse(sold) + 45 * 60000;
  const guard = { guard_stoploss_cooldown_min:60, guard_normal_exit_cooldown_min:5 };
  assert.equal(entryLimits(db,id,'VIRTUAL',now,{KR:{},US:{reentry_min:30}}).has('NVDA'),false);
  assert.equal(virtualCooldowns(db,id,now,guard).has('NVDA'),true);
  assert.equal(virtualCooldowns(db,id,Date.parse('2026-12-15T15:30:36.525Z'),guard).has('NVDA'),false);
});
