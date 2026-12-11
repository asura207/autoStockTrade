import test from 'node:test';
import assert from 'node:assert/strict';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase } = await import('../backend/db/index.mjs');
const {
  SchedulerService,
  runRealTradingTrackWithSoftRouting,
  clearRealOrderCooldownsForTest,
} = await import('../backend/services/scheduler_service.mjs');
const { openTradeAndPosition, closeTradeAndPosition } = await import('../backend/common/trade_ledger.mjs');
const { reconcileLocalWithBroker } = await import('../backend/common/pre_trade_guard.mjs');
const { executeProtectedRealOrder, pythonBridge } = await import('../backend/services/trade_service.mjs');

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
      return { success: true, orderId: 'TORD_SELL_1', executionPrice: 140000 };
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
  const { BudgetService } = await import('../backend/services/budget_service.mjs');
  const { tossClient } = await import('../backend/services/market_service.mjs');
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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_SELL_OK_TX_FAIL', executionPrice: 400000 });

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
  const { executeAiRealBuyWithIntent } = await import('../backend/services/ai_service.mjs');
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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_AI_BUY_OK' });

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
  const { BotService } = await import('../backend/services/bot_service.mjs');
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
  const { executeDefaultPriorityRealBuyForTest } = await import('../backend/services/scheduler_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();

  const origExec = pythonBridge.executeOrder;
  const calls = [];
  pythonBridge.executeOrder = async (params) => {
    calls.push(params.symbol);
    if (params.market === 'US') throw new Error('[PythonExecutor] 토스 API 오류 (500): broker internal error');
    return { success: true, orderId: 'TORD_KR_FALLBACK_OK' };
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
  const { BotService } = await import('../backend/services/bot_service.mjs');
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
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  openTradeAndPosition(db, { botId: 'bot_06_envelope_sniper', tradeMode: 'REAL', stockCode: 'AAPL', stockName: '애플', orderNo: 'REAL_SEARCH_1', price: 450000, qty: 0.01, amount: 4500 });
  const res = TradeService.getTrades({ mode: 'ALL', search: 'aapl' });
  assert.equal(res.trades.length, 1);
});

test('2nd P1-1: usMarketOverview는 거시 필터 HALT_NEW_BUYS 발동 시 정상 거래 허용 문구를 출력하지 않음', async () => {
  resetState();
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'HALT_NEW_BUYS', krRisk: 1, usRisk: 1 });
  try {
    const { AiService } = await import('../backend/services/ai_service.mjs');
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
  const { tossClient } = await import('../backend/services/market_service.mjs');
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
  const { BotService } = await import('../backend/services/bot_service.mjs');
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
    const { llmDecisionService } = await import('../backend/services/ai_service.mjs');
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
  const { BotService } = await import('../backend/services/bot_service.mjs');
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
  const { syncPgToSqliteBackup } = await import('../backend/db/pg_sync.mjs');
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

test('4th P0-2: backend 전체 SQL에 PostgreSQL 소문자 폴딩 깨짐을 유발하는 따옴표 없는 camelCase AS 별칭이 없어야 함', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dirs = ['backend/services', 'backend/common', 'backend/controllers', 'backend/db'];
  const badHits = [];
  const camelAliasRe = /\bAS\s+([a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*)\b/g;
  const sqlTypeNames = new Set(['NUMERIC', 'INTEGER', 'TEXT', 'REAL', 'FLOAT', 'DOUBLE', 'BIGINT', 'VARCHAR', 'INT', 'DATE', 'TIMESTAMP', 'BOOLEAN']);

  for (const dir of dirs) {
    const absDir = path.resolve(process.cwd(), dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir)) {
      if (!entry.endsWith('.mjs')) continue;
      const content = fs.readFileSync(path.join(absDir, entry), 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (/^\s*(export|import|\/\/|\*)/.test(line)) return;
        for (const m of line.matchAll(camelAliasRe)) {
          if (!sqlTypeNames.has(m[1].toUpperCase())) {
            badHits.push(`${dir}/${entry}:${idx + 1} (${m[1]})`);
          }
        }
      });
    }
  }
  assert.deepEqual(badHits, [], `PostgreSQL에서 소문자 폴딩될 camelCase SQL 별칭 발견: ${badHits.join(', ')}`);
});

test('4th P0-2b: VirtualEngine.getVirtualAccountSummary 및 NewsController.getNews는 PG 소문자 키 반환에서도 정상 집계', async () => {
  resetState();
  const { VirtualPaperTradingEngine } = await import('../backend/common/virtual_engine.mjs');
  const { NewsController } = await import('../backend/controllers/news_controller.mjs');

  const ve = new VirtualPaperTradingEngine(() => db, { getCurrentPrice: async () => ({ currentPrice: 100000 }) });
  const summary = await ve.getVirtualAccountSummary();
  assert.ok(summary.availableCash > 0, `가상 예수금이 0으로 누락되면 안 됨: ${summary.availableCash}`);

  db.prepare("INSERT INTO stock_news (title, link, source, published_at, summary, sentiment, keywords, created_at) VALUES ('Test', 'https://example.com/p02', 'SRC', '2026-11-21T00:00:00Z', 'sum', 'BULLISH', 'AI', '2026-11-21T00:00:00Z')").run();
  let captured = null;
  const fakeRes = {
    writeHead() {},
    end(body) { captured = JSON.parse(body); },
  };
  NewsController.getNews({}, fakeRes, new URL('http://127.0.0.1:8100/api/news?page=1&limit=10'));
  assert.equal(typeof captured.pagination.total, 'number');
  assert.equal(captured.counts.total, 1);
  assert.equal(captured.counts.bullish, 1);
});

test('4th P1-2: is_real_selected=0이지만 레거시 trade_mode=REAL인 봇은 수동 매매 시 실전 브로커가 아닌 가상 경로로 처리되며 reconcile 시 VIRTUAL 정규화', async () => {
  resetState();
  const { TradeService, pythonBridge } = await import('../backend/services/trade_service.mjs');
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const botId = 'bot_01_volatility_breakout';
  db.prepare("UPDATE bots SET is_real_selected = 0, is_real_running = 0, trade_mode = 'REAL' WHERE bot_id = ?").run(botId);

  let brokerCalled = false;
  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => { brokerCalled = true; return { success: true, orderId: 'SHOULD_NOT_CALL' }; };
  try {
    await assert.rejects(
      () => TradeService.executeManualTrade({ botId, side: 'SELL' }),
      /청산할 가상 포지션이 없습니다/
    );
    assert.equal(brokerCalled, false);
  } finally {
    pythonBridge.executeOrder = origExec;
  }

  BotService.syncDynamicRealBudget(db, { isMock: false, availableCash: 50000, availableUsd: 0, usdRate: 1350, totalAssetAmount: 50000 });
  const row = db.prepare('SELECT trade_mode FROM bots WHERE bot_id = ?').get(botId);
  assert.equal(row.trade_mode, 'VIRTUAL');
});

test('4th P1-3: executeAiRealBuyWithIntent는 60초 내 활성 order_intent 중복을 차단하고 체결 시 real_status_msg 및 SSE 발행', async () => {
  resetState();
  const { executeAiRealBuyWithIntent } = await import('../backend/services/ai_service.mjs');
  const { pythonBridge } = await import('../backend/services/trade_service.mjs');
  const { dashboardEventBus } = await import('../backend/common/event_bus.mjs');

  const botId = 'bot_06_envelope_sniper';
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, trade_mode = 'REAL', real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = ?").run(botId);
  const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
  const nowIso = '2026-11-21T15:00:00.000Z';

  // 1) 진행 중 PENDING 의도 존재 시 중복 차단
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, created_at, updated_at)
    VALUES ('AST_DUP_AI_1', ?, 'AAPL', 'BUY', 'US', 0, 5000, 'PENDING', ?, ?)
  `).run(botId, nowIso, nowIso);
  await assert.rejects(
    () => executeAiRealBuyWithIntent({
      db,
      bot,
      stock: { code: 'AAPL', name: '애플', market: 'US' },
      market: 'US',
      qty: 0.01,
      orderAmount: 3.5,
      price: 470000,
      orderBudgetKrw: 5000,
      exchangeRate: 1350,
      tossBal: { isMock: false, availableCash: 50000, availableUsd: 20, usdRate: 1350, holdings: [] },
      buyReason: 'AI 테스트',
      isFractional: true,
      nowIso,
    }),
    /중복 AI 실전 매수/
  );

  // 2) 정상 체결 시 real_status_msg 갱신 및 SSE 발행
  db.prepare("DELETE FROM order_intents WHERE client_order_id = 'AST_DUP_AI_1'").run();
  const events = [];
  const unsub = dashboardEventBus.subscribe((evt) => events.push(evt.type));
  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'AI_ORD_OK_1' });
  try {
    await executeAiRealBuyWithIntent({
      db,
      bot,
      stock: { code: 'AAPL', name: '애플', market: 'US' },
      market: 'US',
      qty: 0.01,
      orderAmount: 3.5,
      price: 470000,
      orderBudgetKrw: 5000,
      exchangeRate: 1350,
      tossBal: { isMock: false, availableCash: 50000, availableUsd: 20, usdRate: 1350, holdings: [] },
      buyReason: 'AI 테스트',
      isFractional: true,
      nowIso,
    });
    const updatedBot = db.prepare('SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = ?').get(botId);
    assert.ok(String(updatedBot.real_status_msg).includes('[🐍 Python 실전매수(AI)]'), updatedBot.real_status_msg);
    assert.ok(events.includes('trade_executed'));
    assert.ok(events.includes('bots_updated'));
  } finally {
    pythonBridge.executeOrder = origExec;
    unsub();
  }
});

test('4th P2-1: us_blacklist_tickers_json에 NVDA가 포함되고 KR이 HALT일 때 시황 문구에서 차단 종목·국내 매수 감시 문구 제외', async () => {
  resetState();
  const { AiService } = await import('../backend/services/ai_service.mjs');
  db.prepare(`
    UPDATE market_regime_filter
    SET kr_recommended_action = 'HALT_NEW_BUYS', kr_risk_alert = 1, kr_position_size_multiplier = 0,
        us_recommended_action = 'REDUCE_SIZE', us_risk_alert = 0, us_position_size_multiplier = 0.5,
        us_blacklist_tickers_json = '["NVDA"]', kr_blacklist_tickers_json = '["005930"]'
    WHERE id = 1
  `).run();

  const res = AiService.insertBriefingRecord(db, {
    provider: 'ollama',
    model: 'qwen3-news',
    fact: {
      krPrice: 4869.96, kr20Ma: 5391.73, kr20Diff: '-9.68', kr60Ma: 5380.95, krRegimeStatus: 'HOLD_CASH', isKrHoldCash: true,
      usPrice: 617.74, us20Ma: 611.78, us20Diff: '0.97', us60Ma: 609.94, usRegimeStatus: 'REDUCE_SIZE', isUsHoldCash: false,
      usdKrwRate: 1348.5, usOrderable: '12.86', regimeStatus: 'HOLD_CASH',
    },
    triggerType: 'AUTO',
    briefingText: '테스트 브리핑',
    analysisType: 'DEEP_PRO_60M',
  });

  assert.equal(res.us_market_overview.includes('엔비디아'), false, res.us_market_overview);
  assert.ok(res.us_market_overview.includes('QQQ'), res.us_market_overview);
  assert.equal(res.kr_market_overview.includes('온주(1주 단위) 알고리즘 타점 감시가 진행'), false, res.kr_market_overview);
  assert.ok(res.kr_market_overview.includes('전면 보류'), res.kr_market_overview);
});

// ============================================================================
// botCheck 2026-11-21 (5차) 회귀 테스트
// ============================================================================

test('5th P0-1: 토스 holdings 조회 부분 실패(holdingsVerified=false) 시 syncRealHoldingsWithDb·reconcileLocalWithBroker·validatePreTradeOrder(SELL)가 포지션을 오청산하지 않음', async () => {
  resetState();
  const scheduler = new SchedulerService();
  const { validatePreTradeOrder } = await import('../backend/common/pre_trade_guard.mjs');
  const { BotService } = await import('../backend/services/bot_service.mjs');

  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 100, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  db.prepare("INSERT INTO system_settings (key, value, updated_at) VALUES ('real_total_budget', '50000', '2026-11-21T00:00:00Z') ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value").run();

  const { positionId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_AAPL_PARTIAL_ERR',
    price: 450000,
    qty: 0.01,
    amount: 4500,
    buyDate: '2026-11-19T00:00:00.000Z',
  });

  const partialBal = {
    isMock: false,
    cashVerified: false,
    holdingsVerified: false,
    isPartialError: true,
    availableCash: 0,
    availableUsd: 0,
    totalAssetAmount: 0,
    holdings: [],
  };

  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1').all();
  // 1) syncRealHoldingsWithDb: 스킵되어 OPEN 보존
  scheduler.syncRealHoldingsWithDb(db, activeBots, partialBal, '2026-11-21T14:00:00.000Z', activeBots, { forceGhostCleanup: true });
  assert.equal(db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId).status, 'OPEN');

  // 2) reconcileLocalWithBroker: 대사 보류
  const recRes = await reconcileLocalWithBroker({ db, tossBal: partialBal, isManual: true, nowIso: '2026-11-21T14:00:00.000Z' });
  assert.equal(recRes.skipped, true);
  assert.equal(db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId).status, 'OPEN');

  // 3) validatePreTradeOrder(SELL): EXTERNAL_MANUAL_CLOSE 오판 없이 매도 허용
  const valRes = validatePreTradeOrder({
    bot: activeBots[0],
    stockCode: 'AAPL',
    side: 'SELL',
    qty: 0.01,
    price: 440000,
    market: 'US',
    brokerBalance: partialBal,
    db,
  });
  assert.equal(valRes.allowed, true);
  assert.notEqual(valRes.ruleCode, 'EXTERNAL_MANUAL_CLOSE');

  // 4) syncDynamicRealBudget: cashVerified=false & 0원 시 기존 real_total_budget(50000) 보존
  const budget = BotService.syncDynamicRealBudget(db, partialBal);
  assert.equal(budget, 50000);
});

test('5th P0-2: updateOrderIntentStatus(rethrow:true)가 트랜잭션 내부 DB 오류를 삼키지 않고 전파', async () => {
  resetState();
  const { updateOrderIntentStatus } = await import('../backend/common/risk_guard.mjs');
  db.db.exec(`
    CREATE TEMP TRIGGER fail_intent_update_rethrow_test
    BEFORE UPDATE ON order_intents
    WHEN NEW.client_order_id = 'AST_RETHROW_1'
    BEGIN
      SELECT RAISE(ABORT, 'SIMULATED_INTENT_UPDATE_FAIL');
    END;
  `);
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, created_at, updated_at)
    VALUES ('AST_RETHROW_1', 'bot_06_envelope_sniper', 'AAPL', 'BUY', 'US', 0, 5000, 'PENDING', '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z')
  `).run();

  try {
    assert.throws(
      () => updateOrderIntentStatus(db, 'AST_RETHROW_1', { status: 'CONFIRMED', rethrow: true }),
      /SIMULATED_INTENT_UPDATE_FAIL/
    );
    // rethrow:false(기본값)는 기존처럼 예외 삼킴
    assert.doesNotThrow(
      () => updateOrderIntentStatus(db, 'AST_RETHROW_1', { status: 'CONFIRMED' })
    );
  } finally {
    db.db.exec('DROP TRIGGER IF EXISTS fail_intent_update_rethrow_test;');
  }
});

