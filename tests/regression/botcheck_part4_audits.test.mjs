import test from 'node:test';
import assert from 'node:assert/strict';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase } = await import('../../backend/db/index.mjs');
const {
  SchedulerService,
  runRealTradingTrackWithSoftRouting,
  clearRealOrderCooldownsForTest,
} = await import('../../backend/services/scheduler_service.mjs');
const { openTradeAndPosition, closeTradeAndPosition } = await import('../../backend/common/trade_ledger.mjs');
const { reconcileLocalWithBroker } = await import('../../backend/common/pre_trade_guard.mjs');
const { executeProtectedRealOrder, pythonBridge } = await import('../../backend/services/trade_service.mjs');

const db = await initDatabase();

function resetState() {
  clearRealOrderCooldownsForTest();
  db.prepare('DELETE FROM bot_positions').run();
  db.prepare('DELETE FROM trades').run();
  db.prepare('DELETE FROM order_intents').run();
  db.prepare('DELETE FROM risk_guard_logs').run();
  db.prepare('DELETE FROM symbol_cooldowns').run();
  db.prepare('DELETE FROM ai_trade_decisions').run();
  db.prepare("UPDATE bots SET is_real_selected = 0, is_real_running = 0, real_allocated_capital = 0, real_available_krw = 0, real_status_msg = NULL").run();
}

function setRegimeFilter({ krAction = 'NORMAL', usAction = 'NORMAL', krRisk = 0, usRisk = 0 } = {}) {
  db.prepare(`
    UPDATE market_regime_filter
    SET kr_recommended_action = ?, us_recommended_action = ?, kr_risk_alert = ?, us_risk_alert = ?,
        recommended_action = 'NORMAL', risk_alert = 0
    WHERE id = 1
  `).run(krAction, usAction, krRisk, usRisk);
}

