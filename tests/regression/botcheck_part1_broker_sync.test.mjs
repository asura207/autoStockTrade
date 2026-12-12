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

test('P0-1a: syncRealHoldingsWithDb preserves historical CLOSED TOSS_SYNC trade and skips 120s settlement grace', () => {
  resetState();
  const scheduler = new SchedulerService();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const activeBots = db.prepare("SELECT * FROM bots WHERE is_real_selected = 1").all();

  const { tradeId, positionId } = openTradeAndPosition(db, {
    botId: 'bot_09_keltner_squeeze',
    tradeMode: 'REAL',
    stockCode: 'SBUX',
    stockName: '스타벅스',
    orderNo: 'TOSS_SYNC_SBUX',
    price: 145000,
    qty: 0.01,
    amount: 1450,
    buyDate: '2026-11-04T01:00:00.000Z',
  });
  closeTradeAndPosition(db, {
    positionId,
    tradeId,
    sellOrderNo: 'EXT_OLD_SELL',
    sellPrice: 146000,
    sellQty: 0.01,
    sellAmount: 1460,
    sellDate: '2026-11-10T10:00:00.000Z',
    profitKrw: 10,
    profitPct: 0.69,
    sellReason: '과거 정상 매도',
  });

  // 1) 직전 청산(120초 이내) 중에는 잔고 캐시 지연으로 TOSS_SYNC 부활 금지
  const withinGraceIso = '2026-11-10T10:01:00.000Z';
  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    { isMock: false, holdings: [{ stockCode: 'SBUX', stockName: '스타벅스', qty: 0.01, avgBuyPrice: 140000 }] },
    withinGraceIso,
    activeBots
  );
  const openDuringGrace = db.prepare("SELECT * FROM bot_positions WHERE stock_code = 'SBUX' AND status = 'OPEN'").all();
  assert.equal(openDuringGrace.length, 0);

  // 2) 120초 이후 실제 재보유 시 과거 CLOSED trades를 덮어쓰지 않고 새 TOSS_SYNC_<ts> 레코드 생성
  const afterGraceIso = '2026-11-20T14:35:00.000Z';
  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    { isMock: false, holdings: [{ stockCode: 'SBUX', stockName: '스타벅스', qty: 0.01, avgBuyPrice: 140000 }] },
    afterGraceIso,
    activeBots
  );
  const oldTrade = db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeId);
  assert.equal(oldTrade.status, 'CLOSED');
  assert.equal(oldTrade.sell_order_no, 'EXT_OLD_SELL');
  assert.equal(oldTrade.buy_date, '2026-11-04T01:00:00.000Z');

  const newOpen = db.prepare("SELECT * FROM bot_positions WHERE stock_code = 'SBUX' AND status = 'OPEN'").all();
  assert.equal(newOpen.length, 1);
  assert.ok(newOpen[0].order_no.startsWith('TOSS_SYNC_SBUX_'));
});

test('P0-1b: Phase B-1 SELL decrements tossBal.holdings so duplicate OPEN position triggers EXTERNAL_MANUAL_CLOSE without 422', async () => {
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id IN ('bot_02_inst_dual_momentum', 'bot_09_keltner_squeeze')").run();

  openTradeAndPosition(db, {
    botId: 'bot_02_inst_dual_momentum',
    tradeMode: 'REAL',
    stockCode: 'SBUX',
    stockName: '스타벅스',
    orderNo: 'REAL_BUY_SBUX_1',
    price: 150000,
    qty: 0.01,
    amount: 1500,
    buyDate: '2026-11-10T10:00:00.000Z',
  });
  openTradeAndPosition(db, {
    botId: 'bot_09_keltner_squeeze',
    tradeMode: 'REAL',
    stockCode: 'SBUX',
    stockName: '스타벅스',
    orderNo: 'TOSS_SYNC_SBUX',
    price: 150000,
    qty: 0.01,
    amount: 1500,
    buyDate: '2026-11-04T01:00:00.000Z',
  });

  const origExec = pythonBridge.executeOrder;
  let brokerSellCalls = 0;
  pythonBridge.executeOrder = async (params) => {
    if (params.side === 'SELL') {
      brokerSellCalls += 1;
      return { success: true, orderId: 'TORD_SELL_1', filledQty: 0.01, executionPrice: 140000 };
    }
    return { success: false, message: 'unexpected' };
  };

  try {
    const tossBal = {
      isMock: false,
      availableCash: 50000,
      availableUsd: 50,
      usdRate: 1350,
      holdings: [{ stockCode: 'SBUX', stockName: '스타벅스', qty: 0.01, avgBuyPrice: 150000, currentPrice: 140000, unrealizedProfitPct: -6.67 }],
    };

    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots,
      activeRealBots: allBots.filter((b) => b.is_real_selected === 1),
      candidateQuotes: [{ code: 'SBUX', name: '스타벅스', market: 'US', current_price: 140000, isMock: false }],
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1350 },
      tossBal,
      nowIso: '2026-11-20T15:00:00.000Z',
    });

    assert.equal(brokerSellCalls, 1);
    assert.equal(tossBal.holdings.length, 0);
    const remainingOpen = db.prepare("SELECT * FROM bot_positions WHERE stock_code = 'SBUX' AND status = 'OPEN'").all();
    assert.equal(remainingOpen.length, 0);
    const extClosed = db.prepare("SELECT * FROM trades WHERE buy_order_no = 'TOSS_SYNC_SBUX'").get();
    assert.equal(extClosed.sell_reason, 'EXTERNAL_MANUAL_CLOSE');
  } finally {
    pythonBridge.executeOrder = origExec;
  }
});

