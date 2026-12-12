/**
 * scripts/test_pre_trade_guard.mjs
 *
 * 실전 주문 안전 방화벽(Pre-Trade Risk Guard) & 일일 킬스위치(Daily Kill-Switch)
 * 8대 핵심 사고 시나리오 + REST API 엔드포인트 통합 자체 검증 스크립트
 *
 * 안전 수칙:
 * - 항상 메모리 SQLite(:memory:) + Mock 브로커 환경(AUTOSTOCK_TEST_MODE=1)에서만 실행
 * - 토스 실전 주문(toss_executor.py) 및 운영 DB(data/auto_stock_trade.db)에 절대 접근하지 않음
 */

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

// 모듈 로딩 전에 테스트 격리 환경변수 강제 고정 (직접 실행 시에도 운영 DB 보호)
process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase } = await import('../backend/db/index.mjs');
const { openTradeAndPosition } = await import('../backend/common/trade_ledger.mjs');
const {
  validatePreTradeOrder,
  acquireOrderLock,
  releaseOrderLock,
  isOrderLocked,
  isSymbolReconcileRequired,
  registerSymbolCooldown,
  getActiveSymbolCooldown,
  deleteSymbolCooldown,
  recordNormalTick,
  checkAndTriggerDailyKillSwitch,
  deactivateKillSwitch,
  isKillSwitchActive,
  recordOrderError,
  resetConsecutiveOrderErrors,
  reconcileLocalWithBroker,
  saveGuardSettings,
  getRiskGuardStatus,
  resetPreTradeGuardMemoryForTest,
} = await import('../backend/common/pre_trade_guard.mjs');
const { executeProtectedRealOrder } = await import('../backend/services/trade_service.mjs');
const { tossClient } = await import('../backend/services/market_service.mjs');
const { SettingsController } = await import('../backend/controllers/settings_controller.mjs');

const db = await initDatabase();

function resetAllState() {
  resetPreTradeGuardMemoryForTest();
  db.prepare('DELETE FROM bot_positions').run();
  db.prepare('DELETE FROM trades').run();
  db.prepare('DELETE FROM symbol_cooldowns').run();
  db.prepare('DELETE FROM risk_guard_logs').run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('real_total_budget', '0')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_active', 'false')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_reason', '')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_at', '')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('kill_switch_triggered_date', '')").run();
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('kill_switch_reason', '')").run();
  saveGuardSettings(
    {
      guard_max_single_order_krw: 1000000,
      guard_max_daily_real_orders: 20,
      guard_daily_loss_limit_pct: -3.0,
      guard_max_consecutive_errors: 3,
      guard_stoploss_cooldown_min: 60,
      guard_normal_exit_cooldown_min: 5,
      guard_stoploss_ban_same_day: false,
      guard_auto_reset_next_day: false,
    },
    db
  );
}

function createMockReq(bodyObj = null, method = 'GET') {
  const payload = bodyObj !== null ? JSON.stringify(bodyObj) : '';
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  stream.method = method;
  stream.headers = { 'content-type': 'application/json' };
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    bodyRaw: '',
    bodyJson: null,
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = { ...this.headers, ...headers };
    },
    end(chunk = '') {
      this.bodyRaw = String(chunk || '');
      try {
        this.bodyJson = JSON.parse(this.bodyRaw);
      } catch (_) {
        this.bodyJson = null;
      }
    },
  };
  return res;
}

const results = [];
async function runScenario(id, title, fn) {
  resetAllState();
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ id, title, status: 'PASS', ms: Date.now() - t0, detail: detail || 'OK' });
    console.log(`✅ [${id}] ${title} — PASS (${Date.now() - t0}ms)${detail ? ` | ${detail}` : ''}`);
  } catch (err) {
    results.push({ id, title, status: 'FAIL', ms: Date.now() - t0, detail: err.message });
    console.error(`❌ [${id}] ${title} — FAIL: ${err.stack || err.message}`);
  }
}

const dummyBot = { bot_id: 'bot_01_volatility_breakout', name: '변동성 돌파 봇', nickname: '돌파봇' };
const healthyKrBalance = { isMock: false, availableCash: 5000000, availableUsd: 0, usdRate: 1350, holdings: [] };