test('Audit Round 2: P0-1/P0-2/P0-3/P1-1/P1-2/P1-3/P1-4/P2-1/P2-2 comprehensive regression suite', async () => {
  resetState();
  const { translateSql, initSqliteSchema } = await import('../../backend/db/index.mjs');
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  const { BudgetService } = await import('../../backend/services/budget_service.mjs');
  const { tossClient } = await import('../../backend/services/market_service.mjs');
  const { createOrderIntent, updateOrderIntentStatus, reconcileTimeoutOrderIntents } = await import('../../backend/common/risk_guard.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../../backend/services/scheduler_service.mjs');

  // [P2-1] translateSql: 3-arg MAX/MIN -> GREATEST/LEAST & IFNULL -> COALESCE (preserving string literals)
  const translated = translateSql("SELECT MAX(a, b, c), MIN(x, y, z), IFNULL(col1, 0), 'MAX(1,2) IFNULL(a,b)' AS lit FROM tbl WHERE id = ?");
  assert.ok(translated.includes('GREATEST(a, b, c)'), translated);
  assert.ok(translated.includes('LEAST(x, y, z)'), translated);
  assert.ok(translated.includes('COALESCE(col1, 0)'), translated);
  assert.ok(translated.includes("'MAX(1,2) IFNULL(a,b)'"), translated);
  assert.ok(translated.includes('WHERE id = $1'), translated);

  // [P1-2] CLOSED trades with NULL settlement fields are logged to ledger_audit_logs instead of fabricating 0-PnL
  db.prepare(`
    INSERT INTO trades (id, bot_id, trade_mode, stock_code, stock_name, buy_price, buy_qty, buy_amount, buy_date, sell_date, status, sell_reason)
    VALUES (999001, 'bot_02_inst_dual_momentum', 'REAL', 'MSFT', '마이크로소프트', 731258, 0.004622, 3380, '2026-11-10T14:30:00.957Z', '2026-11-10T14:30:07.498Z', 'CLOSED', '[토스잔고동기화] 기존 포지션 종료 정합성 보정')
  `).run();
  initSqliteSchema(db);
  const auditedTrade = db.prepare('SELECT * FROM trades WHERE id = 999001').get();
  assert.equal(auditedTrade.profit_krw, null);
  const auditRow = db.prepare("SELECT * FROM ledger_audit_logs WHERE trade_id = 999001 AND audit_type = 'MISSING_SELL_PNL'").get();
  assert.ok(auditRow, '결손 청산 레코드가 ledger_audit_logs에 감사 기록되어야 합니다');

  // [P0-1] SELL error containing '잔고', '보유', or '404' MUST NOT force-close position when broker still holds the stock
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const { positionId: p01PosId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'ORD_P01_HOLDING',
    price: 300000,
    qty: 0.01,
    amount: 3000,
    buyDate: '2026-11-20T10:00:00.000Z',
  });
  const origExecP01 = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => {
    throw new Error('토스 잔고 조회 게이트웨이 일시 오류 (HTTP 404)');
  };
  try {
    const allBotsP01 = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: allBotsP01,
      activeRealBots: allBotsP01.filter((b) => Number(b.is_real_selected) === 1),
      candidateQuotes: [
        { code: 'AAPL', name: '애플', market: 'US', current_price: 270000, isMock: false, ma5: 290000, ma20: 295000, rsi14: 45, candles: [] },
      ],
      tossBal: {
        isMock: false,
        holdingsVerified: true,
        holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 300000, currentPrice: 270000, unrealizedProfitPct: -10.0 }],
      },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
      nowIso: '2026-11-22T04:00:00.000Z',
    });
    const stillOpenPos = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(p01PosId);
    assert.equal(stillOpenPos.status, 'OPEN', 'Position must remain OPEN when broker still holds it despite 404/잔고 error');
  } finally {
    pythonBridge.executeOrder = origExecP01;
  }

  // [P0-2] executeManualTrade:
  // 1) Unknown stockCode on BUY throws error instead of buying Samsung Electronics (005930)
  await assert.rejects(
    () => TradeService.executeManualTrade({ botId: 'bot_06_envelope_sniper', side: 'BUY', stockCode: 'UNKNOWN_TICKER_999' }),
    /지원하지 않거나 후보군에 등록되지 않은 매수 종목코드/
  );

  // 2) Multi-position bot SELL by stockCode without positionId sells the exact requested stockCode
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 500000, real_available_krw = 500000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'ORD_MULTI_AAPL',
    price: 300000,
    qty: 0.01,
    amount: 3000,
    buyDate: '2026-11-20T01:00:00.000Z',
  });
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'SBUX',
    stockName: '스타벅스',
    orderNo: 'ORD_MULTI_SBUX',
    price: 140000,
    qty: 0.02,
    amount: 2800,
    buyDate: '2026-11-20T02:00:00.000Z',
  });

  const origExecP02 = pythonBridge.executeOrder;
  const origBalP02 = tossClient.getAccountBalance;
  const origPriceP02 = tossClient.getCurrentPrice;
  const executedManualOrders = [];
  pythonBridge.executeOrder = async (params) => {
    executedManualOrders.push(params);
    return { success: true, filledQty: params.side === 'SELL' ? params.quantity : 0.05, orderId: `TORD_MANUAL_${params.symbol}_${params.side}` };
  };
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    holdingsVerified: true,
    availableCash: 100000,
    availableUsd: 100,
    usdRate: 1350,
    autoFxEnabled: true,
    holdings: [
      { stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 300000, currentPrice: 305000 },
      { stockCode: 'SBUX', stockName: '스타벅스', qty: 0.02, avgBuyPrice: 140000, currentPrice: 142000 },
    ],
  });
  tossClient.getCurrentPrice = async (sym) => ({
    currentPrice: sym === 'NVDA' ? 200000 : (sym === 'AAPL' ? 305000 : 142000),
    currentPriceUsd: sym === 'NVDA' ? 148.15 : (sym === 'AAPL' ? 225.92 : 105.18),
    exchangeRate: 1350,
    isMock: false,
  });
  try {
    await TradeService.executeManualTrade({
      botId: 'bot_06_envelope_sniper',
      side: 'SELL',
      stockCode: 'AAPL',
    });
    assert.equal(executedManualOrders.length, 1);
    assert.equal(executedManualOrders[0].symbol, 'AAPL');
    const aaplPos = db.prepare("SELECT status FROM bot_positions WHERE order_no = 'ORD_MULTI_AAPL'").get();
    const sbuxPos = db.prepare("SELECT status FROM bot_positions WHERE order_no = 'ORD_MULTI_SBUX'").get();
    assert.equal(aaplPos.status, 'CLOSED', 'AAPL should be sold');
    assert.equal(sbuxPos.status, 'OPEN', 'SBUX must remain OPEN');

    // 3) Manual BUY US stock when combined cash (100,000 KRW + $100 = 235,000 KRW) >= unitPrice (200,000 KRW),
    // but neither USD ($100 < $148.15) nor KRW (100,000 < 210,000) covers 1 share -> must fall back to US_FRACTIONAL
    db.prepare('DELETE FROM symbol_cooldowns').run();
    db.prepare('DELETE FROM order_intents').run();
    db.prepare("INSERT INTO system_settings (key, value) VALUES ('purchase_priority', '[\"US_UNIT\",\"US_FRACTIONAL\",\"KR_UNIT\"]') ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value").run();
    executedManualOrders.length = 0;
    const buyManualRes = await TradeService.executeManualTrade({
      botId: 'bot_06_envelope_sniper',
      side: 'BUY',
      stockCode: 'NVDA',
    });
    assert.equal(buyManualRes.success, true);
    assert.ok(buyManualRes.message.includes('소수점'), `Expected fractional fallback, got: ${buyManualRes.message}`);
    assert.ok(Number(executedManualOrders[0].orderAmount) > 0, 'Expected fractional USD orderAmount');
  } finally {
    pythonBridge.executeOrder = origExecP02;
    tossClient.getAccountBalance = origBalP02;
    tossClient.getCurrentPrice = origPriceP02;
  }

  // [P0-3] BudgetService.saveBudgetSettings forces 0 real budget on deselected bots
  db.prepare("UPDATE bots SET is_real_selected = 0, real_allocated_capital = 0, real_available_krw = 0 WHERE bot_id = 'bot_01_volatility_breakout'").run();
  db.prepare("UPDATE bots SET is_real_selected = 1, real_allocated_capital = 10000, real_available_krw = 10000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const origBalP03 = tossClient.getAccountBalance;
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    availableCash: 20000,
    availableUsd: 0,
    totalCashKrw: 20000,
    usdRate: 1350,
    holdings: [],
  });
  try {
    await BudgetService.saveBudgetSettings({
      virtualTotalBudget: 10000000,
      realTotalBudget: 18000,
      botAllocations: [
        { bot_id: 'bot_01_volatility_breakout', ratio: 50 },
        { bot_id: 'bot_06_envelope_sniper', ratio: 50 },
      ],
    });
    const deselectedBot = db.prepare("SELECT real_allocation_ratio, real_allocated_capital, real_available_krw FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
    assert.equal(Number(deselectedBot.real_allocation_ratio), 0);
    assert.equal(Number(deselectedBot.real_allocated_capital), 0);
    assert.equal(Number(deselectedBot.real_available_krw), 0);
  } finally {
    tossClient.getAccountBalance = origBalP03;
  }

  // [P1-1] TradeService.getPositions({ mode: 'REAL' }) falls back to local DB when holdingsVerified === false
  resetState();
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'ORD_P11_NVDA',
    price: 200000,
    qty: 0.05,
    amount: 10000,
    buyDate: '2026-11-21T01:00:00.000Z',
  });
  const origBalP11 = tossClient.getAccountBalance;
  const origPriceP11 = tossClient.getCurrentPrice;
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    holdingsVerified: false,
    usdCashVerified: true,
    krwCashVerified: false,
    availableCash: 0,
    availableUsd: 10,
    holdings: [],
  });
  tossClient.getCurrentPrice = async () => ({ currentPrice: 210000, isMock: false });
  try {
    const realPositions = await TradeService.getPositions({ mode: 'REAL' });
    assert.equal(realPositions.length, 1, 'Must fall back to local DB open position when holdingsVerified === false');
    assert.equal(realPositions[0].stock_code, 'NVDA');
  } finally {
    tossClient.getAccountBalance = origBalP11;
    tossClient.getCurrentPrice = origPriceP11;
  }

  // [P1-3] syncRealHoldingsWithDb recovers CONFIRMED/LEDGER_SYNC_FAILED BUY intent even within 120s of a previous CLOSE,
  // and reconcileTimeoutOrderIntents confirms TIMEOUT_UNKNOWN BUY when broker holding qty > existing local open qty
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_09_keltner_squeeze'").run();
  const { positionId: recentClosePosId, tradeId: recentCloseTradeId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'TSLA',
    stockName: '테슬라',
    orderNo: 'ORD_OLD_TSLA',
    price: 450000,
    qty: 0.01,
    amount: 4500,
    buyDate: '2026-11-22T04:00:00.000Z',
  });
  closeTradeAndPosition(db, {
    positionId: recentClosePosId,
    tradeId: recentCloseTradeId,
    sellOrderNo: 'SELL_OLD_TSLA',
    sellPrice: 455000,
    sellQty: 0.01,
    sellAmount: 4550,
    sellDate: '2026-11-22T05:00:00.000Z',
    profitKrw: 50,
    profitPct: 1.11,
    sellReason: '정상 청산',
  });
  const buyIntentAfterClose = createOrderIntent(db, {
    botId: 'bot_09_keltner_squeeze',
    symbol: 'TSLA',
    side: 'BUY',
    market: 'US',
    requestedQty: 0.02,
    requestedAmountKrw: 9000,
    reason: '재진입 매수',
    nowIso: '2026-11-22T05:00:15.000Z',
  });
  updateOrderIntentStatus(db, buyIntentAfterClose.clientOrderId, {
    status: 'LEDGER_SYNC_FAILED',
    brokerOrderId: 'BRK_RECOVER_TSLA_1',
    nowIso: '2026-11-22T05:00:16.000Z',
  });

  const scheduler = new SchedulerService();
  const activeRealBotsP13 = db.prepare("SELECT * FROM bots WHERE is_real_selected = 1").all();
  await scheduler.syncRealHoldingsWithDb(
    db,
    activeRealBotsP13,
    {
      isMock: false,
      holdingsVerified: true,
      holdings: [{ stockCode: 'TSLA', stockName: '테슬라', qty: 0.02, avgBuyPrice: 450000, currentPrice: 452000 }],
    },
    '2026-11-22T05:00:20.000Z'
  );
  const recoveredPos = db.prepare("SELECT * FROM bot_positions WHERE stock_code = 'TSLA' AND status = 'OPEN'").get();
  assert.ok(recoveredPos, 'LEDGER_SYNC_FAILED buy intent must be recovered even within 120s of a prior close');
  assert.equal(recoveredPos.bot_id, 'bot_09_keltner_squeeze');
  assert.equal(recoveredPos.order_no, 'BRK_RECOVER_TSLA_1');

  // Additional BUY timeout reconciliation when holding qty increases from 0.02 -> 0.05
  const addBuyIntent = createOrderIntent(db, {
    botId: 'bot_09_keltner_squeeze',
    symbol: 'TSLA',
    side: 'BUY',
    market: 'US',
    requestedQty: 0.03,
    requestedAmountKrw: 13500,
    reason: '추가 매수',
    nowIso: '2026-11-22T05:01:00.000Z',
  });
  updateOrderIntentStatus(db, addBuyIntent.clientOrderId, {
    status: 'TIMEOUT_UNKNOWN',
    nowIso: '2026-11-22T05:01:05.000Z',
  });
  const recRes = await reconcileTimeoutOrderIntents(db, {
    tossBal: {
      isMock: false,
      holdingsVerified: true,
      holdings: [{ stockCode: 'TSLA', stockName: '테슬라', qty: 0.05, avgBuyPrice: 450000, currentPrice: 452000 }],
    },
    nowIso: '2026-11-22T05:01:10.000Z',
  });
  assert.equal(recRes.confirmed, 1, 'Increased broker qty above local open qty must confirm TIMEOUT_UNKNOWN buy intent');

  // [P2-2] US_UNIT availableUsCash <= 0 sets budgetShortageCandidate ([💸 예산 부족 대기]),
  // and market mismatch with priorityList sets [⏸️ 우선순위 설정 스킵]
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 0, real_available_krw = 0 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const botP22 = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  await executeDefaultPriorityRealBuyForTest({
    db,
    realBot: botP22,
    entryCandidates: [
      { stock: { code: 'AAPL', name: '애플', market: 'US', current_price: 300000, currentPriceUsd: 222.22, exchangeRate: 1350, isMock: false }, market: 'US', quantSig: { score: 95, shouldBuy: true, reason: 'US' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 300000 },
    ],
    priorityList: ['US_UNIT'],
    remainingCap: 0,
    krHalt: false,
    krMult: 1,
    krHeldCount: 0,
    MAX_KR_SLOTS: 2,
    usHalt: false,
    usMult: 1,
    usHeldCount: 0,
    MAX_US_SLOTS: 2,
    tossBal: { isMock: false, cashVerified: true, krwCashVerified: true, usdCashVerified: true, holdingsVerified: true, availableCash: 0, availableUsd: 0, usdRate: 1350, holdings: [] },
    marketStatus: { kr: { phase: 'REGULAR' } },
    usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
    defaultUsdRate: 1350,
    minFractionalKrw: 1350,
    pendingBotSellMsgs: new Map(),
    reservedSymbolsInCycle: new Set(),
    nowIso: '2026-11-22T06:00:00.000Z',
  });
  const msgShortage = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.ok(String(msgShortage.real_status_msg).includes('[💸 예산 부족 대기]'), msgShortage.real_status_msg);

  await executeDefaultPriorityRealBuyForTest({
    db,
    realBot: botP22,
    entryCandidates: [
      { stock: { code: '005930', name: '삼성전자', market: 'KR', current_price: 55000, isMock: false }, market: 'KR', quantSig: { score: 95, shouldBuy: true, reason: 'KR' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 55000 },
    ],
    priorityList: ['US_UNIT', 'US_FRACTIONAL'],
    remainingCap: 100000,
    krHalt: false,
    krMult: 1,
    krHeldCount: 0,
    MAX_KR_SLOTS: 2,
    usHalt: false,
    usMult: 1,
    usHeldCount: 0,
    MAX_US_SLOTS: 2,
    tossBal: { isMock: false, cashVerified: true, krwCashVerified: true, usdCashVerified: true, holdingsVerified: true, availableCash: 100000, availableUsd: 100, usdRate: 1350, holdings: [] },
    marketStatus: { kr: { phase: 'REGULAR' } },
    usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
    defaultUsdRate: 1350,
    minFractionalKrw: 1350,
    pendingBotSellMsgs: new Map(),
    reservedSymbolsInCycle: new Set(),
    nowIso: '2026-11-22T06:05:00.000Z',
  });
  const msgPrioSkip = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.ok(String(msgPrioSkip.real_status_msg).includes('[⏸️ 우선순위 설정 스킵]'), msgPrioSkip.real_status_msg);

  // [P1-4] Non-candidate open position (e.g. TOSS_SYNC_AMZN) is dynamically enriched with technical indicators via appendOpenPositionQuotes
  resetState();
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AMZN',
    stockName: '아마존',
    orderNo: 'TOSS_SYNC_AMZN',
    price: 280000,
    qty: 0.01,
    amount: 2800,
    buyDate: '2026-11-22T06:10:00.000Z',
  });
  const origPriceP14 = tossClient.getCurrentPrice;
  tossClient.getCurrentPrice = async (code) => ({
    code,
    currentPrice: 285000,
    currentPriceUsd: 211.11,
    exchangeRate: 1350,
    isMock: false,
  });
  try {
    const quotesList = [];
    await scheduler.appendOpenPositionQuotes(db, quotesList);
    const amznQuote = quotesList.find((q) => q.code === 'AMZN');
    assert.ok(amznQuote, 'Non-candidate open position AMZN must be appended to candidateQuotes');
    assert.equal(amznQuote.current_price, 285000);
    assert.ok(typeof amznQuote.ma5 === 'number' && amznQuote.ma5 > 0, 'AMZN quote must include computed ma5');
    assert.ok(typeof amznQuote.rsi14 === 'number', 'AMZN quote must include computed rsi14');
  } finally {
    tossClient.getCurrentPrice = origPriceP14;
  }
});

