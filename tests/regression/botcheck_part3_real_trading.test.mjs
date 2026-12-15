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

test('2026-11-22 P0-1 & P1-2: 부분 장애 잔고(cashVerified=false) 시 로테이션/봇선택/사전방화벽 안전 보호 및 last_status_msg 동기화', async () => {
  resetState();
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  const { validatePreTradeOrder } = await import('../../backend/common/pre_trade_guard.mjs');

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
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  const { tossClient } = await import('../../backend/services/market_service.mjs');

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
    return { success: true, orderId: 'TORD_MANUAL_STICKY_SELL_1', filledQty: params.quantity };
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
  const { translateSql } = await import('../../backend/db/index.mjs');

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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_SELL_LSF_404', filledQty: 0.01, executionPrice: 450000 });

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
  const { AiService, llmDecisionService } = await import('../../backend/services/ai_service.mjs');
  const { tossClient } = await import('../../backend/services/market_service.mjs');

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
    return { success: true, orderId: 'TORD_AI_CAP_OK', filledQty: 0.0185 };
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
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  const { tossClient } = await import('../../backend/services/market_service.mjs');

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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_MANUAL_B2_OWNED', filledQty: 0.01 });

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
  const { isKillSwitchActive } = await import('../../backend/common/pre_trade_guard.mjs');
  const { reconcileTimeoutOrderIntents, createOrderIntent } = await import('../../backend/common/risk_guard.mjs');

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
  const { splitSqlStatements } = await import('../../backend/db/index.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../../backend/services/scheduler_service.mjs');

  // P2-3: 문자열/주석 내부 세미콜론 보존
  const stmts = splitSqlStatements("INSERT INTO t VALUES ('a;b'); -- comment; here\nUPDATE t SET x = 'c;d';");
  assert.equal(stmts.length, 2);
  assert.ok(stmts[0].includes("'a;b'"));
  assert.ok(stmts[1].includes("'c;d'"));

  // P2-1: KR_UNIT(장외) -> US_FRACTIONAL(정규장 정상 체결) 시 국내장 개장대기 문구로 덮어쓰지 않고 체결 문구 유지
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 100000 WHERE bot_id = 'bot_06_envelope_sniper'").run();
  const realBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  const origExec = pythonBridge.executeOrder;
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_US_FRAC_AFTER_KR_CLOSED', filledQty: 0.016667, executionPrice: 300000 });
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
  const { NotificationService } = await import('../../backend/common/notification_service.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../../backend/services/scheduler_service.mjs');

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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_SELL_COMMIT_OK', filledQty: 0.01, executionPrice: 400000 });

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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'TORD_BUY_NOTIFY_FAIL_OK', filledQty: 0.0054, executionPrice: 500000 });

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
  const { tossClient } = await import('../../backend/services/market_service.mjs');
  const { TradeService } = await import('../../backend/services/trade_service.mjs');
  const { executeDefaultPriorityRealBuyForTest } = await import('../../backend/services/scheduler_service.mjs');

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
      return { success: true, orderId: 'TORD_MANUAL_STICKY_SELL', filledQty: 0.01 };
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


test('실전 혼합 후보에서 국내 약세는 미국 돌파 신호를 차단하지 않는다', async () => {
  resetState();
  db.prepare('DELETE FROM strategy_signals').run();
  db.prepare("UPDATE bots SET is_real_selected=1, is_real_running=1, real_allocated_capital=1000000, real_available_krw=1000000, min_volume_krw=0 WHERE bot_id='bot_01_volatility_breakout'").run();
  const allBots = db.prepare('SELECT * FROM bots').all();
  const candidateQuotes = Array.from({ length: 10 }, (_, i) => ({
    code: i < 5 ? String(100000 + i) : 'US' + i, market: i < 5 ? 'KR' : 'US',
    fetchedAt: '2026-12-14T03:00:00Z', current_price: 102, open: 100, high: 103, low: 99, ma20: i < 5 ? 110 : 100,
    volume_ratio: 5, prev_range: 2, rsi14: 50, ma5: 101, ma60: 90, hhmm: 1000,
  }));
  // 매도 처리 중 만료되는 하락 시세를 포함하면 미국 시장 강도가 5/13으로 떨어진다.
  for (let i = 0; i < 8; i++) {
    candidateQuotes.push({ ...candidateQuotes[5], code: 'OLD' + i, ma20: 110, fetchedAt: '2026-12-14T02:59:10Z' });
  }
  await runRealTradingTrackWithSoftRouting({
    db, allBots, candidateQuotes, nowIso: '2026-12-14T03:00:00Z',
    entryClock: () => Date.parse('2026-12-14T03:00:11Z'),
    marketStatus: { kr: { phase: 'REGULAR' } },
    usMarket: { isOpen: true, phase: 'DAY_MARKET', isFractionalOrderable: false, exchangeRate: 1350 },
    tossBal: { holdings: [], availableCash: 1000000, totalAssetAmount: 1000000, cashVerified: true, holdingsVerified: true },
    evaluateGateFn: async () => ({ allowNewBuy: false }),
    executeRealBuyOrderWithPriority: async () => assert.fail('주문 금지'),
  });
  const hits = db.prepare("SELECT hits FROM strategy_signals WHERE trade_mode='REAL' AND market=? AND reason LIKE ?");
  assert.equal(hits.get('KR', '%시장브레드스방어%')?.hits, 5);
  assert.equal(hits.get('US', 'BUY')?.hits, 5);
  assert.equal(hits.get('US', '%시장브레드스방어%'), undefined);
});