test('P1-3: Deselected Stickiness bot reflects pendingBotSellMsgs when market is closed', async () => {
  resetState();
  // bot_01 is deselected (is_real_selected = 0), but holds an OPEN REAL position hitting stop-loss
  openTradeAndPosition(db, {
    botId: 'bot_01_volatility_breakout',
    tradeMode: 'REAL',
    stockCode: '005930',
    stockName: '삼성전자',
    orderNo: 'REAL_KR_1',
    price: 70000,
    qty: 1,
    amount: 70000,
    buyDate: '2026-11-19T01:00:00.000Z',
  });

  const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  await runRealTradingTrackWithSoftRouting({
    db,
    allBots,
    activeRealBots: [],
    candidateQuotes: [{ code: '005930', name: '삼성전자', market: 'KR', current_price: 60000, isMock: false }],
    marketStatus: { kr: { phase: 'CLOSED' } },
    tossBal: {
      isMock: false,
      availableCash: 50000,
      holdings: [{ stockCode: '005930', stockName: '삼성전자', qty: 1, avgBuyPrice: 70000, currentPrice: 60000, unrealizedProfitPct: -14.28 }],
    },
    nowIso: '2026-11-20T20:00:00.000Z',
  });

  const bot1 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
  assert.ok(String(bot1.real_status_msg || '').includes('청산대기: 삼성전자'));
});

test('P2-1: reconcileLocalWithBroker detects DUPLICATE_QTY_MISMATCH without overwriting duplicate OPEN rows', async () => {
  resetState();
  openTradeAndPosition(db, {
    botId: 'bot_02_inst_dual_momentum',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_AAPL_1',
    price: 450000,
    qty: 0.01,
    amount: 4500,
  });
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_AAPL_2',
    price: 450000,
    qty: 0.01,
    amount: 4500,
  });

  const res = await reconcileLocalWithBroker({
    db,
    tossBal: {
      isMock: false,
      holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 450000 }],
    },
    isManual: true,
    nowIso: '2026-11-20T20:00:00.000Z',
  });

  assert.ok(res.mismatches.some((m) => m.type === 'DUPLICATE_QTY_MISMATCH' && m.stockCode === 'AAPL'));
});

test('P0-1 (2026-11-21): BudgetService.saveBudgetSettings uses CAST(? AS NUMERIC) and works cleanly', async () => {
  resetState();
  const { BudgetService } = await import('../../backend/services/budget_service.mjs');
  const { tossClient } = await import('../../backend/services/market_service.mjs');
  const origBal = tossClient.getAccountBalance;
  tossClient.getAccountBalance = async () => ({ isMock: true, availableCash: 100000, availableUsd: 0, usdRate: 1350 });
  try {
    db.prepare("UPDATE bots SET is_real_selected = 1 WHERE bot_id = 'bot_06_envelope_sniper'").run();
    const res = await BudgetService.saveBudgetSettings({
      virtualTotalBudget: 10000000,
      realTotalBudget: 90000,
      botAllocations: [
        { bot_id: 'bot_06_envelope_sniper', ratio: 50 },
        { bot_id: 'bot_09_keltner_squeeze', ratio: 50 },
      ],
    });
    assert.equal(res.realTotalBudget, 90000);
    const b6 = db.prepare("SELECT allocated_capital, real_allocated_capital FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    const b9 = db.prepare("SELECT allocated_capital, real_allocated_capital FROM bots WHERE bot_id = 'bot_09_keltner_squeeze'").get();
    assert.equal(Number(b6.allocated_capital), 45000);
    assert.equal(Number(b9.allocated_capital), 5000000);
  } finally {
    tossClient.getAccountBalance = origBal;
  }
});

test('P0-2 (2026-11-21): SELL post-execution DB failure preserves LEDGER_SYNC_FAILED without overwriting to FAILED', async () => {
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const { positionId, tradeId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_AAPL_TXFAIL',
    price: 450000,
    qty: 0.01,
    amount: 4500,
    buyDate: '2026-11-10T10:00:00.000Z',
  });

  // Trigger DB failure inside closeTradeAndPosition by dropping/breaking trades update via trigger
  db.db.exec(`
    CREATE TEMP TRIGGER fail_trade_close_for_test
    BEFORE UPDATE ON trades
    WHEN NEW.status = 'CLOSED' AND OLD.id = ${tradeId}
    BEGIN
      SELECT RAISE(ABORT, 'SIMULATED_DB_FAILURE_AFTER_BROKER_SELL');
    END;
  `);

  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_SELL_OK_TX_FAIL', filledQty: 0.01, executionPrice: 400000 });

  try {
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots,
      activeRealBots: allBots.filter((b) => b.is_real_selected === 1),
      candidateQuotes: [{ code: 'AAPL', name: '애플', market: 'US', current_price: 400000, isMock: false }],
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1350 },
      tossBal: {
        isMock: false,
        availableCash: 50000,
        availableUsd: 50,
        usdRate: 1350,
        holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 450000, currentPrice: 400000, unrealizedProfitPct: -11.1 }],
      },
      nowIso: '2026-11-21T01:00:00.000Z',
    });

    const intent = db.prepare("SELECT status, broker_order_id, error_msg FROM order_intents WHERE symbol = 'AAPL' AND side = 'SELL' ORDER BY id DESC LIMIT 1").get();
    assert.equal(intent.status, 'LEDGER_SYNC_FAILED');
    assert.equal(intent.broker_order_id, 'TORD_SELL_OK_TX_FAIL');
    assert.ok(String(intent.error_msg).includes('SIMULATED_DB_FAILURE_AFTER_BROKER_SELL'));
    const pos = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId);
    assert.equal(pos.status, 'OPEN');
  } finally {
    db.db.exec('DROP TRIGGER IF EXISTS fail_trade_close_for_test;');
    pythonBridge.executeOrder = origExec;
  }
});

