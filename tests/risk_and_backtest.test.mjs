import './random_gate_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { enrichStockWithIndicators, generateSyntheticCandles } = await import('../backend/common/indicator_calculator.mjs');
const { BotService, virtualEngine } = await import('../backend/services/bot_service.mjs');
const { MarketService, kiwoomClient, tossClient, loadCandlesFromDb } = await import('../backend/services/market_service.mjs');
const { pythonBridge } = await import('../backend/services/trade_service.mjs');
const {
  runRealTradingTrackWithSoftRouting,
  clearRealOrderCooldownsForTest,
  resetKillSwitch,
  createOrderIntent,
  reconcileTimeoutOrderIntents,
} = await import('../backend/services/scheduler_service.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { createSignedSessionToken, getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');

const db = await initDatabase();

function resetDb() {
  clearRealOrderCooldownsForTest();
  db.prepare('DELETE FROM bot_positions').run();
  db.prepare('DELETE FROM trades').run();
  db.prepare('DELETE FROM order_intents').run();
  db.prepare('DELETE FROM ohlcv_candles').run();
  db.prepare('UPDATE bots SET is_real_selected = 0, is_real_running = 0, real_allocated_capital = 0, real_available_krw = 0, real_allocation_ratio = 0, real_status_msg = NULL').run();
  db.prepare("UPDATE market_regime_filter SET kr_recommended_action = 'NORMAL', us_recommended_action = 'NORMAL', recommended_action = 'NORMAL', kr_risk_alert = 0, us_risk_alert = 0, kr_position_size_multiplier = 1.0, us_position_size_multiplier = 1.0, position_size_multiplier = 1.0, kr_blacklist_tickers_json = '[]', us_blacklist_tickers_json = '[]', blacklist_tickers_json = '[]' WHERE id = 1").run();
  resetKillSwitch(db, { dailyLossLimitPct: -3.5 });
}

