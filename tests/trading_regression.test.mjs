import test from 'node:test';
import assert from 'node:assert/strict';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

import { getDb, initDatabase, translateSql } from '../backend/db/index.mjs';
import {
  evaluatePureQuantAlgorithm,
  evaluatePureQuantExit,
} from '../backend/common/quant_algorithms.mjs';
import { enrichStockWithIndicators, generateSyntheticCandles } from '../backend/common/indicator_calculator.mjs';
import {
  calculateOrderBuyFee,
  calculateOrderSellCosts,
  getEstimatedRoundTripCostPct,
} from '../backend/common/trade_ledger.mjs';
import { VirtualPaperTradingEngine } from '../backend/common/virtual_engine.mjs';
import { MarketService, kiwoomClient, tossClient } from '../backend/services/market_service.mjs';
import { NewsService } from '../backend/common/news_service.mjs';
import { pythonBridge } from '../backend/services/trade_service.mjs';
import {
  schedulerService,
  runRealTradingTrackWithSoftRouting,
  clearRealOrderCooldownsForTest,
} from '../backend/services/scheduler_service.mjs';
import {
  AiService,
  llmDecisionService,
  GEMINI_FLASH_MODEL_CHAIN,
  GEMINI_PRO_MODEL_CHAIN,
} from '../backend/services/ai_service.mjs';

const db = await initDatabase();

function resetDbState() {
  clearRealOrderCooldownsForTest();
  db.prepare('DELETE FROM bot_positions').run();
  db.prepare('DELETE FROM trades').run();
  try { db.prepare('DELETE FROM order_intents').run(); } catch (_) {}
  try { db.prepare('DELETE FROM symbol_cooldowns').run(); } catch (_) {}
  try { db.prepare('DELETE FROM risk_guard_logs').run(); } catch (_) {}
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('kill_switch_triggered_date', '')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('kill_switch_reason', '')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_active', 'false')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_reason', '')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_at', '')").run();
  db.prepare('UPDATE bots SET is_real_selected = 0, is_real_running = 0, real_allocated_capital = 0, real_available_krw = 0, real_status_msg = NULL, virtual_krw = 1000000, virtual_initial_capital = 1000000 WHERE 1=1').run();
  db.prepare("UPDATE market_regime_filter SET kr_recommended_action = 'NORMAL', us_recommended_action = 'NORMAL', recommended_action = 'NORMAL', kr_risk_alert = 0, us_risk_alert = 0, kr_position_size_multiplier = 1.0, us_position_size_multiplier = 1.0, position_size_multiplier = 1.0, kr_blacklist_tickers_json = '[]', us_blacklist_tickers_json = '[]', blacklist_tickers_json = '[]' WHERE id = 1").run();
}

function getBot(botId) {
  const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
  assert.ok(bot, `봇 ${botId} 존재해야 함`);
  return bot;
}

const baseCandles = generateSyntheticCandles(75000, 1.0, 60);
const baseQuote = enrichStockWithIndicators(
  {
    code: '005930',
    symbol: '005930',
    name: '삼성전자',
    market: 'KR',
    isDomestic: true,
    isMock: false,
    isSyntheticCandles: false,
    current_price: 75000,
    price: 75000,
    open: 74000,
    high: 75500,
    low: 73800,
    change_pct: 1.35,
    volume_ratio: 2.5,
  },
  baseCandles
);

test('1. Schema & Cost Ledger: buy_reason/sell_reason 컬럼 존재 및 한·미 세금/수수료 차등 적용', () => {
  const tradeCols = db.prepare("PRAGMA table_info('trades')").all().map((c) => c.name);
  const posCols = db.prepare("PRAGMA table_info('bot_positions')").all().map((c) => c.name);
  assert.ok(tradeCols.includes('buy_reason'));
  assert.ok(tradeCols.includes('sell_reason'));
  assert.ok(posCols.includes('buy_reason'));

  const krBuyFee = calculateOrderBuyFee(100000, '005930', 'KR');
  const usBuyFee = calculateOrderBuyFee(100000, 'AAPL', 'US');
  assert.equal(krBuyFee, 15);
  assert.equal(usBuyFee, 250);

  const krSell = calculateOrderSellCosts(100000, '005930', 'KR');
  assert.equal(krSell.isUs, false);
  assert.equal(krSell.sellFee, 15);
  assert.equal(krSell.sellTax, 180);
  assert.equal(krSell.totalSellCosts, 195);

  const usSell = calculateOrderSellCosts(100000, 'AAPL', 'US');
  assert.equal(usSell.isUs, true);
  assert.equal(usSell.sellFee, 250);
  assert.equal(usSell.sellTax, 0);
  assert.equal(usSell.totalSellCosts, 250);

  assert.equal(getEstimatedRoundTripCostPct('005930'), 0.21);
  assert.equal(getEstimatedRoundTripCostPct('AAPL'), 0.5);
});