test('P1-2 & P2-1 (2026-11-21): syncRealHoldingsWithDb syncs TOSS_SYNC trades & guards avgBuyPrice=0; paused bot & idle status sync last_status_msg', async () => {
  resetState();
  const scheduler = new SchedulerService();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 0, real_allocated_capital = 5000, real_available_krw = 5000, real_status_msg = '구버전 대기', last_status_msg = '구버전 매도' WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const { tradeId, positionId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'MSFT',
    stockName: '마이크로소프트',
    orderNo: 'TOSS_SYNC_MSFT',
    price: 700000,
    qty: 0.01,
    amount: 7000,
    buyDate: '2026-11-18T10:00:00.000Z',
  });

  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1').all();
  // 1) avgBuyPrice=0이면 기존 평단(700000) 보존 및 수량(0.02)과 trades 동기화
  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    { isMock: false, holdings: [{ stockCode: 'MSFT', stockName: '마이크로소프트', qty: 0.02, avgBuyPrice: 0 }] },
    '2026-11-21T02:00:00.000Z',
    activeBots
  );
  const posAfter = db.prepare('SELECT qty, avg_buy_price, buy_amount FROM bot_positions WHERE id = ?').get(positionId);
  const tradeAfter = db.prepare('SELECT buy_qty, buy_price, buy_amount FROM trades WHERE id = ?').get(tradeId);
  assert.equal(Number(posAfter.avg_buy_price), 700000);
  assert.equal(Number(posAfter.buy_amount), 14000);
  assert.equal(Number(tradeAfter.buy_qty), 0.02);
  assert.equal(Number(tradeAfter.buy_amount), 14000);

  // 2) 일시 정지된 실전 선택 봇의 real_status_msg 및 last_status_msg 동시 갱신
  const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  await runRealTradingTrackWithSoftRouting({
    db,
    allBots,
    activeRealBots: [],
    candidateQuotes: [],
    marketStatus: { kr: { phase: 'CLOSED' } },
    tossBal: { isMock: false, availableCash: 5000, holdings: [{ stockCode: 'MSFT', stockName: '마이크로소프트', qty: 0.02, avgBuyPrice: 700000, currentPrice: 700000, unrealizedProfitPct: 0 }] },
    nowIso: '2026-11-21T02:05:00.000Z',
  });
  const pausedBot = db.prepare("SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.ok(String(pausedBot.real_status_msg).includes('일시 정지 중'));
  assert.equal(pausedBot.last_status_msg, pausedBot.real_status_msg);
});

test('P0-1c (botCheck): reconcileLocalWithBroker auto-cleans duplicate TOSS_SYNC row & invokes onReconciled', async () => {
  resetState();
  openTradeAndPosition(db, {
    botId: 'bot_02_inst_dual_momentum',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'REAL_NVDA_1',
    price: 200000,
    qty: 0.01,
    amount: 2000,
  });
  const dup = openTradeAndPosition(db, {
    botId: 'bot_09_keltner_squeeze',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'TOSS_SYNC_NVDA',
    price: 200000,
    qty: 0.01,
    amount: 2000,
  });

  let callbackCalled = false;
  const res = await reconcileLocalWithBroker({
    db,
    tossBal: {
      isMock: false,
      holdings: [{ stockCode: 'NVDA', stockName: '엔비디아', qty: 0.01, avgBuyPrice: 200000 }],
    },
    isManual: true,
    nowIso: '2026-11-21T07:10:00.000Z',
    onReconciled: () => { callbackCalled = true; },
  });

  assert.equal(callbackCalled, true);
  assert.ok(res.mismatches.some((m) => m.type === 'DUPLICATE_TOSS_SYNC_CLEANUP' && m.stockCode === 'NVDA'));
  const dupPos = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(dup.positionId);
  assert.equal(dupPos.status, 'CLOSED');
  const openRows = db.prepare("SELECT * FROM bot_positions WHERE stock_code = 'NVDA' AND status = 'OPEN'").all();
  assert.equal(openRows.length, 1);
  assert.equal(openRows[0].order_no, 'REAL_NVDA_1');
});