// ============================================================================
// 시나리오 1: 동시 중복 매수 차단 (IN_FLIGHT_LOCK)
// ============================================================================
await runScenario('S1', '동시 중복 매수 차단 (IN_FLIGHT_LOCK)', async () => {
  const lock = acquireOrderLock('005930', 'BUY', { botId: dummyBot.bot_id, ttlMs: 60000 });
  assert.equal(lock.acquired, true, '최초 In-Flight 락 획득 성공');
  assert.ok(isOrderLocked('005930', 'BUY'), '활성 락 조회 확인');

  let brokerCalls = 0;
  const blockedRes = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    symbol: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 2,
    price: 75000,
    orderBudgetKrw: 150000,
    brokerBalance: healthyKrBalance,
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true, orderId: 'SHOULD_NOT_RUN' };
    },
  });

  assert.equal(blockedRes.success, false);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.ruleCode, 'IN_FLIGHT_LOCK');
  assert.equal(brokerCalls, 0, '락 활성 중 브로커 호출 0회');

  const logRow = db.prepare("SELECT * FROM risk_guard_logs WHERE rule_code = 'IN_FLIGHT_LOCK' ORDER BY id DESC LIMIT 1").get();
  assert.ok(logRow, 'risk_guard_logs에 IN_FLIGHT_LOCK 감사 로그 기록');

  // 락 해제 후 정상 집행 확인
  assert.equal(releaseOrderLock('005930', 'BUY', lock.clientOrderId), true);
  const okRes = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    symbol: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 2,
    price: 75000,
    orderBudgetKrw: 150000,
    brokerBalance: healthyKrBalance,
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true, orderId: 'MOCK_OK_1', filledQty: 2 };
    },
  });
  assert.equal(okRes.success, true);
  assert.equal(brokerCalls, 1);
  assert.equal(isOrderLocked('005930', 'BUY'), null, '주문 완료 후 finally에서 락 자동 해제');
  return '중복 주문 차단(brokerCalls=0) → 락 해제 후 정상 체결';
});

// ============================================================================
// 시나리오 2: 타임아웃 모호 상태 격리 (RECONCILE_REQUIRED)
// ============================================================================
await runScenario('S2', '타임아웃 모호 상태 격리 및 대사 후 해제 (RECONCILE_REQUIRED)', async () => {
  let brokerCalls = 0;
  let caughtErr = null;
  try {
    await executeProtectedRealOrder({
      db,
      bot: dummyBot,
      symbol: '005930',
      side: 'BUY',
      market: 'KR',
      qty: 2,
      price: 75000,
      orderBudgetKrw: 150000,
      brokerBalance: healthyKrBalance,
      executeFn: async () => {
        brokerCalls += 1;
        const err = new Error('Python 브로커 주문 실행 타임아웃(45초 초과)');
        err.isTimeout = true;
        err.isAmbiguousTimeout = true;
        throw err;
      },
    });
  } catch (e) {
    caughtErr = e;
  }
  assert.ok(caughtErr && caughtErr.isAmbiguousTimeout, '타임아웃 예외 전파 확인');
  assert.equal(brokerCalls, 1);

  const recLock = isSymbolReconcileRequired('005930', { db });
  assert.ok(recLock, '타임아웃 종목 RECONCILE_REQUIRED 격리 잠금 활성');

  // 격리 잠금 상태에서 동일 종목 재매수 차단 확인
  const blockedRes = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    symbol: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 2,
    price: 75000,
    orderBudgetKrw: 150000,
    brokerBalance: healthyKrBalance,
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true, orderId: 'SHOULD_NOT_RUN' };
    },
  });
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.ruleCode, 'RECONCILE_REQUIRED');
  assert.equal(brokerCalls, 1, '대사 완료 전 재매수 브로커 호출 0회 추가');

  // 토스 실계좌 강제 잔고 대사 수행 후 잠금 자동 해제 확인
  const recRes = await reconcileLocalWithBroker({
    db,
    tossBal: healthyKrBalance,
    isManual: true,
  });
  assert.equal(recRes.success, true);
  assert.ok(recRes.clearedReconcileLocks.includes('005930'), '대사 완료 시 005930 격리 잠금 자동 해제');
  assert.equal(isSymbolReconcileRequired('005930', { db }), null);
  return 'isAmbiguousTimeout → RECONCILE_REQUIRED 차단 → 실계좌 대사 후 잠금 해제';
});