test('2. Strategy Entry-Exit Symmetry: VOL_BREAK 장마감 차단, JACK_KELLOGG 마진·본전컷방지, 최소보유시간, 순수익 하한 및 신규 3종 청산', () => {
  const bot01 = getBot('bot_01_volatility_breakout');
  const vbStock = {
    ...baseQuote,
    code: '005930',
    market: 'KR',
    isDomestic: true,
    open: 74000,
    prev_range: 1000,
    current_price: 75200,
    price: 75200,
    volume_ratio: 2.5,
    rsi14: 60,
  };

  // 15:20 KST 신규 돌파 매수는 차단(15:15 시간 청산과 충돌 방지)
  const vbLateEntry = evaluatePureQuantAlgorithm(bot01, { ...vbStock, hhmm: 1520 });
  assert.equal(vbLateEntry.shouldBuy, false);
  // 장중 10:30 KST에는 정상 진입
  const vbMiddayEntry = evaluatePureQuantAlgorithm(bot01, { ...vbStock, hhmm: 1030 });
  assert.equal(vbMiddayEntry.shouldBuy, true);

  // 보유 21초 만에 -2.6% 일반 손절은 유예(45s), 단 -8.5% 급락은 즉시 손절
  const nowMs = Date.now();
  const youngPos = {
    avg_buy_price: 10000,
    highest_price: 10000,
    created_at: new Date(nowMs - 21000).toISOString(),
  };
  const shallowSlEval = evaluatePureQuantExit(
    bot01,
    youngPos,
    { ...baseQuote, current_price: 9740 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(shallowSlEval.shouldExit, false);

  const crashSlEval = evaluatePureQuantExit(
    bot01,
    youngPos,
    { ...baseQuote, current_price: 9150 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(crashSlEval.shouldExit, true);

  // 보유 60초 미만에서는 15:20 시간청산도 보류, 60초 이상이면 국내장 15:20 청산 허용
  const youngVbTime = evaluatePureQuantExit(
    bot01,
    { ...youngPos, avg_buy_price: 70000, highest_price: 70500 },
    { ...baseQuote, current_price: 70500, hhmm: 1520 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(youngVbTime.shouldExit, false);

  const matureVbTime = evaluatePureQuantExit(
    bot01,
    { avg_buy_price: 70000, highest_price: 70500, created_at: new Date(nowMs - 90000).toISOString() },
    { ...baseQuote, current_price: 70500, hhmm: 1520 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(matureVbTime.shouldExit, true);

  // JACK_KELLOGG_VWAP: VWAP·시가 +0.2% 미만은 진입 차단, 익절권에서는 칼손절 금지
  const bot11 = getBot('bot_11_jack_kellogg_vwap');
  const jkTooTight = evaluatePureQuantAlgorithm(bot11, {
    ...baseQuote,
    current_price: 70050,
    isVwapApproximate: false,
    vwap: 70000,
    open: 70000,
    high: 70100,
    change_pct: 2.0,
    volume_ratio: 2.5,
    rsi14: 60,
  });
  assert.equal(jkTooTight.shouldBuy, false);

  const jkValid = evaluatePureQuantAlgorithm(bot11, {
    ...baseQuote,
    current_price: 70300,
    isVwapApproximate: false,
    vwap: 70000,
    open: 70000,
    high: 70400,
    change_pct: 2.0,
    volume_ratio: 2.5,
    rsi14: 60,
  });
  assert.equal(jkValid.shouldBuy, true);

  const maturePos = {
    stock_code: '005930',
    avg_buy_price: 69000,
    highest_price: 69500,
    created_at: new Date(nowMs - 120000).toISOString(),
  };
  const jkProfitHold = evaluatePureQuantExit(
    bot11,
    maturePos,
    { ...baseQuote, current_price: 69300, isVwapApproximate: false, vwap: 70000, open: 69800 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(jkProfitHold.shouldExit, false);

  // 칼손절은 진입 후 10분 유예(held >= 600s) 뒤에만 발동한다. -1.0%로는
  // 유예 중에는 발동하지 않으므로, 테스트는 유예가 끝난 포지션으로 검증한다.
  // (유예 중 -1.2% 이하 급락만 즉시 발동하는 휩쏘 방지 규칙과 정합)
  const jkLossCut = evaluatePureQuantExit(
    bot11,
    { ...maturePos, avg_buy_price: 70000, created_at: new Date(nowMs - 660000).toISOString() },
    { ...baseQuote, current_price: 69300, isVwapApproximate: false, vwap: 70000, open: 69800 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(jkLossCut.shouldExit, true);

  // 미국 주식 왕복 비용(0.50%) 차감 후 순수익 하한 검증 (MEAN_REVERSION netProfitPct >= 0.7)
  const bot03 = getBot('bot_03_bb_rsi_reversion');
  const usPos = {
    stock_code: 'AAPL',
    avg_buy_price: 100000,
    highest_price: 101100,
    created_at: new Date(nowMs - 120000).toISOString(),
  };
  // +1.0% 세전 -> 0.50% 세후 (< 0.7% 하한) -> 보류
  const usNetHold = evaluatePureQuantExit(
    bot03,
    usPos,
    { ...baseQuote, code: 'AAPL', market: 'US', current_price: 101000, ma20: 100500 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(usNetHold.shouldExit, false);
  // +1.3% 세전 -> 0.80% 세후 (>= 0.7% 하한) -> 익절
  const usNetExit = evaluatePureQuantExit(
    bot03,
    usPos,
    { ...baseQuote, code: 'AAPL', market: 'US', current_price: 101300, ma20: 100500 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(usNetExit.shouldExit, true);

  // SUPERTREND(bot_05), KELTNER_SQUEEZE(bot_09), MA_PULLBACK(bot_10) 기술적 청산 검증
  const bot05 = getBot('bot_05_supertrend_atr');
  const stExit = evaluatePureQuantExit(
    bot05,
    maturePos,
    { ...baseQuote, current_price: 70000, supertrendUpper: 71000, ma20: 70500 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(stExit.shouldExit, true);

  const bot09 = getBot('bot_09_keltner_squeeze');
  const kcExit = evaluatePureQuantExit(
    bot09,
    maturePos,
    { ...baseQuote, current_price: 70000, ema20: 70500, macdHistogram: -2 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(kcExit.shouldExit, true);

  const bot10 = getBot('bot_10_ma_pullback_swing');
  const pbExit = evaluatePureQuantExit(
    bot10,
    maturePos,
    { ...baseQuote, current_price: 70000, ma5: 70200, ma20: 71000 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(pbExit.shouldExit, true);

  // Mock 시세 진입·청산 전면 거부
  assert.equal(evaluatePureQuantAlgorithm(bot01, { ...vbStock, hhmm: 1030, isMock: true }).shouldBuy, false);
  assert.equal(evaluatePureQuantExit(bot01, maturePos, { ...baseQuote, hhmm: 1520, isMock: true }, { nowMs }).shouldExit, false);

  // 적응형 ATR 손절 R/R 상한 캡핑 검증:
  // 1) bot_06(SL=-2%, TP=+3%)은 고변동성(atr_pct=5%)에서도 TP/1.5(-2%)로 캡핑되어 -2.1% 도달 시 즉시 손절
  const bot06 = getBot('bot_06_envelope_sniper');
  const cappedSlBot06 = evaluatePureQuantExit(
    bot06,
    { ...maturePos, stock_code: 'MSFT', avg_buy_price: 100000, highest_price: 100000 },
    { ...baseQuote, code: 'MSFT', market: 'US', current_price: 97900, atr_pct: 5.0 },
    { fastCycleEnabled: false, adaptiveAtrStop: true, nowMs }
  );
  assert.equal(cappedSlBot06.shouldExit, true);
  assert.match(cappedSlBot06.reason, /한도 -2%/);

  // 2) bot_05(SL=-3%, TP=+8%)은 고변동성(atr_pct=5%)에서도 최대 상한 -3.5%로 캡핑되어 -3.6% 도달 시 손절
  const cappedSlBot05 = evaluatePureQuantExit(
    bot05,
    { ...maturePos, stock_code: 'NVDA', avg_buy_price: 100000, highest_price: 100000 },
    { ...baseQuote, code: 'NVDA', market: 'US', current_price: 96400, atr_pct: 5.0 },
    { fastCycleEnabled: false, adaptiveAtrStop: true, nowMs }
  );
  assert.equal(cappedSlBot05.shouldExit, true);
  assert.match(cappedSlBot05.reason, /한도 -3\.5%/);

  // 트레일링 스탑 조기 익절 방지 검증 (미국장 왕복비용 ~0.5% 기준):
  // 고점 +2.0% -> 현재 +1.2%(세후 +0.7%)는 트레일링 미발동(보유 유지)
  const usEarlyTrailHold = evaluatePureQuantExit(
    bot06,
    { ...maturePos, stock_code: 'NVDA', avg_buy_price: 100000, highest_price: 102000 },
    { ...baseQuote, code: 'NVDA', market: 'US', current_price: 101200, ma20: 105000, rsi14: 50 },
    { fastCycleEnabled: false, nowMs }
  );
  assert.equal(usEarlyTrailHold.shouldExit, false);
});

test('3. MarketService & Indicator: 당일 장중 VWAP 산출 및 미국 실시간 메타·Mock 플래그 보존', async () => {
  const customCandles = generateSyntheticCandles(100, 1.0, 60).map((c) => ({ ...c, currency: 'USD' }));
  const ind = enrichStockWithIndicators(
    { code: 'AAPL', current_price: 200, high: 210, low: 190, open: 195 },
    customCandles.map((c) => ({ ...c, currency: 'KRW', close: 200, high: 210, low: 190, open: 195 }))
  );
  assert.equal(ind.vwap, 200);

  if (!kiwoomClient.usMetaCache) kiwoomClient.usMetaCache = new Map();
  const prevMeta = kiwoomClient.usMetaCache.get('AAPL');
  kiwoomClient.usMetaCache.set('AAPL', {
    tradeDate: new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date()).replaceAll('-',''),
    prevCloseUsd: 200,
    openUsd: 202,
    highUsd: 206,
    lowUsd: 199,
    volume: 45123000,
    regularMarketPriceUsd: 204,
    fetchedAt: Date.now(),
  });
  try {
    const q = await MarketService.buildEnrichedQuote(
      { code: 'AAPL', name: '애플', market: 'US', isFractional: true },
      {
        stockCode: 'AAPL',
        stockName: '애플',
        market: 'US',
        currentPrice: 269000,
        currentPriceUsd: 200,
        exchangeRate: 1345,
        changeRate: 0,
        volume: null,
        isMock: true,
        candles: customCandles,
      }
    );
    assert.equal(q.isMock, true);
    assert.equal(q.isSyntheticCandles, false);
    assert.equal(q.volume, 45123000);
    const reported = await MarketService.buildEnrichedQuote(
      { code: "AAPL", market: "US" },
      { stockCode: "AAPL", market: "US", currentPrice: 269000, volume: 100000, candles: customCandles }
    );
    assert.equal(reported.volume, 100000, "실제 거래량 10만 주 보존");
    assert.equal(q.open, 202 * 1345);
    assert.equal(q.high, 206 * 1345);
    assert.equal(q.low, 199 * 1345);
  } finally {
    if (prevMeta) kiwoomClient.usMetaCache.set('AAPL', prevMeta);
    else kiwoomClient.usMetaCache.delete('AAPL');
  }
});

test('4. VirtualEngine: isMock 차단, 미국 0.25% vs 국내 0.015%+0.18% 수수료·세금, buy_reason/sell_reason 기록 및 REAL 격리', async () => {
  resetDbState();
  const botId = 'bot_01_volatility_breakout';

  let mockMode = true;
  const fillTime = Date.parse('2026-12-08T16:00:00Z');
  const fakeClient = {
    tossClient: { getUsMarketStatus: async () => ({ calendarVerified:true, phase:'REGULAR', isOpen:true, isFractionalOrderable:true }) },
    async getCurrentPrice(code) {
      if (code === 'AAPL') {
        return { fetchedAt:fillTime, stockCode: 'AAPL', stockName: '애플', currentPrice: 200000, askPrice1: 200000, bidPrice1: 210000, isFractional: true, isMock: mockMode };
      }
      return { stockCode: code, stockName: '삼성전자', currentPrice: 50000, askPrice1: 50000, bidPrice1: 52000, isFractional: false, isMock: mockMode };
    },
  };
  const ve = new VirtualPaperTradingEngine(getDb, fakeClient, () => fillTime);

  await assert.rejects(() => ve.executeVirtualBuy({ botId, stockCode: 'AAPL', requestedBudget: 200000 }), /Mock/);

  mockMode = false;
  const usBuy = await ve.executeVirtualBuy({
    botId,
    stockCode: 'AAPL',
    stockName: '애플',
    requestedBudget: 200000,
    isFractional: true,
    buyReason: '테스트 미국 진입 사유',
  });
  assert.equal(usBuy.buyFee, Math.round(usBuy.buyAmount * 0.0025));

  mockMode = true;
  await assert.rejects(() => ve.executeVirtualSell({ botId, reason: 'Mock 차단 검증' }), /Mock/);

  // REAL 포지션을 VIRTUAL 엔진이 건드리지 못하는지 검증
  const openUsPos = db.prepare("SELECT * FROM bot_positions WHERE trade_id = ?").get(usBuy.tradeId);
  assert.equal(openUsPos.buy_reason, '테스트 미국 진입 사유');

  const insReal = db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, status) VALUES (?, 'REAL', '005930', '삼성전자', 'REAL_1', 1, 50000, 50000, 'OPEN')").run(botId);
  await assert.rejects(() => ve.executeVirtualSell({ positionId: insReal.lastInsertRowid }), /존재하지 않습니다/);

  mockMode = false;
  const usSell = await ve.executeVirtualSell({ positionId: openUsPos.id, reason: '테스트 미국 익절 사유' });
  const expectedSellFee = Math.round(210000 * openUsPos.qty * 0.0025);
  assert.equal(usSell.feeAndTax, usBuy.buyFee + expectedSellFee);

  const tradeRow = db.prepare('SELECT * FROM trades WHERE id = ?').get(usBuy.tradeId);
  assert.equal(tradeRow.buy_reason, '테스트 미국 진입 사유');
  assert.equal(tradeRow.sell_reason, '테스트 미국 익절 사유');
});

test('5. syncRealHoldingsWithDb: 120초 체결 유예 보호, 유령포지션/trades 동시 마감, 체결 단가 trades 동기화', () => {
  resetDbState();
  const botId = 'bot_02_inst_dual_momentum';
  db.prepare('UPDATE bots SET is_real_selected = 1, is_real_running = 1 WHERE bot_id = ?').run(botId);
  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1').all();

  const nowMs = Date.parse('2026-11-15T05:00:00.000Z');
  const freshIso = new Date(nowMs - 20000).toISOString(); // 20초 전 (< 120초)
  const staleIso = new Date(nowMs - 180000).toISOString(); // 180초 전 (>= 120초)
  const syncNowIso = new Date(nowMs).toISOString();

  const freshTrade = db.prepare("INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, buy_reason, status) VALUES (?, 'REAL', 'NVDA', '엔비디아', 'ORD_FRESH', 150000, 0.1, 15000, ?, '신규 매수', 'HOLDING')").run(botId, freshIso);
  db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, buy_reason, status, created_at) VALUES (?, 'REAL', 'NVDA', '엔비디아', 'ORD_FRESH', 0.1, 150000, 15000, 38, ?, '신규 매수', 'OPEN', ?)").run(botId, freshTrade.lastInsertRowid, freshIso);

  const staleTrade = db.prepare("INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, buy_reason, status) VALUES (?, 'REAL', 'TSLA', '테슬라', 'ORD_STALE', 300000, 0.1, 30000, ?, '기존 매수', 'HOLDING')").run(botId, staleIso);
  db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, buy_reason, status, created_at) VALUES (?, 'REAL', 'TSLA', '테슬라', 'ORD_STALE', 0.1, 300000, 30000, 75, ?, '기존 매수', 'OPEN', ?)").run(botId, staleTrade.lastInsertRowid, staleIso);

  const activeTrade = db.prepare("INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, status) VALUES (?, 'REAL', 'AAPL', '애플', 'ORD_ACT', 250000, 0.1, 25000, ?, 'HOLDING')").run(botId, staleIso);
  db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, status, created_at) VALUES (?, 'REAL', 'AAPL', '애플', 'ORD_ACT', 0.1, 250000, 25000, 63, ?, 'OPEN', ?)").run(botId, activeTrade.lastInsertRowid, staleIso);

  // 토스 잔고: AAPL 평단 260,000원, 수량 0.12주만 보유 (NVDA는 아직 결제 미반영, TSLA는 진짜 미보유)
  schedulerService.syncRealHoldingsWithDb(
    db,
    activeBots,
    {
      isMock: false,
      availableCash: 10000,
      holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 0.12, avgBuyPrice: 260000 }],
    },
    syncNowIso
  );

  // NVDA는 20초(<120초)이므로 보호됨
  const nvdaPos = db.prepare("SELECT * FROM bot_positions WHERE order_no = 'ORD_FRESH'").get();
  assert.equal(nvdaPos.status, 'OPEN');

  // TSLA는 180초(>=120초) 유령 포지션이므로 bot_positions와 trades 모두 CLOSED 정리
  const tslaPos = db.prepare("SELECT * FROM bot_positions WHERE order_no = 'ORD_STALE'").get();
  const tslaTrade = db.prepare('SELECT * FROM trades WHERE id = ?').get(staleTrade.lastInsertRowid);
  assert.equal(tslaPos.status, 'CLOSED');
  assert.equal(tslaTrade.status, 'CLOSED');
  assert.ok(tslaTrade.sell_reason.includes('토스잔고동기화'));

  // AAPL은 bot_positions와 trades 모두 실체결 단가/수량으로 최신화
  const aaplPos = db.prepare("SELECT * FROM bot_positions WHERE order_no = 'ORD_ACT'").get();
  const aaplTrade = db.prepare('SELECT * FROM trades WHERE id = ?').get(activeTrade.lastInsertRowid);
  assert.equal(aaplPos.avg_buy_price, 260000);
  assert.equal(aaplTrade.buy_price, 260000);
  assert.equal(aaplTrade.buy_qty, 0.12);
});

test('6. Real Routing & Micro Account: 900원($1 미만) 차단/안내, 2,000원 3봇 풀링 & 잔여포지션 존재 시 $1 소수점 매수, 422 5분 쿨다운, DAY_MARKET 차단 및 Mock/합성캔들 거부', async () => {
  const origExecuteOrder = pythonBridge.executeOrder.bind(pythonBridge);
  const origGetMinFrac = tossClient.getMinFractionalOrderBudgetKrw.bind(tossClient);
  const origGetFxRate = tossClient.getExchangeRate.bind(tossClient);

  const executedCalls = [];
  tossClient.getExchangeRate = async () => 1345;
  assert.equal(await origGetMinFrac(), 1345);
  tossClient.getMinFractionalOrderBudgetKrw = async () => 1345;
  pythonBridge.executeOrder = async (req) => {
    executedCalls.push(req);
    return { success: true, orderId: `MOCK_ORD_${executedCalls.length}`, filledQty: Number(req.quantity || req.qty || 0.004483), executionPrice: 300000 };
  };

  try {
    // 6-1) Mock / 합성캔들 후보 매수 차단 + 900원($1 미만) 소액 계좌 주문 미호출 & 명확한 상태 메시지
    resetDbState();
    const bot1 = 'bot_01_volatility_breakout';
    const bot2 = 'bot_02_inst_dual_momentum';
    const bot3 = 'bot_03_bb_rsi_reversion';
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 300, real_available_krw = 300 WHERE bot_id IN (?, ?, ?)").run(bot1, bot2, bot3);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('real_total_budget', '900')").run();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"KR_UNIT\",\"US_UNIT\",\"US_FRACTIONAL\"]')").run();

    const realUsQuote = {
      ...baseQuote, timestamp: '2026-11-16T15:00:00Z',
      code: 'AAPL',
      symbol: 'AAPL',
      name: '애플',
      market: 'US',
      isDomestic: false,
      isFractional: true,
      isMock: false,
      isSyntheticCandles: false,
      current_price: 300000,
      price: 300000,
      currentPriceUsd: '223.05',
      exchangeRate: 1345,
      open: 295000,
      prev_range: 1000,
      volume_ratio: 3.0,
      rsi14: 60,
    };

    const bots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: bots,
      candidateQuotes: [
        { ...realUsQuote, code: 'NVDA', symbol: 'NVDA', isMock: true },
        { ...realUsQuote, code: 'TSLA', symbol: 'TSLA', isSyntheticCandles: true },
        realUsQuote,
      ],
      tossBal: { isMock: false, availableCash: 900, availableUsd: 0, holdings: [] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '테스트 통과' }),
      nowIso: '2026-11-16T15:00:00.000Z',
    });
    assert.equal(executedCalls.length, 0);
    const bot1AfterShort = getBot(bot1);
    assert.ok(bot1AfterShort.real_status_msg.includes('예수금 부족 대기'));

    // 6-2) 2,000원 3봇 분할(666원/봇) & 무포지션 계좌에서 유휴자금 풀링으로 소수점 $1.00 1건 집행
    resetDbState();
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 666, real_available_krw = 666 WHERE bot_id IN (?, ?, ?)").run(bot1, bot2, bot3);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('real_total_budget', '2000')").run();
    const resPool = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [realUsQuote],
      tossBal: { isMock: false, availableCash: 2000, availableUsd: 0, holdings: [] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '풀링 검증' }),
      nowIso: '2026-11-16T15:01:00.000Z',
    });
    assert.equal(executedCalls.length, 1);
    assert.equal(executedCalls[0].symbol, 'AAPL');
    assert.equal(executedCalls[0].orderAmount, 1.0);
    assert.equal(resPool.entryCount, 1);

    // 6-2b) 잔여 실전 포지션(SBUX 1,400원) 존재 + 봇별 분할한도(4,768원) + BEARISH_DEFENSE x0.3 조건에서도 $1.00 소수점 정상 집행
    resetDbState();
    executedCalls.length = 0;
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 4768, real_available_krw = 4768 WHERE bot_id IN (?, ?, ?)").run(bot1, bot2, bot3);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('real_total_budget', '14319')").run();
    const sbuxTrade = db.prepare("INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, status) VALUES (?, 'REAL', 'SBUX', '스타벅스', 'ORD_SBUX', 144501, 0.009689, 1400, '2026-11-10T14:45:11.889Z', 'HOLDING')").run('bot_06_envelope_sniper');
    db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, status, created_at) VALUES (?, 'REAL', 'SBUX', '스타벅스', 'ORD_SBUX', 0.009689, 144501, 1400, 4, ?, 'OPEN', '2026-11-10T14:45:11.889Z')").run('bot_06_envelope_sniper', sbuxTrade.lastInsertRowid);
    const resMicro = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...realUsQuote, timestamp: '2026-11-16T15:02:00Z' }],
      tossBal: { isMock: false, availableCash: 57, availableUsd: 11.89, holdings: [{ stockCode: 'SBUX', stockName: '스타벅스', qty: 0.009689, avgBuyPrice: 144501, currentPrice: 142756, unrealizedProfitPct: -1.19 }] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1334 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BEARISH_DEFENSE', regimeMultiplier: 0.3, reason: '소액 스나이핑 검증' }),
      nowIso: '2026-11-16T15:02:00.000Z',
    });
    assert.equal(executedCalls.length, 1);
    assert.equal(executedCalls[0].symbol, 'AAPL');
    assert.equal(executedCalls[0].orderAmount, 1.0);
    assert.equal(resMicro.entryCount, 1);

    // 6-3) US 23시간 비활성화 시 DAY_MARKET 차단·PRE_MARKET 매도 차단, REGULAR 허용; 23시간 활성화 시 DAY_MARKET 온주 LIMIT 허용
    resetDbState();
    executedCalls.length = 0;
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 500000, real_available_krw = 500000 WHERE bot_id = ?").run(bot1);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"US_UNIT\"]')").run();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('us_23h_trading_enabled', 'false')").run();
    const botsUnit = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();

    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: botsUnit,
      candidateQuotes: [realUsQuote],
      tossBal: { isMock: false, availableCash: 500000, availableUsd: 400, holdings: [] },
      usMarket: { isOpen: true, phase: 'DAY_MARKET', isFractionalOrderable: false, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: 'DAY_MARKET 차단 검증' }),
      nowIso: '2026-11-15T03:00:00.000Z',
    });
    assert.equal(executedCalls.length, 0);

    // whole-share US 오픈 포지션(-3% 손절 조건) 23h 비활성 시 PRE_MARKET 매도 차단 검증
    const openWhole = db.prepare("INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, status) VALUES (?, 'REAL', 'AAPL', '애플', 'ORD_WHOLE', 350000, 1, 350000, '2026-11-15T00:00:00.000Z', 'HOLDING')").run(bot1);
    db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, status, created_at) VALUES (?, 'REAL', 'AAPL', '애플', 'ORD_WHOLE', 1, 350000, 350000, 875, ?, 'OPEN', '2026-11-15T00:00:00.000Z')").run(bot1, openWhole.lastInsertRowid);

    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...realUsQuote, current_price: 300000, price: 300000 }],
      tossBal: { isMock: false, availableCash: 0, availableUsd: 0, holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 1, avgBuyPrice: 350000, currentPrice: 300000 }] },
      usMarket: { isOpen: true, phase: 'PRE_MARKET', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: false, regime: 'NEUTRAL_BOX', regimeMultiplier: 0, reason: '매도만 검사' }),
      nowIso: '2026-11-15T12:00:00.000Z',
    });
    assert.equal(executedCalls.length, 0); // 23h 비활성 시 PRE_MARKET 동안 whole-share 매도 차단
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('us_23h_trading_enabled', 'true')").run();

    // REGULAR 전환 시 whole-share 매도 집행 및 미국 0.25% 수수료(0% 거래세) 반영 확인
    const regularSellRes = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...realUsQuote, current_price: 300000, price: 300000 }],
      tossBal: { isMock: false, availableCash: 0, availableUsd: 0, holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 1, avgBuyPrice: 350000, currentPrice: 300000 }] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: false, regime: 'NEUTRAL_BOX', regimeMultiplier: 0, reason: '매도만 검사' }),
      nowIso: '2026-11-15T15:00:00.000Z',
    });
    assert.equal(regularSellRes.exitCount, 1);
    const closedTrade = db.prepare('SELECT * FROM trades WHERE id = ?').get(openWhole.lastInsertRowid);
    assert.equal(closedTrade.status, 'CLOSED');
    assert.equal(closedTrade.fee_and_tax, 875 + Math.round(300000 * 0.0025));
    assert.ok(String(closedTrade.sell_reason || '').includes('실전'));

    // 6-4) 422 insufficient-buying-power 발생 시 5분 쿨다운 작동 검증
    resetDbState();
    executedCalls.length = 0;
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = ?").run(bot1);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"US_FRACTIONAL\"]')").run();
    pythonBridge.executeOrder = async (req) => {
      executedCalls.push(req);
      throw new Error('422 insufficient-buying-power');
    };
    const commonArgs = {
      db,
      candidateQuotes: [realUsQuote],
      tossBal: { isMock: false, availableCash: 0, availableUsd: 15, holdings: [] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '쿨다운 검증' }),
    };

    const t0 = Date.parse('2026-11-16T15:00:00.000Z');
    await runRealTradingTrackWithSoftRouting({ ...commonArgs, allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(), nowIso: new Date(t0).toISOString() });
    assert.equal(executedCalls.length, 1);

    // 10초 뒤 재실행 -> 5분 쿨다운으로 API 호출 0회 추가
    await runRealTradingTrackWithSoftRouting({ ...commonArgs, allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(), nowIso: new Date(t0 + 10000).toISOString() });
    assert.equal(executedCalls.length, 1);

    // 6분 뒤 쿨다운 만료 -> 재호출 허용
    await runRealTradingTrackWithSoftRouting({ ...commonArgs, candidateQuotes: [{ ...realUsQuote, timestamp: t0 + 360000 }], allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(), nowIso: new Date(t0 + 360000).toISOString() });
    assert.equal(executedCalls.length, 2);
  } finally {
    pythonBridge.executeOrder = origExecuteOrder;
    tossClient.getMinFractionalOrderBudgetKrw = origGetMinFrac;
    tossClient.getExchangeRate = origGetFxRate;
    clearRealOrderCooldownsForTest();
  }
});