test('P0-2 (botCheck): executeAiRealBuyWithIntent records LEDGER_SYNC_FAILED on post-order DB failure', async () => {
  resetState();
  const { executeAiRealBuyWithIntent } = await import('../../backend/services/ai_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const bot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();

  db.db.exec(`
    CREATE TEMP TRIGGER fail_bots_deduct_for_ai_test
    BEFORE UPDATE ON bots
    WHEN NEW.bot_id = 'bot_06_envelope_sniper' AND NEW.real_available_krw < OLD.real_available_krw
    BEGIN
      SELECT RAISE(ABORT, 'SIMULATED_AI_LEDGER_FAIL');
    END;
  `);

  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_AI_BUY_OK', filledQty: 0.005 });

  try {
    await assert.rejects(
      () => executeAiRealBuyWithIntent({
        db,
        bot,
        stock: { code: 'AAPL', name: '애플' },
        market: 'US',
        qty: 0.005,
        orderAmount: 2.0,
        price: 450000,
        orderBudgetKrw: 2700,
        exchangeRate: 1350,
        tossBal: { isMock: false, availableUsd: 20, availableCash: 50000, usdRate: 1350 },
        buyReason: 'AI 테스트 매수',
        isFractional: true,
        nowIso: '2026-11-21T07:10:00.000Z',
      }),
      /SIMULATED_AI_LEDGER_FAIL/
    );

    const intent = db.prepare("SELECT status, broker_order_id FROM order_intents WHERE symbol = 'AAPL' AND side = 'BUY' ORDER BY id DESC LIMIT 1").get();
    assert.equal(intent.status, 'LEDGER_SYNC_FAILED');
    assert.equal(intent.broker_order_id, 'TORD_AI_BUY_OK');
  } finally {
    db.db.exec('DROP TRIGGER IF EXISTS fail_bots_deduct_for_ai_test;');
    pythonBridge.executeOrder = origExec;
  }
});

test('P1-1 & P2-1 (botCheck): syncRealHoldingsWithDb preserves real order buy_amount & clears stale last_status_msg on deselected bot', async () => {
  resetState();
  const scheduler = new SchedulerService();
  const realPos = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'TSLA',
    stockName: '테슬라',
    orderNo: 'REAL_TSLA_1',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyDate: '2026-11-20T01:00:00.000Z',
  });
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  db.prepare("UPDATE bots SET is_real_selected = 0, real_status_msg = '청산 대기 중', last_status_msg = '[🐍 Python 실전매도] 스타벅스 매도 완료' WHERE bot_id = 'bot_02_inst_dual_momentum'").run();

  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1').all();
  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    {
      isMock: false,
      holdings: [
        { stockCode: 'TSLA', stockName: '테슬라', qty: 0.01, avgBuyPrice: 510000 },
        { stockCode: 'ZERO', stockName: '제로단가', qty: 1, avgBuyPrice: 0 },
      ],
    },
    '2026-11-21T07:10:00.000Z',
    activeBots
  );

  // 정상 실주문은 수량 변화 없으면 buy_amount(5000) 보존, avgBuyPrice=0 신규 편입은 스킵
  const posRow = db.prepare('SELECT buy_amount FROM bot_positions WHERE id = ?').get(realPos.positionId);
  assert.equal(Number(posRow.buy_amount), 5000);
  const zeroRow = db.prepare("SELECT * FROM bot_positions WHERE stock_code = 'ZERO'").get();
  assert.equal(zeroRow, undefined);

  // 선택 해제 봇의 잔여 포지션이 0이면 last_status_msg의 과거 실전 문구 정리
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  BotService.syncActiveRealBotsAvailableKrw(db, { isMock: false, availableCash: 10000, availableUsd: 0, usdRate: 1350 });
  const bot2 = db.prepare("SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_02_inst_dual_momentum'").get();
  assert.equal(bot2.real_status_msg, '가상 아레나 전용 (실전 미선택)');
  assert.equal(bot2.last_status_msg, '가상 아레나 전용 (실전 미선택)');
});

// ============================================================================
// botCheck 2026-11-21 (2차) 회귀 테스트
// ============================================================================

function setRegimeFilter({ krAction = 'NORMAL', usAction = 'NORMAL', krRisk = 0, usRisk = 0 } = {}) {
  db.prepare(`
    UPDATE market_regime_filter
    SET kr_recommended_action = ?, us_recommended_action = ?, kr_risk_alert = ?, us_risk_alert = ?,
        recommended_action = 'NORMAL', risk_alert = 0
    WHERE id = 1
  `).run(krAction, usAction, krRisk, usRisk);
}

