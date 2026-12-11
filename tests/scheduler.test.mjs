import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { enrichStockWithIndicators, generateSyntheticCandles } = await import('../backend/common/indicator_calculator.mjs');
const {
  getKillSwitchStatus,
  computeTodayRealPnlMetrics,
  createOrderIntent,
  reconcileTimeoutOrderIntents,
} = await import('../backend/common/risk_guard.mjs');
const { executeProtectedRealOrder } = await import('../backend/services/trade_service.mjs');
const {
  SchedulerService,
  checkAndRunWeeklyAutoRotation,
  checkAndRunWeeklyDividendSync,
} = await import('../backend/services/scheduler_service.mjs');
const { syncInvestorFlows } = await import('../backend/services/investor_flow_service.mjs');
const { BotService } = await import('../backend/services/bot_service.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { hashGatePasscode, resetAuthSessionStateForTest } = await import('../backend/common/auth_session.mjs');

await initDatabase();

test('1. 체결 미확정(isPendingFill: true) 시 원장 기록 보류 및 pending 반환', async () => {
  const db = getDb();
  const bot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
  const beforeTrades = db.prepare('SELECT COUNT(*) AS c FROM trades').get().c;

  const res = await executeProtectedRealOrder({
    db,
    bot,
    symbol: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 70000,
    orderBudgetKrw: 70000,
    brokerBalance: { isMock: false, availableCash: 5000000, holdingsVerified: true, holdings: [] },
    executeFn: async () => ({
      success: true,
      orderId: 'ORD_PENDING_1',
      orderStatus: 'SUBMITTED',
      isPendingFill: true,
      filledQty: 0,
    }),
  });

  assert.equal(res.success, false);
  assert.equal(res.isPendingFill, true);
  assert.equal(res.orderStatus, 'SUBMITTED');
  const afterTrades = db.prepare('SELECT COUNT(*) AS c FROM trades').get().c;
  assert.equal(afterTrades, beforeTrades, '체결 미확정 주문은 원장에 기록되지 않아야 합니다');
});

test('2. 지표 fail-open 제거: 60봉 미만 ma60=null, 20봉 미만 ret20d=null 및 hasInsufficientData 플래그', () => {
  const candles30 = generateSyntheticCandles(70000, 1.0, 30, 42);
  const enriched30 = enrichStockWithIndicators({ code: '005930', current_price: 70000 }, candles30);
  assert.equal(enriched30.ma60, null, '60봉 미만이면 ma60은 null이어야 합니다');
  assert.equal(enriched30.hasInsufficientData, true);
  assert.ok(enriched30.missingIndicators.includes('ma60'));
  assert.equal(enriched30.candleCount, 30);

  const candles60 = generateSyntheticCandles(70000, 1.0, 60, 42);
  const enriched60 = enrichStockWithIndicators({ code: '005930', current_price: 70000 }, candles60);
  assert.equal(Number.isFinite(enriched60.ma60), true, '60봉 이상이면 ma60은 유한 숫자여야 합니다');
  assert.equal(Number.isFinite(enriched60.ret20d), true);
  // 동일 시드 결정론 검증
  const candles60Again = generateSyntheticCandles(70000, 1.0, 60, 42);
  assert.deepEqual(candles60, candles60Again, '동일 시드 합성 캔들은 결정론적으로 일치해야 합니다');
});

test('3. 킬스위치 단일 한도(-3.0%) + 당일 손익(전일 종가 기준) + NaN 방어', () => {
  const db = getDb();
  const ks = getKillSwitchStatus(db);
  assert.equal(ks.limitPct, -3.0, '기본 일일 손실 한도는 -3.0%로 단일화되어야 합니다');

  // real_total_budget에 잘못된 문자열이 들어가도 NaN으로 킬스위치가 무력화되지 않아야 함
  db.prepare("UPDATE system_settings SET value = 'invalid_nan' WHERE key = 'real_total_budget'").run();
  const metrics = computeTodayRealPnlMetrics(db, {
    tossBal: { availableCash: 1000000, holdings: [] },
  });
  assert.equal(Number.isFinite(metrics.baseCapitalKrw), true);
  assert.equal(Number.isFinite(metrics.dailyPnlPct), true);
  db.prepare("UPDATE system_settings SET value = '10000000' WHERE key = 'real_total_budget'").run();
});

test('4. 설정 API 가드 우회 차단 + updateBot 범위/존재/화이트리스트 검증', async () => {
  resetAuthSessionStateForTest();
  const db = getDb();
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('gate_passcode', ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(hashGatePasscode('guard-test-pass'), nowIso);

  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const loginResp = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'guard-test-pass' }),
    });
    assert.equal(loginResp.status, 200);
    const cookieHeader = (loginResp.headers.get('set-cookie') || '').split(';')[0];

    // guard_* 범위 초과 우회 시도 차단
    const bypassResp = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ settings: { guard_max_single_order_krw: '999999999999' } }),
    });
    assert.equal(bypassResp.status, 400);

    // 기본 패스코드 'coin' 변경 차단
    const coinResp = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ settings: { gate_passcode: 'coin' } }),
    });
    assert.equal(coinResp.status, 400);

    // updateBot 존재 확인 + TP 범위 + config_json 화이트리스트
    assert.throws(() => BotService.updateBot('non_existent_bot', { take_profit_pct: 5 }), /존재하지 않는 봇/);
    assert.throws(() => BotService.updateBot('bot_01_volatility_breakout', { take_profit_pct: 999 }), /목표 익절률/);
    assert.throws(
      () => BotService.updateBot('bot_01_volatility_breakout', { config_json: { injected_evil_key: 1 } }),
      /허용되지 않은 config_json 키/
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('5. 수급 부분 실패 종목 반환 및 당일 재시도 + PENDING/TIMEOUT_UNKNOWN 브로커 미확인 시 유지', async () => {
  const db = getDb();
  const mockKiwoom = {
    async fetchInvestorFlowChart(code) {
      if (code === '000660') throw new Error('simulated transient 429');
      return [{ trade_date: '2026-12-11', foreign_net_buy_krw: 1000000000, institution_net_buy_krw: 500000000 }];
    },
  };
  const syncRes = await syncInvestorFlows({
    codes: ['005930', '000660'],
    kiwoomClient: mockKiwoom,
    dbOverride: db,
  });
  assert.equal(syncRes.synced, 1);
  assert.equal(syncRes.failed, 1);
  assert.deepEqual(syncRes.failedSymbols, ['000660']);

  // TIMEOUT_UNKNOWN: 브로커 확인 불가 시 5분 경과해도 FAILED로 단정하지 않고 TIMEOUT_UNKNOWN 유지
  const oldIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const intent = createOrderIntent(db, {
    botId: 'bot_01_volatility_breakout',
    symbol: '005930',
    side: 'BUY',
    market: 'KR',
    requestedQty: 1,
    requestedAmountKrw: 70000,
    nowIso: oldIso,
  });
  db.prepare("UPDATE order_intents SET status = 'TIMEOUT_UNKNOWN', created_at = ? WHERE client_order_id = ?")
    .run(oldIso, intent.clientOrderId);

  const rec = await reconcileTimeoutOrderIntents(db, {
    tossBal: null,
    orderStatusFn: null,
    nowIso: new Date().toISOString(),
  });
  assert.equal(rec.failed, 0, '브로커 확인 없이 FAILED로 단정하면 안 됩니다');
  assert.ok(rec.stillUnknown >= 1);
  const row = db.prepare('SELECT status FROM order_intents WHERE client_order_id = ?').get(intent.clientOrderId);
  assert.equal(row.status, 'TIMEOUT_UNKNOWN');
});

test('6. 스케줄러 start/stop 및 주간 로테이션·배당 윈도우 경계 검증', async () => {
  const db = getDb();
  const sched = new SchedulerService();
  sched.isWeeklyRotating = true;
  sched.isInvestorFlowSyncing = true;
  sched.stop();
  assert.equal(sched.isWeeklyRotating, false);
  assert.equal(sched.isInvestorFlowSyncing, false);
  assert.equal(sched.timer, null);

  // 화요일 오전 -> 주간 로테이션 OUTSIDE_WINDOW
  const tuesday = new Date('2026-12-08T00:00:00Z'); // 09:00 KST Tue
  const rotOut = await checkAndRunWeeklyAutoRotation([], null, { db, nowDate: tuesday });
  assert.equal(rotOut.executed, false);
  assert.equal(rotOut.reason, 'OUTSIDE_WINDOW');

  // 금요일 18:59 KST -> 주간 배당 동기화 OUTSIDE_WINDOW
  const friBefore = new Date('2026-12-11T09:59:00Z'); // 18:59 KST Fri
  const divOut = await checkAndRunWeeklyDividendSync(null, { db, nowDate: friBefore, syncFn: async () => ({}) });
  assert.equal(divOut.executed, false);
  assert.equal(divOut.reason, 'OUTSIDE_WINDOW');

  // 금요일 20:30 KST (19시 정규창 놓친 지연 보정) -> 실행 허용
  const friCatchUp = new Date('2026-12-11T11:30:00Z'); // 20:30 KST Fri
  const divCatch = await checkAndRunWeeklyDividendSync(null, {
    db,
    nowDate: friCatchUp,
    syncFn: async () => ({ insertedCount: 1, updatedCount: 0, startDate: '2026-12-01', endDate: '2026-12-11' }),
  });
  assert.equal(divCatch.executed, true);
});