test('Track A-1. Daily Loss Kill-Switch (-4.0% <= -3.5%) blocks Phase B-2 new buys while keeping Phase B-1 stop-loss exits active + API reset', async () => {
  resetDb();
  const origExec = pythonBridge.executeOrder.bind(pythonBridge);
  const origFx = tossClient.getExchangeRate.bind(tossClient);
  const origMinFrac = tossClient.getMinFractionalOrderBudgetKrw.bind(tossClient);
  const calls = [];
  tossClient.getExchangeRate = async () => 1345;
  tossClient.getMinFractionalOrderBudgetKrw = async () => 1345;
  pythonBridge.executeOrder = async (req) => {
    calls.push(req);
    return { success: true, filledQty: req.quantity, orderId: `KS_ORD_${calls.length}` };
  };

  try {
    const bot1 = 'bot_01_volatility_breakout';
    const nowIso = '2026-11-19T02:00:00.000Z'; // 11:00 KST
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 1000000, real_available_krw = 500000, real_allocation_ratio = 100 WHERE bot_id = ?").run(bot1);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('real_total_budget', '1000000', ?)").run(nowIso);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('purchase_priority', '[\"KR_UNIT\"]', ?)").run(nowIso);

    // 금일(KST) -40,000원 실현손실 (-4.0% <= -3.5% Kill-Switch 임계치)
    db.prepare(`
      INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, sell_order_no, buy_price, buy_qty, buy_amount, buy_date, sell_price, sell_qty, sell_amount, sell_date, profit_krw, profit_pct, status)
      VALUES (?, 'REAL', '000660', 'SK하이닉스', 'B1', 'S1', 200000, 1, 200000, ?, 160000, 1, 160000, ?, -40000, -20.0, 'CLOSED')
    `).run(bot1, '2026-11-19T00:10:00.000Z', '2026-11-19T00:30:00.000Z');

    // 기존 OPEN 실전 포지션 (-3.0% 손절 조건 도달 -> Phase B-1은 정상 청산되어야 함)
    const openTrade = db.prepare(`
      INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, status)
      VALUES (?, 'REAL', '005380', '현대차', 'B_OPEN', 200000, 1, 200000, '2026-11-18T01:00:00.000Z', 'HOLDING')
    `).run(bot1);
    db.prepare(`
      INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, status, created_at)
      VALUES (?, 'REAL', '005380', '현대차', 'B_OPEN', 1, 200000, 200000, 30, ?, 'OPEN', '2026-11-18T01:00:00.000Z')
    `).run(bot1, openTrade.lastInsertRowid);

    const candles = generateSyntheticCandles(75000, 2.0, 60);
    const buyCandidate = enrichStockWithIndicators({
      code: '005930',
      symbol: '005930',
      name: '삼성전자',
      market: 'KR',
      isDomestic: true,
      isMock: false,
      isSyntheticCandles: false,
      current_price: 75500,
      price: 75500,
      open: 74000,
      prev_range: 1000,
      volume_ratio: 3.0,
      rsi14: 60,
      hhmm: 1100,
    }, candles);

    const res = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...buyCandidate, timestamp: nowIso }],
      marketStatus: { isOpen: true, phase: 'REGULAR', kr: { isOpen: true, phase: 'REGULAR' } },
      tossBal: {
        isMock: false,
        availableCash: 500000,
        availableUsd: 0,
        totalAssetAmount: 1000000,
        holdings: [{ stockCode: '005380', stockName: '현대차', qty: 1, avgBuyPrice: 200000, currentPrice: 193000 }],
      },
      usMarket: { isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '강세' }),
      nowIso,
    });

    assert.equal(res.exitCount, 1, 'Phase B-1 기존 포지션 손절 청산은 Kill-Switch와 무관하게 집행되어야 함');
    assert.equal(res.entryCount, 0, 'Kill-Switch 발동 시 Phase B-2 신규 매수는 0건이어야 함');
    assert.equal(res.killSwitchTriggered, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].side, 'SELL');

    // GET /api/risk/kill-switch & POST /api/risk/kill-switch/reset 엔드포인트 검증
    const router = new Router({ newsService: null });
    const server = http.createServer((req, resHttp) => router.handleRequest(req, resHttp));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const cookie = `autoStockTrader_session=${createSignedSessionToken(getEffectiveGatePasscode(db))}`;
    try {
      const getRes = await fetch(`${baseUrl}/api/risk/kill-switch`, { headers: { Cookie: cookie } });
      assert.equal(getRes.status, 200);
      const getJson = await getRes.json();
      assert.equal(getJson.killSwitch.triggered, true);

      const resetRes = await fetch(`${baseUrl}/api/risk/kill-switch/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ dailyLossLimitPct: -5.0 }),
      });
      assert.equal(resetRes.status, 200);
      const resetJson = await resetRes.json();
      assert.equal(resetJson.killSwitch.triggered, false);
      assert.equal(resetJson.killSwitch.limitPct, -5.0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    pythonBridge.executeOrder = origExec;
    tossClient.getExchangeRate = origFx;
    tossClient.getMinFractionalOrderBudgetKrw = origMinFrac;
  }
});

test('Track A-2. order_intents blocks duplicate live orders within 60s and reconciles TIMEOUT_UNKNOWN intents', async () => {
  resetDb();
  const origExec = pythonBridge.executeOrder.bind(pythonBridge);
  const origFx = tossClient.getExchangeRate.bind(tossClient);
  const origMinFrac = tossClient.getMinFractionalOrderBudgetKrw.bind(tossClient);
  const calls = [];
  tossClient.getExchangeRate = async () => 1345;
  tossClient.getMinFractionalOrderBudgetKrw = async () => 1345;
  pythonBridge.executeOrder = async (req) => {
    calls.push(req);
    const err = new Error('[PythonExecutor] Python 프로세스 실행 타임아웃(15000ms 초과)');
    err.isTimeout = true;
    throw err;
  };

  try {
    const bot1 = 'bot_01_volatility_breakout';
    const nowIso = '2026-11-19T02:00:00.000Z';
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 500000, real_available_krw = 500000 WHERE bot_id = ?").run(bot1);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('purchase_priority', '[\"KR_UNIT\"]', ?)").run(nowIso);

    const candles = generateSyntheticCandles(75000, 2.0, 60);
    const krQuote = enrichStockWithIndicators({
      code: '005930',
      symbol: '005930',
      name: '삼성전자',
      market: 'KR',
      isDomestic: true,
      isMock: false,
      isSyntheticCandles: false,
      current_price: 75500,
      price: 75500,
      open: 74000,
      prev_range: 1000,
      volume_ratio: 3.0,
      rsi14: 60,
      hhmm: 1100,
    }, candles);

    const commonArgs = {
      db,
      candidateQuotes: [{ ...krQuote, timestamp: nowIso }],
      marketStatus: { isOpen: true, phase: 'REGULAR', kr: { isOpen: true, phase: 'REGULAR' } },
      tossBal: { isMock: false, availableCash: 500000, availableUsd: 0, totalAssetAmount: 500000, holdings: [] },
      usMarket: { isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '정상' }),
    };

    // 1차 주문 -> 타임아웃 발생 -> TIMEOUT_UNKNOWN 기록
    await runRealTradingTrackWithSoftRouting({ ...commonArgs, allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(), nowIso });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].clientOrderId.startsWith('AST_'));
    const intentRow = db.prepare('SELECT * FROM order_intents ORDER BY id DESC LIMIT 1').get();
    assert.equal(intentRow.status, 'TIMEOUT_UNKNOWN');

    // 10초 뒤 재시도 -> 60초 내 TIMEOUT_UNKNOWN 인텐트 존재하므로 중복 주문 완전 차단
    await runRealTradingTrackWithSoftRouting({ ...commonArgs, allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(), nowIso: '2026-11-19T02:00:10.000Z' });
    assert.equal(calls.length, 1, 'TIMEOUT_UNKNOWN 인텐트 존재 시 중복 실전 주문 차단');

    // 대사(Reconciliation): 브로커 order-status에서 FILLED 확인 시 CONFIRMED 자동 확정
    const recRes = await reconcileTimeoutOrderIntents(db, {
      orderStatusFn: async (intent) => ({
        found: true,
        status: 'FILLED',
        filledQty: 1,
        orderId: `BROKER_${intent.client_order_id}`,
      }),
      nowIso: '2026-11-19T02:00:20.000Z',
    });
    assert.equal(recRes.confirmed, 1);
    const confirmedRow = db.prepare('SELECT * FROM order_intents WHERE client_order_id = ?').get(intentRow.client_order_id);
    assert.equal(confirmedRow.status, 'CONFIRMED');
  } finally {
    pythonBridge.executeOrder = origExec;
    tossClient.getExchangeRate = origFx;
    tossClient.getMinFractionalOrderBudgetKrw = origMinFrac;
  }
});

test('Track A-3. syncDynamicRealBudget uses totalAssetAmount*0.90 and caps by totalCashShare without double-deducting open positions', () => {
  resetDb();
  const bot1 = 'bot_01_volatility_breakout';
  db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocation_ratio = 100 WHERE bot_id = ?").run(bot1);
  // 보유 실전 포지션 600,000원 존재
  db.prepare(`
    INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, status)
    VALUES (?, 'REAL', '005930', '삼성전자', 'TORD_1', 8, 75000, 600000, 90, 'OPEN')
  `).run(bot1);

  // 총평가자산 1,000,000원 = 현금 400,000원 + 주식평가 600,000원
  const dynamicBudget = BotService.syncDynamicRealBudget(db, {
    availableCash: 400000,
    availableUsd: 0,
    totalAssetAmount: 1000000,
  });
  assert.equal(dynamicBudget, 900000, '총평가자산 100만원의 90% = 900,000원');
  const b1 = db.prepare('SELECT real_allocated_capital, real_available_krw FROM bots WHERE bot_id = ?').get(bot1);
  assert.equal(b1.real_allocated_capital, 900000);
  // 900,000 - 600,000 = 300,000 <= totalCashShare(400,000) -> 이중 차감(0원) 없이 정확히 300,000원!
  assert.equal(b1.real_available_krw, 300000);

  // 현금이 150,000원뿐일 때는 compoundAvail(300,000)이 totalCashShare(150,000)로 안전 캡핑
  BotService.syncDynamicRealBudget(db, {
    availableCash: 150000,
    availableUsd: 0,
    totalAssetAmount: 1000000,
  });
  const b1Capped = db.prepare('SELECT real_available_krw FROM bots WHERE bot_id = ?').get(bot1);
  assert.equal(b1Capped.real_available_krw, 150000);
});

test('Track A-4. ohlcv_candles persistent DB cache & runWalkForwardBacktest + POST /api/performance/walk-forward', async () => {
  resetDb();
  MarketService.clearCandleMemoryCacheForTest();

  const sampleCandles = generateSyntheticCandles(72000, 1.8, 65).map((c, idx) => ({
    ...c,
    date: new Date(Date.UTC(2026, 8, 1 + idx)).toISOString().slice(0, 10),
  }));

  // 1) getOrUpdateCandles 호출 시 ohlcv_candles 테이블에 영속 저장 검증
  await MarketService.getOrUpdateCandles('005930', { currentPrice: 72000, candles: sampleCandles });
  const persisted = loadCandlesFromDb('005930', '1d', 65, db);
  assert.equal(persisted.candles.length, 65);

  // 2) 메모리 캐시 삭제 후에도 외부 API 호출 없이 영속 DB에서 복원 검증
  MarketService.clearCandleMemoryCacheForTest();
  const origGetDaily = kiwoomClient.getDailyCandles.bind(kiwoomClient);
  let remoteCalls = 0;
  kiwoomClient.getDailyCandles = async () => {
    remoteCalls += 1;
    return [];
  };
  try {
    const reloaded = await MarketService.getOrUpdateCandles('005930', { currentPrice: 72500 }, { withMeta: true });
    assert.equal(reloaded.isSynthetic, false);
    assert.equal(reloaded.candles.length, 65);
    assert.equal(remoteCalls, 0, '영속 DB 캐시 적중 시 외부 일봉 API를 호출하지 않아야 함');
  } finally {
    kiwoomClient.getDailyCandles = origGetDaily;
  }

  // 3) Walk-Forward 백테스터 직접 및 HTTP API 검증 (DB 거래 원장 무변경 + 유한 수치 반환)
  const wfDirect = await virtualEngine.runWalkForwardBacktest({
    botId: 'bot_01_volatility_breakout',
    configOverride: { take_profit_pct: 5.0, stop_loss_pct: -2.5, config_json: { k_factor: 0.4, vol_surge_ratio: 1.5 } },
    trainDays: 30,
    testDays: 15,
    seedCapital: 1000000,
  });
  for (const seg of [wfDirect.train, wfDirect.test]) {
    assert.equal(Number.isFinite(seg.returnPct), true);
    assert.equal(Number.isFinite(seg.winRate), true);
    assert.equal(Number.isFinite(seg.mddPct), true);
    assert.equal(Number.isFinite(seg.sharpeRatio), true);
    assert.ok(Array.isArray(seg.equityCurve) && seg.equityCurve.length > 0);
  }
  assert.ok(wfDirect.baseline && wfDirect.delta);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM trades').get().cnt, 0, 'Walk-Forward는 DB trades를 변경하지 않아야 함');

  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const cookie = `autoStockTrader_session=${createSignedSessionToken(getEffectiveGatePasscode(db))}`;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/performance/walk-forward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ botId: 'bot_01_volatility_breakout', trainDays: 25, testDays: 10 }),
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.success, true);
    assert.equal(json.result.botId, 'bot_01_volatility_breakout');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