test('2nd P0-1: US_FRACTIONAL 주문 실패 시 throw 없이 하위 우선순위 KR_UNIT으로 Fallback 체결', async () => {
  resetState();
  const { executeDefaultPriorityRealBuyForTest } = await import('../../backend/services/scheduler_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();

  const origExec = pythonBridge.executeOrder;
  const calls = [];
  pythonBridge.executeOrder = async (params) => {
    calls.push(params.symbol);
    if (params.market === 'US') throw new Error('[PythonExecutor] 토스 API 오류 (500): broker internal error');
    return { success: true, orderId: 'TORD_KR_FALLBACK_OK', filledQty: 1, executionPrice: 50000 };
  };

  try {
    const gate = { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'test-gate' };
    const quantSig = { score: 90, reason: 'test-signal', shouldBuy: true };
    const result = await executeDefaultPriorityRealBuyForTest({
      db,
      realBot,
      entryCandidates: [
        { stock: { code: 'AAPL', name: '애플', market: 'US', current_price: 300000, currentPriceUsd: 222.2, exchangeRate: 1350, isMock: false }, market: 'US', quantSig, gate, orderBudgetKrw: 5000 },
        { stock: { code: '005930', name: '삼성전자', market: 'KR', current_price: 50000, isMock: false }, market: 'KR', quantSig, gate, orderBudgetKrw: 50000 },
      ],
      priorityList: ['US_FRACTIONAL', 'KR_UNIT'],
      remainingCap: 100000,
      krHalt: false,
      krMult: 1,
      krHeldCount: 0,
      MAX_KR_SLOTS: 2,
      usHalt: false,
      usMult: 1,
      usHeldCount: 0,
      MAX_US_SLOTS: 2,
      tossBal: { isMock: false, availableCash: 200000, availableUsd: 50, usdRate: 1350, holdings: [] },
      marketStatus: { kr: { phase: 'REGULAR' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
      defaultUsdRate: 1350,
      minFractionalKrw: 1350,
      pendingBotSellMsgs: new Map(),
      reservedSymbolsInCycle: new Set(),
      nowIso: '2026-11-21T01:00:00.000Z',
    });

    assert.deepEqual(calls, ['AAPL', '005930']);
    assert.equal(result?.stockCode, '005930');
    const krPos = db.prepare("SELECT * FROM bot_positions WHERE stock_code = '005930' AND status = 'OPEN'").get();
    assert.equal(krPos.bot_id, 'bot_06_envelope_sniper');
    const usIntent = db.prepare("SELECT status FROM order_intents WHERE symbol = 'AAPL' ORDER BY id DESC LIMIT 1").get();
    assert.equal(usIntent.status, 'FAILED');
  } finally {
    pythonBridge.executeOrder = origExec;
  }
});

test('2nd P0-2: activeRealBots가 비어도 TOSS_SYNC는 실전 선택(is_real_selected=1) 봇에만 귀속', () => {
  resetState();
  const scheduler = new SchedulerService();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 0 WHERE bot_id = 'bot_10_ma_pullback_swing'").run();
  const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();

  scheduler.syncRealHoldingsWithDb(
    db,
    [],
    { isMock: false, holdings: [{ stockCode: 'META', stockName: '메타', qty: 0.01, avgBuyPrice: 800000 }] },
    '2026-11-21T02:00:00.000Z',
    allBots
  );
  const pos = db.prepare("SELECT bot_id FROM bot_positions WHERE stock_code = 'META' AND status = 'OPEN'").get();
  assert.equal(pos.bot_id, 'bot_10_ma_pullback_swing');
});

test('2nd P0-3: syncDynamicRealBudget는 stale availableUsdKrw 대신 availableUsd 기준으로 재계산', async () => {
  resetState();
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  // 매도 직후 availableUsd만 10으로 증가했고 availableUsdKrw는 매도 전 값(1,350원)으로 stale한 상황
  const budget = BotService.syncDynamicRealBudget(db, {
    isMock: false,
    availableCash: 0,
    availableUsd: 10,
    availableUsdKrw: 1350,
    usdRate: 1350,
    totalAssetAmount: 0,
  });
  assert.equal(budget, Math.floor(13500 * 0.9));
});

test('2nd P1-2: 일시정지 봇 청산대기 문구 반영 및 양대 시장 HALT 시 청산대기 prefix 보존', async () => {
  resetState();
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'HALT_NEW_BUYS', krRisk: 1, usRisk: 1 });
  try {
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 0, real_status_msg = '구버전' WHERE bot_id = 'bot_06_envelope_sniper'").run();
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000, real_status_msg = '구버전' WHERE bot_id = 'bot_09_keltner_squeeze'").run();
    openTradeAndPosition(db, { botId: 'bot_06_envelope_sniper', tradeMode: 'REAL', stockCode: 'AAPL', stockName: '애플', orderNo: 'REAL_AAPL_P', price: 450000, qty: 0.01, amount: 4500, buyDate: '2026-11-19T01:00:00.000Z' });
    openTradeAndPosition(db, { botId: 'bot_09_keltner_squeeze', tradeMode: 'REAL', stockCode: 'TSLA', stockName: '테슬라', orderNo: 'REAL_TSLA_P', price: 500000, qty: 0.01, amount: 5000, buyDate: '2026-11-19T01:00:00.000Z' });

    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots,
      activeRealBots: allBots.filter((b) => b.is_real_selected === 1 && b.is_real_running === 1),
      candidateQuotes: [
        { code: 'AAPL', name: '애플', market: 'US', current_price: 400000, isMock: false },
        { code: 'TSLA', name: '테슬라', market: 'US', current_price: 400000, isMock: false },
      ],
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, exchangeRate: 1350 },
      tossBal: {
        isMock: false,
        availableCash: 50000,
        availableUsd: 10,
        usdRate: 1350,
        holdings: [
          { stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 450000, currentPrice: 400000, unrealizedProfitPct: -11.1 },
          { stockCode: 'TSLA', stockName: '테슬라', qty: 0.01, avgBuyPrice: 500000, currentPrice: 400000, unrealizedProfitPct: -20 },
        ],
      },
      nowIso: '2026-11-21T03:00:00.000Z',
    });

    const paused = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    assert.ok(String(paused.real_status_msg).includes('일시 정지 중 (청산대기: 애플'), paused.real_status_msg);
    const active = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_09_keltner_squeeze'").get();
    assert.ok(String(active.real_status_msg).includes('LLM 시장 방어 대기'), active.real_status_msg);
    assert.ok(String(active.real_status_msg).includes('청산대기: 테슬라'), active.real_status_msg);
  } finally {
    setRegimeFilter();
  }
});