// ============================================================================
// 시나리오 3: 손절 종목 재진입 쿨다운 (STOPLOSS_COOLDOWN)
// ============================================================================
await runScenario('S3', '손절 종목 재진입 쿨다운 DB 영속 및 차단 (STOPLOSS_COOLDOWN)', async () => {
  const registered = registerSymbolCooldown('000660', '손절 청산 (-3.4%)', dummyBot.bot_id, 60, {
    isStopLoss: true,
    db,
  });
  assert.ok(registered && registered.isStopLoss === true);

  const dbRow = db.prepare('SELECT * FROM symbol_cooldowns WHERE stock_code = ?').get('000660');
  assert.ok(dbRow, 'symbol_cooldowns 테이블에 영속 저장 확인');
  assert.ok(getActiveSymbolCooldown('000660', { db })?.isStopLoss === true);

  let brokerCalls = 0;
  const blocked = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    symbol: '000660',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 200000,
    orderBudgetKrw: 200000,
    brokerBalance: healthyKrBalance,
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true };
    },
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.ruleCode, 'STOPLOSS_COOLDOWN');
  assert.equal(brokerCalls, 0);

  // 수동 해제 후 통과 확인
  assert.equal(deleteSymbolCooldown('000660', { db }), true);
  const vAfter = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '000660',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 200000,
    orderBudgetKrw: 200000,
    brokerBalance: healthyKrBalance,
  });
  assert.equal(vAfter.allowed, true);
  return '60분 손절 쿨다운 DB 영속 → 즉시 재매수 차단 → 수동 해제 후 정상 통과';
});

// ============================================================================
// 시나리오 4: 비정상 시세(Bad Tick) 및 주문 수치 무결성 차단 (BAD_TICK)
// ============================================================================
await runScenario('S4', '비정상 시세(Bad Tick) 7종 전수 차단 (BAD_TICK)', async () => {
  const nowMs = Date.now();
  const cases = [
    {
      name: 'price=0',
      args: { db, stockCode: '005930', side: 'BUY', market: 'KR', qty: 1, price: 0, orderBudgetKrw: 70000 },
    },
    {
      name: 'price=NaN',
      args: { db, stockCode: '005930', side: 'BUY', market: 'KR', qty: 1, price: Number.NaN, orderBudgetKrw: 70000 },
    },
    {
      name: 'qty<=0',
      args: { db, stockCode: '005930', side: 'BUY', market: 'KR', qty: -1, price: 75000, orderBudgetKrw: 75000 },
    },
    {
      name: 'US 환율 500원 이탈',
      args: { db, stockCode: 'AAPL', side: 'BUY', market: 'US', qty: 1, price: 250000, orderBudgetKrw: 250000, exchangeRate: 500 },
    },
    {
      name: '국내 상하한가 ±30% 초과(+35%)',
      args: { db, stockCode: '005930', side: 'BUY', market: 'KR', qty: 1, price: 75000, orderBudgetKrw: 75000, stock: { code: '005930', market: 'KR', change_pct: 35 } },
    },
    {
      name: '호가 스프레드 > 3%(4.0%)',
      args: { db, stockCode: '005930', side: 'BUY', market: 'KR', qty: 1, price: 100000, orderBudgetKrw: 100000, stock: { code: '005930', market: 'KR', bidPrice1: 100000, askPrice1: 104000 } },
    },
    {
      name: '시세 지연 Stale Quote(90초 > 60초)',
      args: { db, stockCode: '005930', side: 'BUY', market: 'KR', qty: 1, price: 75000, orderBudgetKrw: 75000, stock: { code: '005930', market: 'KR', quoteTimestampMs: nowMs - 90000 }, nowMs },
    },
  ];

  for (const tc of cases) {
    const res = validatePreTradeOrder(tc.args);
    assert.equal(res.allowed, false, `${tc.name} 차단 실패`);
    assert.equal(res.ruleCode, 'BAD_TICK', `${tc.name} ruleCode 불일치: ${res.ruleCode}`);
  }

  // 단일 틱 +20% 급변 차단 검증
  recordNormalTick('005930', 100000, nowMs - 5000);
  const jumpRes = validatePreTradeOrder({
    db,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 120000, // +20% >= ±12%
    orderBudgetKrw: 120000,
    nowMs,
  });
  assert.equal(jumpRes.allowed, false);
  assert.equal(jumpRes.ruleCode, 'BAD_TICK');
  return 'price=0/NaN/qty<=0/환율500/±35%/스프레드4%/Stale90s/단일틱+20% 모두 BAD_TICK 차단';
});