test('7. AiService CircuitBreaker Early Exit: 429 연속 3회로 OPEN 시 남은 모델 체인 즉시 중단', async () => {
  const origFetch = global.fetch;
  const origGetKeyInfo = AiService.getGeminiKeyInfo;
  const origCollectFact = AiService.collectRealTimeFactData;

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return {
      ok: false,
      status: 429,
      async json() {
        return { error: { code: 429, message: 'Quota exceeded' } };
      },
    };
  };
  AiService.getGeminiKeyInfo = () => ({ apiKey: 'test-dummy-gemini-key', keySource: 'test' });
  AiService.collectRealTimeFactData = async () => ({
    krPrice: 2500,
    kr20Ma: 2490,
    kr60Ma: 2480,
    krRegimeStatus: '횡보',
    usPrice: 500,
    us20Ma: 495,
    us60Ma: 490,
    usRegimeStatus: '상승',
    usdKrwRate: 1345,
    regimeStatus: 'NEUTRAL_BOX',
    krChangePct: 0.2,
    usChangePct: 0.4,
    newsCounts: { total: 0, bullish: 0, bearish: 0, neutral: 0 },
    newsItems: [],
    llmAlgoStatus: 'NEUTRAL_BOX',
    topQuotes: [],
    realPositions: [],
  });

  // 서킷 브레이커 상태 초기화
  for (const tier of ['FLASH', 'PRO']) {
    const cb = llmDecisionService.getCircuitBreaker(tier);
    cb.state = 'CLOSED';
    cb.failureCount = 0;
    cb.lastFailureTime = 0;
  }

  try {
    assert.ok(GEMINI_FLASH_MODEL_CHAIN.length > 3);
    assert.ok(GEMINI_PRO_MODEL_CHAIN.length > 3);

    await AiService.generateAiMarketAnalysis({ triggerType: 'MANUAL' });
    assert.equal(fetchCalls, 3);
    assert.equal(llmDecisionService.isCircuitOpen('FLASH'), true);

    await AiService.generateAiMarketAnalysis({ triggerType: 'MANUAL' });
    assert.equal(fetchCalls, 3);

    fetchCalls = 0;
    await AiService.generateAiDeepAnalysis({ triggerType: 'AUTO', slotKey: 'test_pro_slot' });
    assert.equal(fetchCalls, 3);
    assert.equal(llmDecisionService.isCircuitOpen('PRO'), true);
  } finally {
    global.fetch = origFetch;
    AiService.getGeminiKeyInfo = origGetKeyInfo;
    AiService.collectRealTimeFactData = origCollectFact;
    for (const tier of ['FLASH', 'PRO']) {
      const cb = llmDecisionService.getCircuitBreaker(tier);
      cb.state = 'CLOSED';
      cb.failureCount = 0;
      cb.lastFailureTime = 0;
    }
  }
});