test('2nd P1-3: 타임아웃 대사 CONFIRMED 매수 의도는 TOSS_SYNC 대신 원 주문 봇·주문번호로 원장 복원', () => {
  resetState();
  const scheduler = new SchedulerService();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id IN ('bot_06_envelope_sniper', 'bot_10_ma_pullback_swing')").run();
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_TIMEOUT_NFLX_1', 'bot_10_ma_pullback_swing', 'NFLX', 'BUY', 'US', 0, 5000, 'CONFIRMED', 'TORD_TIMEOUT_NFLX', '2026-11-21T01:55:00.000Z', '2026-11-21T01:56:00.000Z')
  `).run();
  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC').all();

  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    { isMock: false, holdings: [{ stockCode: 'NFLX', stockName: '넷플릭스', qty: 0.005, avgBuyPrice: 1000000 }] },
    '2026-11-21T02:00:00.000Z',
    activeBots
  );
  const pos = db.prepare("SELECT bot_id, order_no FROM bot_positions WHERE stock_code = 'NFLX' AND status = 'OPEN'").get();
  assert.equal(pos.bot_id, 'bot_10_ma_pullback_swing');
  assert.equal(pos.order_no, 'TORD_TIMEOUT_NFLX');
  const bot10 = db.prepare("SELECT real_available_krw FROM bots WHERE bot_id = 'bot_10_ma_pullback_swing'").get();
  assert.ok(Number(bot10.real_available_krw) < 100000);
});

test('2nd P1-4: 거래내역 검색은 SQLite에서도 대소문자 무시 LIKE로 동작 (ILIKE 제거)', async () => {
  resetState();
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  openTradeAndPosition(db, { botId: 'bot_06_envelope_sniper', tradeMode: 'REAL', stockCode: 'AAPL', stockName: '애플', orderNo: 'REAL_SEARCH_1', price: 450000, qty: 0.01, amount: 4500 });
  const res = TradeService.getTrades({ mode: 'ALL', search: 'aapl' });
  assert.equal(res.trades.length, 1);
});

test('2nd P1-1: usMarketOverview는 거시 필터 HALT_NEW_BUYS 발동 시 정상 거래 허용 문구를 출력하지 않음', async () => {
  resetState();
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'HALT_NEW_BUYS', krRisk: 1, usRisk: 1 });
  try {
    const { AiService } = await import('../../backend/services/ai_service.mjs');
    const res = AiService.insertBriefingRecord(db, {
      provider: 'test',
      model: 'test-model',
      triggerType: 'AUTO',
      briefingText: '## 테스트 브리핑',
      analysisType: 'FLASH_30M',
      fact: {
        krPrice: 4869.96, kr20Ma: 5391.73, kr60Ma: 5380.95, kr20Diff: -9.68, krRegimeStatus: 'HOLD_CASH', isKrHoldCash: true,
        usPrice: 615.75, us20Ma: 609.8, us60Ma: 607.97, us20Diff: 0.98, usRegimeStatus: 'NORMAL', isUsHoldCash: false,
        usdKrwRate: 1348.5, usOrderable: '12.86', regimeStatus: 'NORMAL', kosdaqPrice: 650,
        newsCounts: { total: 0, bullish: 0, bearish: 0, neutral: 0 },
      },
    });
    assert.ok(!String(res.us_market_overview).includes('정상 거래 허용'), res.us_market_overview);
    assert.ok(String(res.us_market_overview).includes('HALT_NEW_BUYS'));
  } finally {
    setRegimeFilter();
  }
});

// ============================================================================
// botCheck 2026-11-21 (3차) 회귀 테스트
// ============================================================================

test('3rd P0-1a: runRealTradingCycle은 syncRealHoldingsWithDb 이전에 TIMEOUT_UNKNOWN을 대사해 원 봇·주문번호로 복원', async () => {
  resetState();
  const scheduler = new SchedulerService();
  const { tossClient } = await import('../../backend/services/market_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 50, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id IN ('bot_06_envelope_sniper', 'bot_10_ma_pullback_swing')").run();
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_TO_AMZN_1', 'bot_10_ma_pullback_swing', 'AMZN', 'BUY', 'US', 0, 5000, 'TIMEOUT_UNKNOWN', 'TORD_AMZN_OK', '2026-11-21T12:00:00.000Z', '2026-11-21T12:00:00.000Z')
  `).run();

  const origBal = tossClient.getAccountBalance;
  const origUs = tossClient.getUsMarketStatus;
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    availableCash: 100000,
    availableUsd: 0,
    usdRate: 1350,
    totalAssetAmount: 105000,
    holdings: [{ stockCode: 'AMZN', stockName: '아마존', qty: 0.02, avgBuyPrice: 250000, currentPrice: 250000, unrealizedProfitPct: 0 }],
  });
  tossClient.getUsMarketStatus = async () => ({ isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, nextFractionalTime: '월 23:30', exchangeRate: 1350 });

  try {
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await scheduler.runRealTradingCycle(
      db,
      allBots.filter((b) => b.is_real_selected === 1 && b.is_real_running === 1),
      [],
      { kr: { phase: 'CLOSED' } },
      null,
      [],
      allBots
    );

    const pos = db.prepare("SELECT bot_id, order_no FROM bot_positions WHERE stock_code = 'AMZN' AND status = 'OPEN'").get();
    assert.equal(pos.bot_id, 'bot_10_ma_pullback_swing');
    assert.equal(pos.order_no, 'TORD_AMZN_OK');
    const intent = db.prepare("SELECT status FROM order_intents WHERE client_order_id = 'AST_TO_AMZN_1'").get();
    assert.equal(intent.status, 'CONFIRMED');
  } finally {
    tossClient.getAccountBalance = origBal;
    tossClient.getUsMarketStatus = origUs;
  }
});