test('5th P1-1: NewsController.getNews 검색은 소문자 q/tag에 대해 LOWER(...) LIKE LOWER(?)로 대소문자 무시 동작', async () => {
  resetState();
  const { NewsController } = await import('../backend/controllers/news_controller.mjs');
  db.prepare("INSERT INTO stock_news (title, link, source, published_at, summary, sentiment, keywords, created_at) VALUES ('NVDA AI Rally', 'https://example.com/nvda-case', 'SRC', '2026-11-21T00:00:00Z', 'Nvidia surges', 'BULLISH', 'NVDA,AI', '2026-11-21T00:00:00Z')").run();

  let captured = null;
  const fakeRes = { writeHead() {}, end(body) { captured = JSON.parse(body); } };
  NewsController.getNews({}, fakeRes, new URL('http://127.0.0.1:8100/api/news?q=nvda&tag=ai'));
  assert.equal(captured.news.length, 1);
  assert.equal(captured.news[0].title, 'NVDA AI Rally');
});

test('5th P1-2: generateFallbackDecisions는 circuitOpen 또는 블랙리스트 종목에 BUY 대신 HOLD 및 FALLBACK_QUANT 티어 기록', async () => {
  resetState();
  const { llmDecisionService } = await import('../backend/services/ai_service.mjs');
  db.prepare(`
    UPDATE market_regime_filter
    SET kr_recommended_action = 'HALT_NEW_BUYS', kr_risk_alert = 1,
        us_recommended_action = 'REDUCE_SIZE', us_risk_alert = 0,
        us_blacklist_tickers_json = '["NVDA"]'
    WHERE id = 1
  `).run();
  try {
    const res = llmDecisionService.generateFallbackDecisions(
      [
        { code: 'NVDA', name: '엔비디아', market: 'US' },
        { code: 'AAPL', name: '애플', market: 'US' },
      ],
      [{ title: 'Market news', summary: 'neutral', sentiment: 'NEUTRAL', keywords: 'US' }],
      '',
      { modelType: 'PRO', circuitOpen: true }
    );
    assert.ok(res.every((r) => r.action === 'HOLD'), JSON.stringify(res));
    const saved = db.prepare("SELECT model_tier, action FROM ai_trade_decisions WHERE symbol = 'AAPL' ORDER BY id DESC LIMIT 1").get();
    assert.equal(saved.model_tier, 'FALLBACK_QUANT_60M');
    assert.equal(saved.action, 'HOLD');
  } finally {
    setRegimeFilter();
  }
});

test('5th P1-3 & P2-1: 소액 계좌 이중 배수(0.5x0.3) + 1포지션 기보유 시 2번째 봇 $1 최소 주문 가능 & 500 실패 시 오류 문구 반영', async () => {
  resetState();
  const { executeDefaultPriorityRealBuyForTest } = await import('../backend/services/scheduler_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5200, real_available_krw = 5200 WHERE bot_id IN ('bot_06_envelope_sniper', 'bot_09_keltner_squeeze')").run();
  // 1포지션 기보유 상태(openRealCnt === 1)
  openTradeAndPosition(db, {
    botId: 'bot_09_keltner_squeeze',
    tradeMode: 'REAL',
    stockCode: 'MSFT',
    stockName: '마이크로소프트',
    orderNo: 'REAL_MSFT_SMALL_1',
    price: 500000,
    qty: 0.0027,
    amount: 1350,
    buyDate: '2026-11-21T00:00:00.000Z',
  });
  const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  const origExec = pythonBridge.executeOrder;
  let calledAmount = null;
  pythonBridge.executeOrder = async (params) => {
    calledAmount = params.orderAmount;
    throw new Error('[PythonExecutor] 토스 API 오류 (500): transient error');
  };

  try {
    const gate = { regime: 'BEARISH_DEFENSE', regimeMultiplier: 0.3, reason: 'REVERSION snipe' };
    const quantSig = { score: 95, reason: 'extreme oversold', shouldBuy: true };
    await executeDefaultPriorityRealBuyForTest({
      db,
      realBot,
      entryCandidates: [
        { stock: { code: 'AAPL', name: '애플', market: 'US', current_price: 450000, currentPriceUsd: 333.3, exchangeRate: 1350, isMock: false }, market: 'US', quantSig, gate, orderBudgetKrw: 1000 },
      ],
      priorityList: ['US_UNIT', 'US_FRACTIONAL'],
      remainingCap: 5200,
      krHalt: true,
      krMult: 0,
      krHeldCount: 0,
      MAX_KR_SLOTS: 2,
      usHalt: false,
      usMult: 0.5,
      usHeldCount: 0,
      MAX_US_SLOTS: 2,
      tossBal: { isMock: false, availableCash: 0, availableUsd: 11.5, usdRate: 1350, holdings: [] },
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
      defaultUsdRate: 1350,
      minFractionalKrw: 1350,
      pendingBotSellMsgs: new Map(),
      reservedSymbolsInCycle: new Set(),
      nowIso: '2026-11-21T15:00:00.000Z',
    });

    // 이중 배수(0.5*0.3=0.15 -> 780원)라도 remainingCap(5200) >= 1350원이므로 $1.00 주문 시도 도달
    assert.equal(calledAmount, 1);
    // 500 실패 후 하위 우선순위 없으면 탐색 중이 아니라 오류 대기 문구 반영
    const b6 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    assert.ok(String(b6.real_status_msg).includes('실전 매수 오류 대기'), b6.real_status_msg);
  } finally {
    pythonBridge.executeOrder = origExec;
  }
});

// ============================================================================
// botCheck 2026-11-21 (6차) 회귀 테스트
// ============================================================================

test('6th P0-1: reconcileTimeoutOrderIntents는 holdingsVerified=false 시 오확정 차단 및 TIMEOUT_UNKNOWN SELL 확정 시 손익·주문번호 복원', async () => {
  resetState();
  const scheduler = new SchedulerService();
  const { reconcileTimeoutOrderIntents } = await import('../backend/common/risk_guard.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_06_envelope_sniper'").run();

  const { tradeId, positionId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'REAL_NVDA_BUY_TO',
    price: 200000,
    qty: 0.01,
    amount: 2000,
    buyDate: '2026-11-20T00:00:00.000Z',
  });
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_TO_SELL_NVDA', 'bot_06_envelope_sniper', 'NVDA', 'SELL', 'US', 0.01, 2200, 'TIMEOUT_UNKNOWN', 'TORD_NVDA_SELL_OK', '2026-11-21T13:58:00.000Z', '2026-11-21T13:58:00.000Z')
  `).run();

  // 1) holdingsVerified=false 부분 장애 시 holdings=[]여도 CONFIRMED로 오판하면 안 됨
  const partialRes = await reconcileTimeoutOrderIntents(db, {
    tossBal: { isMock: false, holdingsVerified: false, holdings: [] },
    nowIso: '2026-11-21T14:00:00.000Z',
  });
  assert.equal(partialRes.confirmed, 0);
  assert.equal(db.prepare("SELECT status FROM order_intents WHERE client_order_id = 'AST_TO_SELL_NVDA'").get().status, 'TIMEOUT_UNKNOWN');

  // 2) holdingsVerified=true 정상 빈 잔고 시 CONFIRMED 전이 -> syncRealHoldingsWithDb가 실제 주문번호·손익 복원
  const verifiedRes = await reconcileTimeoutOrderIntents(db, {
    tossBal: { isMock: false, holdingsVerified: true, holdings: [] },
    nowIso: '2026-11-21T14:00:10.000Z',
  });
  assert.equal(verifiedRes.confirmed, 1);

  const activeBots = db.prepare('SELECT * FROM bots WHERE is_real_selected = 1').all();
  scheduler.syncRealHoldingsWithDb(
    db,
    activeBots,
    { isMock: false, holdingsVerified: true, holdings: [] },
    '2026-11-21T14:00:15.000Z',
    activeBots,
    { forceGhostCleanup: true }
  );

  const posRow = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId);
  const trRow = db.prepare('SELECT status, sell_order_no, sell_amount, profit_krw FROM trades WHERE id = ?').get(tradeId);
  assert.equal(posRow.status, 'CLOSED');
  assert.equal(trRow.status, 'CLOSED');
  assert.equal(trRow.sell_order_no, 'TORD_NVDA_SELL_OK');
  assert.equal(Number(trRow.sell_amount), 2200);
  assert.ok(Number(trRow.profit_krw) > 0, `복원 손익이 양수여야 함: ${trRow.profit_krw}`);
});

test('6th P0-2: reconcileLocalWithBroker는 LEDGER_SYNC_FAILED SELL 손익을 복원하고 QTY_MISMATCH 시 trades도 동기화', async () => {
  resetState();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_06_envelope_sniper'").run();

  const { tradeId: sellTradeId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'TSLA',
    stockName: '테슬라',
    orderNo: 'REAL_TSLA_REC_1',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyDate: '2026-11-20T00:00:00.000Z',
  });
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, broker_order_id, created_at, updated_at)
    VALUES ('AST_REC_LSF_TSLA', 'bot_06_envelope_sniper', 'TSLA', 'SELL', 'US', 0.01, 5500, 'LEDGER_SYNC_FAILED', 'TORD_TSLA_LSF', '2026-11-21T13:55:00.000Z', '2026-11-21T13:55:00.000Z')
  `).run();

  const { tradeId: qtyTradeId, positionId: qtyPosId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'MSFT',
    stockName: '마이크로소프트',
    orderNo: 'REAL_MSFT_QTY_1',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyDate: '2026-11-20T00:00:00.000Z',
  });

  const res = await reconcileLocalWithBroker({
    db,
    tossBal: {
      isMock: false,
      holdingsVerified: true,
      holdings: [{ stockCode: 'MSFT', stockName: '마이크로소프트', qty: 0.02, avgBuyPrice: 510000 }],
    },
    isManual: true,
    nowIso: '2026-11-21T14:00:00.000Z',
  });

  assert.ok(res.mismatches.some((m) => m.type === 'LEDGER_SELL_RECOVERED' && m.stockCode === 'TSLA'));
  const tslaTrade = db.prepare('SELECT status, sell_order_no, profit_krw FROM trades WHERE id = ?').get(sellTradeId);
  assert.equal(tslaTrade.status, 'CLOSED');
  assert.equal(tslaTrade.sell_order_no, 'TORD_TSLA_LSF');
  assert.ok(Number(tslaTrade.profit_krw) > 0);
  assert.equal(db.prepare("SELECT status FROM order_intents WHERE client_order_id = 'AST_REC_LSF_TSLA'").get().status, 'CONFIRMED');

  const msftPos = db.prepare('SELECT qty, buy_amount FROM bot_positions WHERE id = ?').get(qtyPosId);
  const msftTrade = db.prepare('SELECT buy_qty, buy_amount FROM trades WHERE id = ?').get(qtyTradeId);
  assert.equal(Number(msftPos.qty), 0.02);
  assert.equal(Number(msftTrade.buy_qty), 0.02);
  assert.equal(Number(msftTrade.buy_amount), Number(msftPos.buy_amount));
});