// ============================================================================
// 시나리오 5: 1회 최대 주문 금액 상한 (MAX_SINGLE_ORDER)
// ============================================================================
await runScenario('S5', '1회 최대 실전 주문 금액 초과 차단 (MAX_SINGLE_ORDER)', async () => {
  // 기본 상한 1,000,000원 초과 (1,500,000원)
  const overDefault = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 20,
    price: 75000,
    orderBudgetKrw: 1500000,
    brokerBalance: healthyKrBalance,
  });
  assert.equal(overDefault.allowed, false);
  assert.equal(overDefault.ruleCode, 'MAX_SINGLE_ORDER');

  // real_total_budget = 2,000,000원일 때 35% 캡(700,000원) 적용 검증
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('real_total_budget', '2000000')").run();
  const overPctCap = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 10,
    price: 75000,
    orderBudgetKrw: 750000,
    brokerBalance: healthyKrBalance,
  });
  assert.equal(overPctCap.allowed, false);
  assert.equal(overPctCap.ruleCode, 'MAX_SINGLE_ORDER');

  // 35% 이하(600,000원) 정상 통과
  const withinCap = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 8,
    price: 75000,
    orderBudgetKrw: 600000,
    brokerBalance: healthyKrBalance,
  });
  assert.equal(withinCap.allowed, true);
  return '100만 상한 및 총예산 35% 캡(70만) 초과 시 MAX_SINGLE_ORDER 차단, 60만 정상 통과';
});

// ============================================================================
// 시나리오 6: 일일 최대 실전 매수 주문 횟수 상한 (MAX_DAILY_ORDERS)
// ============================================================================
await runScenario('S6', '일일 최대 실전 주문 횟수 초과 차단 (MAX_DAILY_ORDERS)', async () => {
  saveGuardSettings({ guard_max_daily_real_orders: 2 }, db);
  const nowIso = new Date().toISOString();

  for (let i = 1; i <= 2; i += 1) {
    db.prepare(`
      INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, status)
      VALUES (?, 'REAL', ?, '테스트종목', ?, 50000, 1, 50000, ?, 'CLOSED')
    `).run(dummyBot.bot_id, `00000${i}`, `TORD_DAILY_${i}`, nowIso);
  }

  const thirdBuy = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 75000,
    orderBudgetKrw: 75000,
    brokerBalance: healthyKrBalance,
  });
  assert.equal(thirdBuy.allowed, false);
  assert.equal(thirdBuy.ruleCode, 'MAX_DAILY_ORDERS');
  return '한도 2회 설정 후 2건 체결 → 3회째 매수 MAX_DAILY_ORDERS 차단';
});