test('3rd P0-1b: syncRealHoldingsWithDb는 LEDGER_SYNC_FAILED BUY/SELL 의도를 TOSS_SYNC 대신 원 주문으로 복원', () => {
  resetState();
  const scheduler = new SchedulerService();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id IN ('bot_06_envelope_sniper', 'bot_10_ma_pullback_swing')").run();

  // 1) BUY LEDGER_SYNC_FAILED 복원
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_LSF_BUY_1', 'bot_10_ma_pullback_swing', 'GOOGL', 'BUY', 'US', 0, 5000, 'LEDGER_SYNC_FAILED', 'TORD_GOOGL_LSF', '2026-11-21T11:55:00.000Z', '2026-11-21T11:55:00.000Z')
  `).run();

  // 2) SELL LEDGER_SYNC_FAILED 복원 (기존 OPEN 포지션이 브로커에서 사라진 경우)
  const { tradeId, positionId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'MSFT',
    stockName: '마이크로소프트',
    orderNo: 'TORD_MSFT_BUY_1',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyDate: '2026-11-20T01:00:00.000Z',
  });
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_LSF_SELL_1', 'bot_06_envelope_sniper', 'MSFT', 'SELL', 'US', 0.01, 5200, 'LEDGER_SYNC_FAILED', 'TORD_MSFT_SELL_LSF', '2026-11-21T11:55:00.000Z', '2026-11-21T11:55:00.000Z')
  `).run();

  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC').all();
  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    { isMock: false, holdings: [{ stockCode: 'GOOGL', stockName: '구글', qty: 0.02, avgBuyPrice: 250000 }] },
    '2026-11-21T12:00:00.000Z',
    activeBots
  );

  const googlPos = db.prepare("SELECT bot_id, order_no FROM bot_positions WHERE stock_code = 'GOOGL' AND status = 'OPEN'").get();
  assert.equal(googlPos.bot_id, 'bot_10_ma_pullback_swing');
  assert.equal(googlPos.order_no, 'TORD_GOOGL_LSF');
  assert.equal(db.prepare("SELECT status FROM order_intents WHERE client_order_id = 'AST_LSF_BUY_1'").get().status, 'CONFIRMED');

  const msftPos = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId);
  const msftTrade = db.prepare('SELECT status, sell_order_no, sell_amount, profit_krw FROM trades WHERE id = ?').get(tradeId);
  assert.equal(msftPos.status, 'CLOSED');
  assert.equal(msftTrade.status, 'CLOSED');
  assert.equal(msftTrade.sell_order_no, 'TORD_MSFT_SELL_LSF');
  assert.equal(Number(msftTrade.sell_amount), 5200);
  assert.ok(Number(msftTrade.profit_krw) > 0);
  assert.equal(db.prepare("SELECT status FROM order_intents WHERE client_order_id = 'AST_LSF_SELL_1'").get().status, 'CONFIRMED');
});