test('10th Audit P0-1, P0-2, P0-3, P1-1..P1-5, P2-1..P2-3: 원장 단가/수량/봇ID 동기화, 120초 내 매도 타임아웃 손익 복원, Ollama 허위 만장일치 차단, 합성 보정 행 승률 제외, 한·미 분리 체제 판정, PG 백업 DELETE 미러링', async () => {
  resetState();
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  const { AiService } = await import('../../backend/services/ai_service.mjs');
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  const { reconcileLocalWithBroker } = await import('../../backend/common/pre_trade_guard.mjs');
  const { createOrderIntent, updateOrderIntentStatus, reconcileTimeoutOrderIntents } = await import('../../backend/common/risk_guard.mjs');
  const { syncPgToSqliteBackup } = await import('../../backend/db/pg_sync.mjs');
  const { TossClient } = await import('../../backend/common/toss_client.mjs');
  const os = await import('node:os');
  const path = (await import('node:path')).default;
  const fs = (await import('node:fs')).default;
  const { execFileSync } = await import('node:child_process');
  const { createRequire } = await import('node:module');
  const scheduler = new SchedulerService();

  // 1) [P0-1 & P1-5] reconcileLocalWithBroker + syncRealHoldingsWithDb + closeTradeAndPosition 시 trades와 bot_positions의 단가/수량/원금/bot_id 100% 일치
  const openedP01 = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'REAL_NVDA_P01',
    price: 201943,
    qty: 0.010988,
    amount: 2219,
    buyFee: 5,
    buyDate: '2026-11-22T01:00:00.000Z',
  });
  // 인위적으로 trades의 bot_id와 buy_amount를 다르게 만들어 불일치 상황 재현
  db.prepare("UPDATE trades SET bot_id = 'bot_02_inst_dual_momentum', buy_amount = 2100 WHERE id = ?").run(openedP01.tradeId);
  await reconcileLocalWithBroker({
    db,
    tossBal: {
      isMock: false,
      holdingsVerified: true,
      holdings: [{ stockCode: 'NVDA', stockName: '엔비디아', qty: 0.0112, avgBuyPrice: 209874 }],
    },
    nowIso: '2026-11-22T01:00:05.000Z',
  });
  const syncedTradeBeforeClose = db.prepare('SELECT * FROM trades WHERE id = ?').get(openedP01.tradeId);
  const syncedPosBeforeClose = db.prepare('SELECT * FROM bot_positions WHERE id = ?').get(openedP01.positionId);
  assert.equal(syncedTradeBeforeClose.bot_id, 'bot_06_envelope_sniper');
  assert.equal(Number(syncedTradeBeforeClose.buy_price), Number(syncedPosBeforeClose.avg_buy_price));
  assert.equal(Number(syncedTradeBeforeClose.buy_qty), Number(syncedPosBeforeClose.qty));
  assert.equal(Number(syncedTradeBeforeClose.buy_amount), Number(syncedPosBeforeClose.buy_amount));

  // 환율 변동만 발생하고 수량 변동이 없을 때(정상 실주문) avg_buy_price가 buy_amount와 따로 놀지 않는지 검증
  scheduler.syncRealHoldingsWithDb(
    db,
    [],
    {
      isMock: false,
      holdingsVerified: true,
      holdings: [{ stockCode: 'NVDA', stockName: '엔비디아', qty: 0.0112, avgBuyPrice: 215000 }],
    },
    '2026-11-22T01:00:12.000Z'
  );
  const afterFxTickPos = db.prepare('SELECT * FROM bot_positions WHERE id = ?').get(openedP01.positionId);
  const afterFxTickTrade = db.prepare('SELECT * FROM trades WHERE id = ?').get(openedP01.tradeId);
  assert.equal(Number(afterFxTickPos.avg_buy_price), 209874);
  assert.equal(Number(afterFxTickTrade.buy_price), 209874);
  assert.equal(Number(afterFxTickPos.buy_amount), Number(afterFxTickTrade.buy_amount));

  closeTradeAndPosition(db, {
    positionId: openedP01.positionId,
    tradeId: openedP01.tradeId,
    sellOrderNo: 'SELL_NVDA_P01',
    sellPrice: 200606,
    sellQty: Number(afterFxTickPos.qty),
    sellAmount: 2202,
    feeAndTax: 10,
    profitKrw: 2202 - Number(afterFxTickPos.buy_amount) - 10,
    profitPct: -4.86,
    sellDate: '2026-11-22T01:01:00.000Z',
  });
  const closedTradeP01 = db.prepare('SELECT * FROM trades WHERE id = ?').get(openedP01.tradeId);
  assert.equal(
    Number(closedTradeP01.sell_amount) - Number(closedTradeP01.buy_amount) - Number(closedTradeP01.fee_and_tax),
    Number(closedTradeP01.profit_krw),
    'trades ledger identity sell_amount - buy_amount - fee_and_tax === profit_krw must hold'
  );

  // 2) [P0-2] 매수 후 30초(120초 유예 이내)에 발생한 매도 TIMEOUT_UNKNOWN이 브로커 체결되었을 때 EXTERNAL_MANUAL_CLOSE(0원)로 증발하지 않고 실제 손익 복원
  resetState();
  const buyTsP02 = '2026-11-22T02:00:00.000Z';
  const sellTsP02 = '2026-11-22T02:00:25.000Z';
  const openedP02 = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'TSLA',
    stockName: '테슬라',
    orderNo: 'BUY_TSLA_FAST',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyFee: 5,
    buyDate: buyTsP02,
  });
  const sellIntentP02 = createOrderIntent(db, {
    botId: 'bot_06_envelope_sniper',
    symbol: 'TSLA',
    side: 'SELL',
    market: 'US',
    requestedQty: 0.01,
    requestedAmountKrw: 5400,
    reason: '초단기 급등 익절',
    nowIso: sellTsP02,
  });
  updateOrderIntentStatus(db, sellIntentP02.clientOrderId, {
    status: 'TIMEOUT_UNKNOWN',
    errorMsg: 'Request timeout',
    nowIso: sellTsP02,
  });

  // 5초 뒤(매수 후 30초, 120초 유예 구간 내부) 다음 사이클: 브로커 잔고에서 TSLA는 이미 매도되어 사라짐
  const cycleNowP02 = '2026-11-22T02:00:30.000Z';
  const tossBalAfterSell = {
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    holdingsVerified: true,
    availableCash: 50000,
    availableUsd: 50,
    usdRate: 1350,
    holdings: [],
  };
  await reconcileTimeoutOrderIntents(db, {
    tossBal: tossBalAfterSell,
    orderStatusFn: null,
    nowIso: cycleNowP02,
  });
  scheduler.syncRealHoldingsWithDb(db, [], tossBalAfterSell, cycleNowP02);
  const posAfterP02 = db.prepare('SELECT * FROM bot_positions WHERE id = ?').get(openedP02.positionId);
  const tradeAfterP02 = db.prepare('SELECT * FROM trades WHERE id = ?').get(openedP02.tradeId);
  assert.equal(posAfterP02.status, 'CLOSED', 'Timed-out sell confirmed within 120s must close position immediately');
  assert.equal(tradeAfterP02.status, 'CLOSED');
  assert.ok(Number(tradeAfterP02.profit_krw) > 0, `Expected positive recovered profit, got ${tradeAfterP02.profit_krw}`);
  assert.ok(String(tradeAfterP02.sell_reason).includes('[원장복원]'), tradeAfterP02.sell_reason);

  // 3) [P0-3] 로컬 Ollama(symbol='MARKET') 구동 및 150분 경과 시 evaluateWithHybridLLM이 Pro를 Flash로 자기복제하지 않으며, 양쪽 모두 MARKET만 있을 때도 정상 합성
  resetState();
  const evalNowMs = Date.parse('2026-11-22T05:00:00.000Z');
  db.prepare(`
    INSERT INTO ai_trade_decisions (symbol, stock_name, market, action, confidence, sentiment_score, reasoning, model_type, model_tier, market_regime, avoid_tickers_json, created_at)
    VALUES
      ('005930', '삼성전자', 'KR', 'SELL', 88, -6.5, 'Pro 1시간 심층 매도 의견', 'PRO', 'GEMINI_PRO_60M', 'BEARISH_DEFENSE', '["005930","NVDA"]', '2026-11-22T04:30:00.000Z'),
      ('AAPL', '애플', 'US', 'SELL', 82, -4.0, 'Pro 애플 단기 조정 의견', 'PRO', 'GEMINI_PRO_60M', 'BEARISH_DEFENSE', '["005930","NVDA"]', '2026-11-22T04:30:00.000Z'),
      ('MARKET', '한·미 시장종합', 'GLOBAL', 'HOLD', 80, -35, 'Ollama 30분 약세 방어', 'FLASH', 'OLLAMA_QWEN3_30M', 'BEARISH_DEFENSE', '["005930","NVDA"]', '2026-11-22T04:50:00.000Z')
  `).run();

  const hybridP03 = TradeService.evaluateWithHybridLLM(
    [
      { code: 'AAPL', name: '애플', market: 'US' },
      { code: '005930', name: '삼성전자', market: 'KR' },
    ],
    { db, nowMs: evalNowMs }
  );
  const aaplHybrid = hybridP03.find((h) => h.symbol === 'AAPL');
  const secHybrid = hybridP03.find((h) => h.symbol === '005930');
  // AAPL은 Ollama avoid_tickers에 없으므로 Pro 단독(PRO_ONLY)이어야 하며 허위 CONSENSUS_SELL(자기복제)이면 안 됨
  assert.equal(aaplHybrid.consensusType, 'PRO_ONLY');
  assert.ok(!aaplHybrid.reasoning.includes('Flash: Pro 애플 단기 조정 의견'), aaplHybrid.reasoning);
  // 005930은 Ollama avoid_tickers에도 포함되어 있으므로 실제 Flash(Ollama avoid) x Pro 만장일치 CONSENSUS_SELL
  assert.equal(secHybrid.consensusType, 'CONSENSUS_SELL');

  // 두 모델 모두 종목 행 없이 MARKET 행만 있을 때 NO_DATA_HOLD로 마비되지 않고 정상 평가되는지 확인
  db.prepare("DELETE FROM ai_trade_decisions WHERE symbol != 'MARKET'").run();
  const hybridMarketOnly = TradeService.evaluateWithHybridLLM(
    [
      { code: 'NVDA', name: '엔비디아', market: 'US' },
      { code: 'MSFT', name: '마이크로소프트', market: 'US' },
    ],
    { db, nowMs: evalNowMs }
  );
  assert.equal(hybridMarketOnly.find((h) => h.symbol === 'NVDA').action, 'SELL');
  assert.equal(hybridMarketOnly.find((h) => h.symbol === 'MSFT').action, 'HOLD');
  assert.equal(hybridMarketOnly.find((h) => h.symbol === 'MSFT').fallbackMode, false);

  // 4) [P1-1 & P2-2] TOSS_SYNC 정합성 보정 0원 행이 실전 거래수/승률을 오염시키지 않으며 getStats('REAL') 및 getStats({ mode: 'REAL' }) 모두 정상 동작
  resetState();
  db.prepare(`
    INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, sell_order_no, buy_price, buy_qty, buy_amount, buy_date, sell_price, sell_qty, sell_amount, sell_date, fee_and_tax, profit_krw, profit_pct, status, sell_reason)
    VALUES
      ('bot_01_volatility_breakout', 'REAL', 'NVDA', '엔비디아', 'BUY_1', 'SELL_1', 200000, 0.01, 2000, '2026-11-20T10:00:00.000Z', 220000, 0.01, 2200, '2026-11-20T12:00:00.000Z', 10, 190, 9.5, 'CLOSED', '익절'),
      ('bot_01_volatility_breakout', 'REAL', 'TSLA', '테슬라', 'BUY_2', NULL, 500000, 0.01, 5000, '2026-11-20T10:00:00.000Z', 500000, 0.01, 5000, '2026-11-20T10:00:07.000Z', 0, 0, 0, 'CLOSED', '[토스잔고동기화] 기존 포지션 종료 정합성 보정'),
      ('bot_01_volatility_breakout', 'REAL', 'SBUX', '스타벅스', 'TOSS_SYNC_SBUX', 'DUP_CLEANUP_1', 140000, 0.01, 1400, '2026-11-20T10:00:00.000Z', 140000, 0.01, 1400, '2026-11-20T10:00:08.000Z', 0, 0, 0, 'CLOSED', 'DUPLICATE_TOSS_SYNC_CLEANUP')
  `).run();
  const statsObj = await TradeService.getStats({ mode: 'REAL' });
  const statsStr = await TradeService.getStats('REAL');
  assert.equal(statsObj.totalTrades, 1);
  assert.equal(statsObj.winRate, 100);
  assert.equal(statsStr.totalTrades, 1);
  const arenaP11 = BotService.getAllBotsWithArenaMetrics([], db).find((b) => b.bot_id === 'bot_01_volatility_breakout');
  assert.equal(arenaP11.real_trade_count, 1);

  // 5) [P1-2] 한국 HALT_NEW_BUYS(0%) + 미국 REDUCE_SIZE(50%) 분리 체제일 때 getLlmAlgoTradingStatus가 전체 차단(is_proceeding: false)으로 오표시하지 않음
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'REDUCE_SIZE', krRisk: 1, usRisk: 0 });
  db.prepare("UPDATE market_regime_filter SET recommended_action = 'HALT_NEW_BUYS', position_size_multiplier = 0, kr_position_size_multiplier = 0, us_position_size_multiplier = 0.5 WHERE id = 1").run();
  try {
    const splitStatus = AiService.getLlmAlgoTradingStatus(db, 'NORMAL');
    assert.equal(splitStatus.is_proceeding, true);
    assert.equal(splitStatus.status_code, 'REDUCE_SIZE');
    assert.equal(splitStatus.position_size_multiplier, 0.5);
    assert.equal(splitStatus.kr.statusCode, 'HALT_NEW_BUYS');
    assert.equal(splitStatus.us.statusCode, 'REDUCE_SIZE');
  } finally {
    setRegimeFilter();
  }

  // 6) [P1-3] Python toss_executor.get_order_status는 쿼리 파라미터 엔드포인트가 다른 clientOrderId 단건 목록을 반환할 때 오인 매칭하지 않아야 함
  const pyOrderOut = execFileSync(
    'python3',
    [
      '-c',
      [
        'import sys, json',
        'sys.path.insert(0, "backend/python")',
        'from toss_executor import TossPythonExecutor',
        'ex = TossPythonExecutor(".")',
        'ex.fetch_with_auth = lambda ep, method="GET", need_account_seq=True: {"result": [{"orderId": "ORD_OTHER", "clientOrderId": "CID_OTHER", "status": "FILLED"}]}',
        'res = ex.get_order_status({"clientOrderId": "CID_TARGET"})',
        'print(json.dumps(res))',
      ].join('\n'),
    ],
    { encoding: 'utf8' }
  );
  const pyOrderParsed = JSON.parse(pyOrderOut.trim());
  assert.equal(pyOrderParsed.found, false);

  // 7) [P1-4] syncPgToSqliteBackup은 PG에서 삭제된 symbol_cooldowns 행을 SQLite 백업에서도 삭제(mirrorDeletes)해야 함
  const tmpSqlitePath = path.join(os.tmpdir(), `ast_pg_sync_del_${Date.now()}.db`);
  try {
    await syncPgToSqliteBackup({
      sqlitePath: tmpSqlitePath,
      pgQueryFn: async (_sql, tableName) => {
        if (tableName === 'symbol_cooldowns') {
          return [
            { stock_code: 'NVDA', trade_mode: 'REAL', sell_date: '2026-11-22T00:00:00Z', cooldown_until: '2026-11-23T00:00:00Z' },
            { stock_code: 'TSLA', trade_mode: 'REAL', sell_date: '2026-11-22T00:00:00Z', cooldown_until: '2026-11-23T00:00:00Z' },
          ];
        }
        return [];
      },
    });
    // 두 번째 동기화에서 TSLA가 PG에서 삭제됨
    await syncPgToSqliteBackup({
      sqlitePath: tmpSqlitePath,
      pgQueryFn: async (_sql, tableName) => {
        if (tableName === 'symbol_cooldowns') {
          return [
            { stock_code: 'NVDA', trade_mode: 'REAL', sell_date: '2026-11-22T00:00:00Z', cooldown_until: '2026-11-23T00:00:00Z' },
          ];
        }
        return [];
      },
    });
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const checkDb = new DatabaseSync(tmpSqlitePath);
    const remCooldowns = checkDb.prepare('SELECT stock_code FROM symbol_cooldowns').all();
    checkDb.close();
    assert.equal(remCooldowns.length, 1);
    assert.equal(remCooldowns[0].stock_code, 'NVDA');
  } finally {
    try { fs.unlinkSync(tmpSqlitePath); } catch (_) {}
  }

  // 8) [P2-1] 토스 정기점검(maintenance) 응답 시 isMaintenance=true 및 60초 백오프 캐시 동작 확인
  let tossFetchCount = 0;
  const tcMaint = new TossClient(process.cwd());
  tcMaint.loadConfig = () => ({ api_key: 'k', api_secret: 's', account_no: '123', base_url: 'https://example.test' });
  tcMaint.getAuthToken = async () => 'tok';
  tcMaint.getAccountSeq = async () => ({ accountSeq: 1, accountNo: '123' });
  tcMaint.getExchangeRate = async () => 1350;
  tcMaint.fetchWithAuth = async () => {
    tossFetchCount += 1;
    return { ok: false, status: 500, text: async () => '{"error":{"code":"maintenance","message":"점검 중입니다."}}' };
  };
  const maintBal1 = await tcMaint.getAccountBalance();
  assert.equal(maintBal1.isMaintenance, true);
  const countAfterFirst = tossFetchCount;
  // 즉시 재호출 시 60초 백오프 캐시가 작동하여 추가 네트워크 호출이 없어야 함
  const maintBal2 = await tcMaint.getAccountBalance();
  assert.equal(maintBal2.isMaintenance, true);
  assert.equal(tossFetchCount, countAfterFirst);
});