test('6th P0-3: rotateWeeklyTopBotsByFamily·selectRealTradingBots·updateRealBudgetAllocations가 실계좌에서 과거 손실 및 보유 포지션을 이중 차감하지 않음', async () => {
  resetState();
  const { BotService } = await import('../backend/services/bot_service.mjs');
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 100 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  db.prepare(`
    INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, sell_price, sell_qty, sell_amount, sell_date, profit_krw, profit_pct, status)
    VALUES ('bot_06_envelope_sniper', 'REAL', 'AAPL', '애플', 'REAL_PAST_LOSS_6', 450000, 0.01, 4500, '2026-11-10T00:00:00Z', 400000, 0.01, 4000, '2026-11-11T00:00:00Z', -8000, -17.7, 'CLOSED')
  `).run();

  const liveBal = {
    isMock: false,
    availableCash: 10000,
    availableUsd: 0,
    usdRate: 1350,
    totalAssetAmount: 15000,
  };
  await BotService.selectRealTradingBots(['bot_06_envelope_sniper'], { db, skipTossSync: true, tossBal: liveBal });
  const b6Sel = db.prepare("SELECT real_allocated_capital, real_available_krw FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  // dynamicBudget=floor(15000*0.9)=13500, cashShare=10000 -> 과거 손실 -8000이 이중 차감되지 않고 min(13500, 10000)=10000
  assert.equal(Number(b6Sel.real_allocated_capital), 13500);
  assert.equal(Number(b6Sel.real_available_krw), 10000);

  await BotService.updateRealBudgetAllocations(13500, [{ bot_id: 'bot_06_envelope_sniper', ratio: 100 }], { db, skipTossSync: true, tossBal: liveBal });
  const b6Alloc = db.prepare("SELECT real_available_krw FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.equal(Number(b6Alloc.real_available_krw), 10000);

  const rotRes = await BotService.rotateWeeklyTopBotsByFamily([], { db, skipTossSync: true, tossBal: liveBal });
  assert.equal(rotRes.totalBudget, 13500);
});

test('6th P1-1 & P1-2: 양대 시장 HALT_NEW_BUYS(multiplier=0) 정합성 및 evaluateWithHybridLLM 만료 BUY 차단', async () => {
  resetState();
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'HALT_NEW_BUYS', krRisk: 1, usRisk: 1 });
  db.prepare("UPDATE market_regime_filter SET recommended_action = 'HALT_NEW_BUYS', risk_alert = 1, position_size_multiplier = 0.0, kr_position_size_multiplier = 0.0, us_position_size_multiplier = 0.0 WHERE id = 1").run();

  try {
    const { AiService } = await import('../backend/services/ai_service.mjs');
    const { TradeService } = await import('../backend/services/trade_service.mjs');

    const algoSt = AiService.getLlmAlgoTradingStatus(db, 'HOLD_CASH');
    assert.equal(algoSt.position_size_multiplier, 0);
    assert.equal(algoSt.status_code, 'HALT_NEW_BUYS');

    // 과거(3시간 전) FLASH BUY + 최신 BEARISH_DEFENSE MARKET 삽입 -> 만료 BUY가 CONSENSUS_BUY로 새어 나오면 안 됨
    db.prepare(`
      INSERT INTO ai_trade_decisions (symbol, stock_name, market, action, confidence, sentiment_score, reasoning, model_type, model_tier, market_regime, created_at)
      VALUES
        ('AAPL', '애플', 'US', 'BUY', 88, 7.5, '과거 매수', 'FLASH', 'GEMINI_FLASH_30M', 'BULLISH_MOMENTUM', '2026-11-21T10:00:00.000Z'),
        ('AAPL', '애플', 'US', 'BUY', 86, 6.0, '1시간전 매수', 'PRO', 'GEMINI_PRO_60M', 'NEUTRAL_BOX', '2026-11-21T13:00:00.000Z'),
        ('MARKET', '한·미 시장종합', 'GLOBAL', 'HOLD', 85, -6.5, '약세장 전환', 'FLASH', 'OLLAMA_QWEN3_30M', 'BEARISH_DEFENSE', '2026-11-21T14:00:00.000Z')
    `).run();

    const hybrid = TradeService.evaluateWithHybridLLM(
      [{ code: 'AAPL', name: '애플', market: 'US' }],
      { db, nowMs: Date.parse('2026-11-21T14:05:00.000Z') }
    );
    assert.equal(hybrid.length, 1);
    assert.equal(hybrid[0].action, 'HOLD');
  } finally {
    setRegimeFilter();
    db.prepare("DELETE FROM ai_trade_decisions").run();
    db.prepare("UPDATE market_regime_filter SET position_size_multiplier = 1.0, kr_position_size_multiplier = 1.0, us_position_size_multiplier = 1.0 WHERE id = 1").run();
  }
});