test('8. LLMDecisionService Prompt Truncation preserves JSON schema and normalizes missing symbol/market/reasoning before DB insert', async () => {
  resetDbState();
  db.prepare('DELETE FROM ai_trade_decisions').run();

  // 1) 긴 뉴스가 앞에 있어도 [평가 지침 및 규칙] 및 [응답 JSON 스키마] 꼬리 보존 확인
  const longNews = Array.from({ length: 120 }, (_, i) => `[기사 ${i}] ${'속보 '.repeat(30)}`).join('\n');
  const fullPrompt = `[시장 체제]\n정상\n\n[최근 수집 실시간 뉴스]\n${longNews}\n\n[평가 지침 및 규칙]\n1. 규칙\n\n[응답 JSON 스키마]\n{"decisions":[{"symbol":"AAPL","market":"US"}]}`;
  const truncated = llmDecisionService.optimizePromptTokens(fullPrompt, 7500);
  assert.ok(truncated.length <= 7500);
  assert.ok(truncated.includes('[평가 지침 및 규칙]'));
  assert.ok(truncated.includes('[응답 JSON 스키마]'));
  assert.ok(truncated.includes('"symbol":"AAPL"'));

  // 2) 다양한 키 누락·별칭·유효하지 않은 레코드 혼합 시 NOT NULL 오류 없이 정규화 저장 확인
  const candidates = [
    { code: '005930', name: '삼성전자', market: 'KR', isFractional: false },
    { code: '000660', name: 'SK하이닉스', market: 'KR', isFractional: false },
    { code: 'NVDA', name: '엔비디아', market: 'US', isFractional: true },
  ];
  llmDecisionService.saveDecisionsToDb(
    [
      { symbol: null, stock_name: '삼성전자', action: 'buy', confidence: '84.6%', reasoning: null },
      { stock_code: '000660.KS', market: '', action: 'HOLD', confidence: null, reason: '보합세 관망' },
      { ticker: 'NVDA', name: '엔비디아', action: 'STRONG_BUY', sentiment_score: 6.5 },
      { symbol: null, name: null, action: 'HOLD', reasoning: '식별 불가 레코드' },
    ],
    'FLASH',
    {},
    candidates
  );

  const rows = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id ASC').all();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].symbol, '005930');
  assert.equal(rows[0].stock_name, '삼성전자');
  assert.equal(rows[0].market, 'KR');
  assert.equal(rows[0].action, 'BUY');
  assert.equal(rows[0].confidence, 85);
  assert.ok(rows[0].reasoning.length > 0);

  assert.equal(rows[1].symbol, '000660');
  assert.equal(rows[1].stock_name, 'SK하이닉스');
  assert.equal(rows[1].market, 'KR');
  assert.equal(rows[1].reasoning, '보합세 관망');

  assert.equal(rows[2].symbol, 'NVDA');
  assert.equal(rows[2].market, 'US');
  assert.equal(rows[2].action, 'BUY');
  assert.equal(rows[2].suggested_order_type, 'AMOUNT_FRACTIONAL');

  // 3) _evaluateWithModel 전체 흐름에서도 정규화된 결과를 저장·반환 확인
  const origCallDefense = llmDecisionService.callGeminiApiWithDefense;
  const origLoadConfig = llmDecisionService.loadGeminiConfig;
  try {
    llmDecisionService.loadGeminiConfig = () => ({ geminiApiKey: 'test-key', candidateChain: ['gemini-flash-lite-latest'], modelType: 'FLASH' });
    llmDecisionService.callGeminiApiWithDefense = async () => ({
      success: true,
      usedModel: 'gemini-flash-lite-latest',
      parsed: {
        market_regime: 'NEUTRAL_BOX',
        decisions: [
          { stock_name: '삼성전자', action: 'BUY', confidence: 78, reason: '반도체 수급 양호' },
          { code: 'AAPL', action: 'HOLD', confidence: 60 },
          { symbol: undefined, action: 'HOLD' },
        ],
      },
    });

    const returned = await llmDecisionService.evaluateFlashSignals(candidates, { triggerType: 'AUTO', slotLabel: 'test' });
    assert.equal(returned.length, 2);
    assert.equal(returned[0].symbol, '005930');
    assert.equal(returned[1].symbol, 'AAPL');
    assert.equal(returned[1].market, 'US');
    assert.ok(returned[1].reasoning.length > 0);

    const totalCount = db.prepare('SELECT COUNT(*) AS cnt FROM ai_trade_decisions').get().cnt;
    assert.equal(totalCount, 5);
  } finally {
    llmDecisionService.callGeminiApiWithDefense = origCallDefense;
    llmDecisionService.loadGeminiConfig = origLoadConfig;
  }
});