test('11th QA Regression: BotService.reconcileDeselectedStickiness static, Stickiness saveBudgetSettings, evaluateWithHybridLLM nowMs upper-bound, >24h updated_at intent recovery', async () => {
  resetState();
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  const { BudgetService } = await import('../../backend/services/budget_service.mjs');
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  const { kiwoomClient, tossClient } = await import('../../backend/services/market_service.mjs');

  // 1) SchedulerService.runCycle() no-real-bots 분기에서 BotService.reconcileDeselectedStickiness(db) 호출 시 TypeError 없이 잔재 정리
  assert.equal(typeof BotService.reconcileDeselectedStickiness, 'function');
  db.prepare(`
    UPDATE bots
    SET is_real_selected = 0,
        is_real_running = 0,
        trade_mode = 'REAL',
        real_allocated_capital = 50000,
        real_available_krw = 10000,
        real_status_msg = '청산 대기 중 (보유 포지션 자동 관리)',
        last_status_msg = '[🐍 Python 실전매수] 테스트 잔재'
    WHERE bot_id = 'bot_02_inst_dual_momentum'
  `).run();

  const sched = new SchedulerService();
  sched.checkAndRunScheduledLlmAnalysis = async () => {};
  const origKiwoomPrice = kiwoomClient.getCurrentPrice;
  const origTossPrice = tossClient.getCurrentPrice;
  const origTossMulti = tossClient.getMultiplePrices;
  const origRegime = kiwoomClient.getMarketRegime;
  const origMarketSt = kiwoomClient.getMarketStatus;
  kiwoomClient.getMarketStatus = () => ({ kr: { phase: 'CLOSED' } });
  kiwoomClient.getMarketRegime = async () => ({ kr: 'NORMAL', us: 'NORMAL', kospiPrice: 5000, kospi20Ma: 5000 });
  kiwoomClient.getCurrentPrice = async (code) => ({ code, current_price: 70000, prev_close: 70000, change_pct: 0, volume: 100000, volume_krw: 7000000000 });
  tossClient.getMultiplePrices = async () => ({});
  tossClient.getCurrentPrice = async (code) => ({ code, current_price: 200000, prev_close: 200000, change_pct: 0, volume: 100000, volume_krw: 20000000000 });
  try {
    await sched.runCycle();
  } finally {
    kiwoomClient.getCurrentPrice = origKiwoomPrice;
    tossClient.getCurrentPrice = origTossPrice;
    tossClient.getMultiplePrices = origTossMulti;
    kiwoomClient.getMarketRegime = origRegime;
    kiwoomClient.getMarketStatus = origMarketSt;
  }
  const cleanedBot2 = db.prepare("SELECT trade_mode, real_allocated_capital, real_available_krw, real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_02_inst_dual_momentum'").get();
  assert.equal(cleanedBot2.trade_mode, 'VIRTUAL');
  assert.equal(Number(cleanedBot2.real_allocated_capital), 0);
  assert.equal(Number(cleanedBot2.real_available_krw), 0);
  assert.equal(cleanedBot2.real_status_msg, '가상 아레나 전용 (실전 미선택)');
  assert.equal(cleanedBot2.last_status_msg, '가상 아레나 전용 (실전 미선택)');

  // 2) BudgetService.saveBudgetSettings()가 미선택 Stickiness 봇의 OPEN REAL real_allocated_capital을 보존하고 빈 미선택 봇은 0 유지
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 100 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  db.prepare("UPDATE bots SET is_real_selected = 0, is_real_running = 0, real_allocated_capital = 12345 WHERE bot_id = 'bot_01_volatility_breakout'").run();
  openTradeAndPosition(db, {
    botId: 'bot_01_volatility_breakout',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'REAL_STICKY_BUDGET_NVDA',
    price: 200000,
    qty: 0.05,
    amount: 10000,
  });
  const origBal = tossClient.getAccountBalance;
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    availableCash: 50000,
    availableUsd: 0,
    totalCashKrw: 50000,
    totalAssetAmount: 60000,
    usdRate: 1350,
    holdings: [{ stockCode: 'NVDA', stockName: '엔비디아', qty: 0.05, avgBuyPrice: 200000, currentPrice: 200000 }],
  });
  try {
    await BudgetService.saveBudgetSettings({
      virtualTotalBudget: 10000000,
      realTotalBudget: 54000,
      botAllocations: [
        { bot_id: 'bot_01_volatility_breakout', ratio: 25 },
        { bot_id: 'bot_02_inst_dual_momentum', ratio: 25 },
        { bot_id: 'bot_06_envelope_sniper', ratio: 100 },
      ],
    });
    const stickyBot = db.prepare("SELECT real_allocated_capital, real_available_krw, real_allocation_ratio FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
    const emptyDeselectedBot = db.prepare("SELECT real_allocated_capital, real_available_krw, real_allocation_ratio FROM bots WHERE bot_id = 'bot_02_inst_dual_momentum'").get();
    assert.equal(Number(stickyBot.real_allocated_capital), 10000);
    assert.equal(Number(stickyBot.real_available_krw), 0);
    assert.equal(Number(stickyBot.real_allocation_ratio), 0);
    assert.equal(Number(emptyDeselectedBot.real_allocated_capital), 0);
  } finally {
    tossClient.getAccountBalance = origBal;
  }

  // 3) TradeService.evaluateWithHybridLLM(..., { nowMs })는 기준 시각(nowMs) 이후 미래 시점 결정이 누수되지 않음
  resetState();
  const baseEvalMs = Date.parse('2026-11-22T05:00:00.000Z');
  db.prepare(`
    INSERT INTO ai_trade_decisions (symbol, stock_name, market, action, confidence, sentiment_score, reasoning, model_type, model_tier, market_regime, created_at)
    VALUES
      ('AAPL', '애플', 'US', 'SELL', 85, -5.0, '기준시각 이전 PRO 판정', 'PRO', 'GEMINI_PRO_60M', 'BEARISH_DEFENSE', '2026-11-22T04:30:00.000Z'),
      ('AAPL', '애플', 'US', 'BUY', 90, 8.0, '미래시각 FLASH 판정', 'FLASH', 'GEMINI_FLASH_30M', 'BULLISH_MOMENTUM', '2026-11-24T04:30:00.000Z')
  `).run();
  const boundedHybrid = TradeService.evaluateWithHybridLLM(
    [{ code: 'AAPL', name: '애플', market: 'US' }],
    { db, nowMs: baseEvalMs }
  );
  assert.equal(boundedHybrid[0].consensusType, 'PRO_ONLY');
  assert.equal(boundedHybrid[0].action, 'SELL');

  // 4) created_at > 24h 이전이더라도 updated_at이 최근 24h 이내로 대사/실패 기록된 SELL 의도는 reconcileLocalWithBroker에서 손익 복원
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const sellPos = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'TSLA',
    stockName: '테슬라',
    orderNo: 'REAL_BUY_TSLA_OLD',
    price: 300000,
    qty: 0.02,
    amount: 6000,
    buyDate: '2026-11-20T01:00:00.000Z',
  });
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_OLD_SELL_TSLA', 'bot_06_envelope_sniper', 'TSLA', 'SELL', 'US', 0.02, 6600, 'CONFIRMED', 'TORD_OLD_SELL_OK', '2026-11-21T01:00:00.000Z', '2026-11-24T05:00:00.000Z')
  `).run();
  const recRes = await reconcileLocalWithBroker({
    db,
    tossBal: { isMock: false, holdings: [], availableCash: 50000, availableUsd: 0, usdRate: 1350 },
    nowIso: '2026-11-24T06:00:00.000Z',
  });
  assert.ok(recRes.mismatches.some((m) => m.type === 'LEDGER_SELL_RECOVERED' && m.stockCode === 'TSLA'));
  const closedSellTrade = db.prepare('SELECT status, sell_order_no, profit_krw FROM trades WHERE id = ?').get(sellPos.tradeId);
  assert.equal(closedSellTrade.status, 'CLOSED');
  assert.equal(closedSellTrade.sell_order_no, 'TORD_OLD_SELL_OK');
  assert.ok(Number(closedSellTrade.profit_krw) > 0);
});

test('Audit v0.0.15 regressions: ACCOUNT_MODE=VIRTUAL guard, synthetic indicator block, and toss_executor quantity validation', async () => {
  resetState();
  const { evaluatePureQuantAlgorithm } = await import('../../backend/common/quant_algorithms.mjs');
  const { enrichStockWithIndicators } = await import('../../backend/common/indicator_calculator.mjs');
  const { execFileSync } = await import('node:child_process');

  // 1) ACCOUNT_MODE=VIRTUAL blocks real orders in both executeProtectedRealOrder and pythonBridge.executeOrder
  const prevAccountMode = process.env.ACCOUNT_MODE;
  process.env.ACCOUNT_MODE = 'VIRTUAL';
  try {
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
    const bot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    const blockedRes = await executeProtectedRealOrder({
      db,
      bot,
      stock: { code: '005930', name: '삼성전자', market: 'KR', current_price: 70000, isMock: false },
      symbol: '005930',
      side: 'BUY',
      market: 'KR',
      qty: 1,
      price: 70000,
      orderBudgetKrw: 70000,
      brokerBalance: { isMock: false, availableCash: 200000, holdings: [] },
      executeFn: async () => ({ success: true, orderId: 'SHOULD_NEVER_RUN' }),
    });
    assert.equal(blockedRes.success, false);
    assert.equal(blockedRes.blocked, true);
    assert.equal(blockedRes.ruleCode, 'ACCOUNT_MODE_VIRTUAL');

    await assert.rejects(
      () => pythonBridge.executeOrder({ symbol: '005930', side: 'BUY', quantity: 1, market: 'KR' }),
      /ACCOUNT_MODE_VIRTUAL/
    );
  } finally {
    if (prevAccountMode === undefined) {
      delete process.env.ACCOUNT_MODE;
    } else {
      process.env.ACCOUNT_MODE = prevAccountMode;
    }
  }

  // 2) enrichStockWithIndicators marks short/missing candles as hasInsufficientData (no silent synthetic fallback) and evaluatePureQuantAlgorithm blocks them
  const insufficientEnriched = enrichStockWithIndicators(
    { code: '005930', name: '삼성전자', market: 'KR', current_price: 70000, change_rate: 3.5 },
    []
  );
  assert.equal(insufficientEnriched.hasInsufficientData, true);
  assert.equal(insufficientEnriched.ma20, null);
  const explicitSynthetic = { ...insufficientEnriched, isSyntheticCandles: true };

  for (const botId of ['bot_01_volatility_breakout', 'bot_06_envelope_sniper', 'bot_09_keltner_squeeze']) {
    const botRow = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    const resInsufficient = evaluatePureQuantAlgorithm(botRow, insufficientEnriched);
    assert.equal(resInsufficient.shouldBuy, false, `${botId} must block insufficient candles`);
    const resSynthetic = evaluatePureQuantAlgorithm(botRow, explicitSynthetic);
    assert.equal(resSynthetic.shouldBuy, false, `${botId} must block synthetic candles`);
    assert.ok(String(resSynthetic.reason || '').includes('합성 지표'));

    const resBare = evaluatePureQuantAlgorithm(botRow, {
      code: '005930',
      name: '삼성전자',
      market: 'KR',
      current_price: 70000,
      change_rate: 5.0,
    });
    assert.equal(resBare.shouldBuy, false, `${botId} must block bare stock missing indicators`);
  }

  // 3) toss_executor.py rejects missing quantity when orderAmount is absent (no silent default 1 share)
  const pyOut = execFileSync(
    'python3',
    [
      '-c',
      `
import sys
sys.path.insert(0, 'backend/python')
import toss_executor
ex = toss_executor.TossPythonExecutor('.')
try:
    ex.execute_order({'symbol': '005930', 'side': 'BUY', 'orderType': 'MARKET', 'market': 'KR'})
    raise AssertionError('Expected ValueError for missing quantity')
except ValueError as err:
    assert 'quantity' in str(err), err
    print('OK_QUANTITY_REJECTED')
`,
    ],
    { encoding: 'utf-8' }
  );
  assert.ok(pyOut.includes('OK_QUANTITY_REJECTED'));
});