test('3rd P0-2: syncDynamicRealBudget는 실계좌 동적 잔고에서 과거 누적 손실(rProfit)을 이중 차감하지 않음', async () => {
  resetState();
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 33.3 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  db.prepare(`
    INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, sell_price, sell_qty, sell_amount, sell_date, profit_krw, profit_pct, status)
    VALUES ('bot_06_envelope_sniper', 'REAL', 'AAPL', '애플', 'REAL_PAST_LOSS', 450000, 0.01, 4500, '2026-11-10T00:00:00Z', 400000, 0.01, 4000, '2026-11-11T00:00:00Z', -5000, -11.1, 'CLOSED')
  `).run();

  BotService.syncDynamicRealBudget(db, {
    isMock: false,
    availableCash: 15000,
    availableUsd: 0,
    usdRate: 1350,
    totalAssetAmount: 15000,
  });

  const b6 = db.prepare("SELECT real_allocated_capital, real_available_krw FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  // dynamicBudget = floor(15000*0.9)=13500, 33.3% = 4495; 과거 손실 -5000원이 이중 차감되어 0이 되면 안 됨
  assert.equal(Number(b6.real_allocated_capital), 4495);
  assert.equal(Number(b6.real_available_krw), 4495);
});

test('3rd P1-2: saveLatestAnalysisToDb는 kr_position_size_multiplier=0을 1.0으로 덮어쓰지 않고 0 유지', async () => {
  resetState();
  db.prepare(`
    UPDATE market_regime_filter
    SET kr_recommended_action = 'HALT_NEW_BUYS', kr_position_size_multiplier = 0.0, kr_risk_alert = 1,
        us_recommended_action = 'REDUCE_SIZE', us_position_size_multiplier = 0.5, us_risk_alert = 0
    WHERE id = 1
  `).run();
  try {
    const { llmDecisionService } = await import('../../backend/services/ai_service.mjs');
    const saved = llmDecisionService.saveLatestAnalysisToDb({
      marketBriefing: 'test',
      krMarketOverview: 'kr',
      usMarketOverview: 'us',
      verbalOverview: 'verbal',
    });
    assert.equal(saved.krRegime.multiplier, 0);
    assert.equal(saved.usRegime.multiplier, 0.5);
  } finally {
    db.prepare(`
      UPDATE market_regime_filter
      SET kr_recommended_action = 'NORMAL', kr_position_size_multiplier = 1.0, kr_risk_alert = 0,
          us_recommended_action = 'NORMAL', us_position_size_multiplier = 1.0, us_risk_alert = 0
      WHERE id = 1
    `).run();
  }
});

test('3rd P1-3: reconcileDeselectedStickiness는 이미 real_status_msg가 초기화된 봇의 stale last_status_msg도 정리하고 청산대기 상세 문구는 보존', async () => {
  resetState();
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 0, real_allocated_capital = 0, real_available_krw = 0, real_status_msg = '가상 아레나 전용 (실전 미선택)', last_status_msg = '[🐍 Python 실전매도] 스타벅스 매도 완료' WHERE bot_id = 'bot_02_inst_dual_momentum'").run();
  db.prepare("UPDATE bots SET is_real_selected = 0, real_status_msg = '청산 대기 중 (청산대기: 삼성전자 1주 (-14.28%))' WHERE bot_id = 'bot_01_volatility_breakout'").run();
  openTradeAndPosition(db, {
    botId: 'bot_01_volatility_breakout',
    tradeMode: 'REAL',
    stockCode: '005930',
    stockName: '삼성전자',
    orderNo: 'REAL_STICKY_005930',
    price: 70000,
    qty: 1,
    amount: 70000,
  });

  BotService.syncDynamicRealBudget(db, { isMock: false, availableCash: 50000, availableUsd: 0, usdRate: 1350, totalAssetAmount: 120000 });

  const b2 = db.prepare("SELECT last_status_msg FROM bots WHERE bot_id = 'bot_02_inst_dual_momentum'").get();
  assert.equal(b2.last_status_msg, '가상 아레나 전용 (실전 미선택)');
  const b1 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
  assert.ok(String(b1.real_status_msg).includes('청산대기: 삼성전자'));
});

test('3rd P2-1: 한·미 양대 시장 CLOSED 휴장 시 탐색 중 대신 휴장 대기 문구 표기', async () => {
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  await runRealTradingTrackWithSoftRouting({
    db,
    allBots,
    activeRealBots: allBots.filter((b) => b.is_real_selected === 1 && b.is_real_running === 1),
    candidateQuotes: [],
    marketStatus: { kr: { phase: 'CLOSED' } },
    usMarket: { isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, nextFractionalTime: '월 23:30' },
    tossBal: { isMock: false, availableCash: 50000, availableUsd: 0, usdRate: 1350, holdings: [] },
    nowIso: '2026-11-21T12:50:00.000Z',
  });
  const b6 = db.prepare("SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.ok(String(b6.real_status_msg).includes('휴장 대기'), b6.real_status_msg);
  assert.ok(String(b6.real_status_msg).includes('월 23:30'), b6.real_status_msg);
  assert.equal(b6.last_status_msg, b6.real_status_msg);
});

test('3rd P2-3: syncPgToSqliteBackup이 order_intents 테이블을 페일오버 백업에 포함', async () => {
  const { syncPgToSqliteBackup } = await import('../../backend/db/pg_sync.mjs');
  const mockRows = {
    order_intents: [
      {
        id: 1,
        client_order_id: 'AST_SYNC_TEST_1',
        bot_id: 'bot_06_envelope_sniper',
        symbol: 'AAPL',
        side: 'BUY',
        market: 'US',
        requested_qty: 0,
        requested_amount_krw: 5000,
        status: 'TIMEOUT_UNKNOWN',
        broker_order_id: null,
        error_msg: null,
        created_at: '2026-11-21T12:00:00.000Z',
        updated_at: '2026-11-21T12:00:00.000Z',
      },
    ],
  };
  const res = await syncPgToSqliteBackup({
    pgQueryFn: async (_sql, table) => mockRows[table] || [],
    sqlitePath: ':memory:',
  });
  assert.equal(res.ok, true);
  assert.equal(res.syncedCounts.order_intents, 1);
});