test('9. LLMDecisionService caps/skips huge 429 retryDelay and immediately falls back to next candidate model', async () => {
  const origFetch = global.fetch;
  const origLoadConfig = llmDecisionService.loadGeminiConfig;
  const calledModels = [];

  for (const tier of ['FLASH', 'PRO']) {
    const cb = llmDecisionService.getCircuitBreaker(tier);
    cb.reset();
  }

  try {
    llmDecisionService.loadGeminiConfig = () => ({
      geminiApiKey: 'test-key',
      candidateChain: ['gemini-3-flash-preview', 'gemini-flash-lite-latest'],
      modelType: 'PRO',
    });

    global.fetch = async (url) => {
      const m = String(url).match(/models\/([^:]+):generateContent/);
      const modelName = m ? m[1] : 'unknown';
      calledModels.push(modelName);
      if (modelName === 'gemini-3-flash-preview') {
        return {
          ok: false,
          status: 429,
          async text() {
            return JSON.stringify({
              error: {
                code: 429,
                details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '25168s' }],
              },
            });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            candidates: [{
              content: {
                parts: [{ text: JSON.stringify({ market_regime: 'NEUTRAL_BOX', decisions: [] }) }],
              },
            }],
          };
        },
      };
    };

    const startedAt = Date.now();
    const res = await llmDecisionService.callGeminiApiWithDefense('test prompt', 'PRO');
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.success, true);
    assert.equal(res.usedModel, 'gemini-flash-lite-latest');
    assert.deepEqual(calledModels, ['gemini-3-flash-preview', 'gemini-flash-lite-latest']);
    assert.ok(elapsedMs < 2000, `장시간 retryDelay 대기 없이 즉시 폴백해야 함 (${elapsedMs}ms)`);
  } finally {
    global.fetch = origFetch;
    llmDecisionService.loadGeminiConfig = origLoadConfig;
    for (const tier of ['FLASH', 'PRO']) {
      llmDecisionService.getCircuitBreaker(tier).reset();
    }
  }
});

