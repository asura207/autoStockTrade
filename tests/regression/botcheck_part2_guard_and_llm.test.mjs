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
  const { VirtualPaperTradingEngine } = await import('../../backend/common/virtual_engine.mjs');
  const { NewsController } = await import('../../backend/controllers/news_controller.mjs');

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
  const { TradeService, pythonBridge } = await import('../../backend/services/trade_service.mjs');
  const { BotService } = await import('../../backend/services/bot_service.mjs');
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
  const { executeAiRealBuyWithIntent } = await import('../../backend/services/ai_service.mjs');
  const { pythonBridge } = await import('../../backend/services/trade_service.mjs');
  const { dashboardEventBus } = await import('../../backend/common/event_bus.mjs');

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
  pythonBridge.executeOrder = async () => ({ success: true, orderId: 'AI_ORD_OK_1', filledQty: 0.01 });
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
  const { AiService } = await import('../../backend/services/ai_service.mjs');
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
  const { validatePreTradeOrder } = await import('../../backend/common/pre_trade_guard.mjs');
  const { BotService } = await import('../../backend/services/bot_service.mjs');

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
  const { updateOrderIntentStatus } = await import('../../backend/common/risk_guard.mjs');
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
  const { NewsController } = await import('../../backend/controllers/news_controller.mjs');
  db.prepare("INSERT INTO stock_news (title, link, source, published_at, summary, sentiment, keywords, created_at) VALUES ('NVDA AI Rally', 'https://example.com/nvda-case', 'SRC', '2026-11-21T00:00:00Z', 'Nvidia surges', 'BULLISH', 'NVDA,AI', '2026-11-21T00:00:00Z')").run();

  let captured = null;
  const fakeRes = { writeHead() {}, end(body) { captured = JSON.parse(body); } };
  NewsController.getNews({}, fakeRes, new URL('http://127.0.0.1:8100/api/news?q=nvda&tag=ai'));
  assert.equal(captured.news.length, 1);
  assert.equal(captured.news[0].title, 'NVDA AI Rally');
});

test('5th P1-2: generateFallbackDecisions는 circuitOpen 또는 블랙리스트 종목에 BUY 대신 HOLD 및 FALLBACK_QUANT 티어 기록', async () => {
  resetState();
  const { llmDecisionService } = await import('../../backend/services/ai_service.mjs');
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
  const { executeDefaultPriorityRealBuyForTest } = await import('../../backend/services/scheduler_service.mjs');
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
  const { reconcileTimeoutOrderIntents } = await import('../../backend/common/risk_guard.mjs');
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
  const { BotService } = await import('../../backend/services/bot_service.mjs');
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
    const { AiService } = await import('../../backend/services/ai_service.mjs');
    const { TradeService } = await import('../../backend/services/trade_service.mjs');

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
  const { translateSql } = await import('../../backend/db/index.mjs');
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  const { TradeService } = await import('../../backend/services/trade_service.mjs');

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
      ].map(q => ({ ...q, fetchedAt: '2026-11-23T03:00:00Z' })),
      marketStatus: { kr: { phase: 'REGULAR' } },
      usMarket: { isOpen: true, phase: 'DAY_MARKET', isFractionalOrderable: false, exchangeRate: 1350 },
      tossBal: { isMock: false, availableCash: 50000, availableUsd: 50, usdRate: 1350, holdings: [] },
      nowIso: '2026-11-23T03:00:00.000Z',
    });
    const b6Slot = db.prepare("SELECT real_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
    assert.ok(String(b6Slot.real_status_msg).includes('시장별 슬롯 한도 도달'), b6Slot.real_status_msg);
  } finally {
    setRegimeFilter();
  }
});

test('7th P0-1: applyCachedDecisions는 오래된 BULLISH BUY를 부활시키지 않으며 MARKET(BEARISH_DEFENSE) 레짐을 보존', async () => {
  resetState();
  const { AiService, evaluateRegimeGateForNewEntry } = await import('../../backend/services/ai_service.mjs');
  const { TradeService } = await import('../../backend/services/trade_service.mjs');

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
  const { TossClient } = await import('../../backend/common/toss_client.mjs');
  const { AssetSnapshotService } = await import('../../backend/services/asset_snapshot_service.mjs');
  const { BotService } = await import('../../backend/services/bot_service.mjs');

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
  const { handleRealOrderFailureCooldown } = await import('../../backend/services/scheduler_service.mjs');
  const { AiService } = await import('../../backend/services/ai_service.mjs');
  const { translateSql } = await import('../../backend/db/index.mjs');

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
  const { VirtualPaperTradingEngine } = await import('../../backend/common/virtual_engine.mjs');
  db.prepare(`
    UPDATE bots
    SET is_real_selected = 1, is_real_running = 1, virtual_krw = 1000000,
        real_status_msg = '[🌙 휴장 대기] 실전 상태 보존 테스트',
        last_status_msg = '[🌙 휴장 대기] 실전 상태 보존 테스트'
    WHERE bot_id = 'bot_06_envelope_sniper'
  `).run();
  const vEngine = new VirtualPaperTradingEngine(
    () => db,
    {
      tossClient: { getUsMarketStatus: async () => ({ calendarVerified:true, phase:'REGULAR', isOpen:true, isFractionalOrderable:true }) },
      getCurrentPrice: async () => ({ fetchedAt:'2026-12-08T16:00:00Z', stockCode: 'AAPL', stockName: '애플', currentPrice: 300000, askPrice1: 300000, bidPrice1: 300000, isFractional: true, isMock: false }),
    },
    () => Date.parse('2026-12-08T16:00:00Z')
  );
  await vEngine.executeVirtualBuy({ botId: 'bot_06_envelope_sniper', stockCode: 'AAPL', stockName: '애플', requestedBudget: 100000, isFractional: true });
  const b6AfterVirt = db.prepare("SELECT real_status_msg, last_status_msg FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  assert.equal(b6AfterVirt.last_status_msg, '[🌙 휴장 대기] 실전 상태 보존 테스트');
});

test('8th P1-1, P1-2, P1-3, P2-1, P2-2: 브로커 fetch 타임아웃 signal, 킬스위치 리셋 카운터 초기화, Python 필터 정규화, handleAction 격리, NewsController 페이지 클램핑', async () => {
  resetState();
  const { execFileSync } = await import('node:child_process');
  const { TossClient } = await import('../../backend/common/toss_client.mjs');
  const { TradeController } = await import('../../backend/controllers/trade_controller.mjs');
  const { NewsController } = await import('../../backend/controllers/news_controller.mjs');
  const { BotService } = await import('../../backend/services/bot_service.mjs');
  const { recordOrderError, getRiskGuardStatus, deactivateKillSwitch } = await import('../../backend/common/pre_trade_guard.mjs');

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