// ============================================================================
// 시나리오 7: 일일 킬스위치 자동 발동, 연속 실패 발동 & Position Stickiness 유지
// ============================================================================
await runScenario('S7', '일일 손실 킬스위치 발동 + 신규 BUY 차단 + 기존 OPEN SELL 유지 (Position Stickiness)', async () => {
  // 보유 중 포지션 생성 (토스 실계좌에도 동일하게 5주 보유)
  const opened = openTradeAndPosition(db, {
    botId: dummyBot.bot_id,
    tradeMode: 'REAL',
    stockCode: '005930',
    stockName: '삼성전자',
    orderNo: 'TORD_HOLD_1',
    price: 75000,
    qty: 5,
    amount: 375000,
    buyFee: 56,
    buyDate: new Date().toISOString(),
  });
  assert.ok(opened.positionId > 0);

  // 당일 누적 손실 -3.5% (한도 -3.0% 이하) -> 킬스위치 자동 발동
  const ksRes = checkAndTriggerDailyKillSwitch({
    db,
    realTotalBudget: 1000000,
    dailyRealizedPnl: -25000,
    unrealizedPnl: -10000,
  });
  assert.equal(ksRes.active, true);
  assert.equal(ksRes.newlyTriggered, true);
  assert.equal(ksRes.dailyPnlPct, -3.5);
  assert.equal(isKillSwitchActive(db).active, true);

  // 1) 신규 BUY 차단 확인
  let brokerCalls = 0;
  const blockedBuy = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    symbol: '000660',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 200000,
    orderBudgetKrw: 200000,
    brokerBalance: healthyKrBalance,
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true };
    },
  });
  assert.equal(blockedBuy.blocked, true);
  assert.equal(blockedBuy.ruleCode, 'DAILY_KILL_SWITCH');
  assert.equal(brokerCalls, 0);

  // 2) 기존 OPEN 포지션 SELL 허용 (Position Stickiness 검증!)
  const sellAllowed = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    symbol: '005930',
    side: 'SELL',
    market: 'KR',
    qty: 5,
    price: 72000,
    orderBudgetKrw: 360000,
    brokerBalance: {
      isMock: false,
      availableCash: 500000,
      holdings: [{ stockCode: '005930', qty: 5, avgBuyPrice: 75000, currentPrice: 72000 }],
    },
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true, orderId: 'TORD_STICKY_SELL_OK', filledQty: 5 };
    },
  });
  assert.equal(sellAllowed.success, true, '킬스위치 발동 중에도 기존 포지션 SELL은 정상 허용되어야 함');
  assert.equal(brokerCalls, 1);

  // 3) 다음 영업일 08:50 KST 자동 리셋 옵션 검증
  saveGuardSettings({ guard_auto_reset_next_day: true }, db);
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('daily_kill_switch_at', '2026-11-18T05:00:00.000Z')").run();
  const nextMorningRes = checkAndTriggerDailyKillSwitch({
    db,
    realTotalBudget: 1000000,
    dailyRealizedPnl: 0,
    unrealizedPnl: 0,
    nowIso: '2026-11-19T00:00:00.000Z', // 2026-11-19 09:00 KST (목요일)
  });
  assert.equal(nextMorningRes.active, false, 'guard_auto_reset_next_day=true 시 다음 영업일 08:50 KST 이후 자동 해제');

  // 4) 연속 3회 주문 실패 자동 킬스위치 발동 검증
  resetConsecutiveOrderErrors();
  const e1 = recordOrderError('broker err 1', { db, stockCode: '005930', botId: dummyBot.bot_id, side: 'BUY' });
  const e2 = recordOrderError('broker err 2', { db, stockCode: '005930', botId: dummyBot.bot_id, side: 'BUY' });
  const e3 = recordOrderError('broker err 3', { db, stockCode: '005930', botId: dummyBot.bot_id, side: 'BUY' });
  assert.equal(e1.killSwitchTriggered, false);
  assert.equal(e2.killSwitchTriggered, false);
  assert.equal(e3.killSwitchTriggered, true);
  assert.equal(isKillSwitchActive(db).active, true);
  deactivateKillSwitch('TEST_CLEANUP', { db });
  return '-3.5% 자동 발동 → 신규 BUY 차단 / 기존 SELL 정상 집행 + 3회 연속 실패 자동 발동 + 익영업일 08:50 자동 해제';
});