test('10. Scheduler smart cache extends briefings/decisions without losing baseline snapshot & syncs NewsService first', async () => {
  resetDbState();
  db.prepare('DELETE FROM ai_market_briefings').run();
  db.prepare('DELETE FROM ai_news_briefings').run();
  db.prepare('DELETE FROM ai_trade_decisions').run();
  db.prepare('DELETE FROM stock_news').run();

  const origCollectFact = AiService.collectRealTimeFactData;
  const origGenMarket = AiService.generateAiMarketAnalysis;
  const origEvalFlash = llmDecisionService.evaluateFlashSignals;
  const origNewsService = schedulerService.newsService;
  const origLastFlashFact = schedulerService.lastFlashFactCheck;
  const origLastFlashSlot = schedulerService.lastFlashSlotKey;
  const origFetch = global.fetch;

  let newsSyncCalls = 0;
  let llmCalls = 0;
  let mockNewsTotal = 100;
  let mockUsPrice = 500.0;

  try {
    // Seed initial briefing & decision so cache extension has prior records
    AiService.insertBriefingRecord(db, {
      model: 'gemini-flash-lite-latest',
      triggerType: 'AUTO',
      analysisType: 'FLASH_30M',
      briefingText: '## 1. 기존 브리핑 본문\n- 테스트 내용',
      fact: {
        krPrice: 2600,
        kr20Ma: 2590,
        kr60Ma: 2580,
        kr20Diff: '0.39',
        kr60Diff: '0.78',
        isKrHoldCash: false,
        krRegimeStatus: 'NORMAL',
        usPrice: 500.0,
        us20Ma: 495.0,
        us60Ma: 492.0,
        us20Diff: '1.01',
        us60Diff: '1.63',
        isUsHoldCash: false,
        usRegimeStatus: 'NORMAL',
        usdKrwRate: 1345,
        usOrderable: '100.00',
        regimeStatus: 'NORMAL',
        newsCounts: { total: 100, bullish: 40, bearish: 20, neutral: 40 },
        llmAlgoStatus: {},
      },
    });
    db.prepare(`
      INSERT INTO ai_trade_decisions (
        symbol, stock_name, market, action, confidence, sentiment_score,
        reasoning, model_type, model_tier, created_at
      ) VALUES ('NVDA', '엔비디아', 'US', 'HOLD', 60, 0.5, '관망', 'FLASH', 'FLASH_30M', ?)
    `).run(new Date().toISOString());

    const testNewsService = new NewsService(() => db);
    global.fetch = async () => ({ ok: false, status: 503 });
    const firstFetch = await testNewsService.fetchAndSaveNews();
    assert.ok(firstFetch.total > 0);
    const secondFetch = await testNewsService.fetchAndSaveNews({ minIntervalMs: 60000 });
    assert.equal(secondFetch.skipped, true);

    schedulerService.setNewsService({
      async fetchAndSaveNews() {
        newsSyncCalls += 1;
        return { total: 0, inserted: 0 };
      },
    });
    schedulerService.lastFlashFactCheck = {
      krPrice: 2600,
      usPrice: 500.0,
      krRegimeStatus: 'NORMAL',
      usRegimeStatus: 'NORMAL',
      newsCount: 100,
      timestamp: Date.now() - 10 * 60 * 1000,
    };
    schedulerService.lastFlashSlotKey = '2026-11-17_14:30_FLASH';

    AiService.collectRealTimeFactData = async () => ({
      krPrice: 2600,
      kr20Ma: 2590,
      kr60Ma: 2580,
      krRegimeStatus: 'NORMAL',
      usPrice: mockUsPrice,
      us20Ma: 495.0,
      us60Ma: 492.0,
      usRegimeStatus: 'NORMAL',
      usdKrwRate: 1345,
      regimeStatus: 'NORMAL',
      newsCounts: { total: mockNewsTotal, bullish: 40, bearish: 20, neutral: 40 },
    });
    AiService.generateAiMarketAnalysis = async () => { llmCalls += 1; };
    llmDecisionService.evaluateFlashSignals = async () => [];

    // 1) 15:00 슬롯: 지수 0.2% 변동 + 신규뉴스 2건 -> 스마트 캐시 스킵이지만 브리핑/뉴스브리핑/시각은 연장 기록됨
    mockUsPrice = 501.0;
    mockNewsTotal = 102;
    await schedulerService.refreshFlashDecisions({
      triggerType: 'AUTO',
      slotKey: '2026-11-17_15:00_FLASH',
      slotLabel: '15:00',
    });

    assert.equal(newsSyncCalls, 1);
    assert.equal(llmCalls, 0);
    assert.equal(schedulerService.lastFlashFactCheck.newsCount, 100, '스킵 시 기준 스냅샷 newsCount를 덮어쓰지 않아야 함');

    const cachedBriefings = db.prepare('SELECT * FROM ai_market_briefings ORDER BY id ASC').all();
    assert.equal(cachedBriefings.length, 2);
    assert.ok(cachedBriefings[1].model.includes('캐시연장'));
    assert.ok(cachedBriefings[1].briefing_text.includes('15:00 스마트 캐시 연장'));
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM ai_news_briefings').get().cnt, 2);
    assert.equal(db.prepare("SELECT execution_status FROM ai_trade_decisions ORDER BY id DESC LIMIT 1").get().execution_status, 'CACHED');

    // 2) 다음 15:30 슬롯: 누적 +4건(100 -> 104 >= 3)이면 기준 스냅샷이 유지되어 정상 LLM 호출 발동
    mockNewsTotal = 104;
    await schedulerService.refreshFlashDecisions({
      triggerType: 'AUTO',
      slotKey: '2026-11-17_15:30_FLASH',
      slotLabel: '15:30',
    });
    assert.equal(newsSyncCalls, 2);
    assert.equal(llmCalls, 1);
    assert.equal(schedulerService.lastFlashFactCheck.newsCount, 104);

    // 3) 최대 캐시 유효시간(60분) 초과 시 변동 없어도 갱신 허용 확인
    const ageCheck = schedulerService.shouldSkipLLMCall({
      modelType: 'FLASH',
      currentFact: { krPrice: 2600, usPrice: 501.0, krRegimeStatus: 'NORMAL', usRegimeStatus: 'NORMAL' },
      newsCount: 104,
      nowMs: schedulerService.lastFlashFactCheck.timestamp + 61 * 60 * 1000,
    });
    assert.equal(ageCheck.shouldSkip, false);
  } finally {
    global.fetch = origFetch;
    AiService.collectRealTimeFactData = origCollectFact;
    AiService.generateAiMarketAnalysis = origGenMarket;
    llmDecisionService.evaluateFlashSignals = origEvalFlash;
    schedulerService.setNewsService(origNewsService);
    schedulerService.lastFlashFactCheck = origLastFlashFact;
    schedulerService.lastFlashSlotKey = origLastFlashSlot;
  }
});