test('6th P1-3, P1-4, P2-1, P2-2: 수동 매매 중복 의도 차단, toggleRealRunning 동기화, translateSql 표준 이스케이프, 부분 시장 슬롯 만석 문구', async () => {
  resetState();
  const { translateSql } = await import('../backend/db/index.mjs');
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const { TradeService } = await import('../backend/services/trade_service.mjs');

  // P2-1: SQL 표준 '' 이스케이프 및 끝 백슬래시 리터럴
  const translated = translateSql("SELECT 'a\\', ? FROM t WHERE note = 'it''s ?' AND v = MAX(0, a - ?)");
  assert.equal(translated, "SELECT 'a\\', $1 FROM t WHERE note = 'it''s ?' AND v = GREATEST(0, a - $2)");

  // P1-4: toggleRealRunning 시 last_status_msg 동시 갱신
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  BotService.toggleRealRunning('bot_06_envelope_sniper', false);
  const toggled = db.prepare("SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.equal(toggled.last_status_msg, toggled.real_status_msg);

  // P1-3: 수동 실전 매도 시 활성 order_intent 존재하면 즉시 차단
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_AAPL_MAN_1',
    price: 450000,
    qty: 0.01,
    amount: 4500,
  });
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO order_intents (client_order_id, bot_id, symbol, side, market, requested_qty, requested_amount_krw, status, created_at, updated_at)
    VALUES ('AST_MAN_SELL_LOCK', 'bot_06_envelope_sniper', 'AAPL', 'SELL', 'US', 0.01, 4500, 'TIMEOUT_UNKNOWN', ?, ?)
  `).run(nowIso, nowIso);
  await assert.rejects(
    () => TradeService.executeManualTrade({ botId: 'bot_06_envelope_sniper', side: 'SELL', stockCode: 'AAPL' }),
    /중복 수동 청산을 차단/
  );

  // P2-2: KR HALT + US 슬롯 만석(2/2) 시 일반 탐색 문구 대신 슬롯 한도 문구 표기
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'NORMAL', krRisk: 1, usRisk: 0 });
  try {
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1 WHERE bot_id = 'bot_06_envelope_sniper'").run();
    openTradeAndPosition(db, {
      botId: 'bot_06_envelope_sniper',
      tradeMode: 'REAL',
      stockCode: 'MSFT',
      stockName: '마이크로소프트',
      orderNo: 'REAL_MSFT_SLOT_2',
      price: 500000,
      qty: 0.01,
      amount: 5000,
    });
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots,
      activeRealBots: allBots.filter((b) => b.is_real_selected === 1 && b.is_real_running === 1),
      candidateQuotes: [
        { code: '005930', name: '삼성전자', market: 'KR', current_price: 70000, isMock: false },
        { code: 'NVDA', name: '엔비디아', market: 'US', current_price: 200000, isMock: false },
      ],
      marketStatus: { kr: { phase: 'REGULAR' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1350 },
      tossBal: { isMock: false, availableCash: 50000, availableUsd: 50, usdRate: 1350, holdings: [] },
      nowIso: '2026-11-21T14:10:00.000Z',
    });
    const b6Slot = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    assert.ok(String(b6Slot.real_status_msg).includes('시장별 슬롯 한도 도달'), b6Slot.real_status_msg);
  } finally {
    setRegimeFilter();
  }
});

test('7th P0-1: applyCachedDecisions는 오래된 BULLISH BUY를 부활시키지 않으며 MARKET(BEARISH_DEFENSE) 레짐을 보존', async () => {
  resetState();
  const { AiService, evaluateRegimeGateForNewEntry } = await import('../backend/services/ai_service.mjs');
  const { TradeService } = await import('../backend/services/trade_service.mjs');

  // 2일 전 만료된 FLASH BUY + 10분 전 Ollama MARKET(BEARISH_DEFENSE)
  const oldTs = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const recentMarketTs = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  db.prepare(`
    INSERT INTO ai_trade_decisions (symbol, stock_name, market, action, confidence, sentiment_score, reasoning, model_type, model_tier, market_regime, created_at)
    VALUES
      ('000660', 'SK하이닉스', 'KR', 'BUY', 90, 8.0, '과거 강세장 매수', 'FLASH', 'GEMINI_FLASH_30M', 'BULLISH_MOMENTUM', ?),
      ('NVDA', '엔비디아', 'US', 'BUY', 89, 7.5, '과거 강세장 매수', 'FLASH', 'GEMINI_FLASH_30M', 'BULLISH_MOMENTUM', ?),
      ('MARKET', '한·미 시장종합', 'GLOBAL', 'HOLD', 85, -45, '약세 방어', 'FLASH', 'OLLAMA_QWEN3_30M', 'BEARISH_DEFENSE', ?)
  `).run(oldTs, oldTs, recentMarketTs);

  const sched = new SchedulerService();
  await sched.applyCachedDecisions({
    modelType: 'FLASH',
    slotKey: '2026-11-22_04:30_FLASH',
    slotLabel: '04:30',
    skipReason: '테스트 스마트 캐시 연장',
    currentFact: null,
  });

  // 만료된 BUY 행이 CACHED로 복제 부활하지 않아야 함
  const cachedBuys = db.prepare(`
    SELECT * FROM ai_trade_decisions
    WHERE execution_status = 'CACHED' AND action = 'BUY'
  `).all();
  assert.equal(cachedBuys.length, 0);

  // evaluateRegimeGateForNewEntry는 BEARISH_DEFENSE를 유지해야 함
  const bot09 = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_09_keltner_squeeze'").get();
  const gate = evaluateRegimeGateForNewEntry(bot09, { code: 'NVDA', name: '엔비디아', market: 'US' }, { score: 85, shouldBuy: true }, { db });
  assert.equal(gate.regime, 'BEARISH_DEFENSE');
  assert.equal(gate.allowNewBuy, false);

  // 동일 밀리초 BEARISH_DEFENSE MARKET + BUY가 있더라도 sanitizeStaleBuy가 HOLD로 무효화
  const sameTs = new Date().toISOString();
  db.prepare(`
    INSERT INTO ai_trade_decisions (symbol, stock_name, market, action, confidence, sentiment_score, reasoning, model_type, model_tier, market_regime, created_at)
    VALUES
      ('AAPL', '애플', 'US', 'BUY', 88, 6.0, '동시각 BUY', 'FLASH', 'GEMINI_FLASH_30M', 'BULLISH_MOMENTUM', ?),
      ('MARKET', '한·미 시장종합', 'GLOBAL', 'HOLD', 85, -45, '동시각 약세', 'FLASH', 'OLLAMA_QWEN3_30M', 'BEARISH_DEFENSE', ?)
  `).run(sameTs, sameTs);
  const hybrid = TradeService.evaluateWithHybridLLM([{ code: 'AAPL', name: '애플', market: 'US' }], { db });
  assert.equal(hybrid[0].action, 'HOLD');
  const algoSt = AiService.getLlmAlgoTradingStatus(db, 'NORMAL');
  assert.equal(algoSt.buy_count, 0);
});

test('7th P0-2: 토스 KRW 500 점검 부분 장애 시 cashVerified=false 및 AssetSnapshotService/syncDynamicRealBudget 오염 차단', async () => {
  resetState();
  const { TossClient } = await import('../backend/common/toss_client.mjs');
  const { AssetSnapshotService } = await import('../backend/services/asset_snapshot_service.mjs');
  const { BotService } = await import('../backend/services/bot_service.mjs');

  // 1) TossClient: KRW 500 maintenance + USD 200 + holdings 200 -> cashVerified=false, isPartialError=true
  const tc = new TossClient(process.cwd());
  tc.loadConfig = () => ({ api_key: 'k', api_secret: 's', account_no: '123', base_url: 'https://example.test' });
  tc.getAuthToken = async () => 'tok';
  tc.getAccountSeq = async () => ({ accountSeq: 1, accountNo: '123' });
  tc.getExchangeRate = async () => 1350;
  tc.fetchWithAuth = async (urlPath) => {
    if (urlPath.includes('currency=KRW')) {
      return { ok: false, status: 500, text: async () => '{"error":{"code":"maintenance"}}' };
    }
    if (urlPath.includes('currency=USD')) {
      return { ok: true, status: 200, json: async () => ({ result: { cashBuyingPower: '10.00' } }) };
    }
    if (urlPath.includes('/holdings')) {
      return { ok: true, status: 200, json: async () => ({ result: { marketValue: { amount: { krw: '0', usd: '0' } }, totalPurchaseAmount: { krw: '0', usd: '0' }, items: [] } }) };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const partialBal = await tc.getAccountBalance({ forceRefresh: true });
  assert.equal(partialBal.krwCashVerified, false);
  assert.equal(partialBal.usdCashVerified, true);
  assert.equal(partialBal.cashVerified, false);
  assert.equal(partialBal.isPartialError, true);
  assert.equal(tc._balanceCache, null);

  // 2) syncDynamicRealBudget는 KRW 부분 장애 응답으로 기존 real_total_budget을 축소 덮어쓰지 않아야 함
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('real_total_budget', '500000', ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(new Date().toISOString());
  const keptBudget = BotService.syncDynamicRealBudget(db, partialBal);
  assert.equal(keptBudget, 500000);
  const storedBudget = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
  assert.equal(storedBudget.value, '500000');

  // 3) AssetSnapshotService는 부분 장애/Mock 응답으로 월별 자산 스냅샷을 덮어쓰지 않아야 함
  const kstYm = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
  db.prepare(`
    INSERT INTO monthly_asset_snapshots (year_month, month_start_date, month_start_asset, current_asset, cash_krw, stock_eval_krw, change_krw, change_pct, snapshot_date)
    VALUES (?, ?, 100000, 120000, 120000, 0, 20000, 20.0, ?)
    ON CONFLICT (year_month) DO UPDATE SET current_asset = 120000, cash_krw = 120000
  `).run(kstYm, `${kstYm}-01`, `${kstYm}-22`);

  await AssetSnapshotService.recordOrUpdateCurrentSnapshot(partialBal);
  const snapAfter = db.prepare('SELECT current_asset, cash_krw FROM monthly_asset_snapshots WHERE year_month = ?').get(kstYm);
  assert.equal(Number(snapAfter.current_asset), 120000);
  assert.equal(Number(snapAfter.cash_krw), 120000);
});

test('7th P1-1, P1-4, P2-1, P2-2: 매도 422 쿨다운 격리, usMarketOverview 정합성, translateSql 주석 보존, 가상 체결 시 실전 봇 last_status_msg 보호', async () => {
  resetState();
  const { handleRealOrderFailureCooldown } = await import('../backend/services/scheduler_service.mjs');
  const { AiService } = await import('../backend/services/ai_service.mjs');
  const { translateSql } = await import('../backend/db/index.mjs');

  // P1-1: SELL 422 insufficient-sellable-quantity는 US_BUYING_POWER 쿨다운을 걸면 안 됨
  const sellCd = handleRealOrderFailureCooldown(
    'US',
    'SBUX',
    '토스 API 오류 (422): {"error":{"code":"insufficient-sellable-quantity","message":"매도 가능 수량이 부족합니다."}}',
    Date.now(),
    'SELL'
  );
  assert.equal(sellCd, null);

  // BUY 422 insufficient-buying-power는 정상적으로 5분 쿨다운 적용
  const buyCd = handleRealOrderFailureCooldown(
    'US',
    'SBUX',
    '토스 API 오류 (422): {"error":{"code":"insufficient-buying-power"}}',
    Date.now(),
    'BUY'
  );
  assert.equal(buyCd?.kind, 'INSUFFICIENT_POWER');
  clearRealOrderCooldownsForTest();

  // P1-4: pro.avoidTickers(QQQ, TSLA) + BEARISH_DEFENSE + 실전 보유 0건 -> usMarketOverview 정합성 검증
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('ai_regime_snapshot_pro', ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(JSON.stringify({ marketRegime: 'BEARISH_DEFENSE', avoidTickers: ['QQQ', 'TSLA', 'NVDA'] }), nowIso);
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('ai_regime_snapshot_flash', ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(JSON.stringify({ marketRegime: 'BEARISH_DEFENSE', avoidTickers: ['NVDA'] }), nowIso);
  setRegimeFilter({ krAction: 'HALT_NEW_BUYS', usAction: 'REDUCE_SIZE', krRisk: 1, usRisk: 0 });
  try {
    const rec = AiService.insertBriefingRecord(db, {
      provider: 'ollama',
      model: 'qwen3-news',
      triggerType: 'AUTO',
      briefingText: '테스트 브리핑',
      analysisType: 'FLASH_30M',
      fact: {
        krPrice: 4869, kr20Ma: 5391, kr60Ma: 5380, kr20Diff: '-9.68', isKrHoldCash: true, krRegimeStatus: 'HOLD_CASH',
        usPrice: 617, us20Ma: 611, us60Ma: 609, us20Diff: '0.97', isUsHoldCash: false, usRegimeStatus: 'REDUCE_SIZE',
        usdKrwRate: 1348.5, usOrderable: '12.86', usNextOpenLabel: '월 23:30', regimeStatus: 'PARTIAL_HOLD',
      },
    });
    assert.ok(!rec.us_market_overview.includes('QQQ, 애플'), `회피 종목 QQQ가 추천에 포함됨: ${rec.us_market_overview}`);
    assert.ok(!rec.us_market_overview.includes('테슬라'), `회피 종목 테슬라가 추천에 포함됨: ${rec.us_market_overview}`);
    assert.ok(!rec.us_market_overview.includes('예약된 익절/손절 매도와'), `보유 0건인데 예약 매도 문구 노출: ${rec.us_market_overview}`);
    assert.ok(rec.us_market_overview.includes('BEARISH_DEFENSE'), `BEARISH_DEFENSE 레짐 미반영: ${rec.us_market_overview}`);
  } finally {
    setRegimeFilter();
  }

  // P2-1: translateSql이 SQL 주석(-- 및 /* */) 내부의 ?와 MAX()를 건드리지 않음
  const sqlWithComments = "-- comment with ? and MAX(0, 1)\nSELECT /* block ? comment */ MAX(0, a - ?) FROM t WHERE b = ?";
  assert.equal(
    translateSql(sqlWithComments),
    "-- comment with ? and MAX(0, 1)\nSELECT /* block ? comment */ GREATEST(0, a - $1) FROM t WHERE b = $2"
  );

  // P2-2: 가상 매수 체결 시 실전 선택 봇(is_real_selected=1)의 last_status_msg가 가상 문구로 덮어쓰이지 않음
  const { VirtualPaperTradingEngine } = await import('../backend/common/virtual_engine.mjs');
  db.prepare(`
    UPDATE bots
    SET is_real_selected = 1, is_real_running = 1, virtual_krw = 1000000,
        real_status_msg = '[🌙 휴장 대기] 실전 상태 보존 테스트',
        last_status_msg = '[🌙 휴장 대기] 실전 상태 보존 테스트'
    WHERE bot_id = 'bot_06_envelope_sniper'
  `).run();
  const vEngine = new VirtualPaperTradingEngine(
    () => db,
    { getCurrentPrice: async () => ({ stockCode: 'AAPL', stockName: '애플', currentPrice: 300000, askPrice1: 300000, bidPrice1: 300000, isFractional: true, isMock: false }) }
  );
  await vEngine.executeVirtualBuy({ botId: 'bot_06_envelope_sniper', stockCode: 'AAPL', stockName: '애플', requestedBudget: 100000, isFractional: true });
  const b6AfterVirt = db.prepare("SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.equal(b6AfterVirt.last_status_msg, '[🌙 휴장 대기] 실전 상태 보존 테스트');
});

test('8th P1-1, P1-2, P1-3, P2-1, P2-2: 브로커 fetch 타임아웃 signal, 킬스위치 리셋 카운터 초기화, Python 필터 정규화, handleAction 격리, NewsController 페이지 클램핑', async () => {
  resetState();
  const { execFileSync } = await import('node:child_process');
  const { TossClient } = await import('../backend/common/toss_client.mjs');
  const { TradeController } = await import('../backend/controllers/trade_controller.mjs');
  const { NewsController } = await import('../backend/controllers/news_controller.mjs');
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const { recordOrderError, getRiskGuardStatus, deactivateKillSwitch } = await import('../backend/common/pre_trade_guard.mjs');

  // P1-1: TossClient.fetchWithAuth가 명시적 signal 미지정 시에도 AbortSignal 타임아웃을 부착하는지 검증
  const origFetch = globalThis.fetch;
  let capturedSignal = null;
  globalThis.fetch = async (_url, opts) => {
    capturedSignal = opts?.signal || null;
    return { ok: true, status: 200, json: async () => ({ result: [] }) };
  };
  try {
    const tc = new TossClient(process.cwd());
    tc.loadConfig = () => ({ api_key: 'k', api_secret: 's', account_no: '123', base_url: 'https://example.test' });
    tc.getAuthToken = async () => 'tok';
    tc.getAccountSeq = async () => ({ accountSeq: 1, accountNo: '123' });
    await tc.fetchWithAuth('/api/v1/prices?symbols=AAPL', { method: 'GET' }, false);
    assert.ok(capturedSignal && typeof capturedSignal.aborted === 'boolean', 'fetchWithAuth must attach AbortSignal timeout');
  } finally {
    globalThis.fetch = origFetch;
  }

  // P1-2: TradeController.postResetKillSwitch 호출 시 consecutiveOrderErrors도 0으로 리셋되어 1회 오류로 즉시 재발동되지 않아야 함
  deactivateKillSwitch('TEST', { db });
  recordOrderError('err1', { db });
  recordOrderError('err2', { db });
  recordOrderError('err3', { db });
  assert.equal(getRiskGuardStatus({ db }).killSwitch.active, true);

  let resetStatusCode = 0;
  const fakeReq = {
    on(ev, cb) {
      if (ev === 'data') cb(Buffer.from('{}'));
      if (ev === 'end') cb();
    },
  };
  const fakeRes = {
    writeHead(code) { resetStatusCode = code; },
    end() {},
  };
  await TradeController.postResetKillSwitch(fakeReq, fakeRes);
  assert.equal(resetStatusCode, 200);
  const afterReset = getRiskGuardStatus({ db });
  assert.equal(afterReset.killSwitch.active, false);
  assert.equal(afterReset.consecutiveOrderErrors, 0);
  const nextErr = recordOrderError('single transient error', { db });
  assert.equal(nextErr.killSwitchTriggered, false);
  assert.equal(nextErr.consecutiveErrors, 1);
  deactivateKillSwitch('TEST', { db });

  // P1-3: Python llm_filter_worker.py 액션-배율 정규화 및 중립(0.0%) 폴백 검증
  const pyOut = execFileSync(
    'python3',
    [
      '-c',
      [
        'import sys, json',
        'sys.path.insert(0, "backend/python")',
        'import llm_filter_worker as w',
        'res = {',
        '  "halt": w.normalize_action_multiplier("HALT_NEW_BUYS", 0.5),',
        '  "norm": w.normalize_action_multiplier("NORMAL", 0.0),',
        '  "red0": w.normalize_action_multiplier("REDUCE_SIZE", 0.0),',
        '  "red1": w.normalize_action_multiplier("REDUCE_SIZE", 1.0),',
        '  "red03": w.normalize_action_multiplier("REDUCE_SIZE", 0.3),',
        '  "fb_us": w.make_fallback_regime({"kospi_index": 2600, "kospi_20ma": 2500, "kospi_above_20ma": True, "kospi_change_rate": 0.0, "kosdaq_change_rate": 0.0, "nasdaq_index": 25000, "nasdaq_change_rate": 0.0, "sp500_index": 7500, "sp500_change_rate": 0.0})["us"]["recommended_action"],',
        '}',
        'print(json.dumps(res))',
      ].join('\n'),
    ],
    { encoding: 'utf8' }
  );
  const pyParsed = JSON.parse(pyOut.trim());
  assert.equal(pyParsed.halt, 0.0);
  assert.equal(pyParsed.norm, 1.0);
  assert.equal(pyParsed.red0, 0.5);
  assert.equal(pyParsed.red1, 0.5);
  assert.equal(pyParsed.red03, 0.3);
  assert.equal(pyParsed.fb_us, 'NORMAL');

  // P2-1: BotService.handleAction('START')는 실전 미선택 봇에 is_real_running=1을 부여하지 않아야 함
  db.prepare("UPDATE bots SET is_real_selected = 0, is_real_running = 0 WHERE bot_id = 'bot_04_macd_volume_surge'").run();
  await BotService.handleAction('bot_04_macd_volume_surge', 'START');
  const b4 = db.prepare("SELECT is_real_running FROM bots WHERE bot_id = 'bot_04_macd_volume_surge'").get();
  assert.equal(Number(b4.is_real_running), 0);

  // P2-2: NewsController.getNews는 음수/0/과대 page·limit을 안전 클램핑해야 함
  let newsPayload = null;
  const newsRes = {
    writeHead() {},
    end(body) { newsPayload = JSON.parse(body); },
  };
  NewsController.getNews({}, newsRes, new URL('http://localhost/api/news?page=-3&limit=9999'));
  assert.equal(newsPayload.pagination.page, 1);
  assert.equal(newsPayload.pagination.limit, 200);
});

// ============================================================================
// botCheck 2026-11-22 회귀 테스트 (P0-1, P0-2, P1-1, P1-2, P2-2)
// ============================================================================

test('2026-11-22 P0-1 & P1-2: 부분 장애 잔고(cashVerified=false) 시 로테이션/봇선택/사전방화벽 안전 보호 및 last_status_msg 동기화', async () => {
  resetState();
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const { validatePreTradeOrder } = await import('../backend/common/pre_trade_guard.mjs');

  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('real_total_budget', '15609', '2026-11-22T00:00:00.000Z')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run();
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 100, real_allocated_capital = 15609, real_available_krw = 15609, last_status_msg = '[키움시세 가상매도] 구문구' WHERE bot_id = 'bot_06_envelope_sniper'").run();

  const partialErrBal = {
    isMock: false,
    isPartialError: true,
    krwCashVerified: false,
    usdCashVerified: true,
    cashVerified: false,
    holdingsVerified: true,
    availableCash: 0,
    availableUsd: 0,
    availableUsdKrw: 0,
    totalAssetAmount: 0,
    usdRate: 1350,
    holdings: [],
  };

  // 1) rotateWeeklyTopBotsByFamily는 부분 장애 잔고로 real_total_budget을 0으로 덮어쓰지 않고 last_status_msg도 동기화
  const rotRes = await BotService.rotateWeeklyTopBotsByFamily([], {
    db,
    tossBal: partialErrBal,
    skipTossSync: true,
    nowDate: new Date('2026-11-23T00:00:00.000Z'),
  });
  assert.equal(rotRes.success, true);
  const budgetAfterRot = Number(db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get()?.value || 0);
  assert.equal(budgetAfterRot, 15609);
  for (const w of rotRes.winners) {
    const row = db.prepare('SELECT real_available_krw, real_status_msg, last_status_msg FROM bots WHERE bot_id = ?').get(w.bot_id);
    assert.ok(Number(row.real_available_krw) > 0, `winner ${w.bot_id} available should not be zeroed`);
    assert.equal(row.last_status_msg, row.real_status_msg);
  }

  // 2) selectRealTradingBots도 부분 장애 잔고 시 real_available_krw를 0으로 캡핑하지 않고 last_status_msg 동기화
  await BotService.selectRealTradingBots(['bot_06_envelope_sniper'], {
    db,
    tossBal: partialErrBal,
    skipTossSync: true,
  });
  const b6 = db.prepare("SELECT real_available_krw, real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.equal(Number(b6.real_available_krw), 15609);
  assert.equal(b6.last_status_msg, b6.real_status_msg);

  // 3) validatePreTradeOrder는 KRW 미검증 부분 장애 시 BROKER_INSUFFICIENT_CASH 대신 BROKER_BALANCE_UNVERIFIED 반환
  const guardRes = validatePreTradeOrder({
    db,
    bot: { bot_id: 'bot_06_envelope_sniper' },
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 50000,
    orderBudgetKrw: 50000,
    brokerBalance: partialErrBal,
  });
  assert.equal(guardRes.allowed, false);
  assert.equal(guardRes.ruleCode, 'BROKER_BALANCE_UNVERIFIED');
});

test('2026-11-22 P0-2: 탈락 봇(is_real_selected=0)의 Stickiness REAL 포지션 웹 수동 매도 정상 청산', async () => {
  resetState();
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  const { tossClient } = await import('../backend/services/market_service.mjs');

  db.prepare("UPDATE bots SET is_real_selected = 0, is_real_running = 0 WHERE bot_id = 'bot_02_inst_dual_momentum'").run();
  const { positionId, tradeId } = openTradeAndPosition(db, {
    botId: 'bot_02_inst_dual_momentum',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_STICKY_AAPL_1',
    price: 450000,
    qty: 0.01,
    amount: 4500,
    buyDate: '2026-11-20T01:00:00.000Z',
  });

  const origBal = tossClient.getAccountBalance;
  const origPrice = tossClient.getCurrentPrice;
  const origExec = pythonBridge.executeOrder;
  let brokerCalled = 0;

  tossClient.getAccountBalance = async () => ({
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    holdingsVerified: true,
    availableCash: 0,
    availableUsd: 10,
    usdRate: 1350,
    totalAssetAmount: 18000,
    holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 450000, currentPrice: 460000 }],
  });
  tossClient.getCurrentPrice = async () => ({
    stockCode: 'AAPL',
    stockName: '애플',
    currentPrice: 460000,
    exchangeRate: 1350,
    isMock: false,
  });
  pythonBridge.executeOrder = async (params) => {
    brokerCalled += 1;
    assert.equal(params.side, 'SELL');
    assert.equal(params.symbol, 'AAPL');
    return { success: true, orderId: 'TORD_MANUAL_STICKY_SELL_1' };
  };

  try {
    const res = await TradeService.executeManualTrade({
      botId: 'bot_02_inst_dual_momentum',
      side: 'SELL',
      stockCode: 'AAPL',
      positionId,
    });
    assert.equal(res.success, true);
    assert.equal(brokerCalled, 1);
    const pos = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId);
    const tr = db.prepare('SELECT status, sell_order_no FROM trades WHERE id = ?').get(tradeId);
    assert.equal(pos.status, 'CLOSED');
    assert.equal(tr.status, 'CLOSED');
    assert.equal(tr.sell_order_no, 'TORD_MANUAL_STICKY_SELL_1');
  } finally {
    tossClient.getAccountBalance = origBal;
    tossClient.getCurrentPrice = origPrice;
    pythonBridge.executeOrder = origExec;
  }
});

test('2026-11-22 P1-1 & P2-2: isLedgerSyncFailed 예외 시 404/잔고 오인 닫힘 차단 및 translateSql INSERT OR REPLACE 차단', async () => {
  resetState();
  const { translateSql } = await import('../backend/db/index.mjs');

  // P2-2: INSERT OR REPLACE 조기 차단
  assert.throws(
    () => translateSql("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('a', '1')"),
    /INSERT OR REPLACE/
  );

  // P1-1: 매도 체결 후 원장 실패 메시지에 '404'가 포함되어도 포지션을 임의로 닫지 않고 LEDGER_SYNC_FAILED 보존
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const { positionId, tradeId } = openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'TSLA',
    stockName: '테슬라',
    orderNo: 'REAL_TSLA_LSF_404',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyDate: '2026-11-20T01:00:00.000Z',
  });

  db.db.exec(`
    CREATE TEMP TRIGGER fail_trade_close_404_test
    BEFORE UPDATE ON trades
    WHEN NEW.status = 'CLOSED' AND OLD.id = ${tradeId}
    BEGIN
      SELECT RAISE(ABORT, 'DB_ERROR_404_잔고_동기화_실패');
    END;
  `);

  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_SELL_LSF_404', executionPrice: 450000 });

  try {
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots,
      activeRealBots: allBots.filter((b) => b.is_real_selected === 1),
      candidateQuotes: [{ code: 'TSLA', name: '테슬라', market: 'US', current_price: 450000, isMock: false }],
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1350 },
      tossBal: {
        isMock: false,
        cashVerified: true,
        krwCashVerified: true,
        usdCashVerified: true,
        holdingsVerified: true,
        availableCash: 50000,
        availableUsd: 50,
        usdRate: 1350,
        holdings: [{ stockCode: 'TSLA', stockName: '테슬라', qty: 0.01, avgBuyPrice: 500000, currentPrice: 450000, unrealizedProfitPct: -10.0 }],
      },
      nowIso: '2026-11-22T01:00:00.000Z',
    });

    const pos = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId);
    assert.equal(pos.status, 'OPEN');
    const intent = db.prepare("SELECT status, broker_order_id FROM order_intents WHERE symbol = 'TSLA' AND side = 'SELL' ORDER BY id DESC LIMIT 1").get();
    assert.equal(intent.status, 'LEDGER_SYNC_FAILED');
    assert.equal(intent.broker_order_id, 'TORD_SELL_LSF_404');
  } finally {
    db.db.exec('DROP TRIGGER IF EXISTS fail_trade_close_404_test;');
    pythonBridge.executeOrder = origExec;
  }
});

// ============================================================================
// botCheck 2026-11-22 (최종 전수 점검) 회귀 테스트
// ============================================================================

test('2026-11-22 P0-1: AiService.evaluateAndTrade 실전 매수는 봇 가용예산·단일통화결제·블랙리스트를 준수', async () => {
  resetState();
  const { AiService, llmDecisionService } = await import('../backend/services/ai_service.mjs');
  const { tossClient } = await import('../backend/services/market_service.mjs');

  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5000, real_available_krw = 5000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  db.prepare("INSERT INTO system_settings (key, value, updated_at) VALUES ('purchase_priority', ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").run(
    JSON.stringify(['US_UNIT', 'US_FRACTIONAL', 'KR_UNIT']),
    '2026-11-22T00:00:00.000Z'
  );
  db.prepare("UPDATE market_regime_filter SET us_recommended_action = 'NORMAL', us_risk_alert = 0, us_position_size_multiplier = 1.0, us_blacklist_tickers_json = '[\"NVDA\"]' WHERE id = 1").run();

  const origEval = llmDecisionService.evaluateTradeSignals;
  const origBal = tossClient.getAccountBalance;
  const origPrice = tossClient.getCurrentPrice;
  const origUsMarket = tossClient.getUsMarketStatus;
  const origExec = pythonBridge.executeOrder;

  const capturedOrders = [];
  tossClient.getUsMarketStatus = async () => ({ isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1350 });
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    holdingsVerified: true,
    autoFxEnabled: false,
    availableCash: 200000,
    availableUsd: 12.86,
    usdRate: 1350,
    holdings: [],
  });
  tossClient.getCurrentPrice = async (sym) => ({
    symbol: sym,
    currentPrice: 270000,
    currentPriceUsd: 200,
    exchangeRate: 1350,
    isMock: false,
  });
  pythonBridge.executeOrder = async (params) => {
    capturedOrders.push(params);
    return { success: true, orderId: 'TORD_AI_CAP_OK' };
  };

  try {
    // 1) 블랙리스트(NVDA) 차단 검증
    llmDecisionService.evaluateTradeSignals = async () => [
      { symbol: 'NVDA', market: 'US', action: 'BUY', confidence: 90 },
    ];
    await assert.rejects(
      () => AiService.evaluateAndTrade({ botId: 'bot_06_envelope_sniper', candidateCode: 'NVDA', executeTrade: true }),
      /블랙리스트 차단/
    );

    // 2) 계좌 달러($12.86)가 커도 봇 가용예산(5,000원 -> ~$3.70) 이내로 캡핑 & autoFxEnabled=false/혼합결제 온주 오판 방지
    llmDecisionService.evaluateTradeSignals = async () => [
      { symbol: 'AAPL', market: 'US', action: 'BUY', confidence: 90 },
    ];
    const res = await AiService.evaluateAndTrade({ botId: 'bot_06_envelope_sniper', candidateCode: 'AAPL', executeTrade: true });
    assert.equal(res.executedResult?.success, true);
    assert.equal(capturedOrders.length, 1);
    assert.ok(Number(capturedOrders[0].orderAmount) <= 3.71, `expected <= 3.71, got ${capturedOrders[0].orderAmount}`);
    assert.equal(capturedOrders[0].quantity, undefined);
  } finally {
    llmDecisionService.evaluateTradeSignals = origEval;
    tossClient.getAccountBalance = origBal;
    tossClient.getCurrentPrice = origPrice;
    tossClient.getUsMarketStatus = origUsMarket;
    pythonBridge.executeOrder = origExec;
    db.prepare("UPDATE market_regime_filter SET us_blacklist_tickers_json = '[]' WHERE id = 1").run();
  }
});

test('2026-11-22 P0-2: 수동 실전 매도 시 타 봇 소유 positionId도 원 소유 bot_id로 의도·상태·쿨다운 기록', async () => {
  resetState();
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  const { tossClient } = await import('../backend/services/market_service.mjs');

  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 50000, real_available_krw = 50000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const { positionId } = openTradeAndPosition(db, {
    botId: 'bot_02_inst_dual_momentum',
    tradeMode: 'REAL',
    stockCode: 'MSFT',
    stockName: '마이크로소프트',
    orderNo: 'REAL_MSFT_OWNER_B2',
    price: 500000,
    qty: 0.01,
    amount: 5000,
    buyDate: '2026-11-20T01:00:00.000Z',
  });

  const origBal = tossClient.getAccountBalance;
  const origPrice = tossClient.getCurrentPrice;
  const origExec = pythonBridge.executeOrder;

  tossClient.getAccountBalance = async () => ({
    isMock: false,
    cashVerified: true,
    krwCashVerified: true,
    usdCashVerified: true,
    holdingsVerified: true,
    availableCash: 10000,
    availableUsd: 10,
    usdRate: 1350,
    holdings: [{ stockCode: 'MSFT', stockName: '마이크로소프트', qty: 0.01, avgBuyPrice: 500000, currentPrice: 480000 }],
  });
  tossClient.getCurrentPrice = async () => ({ symbol: 'MSFT', currentPrice: 480000, exchangeRate: 1350, isMock: false });
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_MANUAL_B2_OWNED' });

  try {
    // 요청 botId는 bot_06이지만 positionId 소유자는 bot_02
    const res = await TradeService.executeManualTrade({
      botId: 'bot_06_envelope_sniper',
      side: 'SELL',
      stockCode: 'MSFT',
      positionId,
    });
    assert.equal(res.success, true);

    const intent = db.prepare("SELECT bot_id FROM order_intents WHERE symbol = 'MSFT' AND side = 'SELL' ORDER BY id DESC LIMIT 1").get();
    assert.equal(intent.bot_id, 'bot_02_inst_dual_momentum');
    const cd = db.prepare("SELECT trigger_bot_id FROM symbol_cooldowns WHERE stock_code = 'MSFT'").get();
    assert.equal(cd.trigger_bot_id, 'bot_02_inst_dual_momentum');
  } finally {
    tossClient.getAccountBalance = origBal;
    tossClient.getCurrentPrice = origPrice;
    pythonBridge.executeOrder = origExec;
  }
});

test('2026-11-22 P1-1 & P1-2: 탈락 봇 장외 청산대기 문구 시세 반등 시 복구 & syncRealHoldingsWithDb 유령 청산 정산필드 보정', async () => {
  resetState();
  const scheduler = new SchedulerService();
  const { tradeId, positionId } = openTradeAndPosition(db, {
    botId: 'bot_01_volatility_breakout',
    tradeMode: 'REAL',
    stockCode: '005930',
    stockName: '삼성전자',
    orderNo: 'REAL_KR_STALE_UI',
    price: 70000,
    qty: 1,
    amount: 70000,
    buyDate: '2026-11-19T01:00:00.000Z',
  });

  // 1) 장외 손절 도달 -> 청산대기: 문구 설정
  let allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  await runRealTradingTrackWithSoftRouting({
    db,
    allBots,
    activeRealBots: [],
    candidateQuotes: [{ code: '005930', name: '삼성전자', market: 'KR', current_price: 60000, isMock: false }],
    marketStatus: { kr: { phase: 'CLOSED' } },
    tossBal: {
      isMock: false,
      holdingsVerified: true,
      availableCash: 50000,
      holdings: [{ stockCode: '005930', stockName: '삼성전자', qty: 1, avgBuyPrice: 70000, currentPrice: 60000, unrealizedProfitPct: -14.28 }],
    },
    nowIso: '2026-11-22T01:00:00.000Z',
  });
  let bot1 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
  assert.ok(String(bot1.real_status_msg).includes('청산대기: 삼성전자'));

  // 2) 다음 틱 시세 반등(+0.5%) -> shouldExit=false -> 만료된 청산대기 문구 정상 복구
  allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  await runRealTradingTrackWithSoftRouting({
    db,
    allBots,
    activeRealBots: [],
    candidateQuotes: [{ code: '005930', name: '삼성전자', market: 'KR', current_price: 70350, isMock: false }],
    marketStatus: { kr: { phase: 'CLOSED' } },
    tossBal: {
      isMock: false,
      holdingsVerified: true,
      availableCash: 50000,
      holdings: [{ stockCode: '005930', stockName: '삼성전자', qty: 1, avgBuyPrice: 70000, currentPrice: 70350, unrealizedProfitPct: 0.5 }],
    },
    nowIso: '2026-11-22T01:01:00.000Z',
  });
  bot1 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
  assert.equal(bot1.real_status_msg, '청산 대기 중 (보유 포지션 자동 관리)');

  // 3) P1-2: 브로커 미보유 유령 포지션 정리 시 trades 정산 필드(sell_price/sell_qty/sell_amount/profit_krw) NULL 방지
  scheduler.syncRealHoldingsWithDb(
    db,
    [],
    { isMock: false, holdingsVerified: true, holdings: [] },
    '2026-11-22T02:00:00.000Z',
    allBots,
    { forceGhostCleanup: true }
  );
  const tr = db.prepare('SELECT status, sell_price, sell_qty, sell_amount, profit_krw FROM trades WHERE id = ?').get(tradeId);
  assert.equal(tr.status, 'CLOSED');
  assert.equal(Number(tr.sell_price), 70000);
  assert.equal(Number(tr.sell_qty), 1);
  assert.equal(Number(tr.sell_amount), 70000);
  assert.equal(Number(tr.profit_krw), 0);
  const posAfter = db.prepare('SELECT status FROM bot_positions WHERE id = ?').get(positionId);
  assert.equal(posAfter.status, 'CLOSED');
});

test('2026-11-22 P1-3 & P1-4: 매도 422 3회는 킬스위치 미발동(500 3회는 발동) & 기존 OPEN 보유 종목 TIMEOUT_UNKNOWN BUY 오판 차단', async () => {
  resetState();
  const { isKillSwitchActive } = await import('../backend/common/pre_trade_guard.mjs');
  const { reconcileTimeoutOrderIntents, createOrderIntent } = await import('../backend/common/risk_guard.mjs');

  // 1) P1-3: insufficient-sellable-quantity 422 3회 -> 킬스위치 미발동
  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => {
    throw new Error('[PythonExecutor] 토스 API 오류 (422): {"code":"insufficient-sellable-quantity","message":"매도 가능 수량이 부족합니다."}');
  };
  try {
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => executeProtectedRealOrder({
        db,
        bot: { bot_id: 'bot_06_envelope_sniper' },
        symbol: 'SBUX',
        side: 'SELL',
        market: 'US',
        qty: 0.01,
        price: 140000,
        nowIso: `2026-11-22T01:0${i}:00.000Z`,
      }));
    }
    assert.equal(isKillSwitchActive(db, '2026-11-22T01:05:00.000Z').active, false);

    // 500 시스템 장애 3회 -> 킬스위치 정상 발동
    pythonBridge.executeOrder = async () => {
      throw new Error('[PythonExecutor] 토스 API 오류 (500): internal server error');
    };
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => executeProtectedRealOrder({
        db,
        bot: { bot_id: 'bot_06_envelope_sniper' },
        symbol: 'SBUX',
        side: 'SELL',
        market: 'US',
        qty: 0.01,
        price: 140000,
        nowIso: `2026-11-22T01:1${i}:00.000Z`,
      }));
    }
    assert.equal(isKillSwitchActive(db, '2026-11-22T01:15:00.000Z').active, true);
  } finally {
    pythonBridge.executeOrder = origExec;
    db.prepare("UPDATE system_settings SET value = 'false' WHERE key = 'daily_kill_switch_active'").run();
    db.prepare("UPDATE system_settings SET value = '' WHERE key IN ('kill_switch_triggered_date', 'daily_kill_switch_reason', 'kill_switch_reason')").run();
  }

  // 2) P1-4: 이미 로컬 OPEN 포지션이 있는 종목의 TIMEOUT_UNKNOWN BUY는 잔고 폴백만으로 CONFIRMED 오판 금지 + reason 보존
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'NVDA',
    stockName: '엔비디아',
    orderNo: 'EXISTING_NVDA_1',
    price: 200000,
    qty: 0.01,
    amount: 2000,
  });
  const intent = createOrderIntent(db, {
    botId: 'bot_09_keltner_squeeze',
    symbol: 'NVDA',
    side: 'BUY',
    market: 'US',
    requestedQty: 0,
    requestedAmountKrw: 2000,
    reason: '원본 퀀트 전략 진입 근거',
    nowIso: '2026-11-22T02:00:00.000Z',
  });
  db.prepare("UPDATE order_intents SET status = 'TIMEOUT_UNKNOWN' WHERE client_order_id = ?").run(intent.clientOrderId);

  await reconcileTimeoutOrderIntents(db, {
    tossBal: { isMock: false, holdingsVerified: true, holdings: [{ stockCode: 'NVDA', qty: 0.01 }] },
    orderStatusFn: async () => ({ found: false }),
    nowIso: '2026-11-22T02:01:00.000Z',
  });
  const afterIntent = db.prepare('SELECT status, reason FROM order_intents WHERE client_order_id = ?').get(intent.clientOrderId);
  assert.equal(afterIntent.status, 'TIMEOUT_UNKNOWN');
  assert.equal(afterIntent.reason, '원본 퀀트 전략 진입 근거');
});

test('2026-11-22 P2-1, P2-2 & P2-3: 장외대기 지연반영, 휴장+BEARISH_DEFENSE 병기, splitSqlStatements 세미콜론 보존', async () => {
  resetState();
  const { splitSqlStatements } = await import('../backend/db/index.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../backend/services/scheduler_service.mjs');

  // P2-3: 문자열/주석 내부 세미콜론 보존
  const stmts = splitSqlStatements("INSERT INTO t VALUES ('a;b'); -- comment; here\nUPDATE t SET x = 'c;d';");
  assert.equal(stmts.length, 2);
  assert.ok(stmts[0].includes("'a;b'"));
  assert.ok(stmts[1].includes("'c;d'"));

  // P2-1: KR_UNIT(장외) -> US_FRACTIONAL(정규장 정상 체결) 시 국내장 개장대기 문구로 덮어쓰지 않고 체결 문구 유지
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_US_FRAC_AFTER_KR_CLOSED' });
  try {
    const res = await executeDefaultPriorityRealBuyForTest({
      db,
      realBot,
      entryCandidates: [
        { stock: { code: '005930', name: '삼성전자', market: 'KR', current_price: 50000, isMock: false }, market: 'KR', quantSig: { score: 90, shouldBuy: true, reason: 'KR' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 50000 },
        { stock: { code: 'AAPL', name: '애플', market: 'US', current_price: 300000, currentPriceUsd: 222.2, exchangeRate: 1350, isMock: false }, market: 'US', quantSig: { score: 92, shouldBuy: true, reason: 'US' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 5000 },
      ],
      priorityList: ['KR_UNIT', 'US_FRACTIONAL'],
      remainingCap: 100000,
      krHalt: false,
      krMult: 1,
      krHeldCount: 0,
      MAX_KR_SLOTS: 2,
      usHalt: false,
      usMult: 1,
      usHeldCount: 0,
      MAX_US_SLOTS: 2,
      tossBal: { isMock: false, cashVerified: true, krwCashVerified: true, usdCashVerified: true, holdingsVerified: true, availableCash: 100000, availableUsd: 20, usdRate: 1350, holdings: [] },
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
      defaultUsdRate: 1350,
      minFractionalKrw: 1350,
      pendingBotSellMsgs: new Map(),
      reservedSymbolsInCycle: new Set(),
      nowIso: '2026-11-22T01:00:00.000Z',
    });
    assert.equal(res?.stockCode, 'AAPL');
    const b6 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    assert.ok(String(b6.real_status_msg).includes('미국 소수점: 애플'), b6.real_status_msg);
  } finally {
    pythonBridge.executeOrder = origExec;
  }

  // P2-2: 양대 시장 휴장 + BEARISH_DEFENSE 시 BREAKOUT 봇에 레짐 방어 병기
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 5000, real_available_krw = 5000 WHERE bot_id = 'bot_09_keltner_squeeze'").run();
  const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  await runRealTradingTrackWithSoftRouting({
    db,
    allBots,
    activeRealBots: [allBots.find((b) => b.bot_id === 'bot_09_keltner_squeeze')],
    candidateQuotes: [],
    marketStatus: { kr: { phase: 'CLOSED' } },
    usMarket: { isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, nextFractionalTime: '월 23:30' },
    tossBal: { isMock: false, availableCash: 0, availableUsd: 10, usdRate: 1350, holdings: [] },
    evaluateGateFn: async () => ({ allowNewBuy: false, regime: 'BEARISH_DEFENSE', regimeMultiplier: 0, reason: '약세 방어' }),
    nowIso: '2026-11-22T02:00:00.000Z',
  });
  const b9 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_09_keltner_squeeze'").get();
  assert.ok(String(b9.real_status_msg).includes('휴장 대기 · 레짐 방어'), b9.real_status_msg);
});

test('2026-11-22 (Round 2) P0-1 & P0-2: 매도 원장 커밋 후 UPDATE bots 예외 및 매수 커밋 후 알림 예외 시 CONFIRMED·잔고·쿨다운 보존', async () => {
  resetState();
  const { NotificationService } = await import('../backend/common/notification_service.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../backend/services/scheduler_service.mjs');

  // 1) P0-1: Phase B-1 매도 커밋 후 UPDATE bots 실패 시에도 order_intents CONFIRMED 및 holdings 차감, 쿨다운 유지
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  openTradeAndPosition(db, {
    botId: 'bot_06_envelope_sniper',
    tradeMode: 'REAL',
    stockCode: 'AAPL',
    stockName: '애플',
    orderNo: 'REAL_AAPL_POST_COMMIT_FAIL',
    price: 450000,
    qty: 0.01,
    amount: 4500,
    buyDate: '2026-11-10T10:00:00.000Z',
  });

  db.db.exec(`
    CREATE TEMP TRIGGER fail_bots_after_sell_commit
    BEFORE UPDATE ON bots
    WHEN NEW.bot_id = 'bot_06_envelope_sniper' AND NEW.real_status_msg LIKE '[🐍 Python 실전매도%'
    BEGIN
      SELECT RAISE(ABORT, 'SIMULATED_BOTS_UPDATE_FAIL_AFTER_SELL_COMMIT');
    END;
  `);

  const origExec = pythonBridge.executeOrder;
  const origNotify = NotificationService.notifyRealTrade;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_SELL_COMMIT_OK', executionPrice: 400000 });

  try {
    const tossBal = {
      isMock: false,
      cashVerified: true,
      krwCashVerified: true,
      usdCashVerified: true,
      holdingsVerified: true,
      availableCash: 50000,
      availableUsd: 10,
      usdRate: 1350,
      holdings: [{ stockCode: 'AAPL', stockName: '애플', qty: 0.01, avgBuyPrice: 450000, currentPrice: 400000, unrealizedProfitPct: -11.1 }],
    };
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    const res = await runRealTradingTrackWithSoftRouting({
      db,
      allBots,
      activeRealBots: allBots.filter((b) => b.is_real_selected === 1),
      candidateQuotes: [{ code: 'AAPL', name: '애플', market: 'US', current_price: 400000, isMock: false }],
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true, exchangeRate: 1350 },
      tossBal,
      nowIso: '2026-11-22T03:00:00.000Z',
    });

    const sellIntent = db.prepare("SELECT status, broker_order_id FROM order_intents WHERE symbol = 'AAPL' AND side = 'SELL' ORDER BY id DESC LIMIT 1").get();
    assert.equal(sellIntent.status, 'CONFIRMED');
    assert.equal(sellIntent.broker_order_id, 'TORD_SELL_COMMIT_OK');
    assert.equal(tossBal.holdings.length, 0);
    assert.equal(res.exitCount, 1);
    const cd = db.prepare("SELECT * FROM symbol_cooldowns WHERE stock_code = 'AAPL'").get();
    assert.ok(cd, '손절 쿨다운이 정상 등록되어야 함');
  } finally {
    db.db.exec('DROP TRIGGER IF EXISTS fail_bots_after_sell_commit;');
  }

  // 2) P0-2: 매수 커밋 직후 NotificationService.notifyRealTrade 예외 발생 시에도 tossBal 차감 및 체결 결과 보존
  NotificationService.notifyRealTrade = () => {
    throw new Error('SIMULATED_NOTIFICATION_ERROR');
  };
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_BUY_NOTIFY_FAIL_OK' });

  try {
    const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    const tossBalBuy = { isMock: false, cashVerified: true, krwCashVerified: true, usdCashVerified: true, holdingsVerified: true, availableCash: 100000, availableUsd: 20, usdRate: 1350, holdings: [] };
    const buyRes = await executeDefaultPriorityRealBuyForTest({
      db,
      realBot,
      entryCandidates: [
        { stock: { code: 'MSFT', name: '마이크로소프트', market: 'US', current_price: 500000, currentPriceUsd: 370.37, exchangeRate: 1350, isMock: false }, market: 'US', quantSig: { score: 92, shouldBuy: true, reason: 'US' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 2700 },
      ],
      priorityList: ['US_FRACTIONAL'],
      remainingCap: 100000,
      krHalt: false,
      krMult: 1,
      krHeldCount: 0,
      MAX_KR_SLOTS: 2,
      usHalt: false,
      usMult: 1,
      usHeldCount: 0,
      MAX_US_SLOTS: 2,
      tossBal: tossBalBuy,
      marketStatus: { kr: { phase: 'CLOSED' } },
      usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
      defaultUsdRate: 1350,
      minFractionalKrw: 1350,
      pendingBotSellMsgs: new Map(),
      reservedSymbolsInCycle: new Set(),
      nowIso: '2026-11-22T03:05:00.000Z',
    });

    assert.equal(buyRes?.stockCode, 'MSFT');
    assert.ok(tossBalBuy.availableUsd < 20, '알림 예외와 무관하게 availableUsd가 차감되어야 함');
  } finally {
    NotificationService.notifyRealTrade = origNotify;
    pythonBridge.executeOrder = origExec;
  }
});

test('2026-11-22 (Round 2) P1-1, P1-2 & P1-3: 토스 부분장애 백오프 캐시, 미선택 봇 수동 매도 라우팅, US_FRACTIONAL->KR_UNIT 폴백 문구 보존', async () => {
  resetState();
  const { tossClient } = await import('../backend/services/market_service.mjs');
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../backend/services/scheduler_service.mjs');

  // 1) P1-1: KRW buying-power 500 maintenance 부분장애 시 20초 백오프 캐시 작동
  const origLoadCfg = tossClient.loadConfig;
  const origToken = tossClient.getAuthToken;
  const origSeq = tossClient.getAccountSeq;
  const origRate = tossClient.getExchangeRate;
  const origFetch = tossClient.fetchWithAuth;
  let fetchCalls = 0;
  tossClient.loadConfig = () => ({ account_no: '1234' });
  tossClient.getAuthToken = async () => 'fake-token';
  tossClient.getAccountSeq = async () => ({ accountSeq: 1, accountNo: '1234' });
  tossClient.getExchangeRate = async () => 1350;
  tossClient.fetchWithAuth = async (url) => {
    fetchCalls += 1;
    if (url.includes('currency=KRW')) {
      return { ok: false, status: 500, text: async () => '{"error":{"code":"maintenance"}}' };
    }
    if (url.includes('currency=USD')) {
      return { ok: true, json: async () => ({ result: { cashBuyingPower: '10.5' } }) };
    }
    return { ok: true, json: async () => ({ result: { items: [] } }) };
  };
  try {
    const b1 = await tossClient.getAccountBalance({ forceRefresh: true });
    assert.equal(b1.krwCashVerified, false);
    assert.equal(b1.usdCashVerified, true);
    const callsAfterFirst = fetchCalls;
    const b2 = await tossClient.getAccountBalance();
    assert.equal(fetchCalls, callsAfterFirst, '20초 백오프 캐시 히트로 추가 API 호출이 없어야 함');
    assert.equal(b2.availableUsd, 10.5);
  } finally {
    tossClient._balanceCache = null;
    tossClient._partialBalanceCache = null;
    tossClient.loadConfig = origLoadCfg;
    tossClient.getAuthToken = origToken;
    tossClient.getAccountSeq = origSeq;
    tossClient.getExchangeRate = origRate;
    tossClient.fetchWithAuth = origFetch;
  }

  // 2) P1-2: 선택 해제(is_real_selected=0)된 Stickiness 봇에 positionId 없이 수동 SELL 호출 시 실전 포지션 청산 라우팅
  openTradeAndPosition(db, {
    botId: 'bot_02_inst_dual_momentum',
    tradeMode: 'REAL',
    stockCode: 'SBUX',
    stockName: '스타벅스',
    orderNo: 'REAL_SBUX_MANUAL_STICKY',
    price: 140000,
    qty: 0.01,
    amount: 1400,
  });
  const origExec = pythonBridge.executeOrder;
  const origBal = tossClient.getAccountBalance;
  const origPrice = tossClient.getCurrentPrice;
  let manualRealSellCalled = false;
  pythonBridge.executeOrder = async (params) => {
    if (params.side === 'SELL' && params.symbol === 'SBUX') {
      manualRealSellCalled = true;
      return { success: true, orderId: 'TORD_MANUAL_STICKY_SELL' };
    }
    return { success: false };
  };
  tossClient.getAccountBalance = async () => ({
    isMock: false,
    holdingsVerified: true,
    availableCash: 10000,
    availableUsd: 10,
    usdRate: 1350,
    holdings: [{ stockCode: 'SBUX', stockName: '스타벅스', qty: 0.01, avgBuyPrice: 140000, currentPrice: 142000 }],
  });
  tossClient.getCurrentPrice = async () => ({ currentPrice: 142000, isMock: false });
  try {
    const sellRes = await TradeService.executeManualTrade({
      botId: 'bot_02_inst_dual_momentum',
      side: 'SELL',
      stockCode: 'SBUX',
    });
    assert.equal(sellRes.success, true);
    assert.equal(manualRealSellCalled, true);
    const pos = db.prepare("SELECT status FROM bot_positions WHERE order_no = 'REAL_SBUX_MANUAL_STICKY'").get();
    assert.equal(pos.status, 'CLOSED');
  } finally {
    pythonBridge.executeOrder = origExec;
    tossClient.getAccountBalance = origBal;
    tossClient.getCurrentPrice = origPrice;
  }

  // 3) P1-3: US_FRACTIONAL 달러 부족(autoFxEnabled=false) 스킵 후 KR_UNIT 장외 대기 시 청산대기 prefix 및 국내장 개장대기 문구 반영
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  await executeDefaultPriorityRealBuyForTest({
    db,
    realBot,
    entryCandidates: [
      { stock: { code: 'AAPL', name: '애플', market: 'US', current_price: 300000, currentPriceUsd: 222.2, exchangeRate: 1350, isMock: false }, market: 'US', quantSig: { score: 92, shouldBuy: true, reason: 'US' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 5000 },
      { stock: { code: '005930', name: '삼성전자', market: 'KR', current_price: 50000, isMock: false }, market: 'KR', quantSig: { score: 90, shouldBuy: true, reason: 'KR' }, gate: { regime: 'NEUTRAL_BOX', regimeMultiplier: 1, reason: 'ok' }, orderBudgetKrw: 50000 },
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
    tossBal: { isMock: false, autoFxEnabled: false, cashVerified: true, krwCashVerified: true, usdCashVerified: true, holdingsVerified: true, availableCash: 100000, availableUsd: 0, usdRate: 1350, holdings: [] },
    marketStatus: { kr: { phase: 'CLOSED' } },
    usMarket: { isOpen: true, phase: 'REGULAR', isFractionalOrderable: true },
    defaultUsdRate: 1350,
    minFractionalKrw: 1350,
    pendingBotSellMsgs: new Map([['bot_06_envelope_sniper', '청산대기: 테슬라 0.01주 (-2.50%)']]),
    reservedSymbolsInCycle: new Set(),
    nowIso: '2026-11-22T03:10:00.000Z',
  });
  const b6 = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.ok(String(b6.real_status_msg).includes('[⏳ 국내장 개장대기]'), b6.real_status_msg);
  assert.ok(String(b6.real_status_msg).includes('청산대기: 테슬라'), b6.real_status_msg);
});

test('Audit Round 2: P0-1/P0-2/P0-3/P1-1/P1-2/P1-3/P1-4/P2-1/P2-2 comprehensive regression suite', async () => {
  resetState();
  const { translateSql, initSqliteSchema } = await import('../backend/db/index.mjs');
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  const { BudgetService } = await import('../backend/services/budget_service.mjs');
  const { tossClient } = await import('../backend/services/market_service.mjs');
  const { createOrderIntent, updateOrderIntentStatus, reconcileTimeoutOrderIntents } = await import('../backend/common/risk_guard.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../backend/services/scheduler_service.mjs');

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
    return { success: true, orderId: `TORD_MANUAL_${params.symbol}_${params.side}` };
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
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  const { AiService } = await import('../backend/services/ai_service.mjs');
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const { reconcileLocalWithBroker } = await import('../backend/common/pre_trade_guard.mjs');
  const { createOrderIntent, updateOrderIntentStatus, reconcileTimeoutOrderIntents } = await import('../backend/common/risk_guard.mjs');
  const { syncPgToSqliteBackup } = await import('../backend/db/pg_sync.mjs');
  const { TossClient } = await import('../backend/common/toss_client.mjs');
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
    sellQty: 0.010979,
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
  const { BotService } = await import('../backend/services/bot_service.mjs');
  const { BudgetService } = await import('../backend/services/budget_service.mjs');
  const { TradeService } = await import('../backend/services/trade_service.mjs');
  const { kiwoomClient, tossClient } = await import('../backend/services/market_service.mjs');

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
  const { evaluatePureQuantAlgorithm } = await import('../backend/common/quant_algorithms.mjs');
  const { enrichStockWithIndicators } = await import('../backend/common/indicator_calculator.mjs');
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

  // 2) enrichStockWithIndicators marks short/missing candles as isSyntheticCandles and evaluatePureQuantAlgorithm blocks them
  const syntheticEnriched = enrichStockWithIndicators(
    { code: '005930', name: '삼성전자', market: 'KR', current_price: 70000, change_rate: 3.5 },
    []
  );
  assert.equal(syntheticEnriched.isSyntheticCandles, true);

  for (const botId of ['bot_01_volatility_breakout', 'bot_06_envelope_sniper', 'bot_09_keltner_squeeze']) {
    const botRow = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    const resSynthetic = evaluatePureQuantAlgorithm(botRow, syntheticEnriched);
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