// ============================================================================
// 시나리오 8: 토스 외부 수동 청산 감지 (EXTERNAL_MANUAL_CLOSE) & 대사 보정
// ============================================================================
await runScenario('S8', '외부 수동 청산 감지 시 브로커 매도 생략 및 로컬 원장 동기화 (EXTERNAL_MANUAL_CLOSE)', async () => {
  const opened = openTradeAndPosition(db, {
    botId: dummyBot.bot_id,
    tradeMode: 'REAL',
    stockCode: '035420',
    stockName: 'NAVER',
    orderNo: 'TORD_NAVER_1',
    price: 200000,
    qty: 3,
    amount: 600000,
    buyFee: 90,
    buyDate: '2026-11-18T01:00:00.000Z',
  });
  const pos = db.prepare('SELECT * FROM bot_positions WHERE id = ?').get(opened.positionId);

  let brokerCalls = 0;
  const sellRes = await executeProtectedRealOrder({
    db,
    bot: dummyBot,
    pos,
    symbol: '035420',
    side: 'SELL',
    market: 'KR',
    qty: 3,
    price: 195000,
    orderBudgetKrw: 585000,
    brokerBalance: { isMock: false, availableCash: 1000000, holdings: [] }, // 토스 실계좌 0주!
    executeFn: async () => {
      brokerCalls += 1;
      return { success: true, orderId: 'SHOULD_NEVER_CALL_BROKER' };
    },
  });

  assert.equal(brokerCalls, 0, '실계좌 0주일 때 브로커 매도 주문 호출 절대 생략');
  assert.equal(sellRes.skippedBrokerCall, true);
  assert.equal(sellRes.externallyClosed, true);
  assert.equal(sellRes.ruleCode, 'EXTERNAL_MANUAL_CLOSE');

  const posAfter = db.prepare('SELECT * FROM bot_positions WHERE id = ?').get(opened.positionId);
  const tradeAfter = db.prepare('SELECT * FROM trades WHERE id = ?').get(opened.tradeId);
  assert.equal(posAfter.status, 'CLOSED', '로컬 bot_positions 안전 CLOSED 마감');
  assert.equal(tradeAfter.status, 'CLOSED', '로컬 trades 안전 CLOSED 마감');
  assert.equal(tradeAfter.sell_reason, 'EXTERNAL_MANUAL_CLOSE');

  // 추가: 매수 전 예수금 부족(BROKER_INSUFFICIENT_CASH) & 중복 보유(BROKER_ALREADY_HELD) 차단
  const lowCashRes = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 5,
    price: 75000,
    orderBudgetKrw: 375000,
    brokerBalance: { isMock: false, availableCash: 50000, availableUsd: 0, holdings: [] },
  });
  assert.equal(lowCashRes.allowed, false);
  assert.equal(lowCashRes.ruleCode, 'BROKER_INSUFFICIENT_CASH');

  const dupHoldRes = validatePreTradeOrder({
    db,
    bot: dummyBot,
    stockCode: '005930',
    side: 'BUY',
    market: 'KR',
    qty: 1,
    price: 75000,
    orderBudgetKrw: 75000,
    brokerBalance: { isMock: false, availableCash: 1000000, holdings: [{ stockCode: '005930', qty: 2 }] },
  });
  assert.equal(dupHoldRes.allowed, false);
  assert.equal(dupHoldRes.ruleCode, 'BROKER_ALREADY_HELD');

  // 추가: reconcileLocalWithBroker 수량 불일치 자동 보정 및 미추적 종목 탐지
  const opened2 = openTradeAndPosition(db, {
    botId: dummyBot.bot_id,
    tradeMode: 'REAL',
    stockCode: '005930',
    stockName: '삼성전자',
    orderNo: 'TORD_SAM_1',
    price: 75000,
    qty: 4,
    amount: 300000,
    buyFee: 45,
    buyDate: '2026-11-18T01:00:00.000Z',
  });
  const rec = await reconcileLocalWithBroker({
    db,
    tossBal: {
      isMock: false,
      availableCash: 500000,
      holdings: [
        { stockCode: '005930', qty: 2, avgBuyPrice: 75000 },
        { stockCode: 'TSLA', qty: 1, avgBuyPrice: 350000 },
      ],
    },
    isManual: true,
  });
  assert.equal(rec.success, true);
  assert.ok(rec.mismatches.some((m) => m.type === 'QTY_MISMATCH' && m.stockCode === '005930'));
  assert.ok(rec.mismatches.some((m) => m.type === 'UNTRACKED_BROKER_HOLDING' && m.stockCode === 'TSLA'));
  const syncedPos = db.prepare('SELECT qty FROM bot_positions WHERE id = ?').get(opened2.positionId);
  assert.equal(Number(syncedPos.qty), 2, '토스 실계좌 수량(2주)으로 자동 보정');
  return '브로커 매도 0회 + EXTERNAL_MANUAL_CLOSE 마감 + 예수금/중복보유 사전 차단 + 수량 대사 보정';
});