test('11. PostgreSQL SQL 변환기(translateSql): 스칼라 MAX/MIN -> GREATEST/LEAST 변환 및 집계 함수 보존', () => {
  assert.equal(
    translateSql('UPDATE bots SET real_available_krw = MAX(0, real_available_krw - ?) WHERE bot_id = ?'),
    'UPDATE bots SET real_available_krw = GREATEST(0, real_available_krw - $1) WHERE bot_id = $2'
  );
  assert.equal(
    translateSql('SELECT MIN(100, MAX(0, score)) FROM t WHERE name = \'MAX(0, 1)\''),
    'SELECT LEAST(100, GREATEST(0, score)) FROM t WHERE name = \'MAX(0, 1)\''
  );
  // 단일 인자 집계 함수 및 중첩 함수(COALESCE 쉼표)는 절대 GREATEST로 오변환하지 않아야 함
  assert.equal(
    translateSql('SELECT MAX(id), MAX(COALESCE(profit_krw, 0)) FROM trades WHERE bot_id = ?'),
    'SELECT MAX(id), MAX(COALESCE(profit_krw, 0)) FROM trades WHERE bot_id = $1'
  );
});

test('12. 실전 봇 대기 상태(real_status_msg) 실시간 갱신: 레짐 방어 · 진입 탐색 · 국내주 예산부족 · 체결 메시지 보호', async () => {
  resetDbState();
  clearRealOrderCooldownsForTest();

  const botBreakout = 'bot_09_keltner_squeeze';
  const botTrend = 'bot_10_ma_pullback_swing';
  const botReversion = 'bot_06_envelope_sniper';

  const origExecuteOrder = pythonBridge.executeOrder;
  const origGetMinFrac = tossClient.getMinFractionalOrderBudgetKrw;
  const origGetFxRate = tossClient.getExchangeRate;

  try {
    tossClient.getMinFractionalOrderBudgetKrw = async () => 1345;
    tossClient.getExchangeRate = async () => 1345;
    pythonBridge.executeOrder = async (req) => ({ success: true, orderId: 'TORD_STATUS_TEST', filledQty: req?.qty || 0.006725, executionPrice: 200000 });

    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', ?)").run(JSON.stringify(['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']));
    // 11-1) BEARISH_DEFENSE 약세장 + 진입 시그널 없음 -> 기존 '선출' 및 만료 예약대기 문구가 실시간 대기 사유로 갱신
    db.prepare(`
      UPDATE bots
      SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5000, real_available_krw = 4380,
          real_status_msg = '주간 BREAKOUT 1위 선출 (가동 승계, 비중 33.4%)'
      WHERE bot_id = ?
    `).run(botBreakout);
    db.prepare(`
      UPDATE bots
      SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5000, real_available_krw = 4370,
          real_status_msg = '주간 TREND 1위 선출 (가동 승계, 비중 33.3%)'
      WHERE bot_id = ?
    `).run(botTrend);
    db.prepare(`
      UPDATE bots
      SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5000, real_available_krw = 4370,
          real_status_msg = '[⏳ 소수점 예약대기] [BULLISH_MOMENTUM x0.5] 매수예정: 엔비디아 $1.00'
      WHERE bot_id = ?
    `).run(botReversion);

    const flatQuote = {
      code: 'NVDA',
      symbol: 'NVDA',
      name: '엔비디아',
      market: 'US',
      isMock: false,
      isSyntheticCandles: false,
      current_price: 200000,
      price: 200000,
      open: 201000,
      ma5: 199000,
      ma20: 200000,
      ma60: 208000,
      prev_range: 1000,
      volume_ratio: 0.5,
      rsi14: 50,
    };

    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...flatQuote, timestamp: '2026-11-19T11:30:00Z' }],
      tossBal: { isMock: false, availableCash: 57, availableUsd: 9.81, holdings: [] },
      usMarket: { isOpen: true, phase: 'PRE_MARKET', isFractionalOrderable: false, exchangeRate: 1332 },
      evaluateGateFn: async () => ({
        allowNewBuy: false,
        regime: 'BEARISH_DEFENSE',
        regimeMultiplier: 0,
        reason: '[RegimeBlock] BEARISH_DEFENSE 약세 방어장',
      }),
      nowIso: '2026-11-19T11:30:00.000Z',
    });

    assert.ok(getBot(botBreakout).real_status_msg.includes('레짐 방어 대기'));
    assert.ok(getBot(botTrend).real_status_msg.includes('레짐 방어 대기'));
    assert.ok(getBot(botReversion).real_status_msg.includes('약세장 스나이핑 대기'));

    // 11-2) NEUTRAL_BOX 정상 탐색장 + 시그널 없음 -> '진입 조건 탐색 중'으로 전환
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...flatQuote, timestamp: '2026-11-19T11:31:00Z' }],
      tossBal: { isMock: false, availableCash: 57, availableUsd: 9.81, holdings: [] },
      usMarket: { isOpen: true, phase: 'PRE_MARKET', isFractionalOrderable: false, exchangeRate: 1332 },
      evaluateGateFn: async () => ({
        allowNewBuy: true,
        regime: 'NEUTRAL_BOX',
        regimeMultiplier: 1.0,
        reason: '정상 탐색',
      }),
      nowIso: '2026-11-19T11:31:00.000Z',
    });

    assert.ok(getBot(botBreakout).real_status_msg.includes('진입 조건 탐색 중'));
    assert.ok(getBot(botTrend).real_status_msg.includes('진입 조건 탐색 중'));

    // 11-3) 국내주 돌파 시그널 발생 + 봇 가용금(4,380원) < 종목 단가(93,700원) -> '예산 부족 대기' 표기
    resetDbState();
    clearRealOrderCooldownsForTest();
    db.prepare(`
      UPDATE bots
      SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5000, real_available_krw = 4380,
          real_status_msg = '주간 BREAKOUT 1위 선출 (가동 승계, 비중 33.4%)'
      WHERE bot_id = 'bot_01_volatility_breakout'
    `).run();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"KR_UNIT\"]')").run();

    const krBreakoutQuote = {
      hhmm: 1030, // 국내 정규장 예산 검증이 테스트 실행 시각에 영향받지 않도록 고정
      code: '041510',
      symbol: '041510',
      name: '에스엠',
      market: 'KR',
      isMock: false,
      isSyntheticCandles: false,
      current_price: 93700,
      price: 93700,
      open: 88000,
      prev_range: 1000,
      volume_ratio: 3.0,
      rsi14: 62,
    };

    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...krBreakoutQuote, timestamp: '2026-11-19T02:00:00Z' }],
      tossBal: { isMock: false, availableCash: 57, availableUsd: 9.81, holdings: [] },
      marketStatus: { kr: { phase: 'REGULAR' } },
      evaluateGateFn: async () => ({
        allowNewBuy: true,
        regime: 'BULLISH_MOMENTUM',
        regimeMultiplier: 1.0,
        reason: '강세장 허용',
      }),
      nowIso: '2026-11-19T02:00:00.000Z',
    });

    const krBotAfter = getBot('bot_01_volatility_breakout');
    assert.ok(krBotAfter.real_status_msg.includes('예산 부족 대기'), `실제 메시지: ${krBotAfter.real_status_msg}`);
    assert.ok(krBotAfter.real_status_msg.includes('에스엠'));

    // 11-4) 실제 매수 체결 직후 5분 이내에는 다음 탐색 주기가 체결 메시지를 덮어쓰지 않고 보존
    resetDbState();
    clearRealOrderCooldownsForTest();
    db.prepare(`
      UPDATE bots
      SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000
      WHERE bot_id = 'bot_01_volatility_breakout'
    `).run();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"US_FRACTIONAL\"]')").run();

    const usBuyQuote = {
      code: 'NVDA',
      symbol: 'NVDA',
      name: '엔비디아',
      market: 'US',
      isMock: false,
      isSyntheticCandles: false,
      current_price: 200000,
      price: 200000,
      currentPriceUsd: '148.70',
      exchangeRate: 1345,
      open: 190000,
      prev_range: 1000,
      volume_ratio: 3.0,
      rsi14: 60,
    };

    const execRes = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...usBuyQuote, timestamp: '2026-11-19T15:00:00Z' }],
      tossBal: { isMock: false, availableCash: 0, availableUsd: 50, holdings: [] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '체결 검증' }),
      nowIso: '2026-11-19T15:00:00.000Z',
    });
    assert.equal(execRes.entryCount, 1);
    const boughtMsg = getBot('bot_01_volatility_breakout').real_status_msg;
    assert.ok(boughtMsg.includes('Python 실전매수'));

    // 1분 뒤(보존 창 내) 후보 없음 사이클 -> 체결 메시지 유지
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...flatQuote, timestamp: '2026-11-19T15:01:00Z' }],
      tossBal: { isMock: false, availableCash: 0, availableUsd: 49, holdings: [] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: false, regime: 'BEARISH_DEFENSE', regimeMultiplier: 0, reason: '방어' }),
      nowIso: '2026-11-19T15:01:00.000Z',
    });
    assert.equal(getBot('bot_01_volatility_breakout').real_status_msg, boughtMsg);

    // 6분 뒤(보존 창 만료) -> 최신 대기 사유로 전환
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...flatQuote, timestamp: '2026-11-19T15:06:00Z' }],
      tossBal: { isMock: false, availableCash: 0, availableUsd: 49, holdings: [] },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: false, regime: 'BEARISH_DEFENSE', regimeMultiplier: 0, reason: '방어' }),
      nowIso: '2026-11-19T15:06:00.000Z',
    });
    assert.ok(getBot('bot_01_volatility_breakout').real_status_msg.includes('레짐 방어 대기'));
  } finally {
    pythonBridge.executeOrder = origExecuteOrder;
    tossClient.getMinFractionalOrderBudgetKrw = origGetMinFrac;
    tossClient.getExchangeRate = origGetFxRate;
    clearRealOrderCooldownsForTest();
  }
});

test('미국 개장 시 전일 캐시를 갱신하고 당일 봉 지연 중에는 분당 한 번 재조회한다', async t => {
  const testMode = process.env.AUTOSTOCK_TEST_MODE;
  t.after(() => { process.env.AUTOSTOCK_TEST_MODE = testMode; });
  // 실제 캐시 만료 정책을 사용하되 외부 응답은 아래에서 대체한다.
  process.env.AUTOSTOCK_TEST_MODE = '0';
  let now = Date.parse('2026-12-14T14:29:55Z');
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    const end = Date.parse(calls !== 3 ? '2026-12-11T14:30Z' : '2026-12-14T14:30Z');
    const timestamp = Array.from({ length: 65 }, (_, i) => end / 1000 - (64 - i) * 86400);
    const column = value => timestamp.map(() => value);
    const quote = [{ open: column(100), high: column(105), low: column(95), close: column(102), volume: column(300) }];
    return { ok: true, json: async () => ({ chart: { result: [{ timestamp, indicators: { quote } }] } }) };
  });
  const read = () => MarketService.buildEnrichedQuote({ code: 'TESTOPEN', market: 'US' },
    { currentPrice: 142800, exchangeRate: 1400 }, { nowMs: now });
  const reason = q => evaluatePureQuantAlgorithm({ strategy_type: 'MEAN_REVERSION' }, q).reason;
  const before = await read();
  assert.equal(before.open, null);
  now += 5000;
  const delayed = await read();
  assert.equal(calls, 2);
  const liquidity = quote => {
    const metrics = new Map();
    evaluatePureQuantAlgorithm({ strategy_type: 'MEAN_REVERSION', min_volume_krw: 1 }, quote,
      { onCondition: (name, passed) => metrics.set(name, passed) });
    return metrics.get('최소 거래대금');
  };
  assert.equal(liquidity(before), null);
  assert.equal(liquidity(delayed), null);
  assert.match(reason(before), /정규장 외/);
  assert.match(reason(delayed), /정규장 중.*시가.*저가/);
  now += 59000;
  assert.equal((await read()).low, null);
  assert.equal(calls, 2);
  now += 1000;
  const ready = await read();
  assert.equal(calls, 3);
  assert.equal(liquidity(ready), true);
  assert.deepEqual([ready.open, ready.high, ready.low], [140000, 147000, 133000]);
  now += 61000;
  await read();
  assert.equal(calls, 3);
  now += 600000;
  assert.equal((await read()).open, 140000);
  assert.equal(calls, 4);
});