// ============================================================================
// 시나리오 9 (통합): REST API 컨트롤러 5종 엔드포인트 동작 검증
// ============================================================================
await runScenario('S9', 'REST API (/api/risk-guard/*) 5종 엔드포인트 통합 검증', async () => {
  // 1) GET /api/risk-guard/status
  const resGet = createMockRes();
  await SettingsController.getRiskGuardStatus(createMockReq(null, 'GET'), resGet);
  assert.equal(resGet.statusCode, 200);
  assert.equal(resGet.bodyJson.success, true);
  assert.equal(resGet.bodyJson.killSwitch.active, false);

  // 2) POST /api/risk-guard/settings
  const resSet = createMockRes();
  await SettingsController.postRiskGuardSettings(
    createMockReq({
      guard_max_single_order_krw: 800000,
      guard_max_daily_real_orders: 15,
      guard_daily_loss_limit_pct: -2.5,
      guard_max_consecutive_errors: 4,
      guard_stoploss_cooldown_min: 90,
    }, 'POST'),
    resSet
  );
  assert.equal(resSet.statusCode, 200);
  assert.equal(resSet.bodyJson.settings.guard_max_single_order_krw, 800000);
  assert.equal(resSet.bodyJson.settings.guard_daily_loss_limit_pct, -2.5);

  // 3) POST /api/risk-guard/kill-switch (ACTIVATE -> DEACTIVATE)
  const resKsOn = createMockRes();
  await SettingsController.postRiskGuardKillSwitch(
    createMockReq({ action: 'ACTIVATE', reason: 'API 테스트 긴급 정지' }, 'POST'),
    resKsOn
  );
  assert.equal(resKsOn.statusCode, 200);
  assert.equal(resKsOn.bodyJson.killSwitch.active, true);

  const resKsOff = createMockRes();
  await SettingsController.postRiskGuardKillSwitch(
    createMockReq({ action: 'DEACTIVATE' }, 'POST'),
    resKsOff
  );
  assert.equal(resKsOff.statusCode, 200);
  assert.equal(resKsOff.bodyJson.killSwitch.active, false);

  // 4) DELETE /api/risk-guard/cooldowns/:symbol
  registerSymbolCooldown('AAPL', '손절 테스트', dummyBot.bot_id, 60, { isStopLoss: true, db });
  const resDelCd = createMockRes();
  await SettingsController.deleteRiskGuardCooldown(createMockReq(null, 'DELETE'), resDelCd, 'AAPL');
  assert.equal(resDelCd.statusCode, 200);
  assert.equal(resDelCd.bodyJson.removed, true);

  // 5) POST /api/risk-guard/reconcile (mock tossClient.getAccountBalance)
  const origGetBal = tossClient.getAccountBalance;
  tossClient.getAccountBalance = async () => healthyKrBalance;
  try {
    const resRec = createMockRes();
    await SettingsController.postRiskGuardReconcile(createMockReq({}, 'POST'), resRec);
    assert.equal(resRec.statusCode, 200);
    assert.equal(resRec.bodyJson.reconcile.success, true);
  } finally {
    tossClient.getAccountBalance = origGetBal;
  }

  return 'status / settings / kill-switch(ON·OFF) / cooldowns DELETE / reconcile POST 모두 200 OK';
});

// 최종 집계 출력
const passCount = results.filter((r) => r.status === 'PASS').length;
const failCount = results.filter((r) => r.status === 'FAIL').length;
console.log('\n======================================================================');
console.log(`🛡️ Pre-Trade Risk Guard Self-Test 결과: ${passCount}/${results.length} PASS (FAIL: ${failCount})`);
console.log('======================================================================');

if (failCount > 0) {
  process.exit(1);
}
