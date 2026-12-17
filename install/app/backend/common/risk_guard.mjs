import { confirmedQuantity } from "./order_fill.mjs";
/**
 * [Antigravity-Comment]
 * backend/common/risk_guard.mjs
 *
 * - 전체 역할: 실전 투자(REAL) 계좌의 2대 핵심 안전장치인
 *   (1) KST 일일 손실 한도 기반 킬 스위치(Daily Kill Switch) 평가·발동·리셋과
 *   (2) 브로커 주문 중복 실행 방지용 멱등성 인텐트(`order_intents`) 관리 및 타임아웃 주문 잔고 대사(Reconciliation)를 담당합니다.
 * - 아키텍처 내 위치: `backend/common`의 리스크·주문 무결성 보호 계층으로, 매매 사이클 실행 전후에 DB 상태(`system_settings`, `trades`, `bot_positions`, `order_intents`)와
 *   실시간 브로커 잔고(`tossBal`)를 교차 검증합니다.
 * - 주요 의존 모듈/외부 연동:
 *   - `node:crypto`: UUID 기반 고유 `clientOrderId` 생성
 *   - `./notification_service.mjs`: 킬 스위치 발동 시 텔레그램/시스템 알림 발송 (`NotificationService.notifyKillSwitch`)
 */

import crypto from 'node:crypto';
import { NotificationService } from './notification_service.mjs';

/**
 * [Antigravity-Comment]
 * 주어진 시각을 KST(`Asia/Seoul`) 기준 `YYYY-MM-DD` 문자열로 포맷합니다.
 * - 캐나다 로케일(`en-CA`)을 사용해 ISO 날짜 형식(`YYYY-MM-DD`)을 보장합니다.
 */
function formatKstDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * [Antigravity-Comment]
 * KST 특정 일자(`YYYY-MM-DD`)의 00:00:00 ~ 익일 00:00:00 구간을 DB 쿼리 비교용 UTC ISO 문자열 범위로 변환합니다.
 * - 예외 처리: 잘못된 날짜 문자열이 전달되면 현재 시각부터 +24시간 구간으로 폴백합니다.
 */
function getKstDayRangeUtcIso(kstYmd) {
  // YYYY-MM-DD 00:00:00+09:00 ~ +24h -> UTC ISO strings
  const start = new Date(`${kstYmd}T00:00:00+09:00`);
  if (Number.isNaN(start.getTime())) {
    const now = new Date();
    return {
      startIso: now.toISOString(),
      endIso: new Date(now.getTime() + 86400000).toISOString(),
    };
  }
  return {
    startIso: start.toISOString(),
    endIso: new Date(start.getTime() + 86400000).toISOString(),
  };
}

/**
 * [Antigravity-Comment]
 * `system_settings` 키-값 테이블에 설정을 UPSERT하는 내부 헬퍼
 * - 부수효과: `system_settings` 행을 삽입하거나 동일 `key` 충돌 시 `value`와 `updated_at`을 갱신합니다.
 */
function upsertSetting(db, key, value, nowIso) {
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(key, String(value ?? ''), nowIso);
}

/**
 * [Antigravity-Comment]
 * 브로커 API/네트워크 예외가 타임아웃(체결 여부 불확실 상태)인지 판별합니다.
 * - 판별 기준: `err.isTimeout === true`이거나 오류 메시지에 `'타임아웃'`, `'timeout'`, `'etimedout'`, `'sigterm'`이 포함된 경우
 * - 용도: 타임아웃 발생 시 주문을 즉시 실패 처리하지 않고 `TIMEOUT_UNKNOWN`으로 기록해 추후 대사(reconcile) 대상으로 넘깁니다.
 */
export function isTimeoutError(err) {
  if (!err) return false;
  if (err.isTimeout === true || err.isAmbiguousTimeout === true) return true;
  const msg = String(err.message || err).toLowerCase();
  return msg.includes('타임아웃') || msg.includes('timeout') || msg.includes('etimedout') || msg.includes('sigterm');
}

/**
 * [Antigravity-Comment]
 * 금일(KST) 실전 계좌(`trade_mode = 'REAL'`)의 실현손익·미실현손익 및 수익률(%) 산출
 * - 계산 흐름:
 *   1) `trades` 테이블에서 금일 KST 00:00~24:00 사이에 청산(`CLOSED`)된 실전 매매(`VORD_` 가상주문 제외) 실현손익 합산
 *   2) `bot_positions`의 현재 `OPEN` 실전 포지션에 대해 실시간 `tossBal.holdings` 평가손익(없으면 현재가×수량 - 매수금액 - 매수수수료) 합산
 *   3) 기준 원금(`baseCapitalKrw`) = 토스 총평가자산, 설정 실전예산(`real_total_budget`), 보유+현금 합계 중 최대값
 *   4) `dailyPnlPct = (dailyPnlKrw / baseCapitalKrw) * 100`
 * - 반환값: `{ todayKst, todayStartUtcIso, todayRealizedKrw, openUnrealizedKrw, dailyPnlKrw, baseCapitalKrw, dailyPnlPct }`
 */
function safeFinite(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function getPrevCloseFromCandles(db, stockCode, todayKst) {
  try {
    const row = db.prepare(`
      SELECT close FROM ohlcv_candles
      WHERE stock_code = ? AND candle_date < ?
      ORDER BY candle_date DESC
      LIMIT 1
    `).get(stockCode, todayKst);
    const c = safeFinite(row?.close, 0);
    return c > 0 ? c : 0;
  } catch (_) {
    return 0;
  }
}

export function computeTodayRealPnlMetrics(db, { tossBal = null, nowIso = new Date().toISOString() } = {}) {
  const nowDate = new Date(nowIso);
  const todayKst = formatKstDate(Number.isNaN(nowDate.getTime()) ? new Date() : nowDate);
  const { startIso: todayStartUtcIso, endIso: todayEndUtcIso } = getKstDayRangeUtcIso(todayKst);

  // 1) 금일(KST) 실전 실현손익 합계
  const realizedRow = db.prepare(`
    SELECT COALESCE(SUM(profit_krw), 0) AS realized_krw
    FROM trades
    WHERE trade_mode = 'REAL'
      AND status = 'CLOSED'
      AND sell_date >= ?
      AND sell_date < ?
      AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
  `).get(todayStartUtcIso, todayEndUtcIso);
  const todayRealizedKrw = safeFinite(realizedRow?.realized_krw, 0);

  // 2) 현재 보유 중인 실전 포지션 당일 변동분(전일 종가 대비) 합계 (전일 종가 없으면 당일 손익에서 제외)
  const openPositions = db.prepare(`
    SELECT stock_code, qty, avg_buy_price, buy_amount, buy_fee
    FROM bot_positions
    WHERE trade_mode = 'REAL' AND status = 'OPEN'
  `).all();

  const holdingMap = new Map();
  if (Array.isArray(tossBal?.holdings)) {
    for (const h of tossBal.holdings) {
      const code = h?.stockCode || h?.symbol;
      if (code) holdingMap.set(String(code), h);
    }
  }

  let openUnrealizedKrw = 0;
  let totalOpenBuyAmt = 0;
  for (const pos of openPositions) {
    const qty = safeFinite(pos.qty, 0);
    const buyAmt = safeFinite(pos.buy_amount, 0);
    totalOpenBuyAmt += buyAmt;

    const h = holdingMap.get(String(pos.stock_code));
    const curPrice = safeFinite(h?.currentPrice ?? pos.avg_buy_price, 0);
    const prevClose = safeFinite(h?.prevClose ?? h?.previousClose, 0) || getPrevCloseFromCandles(db, pos.stock_code, todayKst);
    if (prevClose > 0 && curPrice > 0 && qty > 0) {
      openUnrealizedKrw += Math.round((curPrice - prevClose) * qty);
    }
  }

  const realBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
  const realBudgetSetting = safeFinite(realBudgetRow?.value, 0);
  const tossCashTotal = safeFinite(tossBal?.availableCash, 0) + safeFinite(
    tossBal?.availableUsdKrw ?? (safeFinite(tossBal?.availableUsd, 0) * safeFinite(tossBal?.usdRate, 1345)),
    0
  );

  // 기준 원금: real_total_budget 고정 (미설정 시에만 보유+현금 폴백, Math.max 부풀리기 제거)
  const baseCapitalKrw = realBudgetSetting > 0
    ? realBudgetSetting
    : (totalOpenBuyAmt + tossCashTotal > 0 ? totalOpenBuyAmt + tossCashTotal : totalOpenBuyAmt);
  const dailyPnlKrw = Math.round(todayRealizedKrw + openUnrealizedKrw);
  const dailyPnlPct = baseCapitalKrw > 0 ? parseFloat(((dailyPnlKrw / baseCapitalKrw) * 100).toFixed(2)) : 0;

  return {
    todayKst,
    todayStartUtcIso,
    todayRealizedKrw: Math.round(todayRealizedKrw),
    openUnrealizedKrw: Math.round(openUnrealizedKrw),
    dailyPnlKrw,
    baseCapitalKrw: Math.round(baseCapitalKrw),
    dailyPnlPct,
  };
}

export function getKillSwitchStatus(db, { tossBal = null, nowIso = new Date().toISOString() } = {}) {
  const guardLimitRow = db.prepare("SELECT value FROM system_settings WHERE key = 'guard_daily_loss_limit_pct'").get();
  const legacyLimitRow = db.prepare("SELECT value FROM system_settings WHERE key = 'daily_loss_limit_pct'").get();
  const trigDateRow = db.prepare("SELECT value FROM system_settings WHERE key = 'kill_switch_triggered_date'").get();
  const reasonRow = db.prepare("SELECT value FROM system_settings WHERE key = 'kill_switch_reason'").get();
  const activeFlagRow = db.prepare("SELECT value FROM system_settings WHERE key = 'daily_kill_switch_active'").get();
  const activeReasonRow = db.prepare("SELECT value FROM system_settings WHERE key = 'daily_kill_switch_reason'").get();

  const rawLimit = safeFinite(guardLimitRow?.value ?? legacyLimitRow?.value, -3.0);
  // 손실 한도 단일 원천(guard_daily_loss_limit_pct, 기본 -3.0%) 정규화
  const limitPct = rawLimit !== 0 ? -Math.abs(rawLimit) : -3.0;
  const metrics = computeTodayRealPnlMetrics(db, { tossBal, nowIso });
  const triggeredDate = String(trigDateRow?.value || '').trim();
  const triggered = triggeredDate === metrics.todayKst || String(activeFlagRow?.value || '').toLowerCase() === 'true';

  return {
    triggered,
    limitPct,
    triggeredDate,
    reason: triggered ? String(activeReasonRow?.value || reasonRow?.value || `일일 손실 한도(${limitPct}%) 도달`) : '',
    ...metrics,
  };
}

/**
 * [Antigravity-Comment]
 * 일일 손실 한도 초과 여부를 평가하고, 최초 도달 시 킬 스위치를 영구(당일 해제 전까지) 발동합니다.
 * - 부수효과:
 *   1) `system_settings`에 `kill_switch_triggered_date`, `daily_kill_switch_active='true'` 등 5개 상태 키 기록
 *   2) `notifyFn` 콜백 또는 `NotificationService.notifyKillSwitch`로 긴급 알림 전송 (알림 실패는 무시)
 * - 반환값: `{ ...status, alreadyTriggered, newlyTriggered }`
 */
export function evaluateDailyKillSwitch(db, { tossBal = null, nowIso = new Date().toISOString(), notifyFn = null } = {}) {
  const status = getKillSwitchStatus(db, { tossBal, nowIso });
  if (status.triggered) {
    return {
      ...status,
      alreadyTriggered: true,
      newlyTriggered: false,
    };
  }

  if (status.baseCapitalKrw > 0 && status.dailyPnlPct <= status.limitPct) {
    const reason = `금일 실전 손익 ${status.dailyPnlKrw.toLocaleString()}원 (${status.dailyPnlPct.toFixed(2)}% ≤ 한도 ${status.limitPct.toFixed(2)}%) — 신규 매수 전면 차단`;
    upsertSetting(db, 'kill_switch_triggered_date', status.todayKst, nowIso);
    upsertSetting(db, 'kill_switch_reason', reason, nowIso);
    upsertSetting(db, 'daily_kill_switch_active', 'true', nowIso);
    upsertSetting(db, 'daily_kill_switch_reason', reason, nowIso);
    upsertSetting(db, 'daily_kill_switch_at', nowIso, nowIso);

    try {
      if (typeof notifyFn === 'function') {
        notifyFn({ ...status, reason });
      } else {
        NotificationService.notifyKillSwitch({
          dailyPnlKrw: status.dailyPnlKrw,
          dailyPnlPct: status.dailyPnlPct,
          limitPct: status.limitPct,
          baseCapitalKrw: status.baseCapitalKrw,
          reason,
        });
      }
    } catch (_) {}

    return {
      ...status,
      triggered: true,
      triggeredDate: status.todayKst,
      reason,
      alreadyTriggered: false,
      newlyTriggered: true,
    };
  }

  return {
    ...status,
    alreadyTriggered: false,
    newlyTriggered: false,
  };
}

/**
 * [Antigravity-Comment]
 * 발동된 일일 킬 스위치를 수동 해제하고 필요 시 일일 손실 한도(%)를 재설정합니다.
 * - 부수효과: `system_settings` 내 킬 스위치 플래그/사유를 초기화하며, `dailyLossLimitPct`가 주어지면 `-50% ~ -0.5%` 범위로 클램핑해 저장합니다.
 */
export function resetKillSwitch(db, { dailyLossLimitPct = null, nowIso = new Date().toISOString() } = {}) {
  upsertSetting(db, 'kill_switch_triggered_date', '', nowIso);
  upsertSetting(db, 'kill_switch_reason', '', nowIso);
  upsertSetting(db, 'daily_kill_switch_active', 'false', nowIso);
  upsertSetting(db, 'daily_kill_switch_reason', '', nowIso);
  upsertSetting(db, 'daily_kill_switch_at', '', nowIso);
  if (dailyLossLimitPct !== null && dailyLossLimitPct !== undefined && Number.isFinite(Number(dailyLossLimitPct)) && Number(dailyLossLimitPct) !== 0) {
    const clamped = Math.max(-50, Math.min(-0.5, -Math.abs(Number(dailyLossLimitPct))));
    upsertSetting(db, 'daily_loss_limit_pct', String(clamped), nowIso);
    upsertSetting(db, 'guard_daily_loss_limit_pct', String(clamped), nowIso);
  }
  return getKillSwitchStatus(db, { nowIso });
}

// =========================================================================
// 실전 주문 멱등성 키(order_intents) 및 타임아웃 대사(Reconciliation)
// =========================================================================

/**
 * [Antigravity-Comment]
 * 브로커 주문 추적 및 중복 방지용 클라이언트 멱등성 ID(`AST_<bot>_<sym>_<side>_<uuid12>`) 생성
 */
export function generateClientOrderId(botId = '', symbol = '', side = 'BUY') {
  const shortBot = String(botId || 'bot').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6);
  const shortSym = String(symbol || 'SYM').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6);
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return `AST_${shortBot}_${shortSym}_${String(side || 'B')[0]}_${rand}`;
}

/**
 * [Antigravity-Comment]
 * 최근 `windowSec`(기본 60초) 내에 동일 봇·종목·방향의 미완료 주문 인텐트(`PENDING` 또는 `TIMEOUT_UNKNOWN`)가 존재하는지 조회합니다.
 * - 용도: 네트워크 지연 또는 루프 중첩으로 인한 동일 종목 중복 발주(Double Order) 원천 차단
 * - 반환값: 진행 중인 최신 `order_intents` 행 또는 `null`
 */
export function hasActiveOrderIntent(db, { botId, symbol, side, windowSec = 60, nowMs = Date.now() }) {
  if (!db) return null;
  const cutoffIso = new Date(nowMs - Math.max(1, windowSec) * 1000).toISOString();
  try {
    const row = db.prepare(`
      SELECT *
      FROM order_intents
      WHERE bot_id = ?
        AND symbol = ?
        AND side = ?
        AND status IN ('PENDING', 'TIMEOUT_UNKNOWN')
        AND (status = 'TIMEOUT_UNKNOWN' OR created_at >= ?)
      ORDER BY id DESC
      LIMIT 1
    `).get(String(botId), String(symbol), String(side).toUpperCase(), cutoffIso);
    return row || null;
  } catch (_) {
    return null;
  }
}

/**
 * [Antigravity-Comment]
 * 신규 실전 주문 발주 직전에 `order_intents` 테이블에 `'PENDING'` 상태의 멱등성 레코드를 선점 기록합니다.
 * - 호환성: 구형 DB 스키마(`reason` 컬럼 누락)에서 INSERT 오류가 발생하면 `reason` 컬럼을 제외한 폴백 쿼리로 자동 재시도합니다.
 * - 반환값: `{ id, clientOrderId, status: 'PENDING' }`
 */
export function createOrderIntent(db, {
  clientOrderId = null,
  botId,
  symbol,
  side,
  market = 'KR',
  requestedQty = 0,
  requestedAmountKrw = 0,
  reason = null,
  nowIso = new Date().toISOString(),
}) {
  const cid = clientOrderId || generateClientOrderId(botId, symbol, side);
  const safeReason = reason ? String(reason).slice(0, 500) : null;
  let res;
  try {
    res = db.prepare(`
      INSERT INTO order_intents (
        client_order_id, bot_id, symbol, side, market,
        requested_qty, requested_amount_krw, status, reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
    `).run(
      cid,
      String(botId),
      String(symbol),
      String(side).toUpperCase(),
      String(market).toUpperCase(),
      Number(requestedQty || 0),
      Math.round(Number(requestedAmountKrw || 0)),
      safeReason,
      nowIso,
      nowIso
    );
  } catch (err) {
    // 구형 테이블 마이그레이션 미적용 환경에서 reason 컬럼 없음 오류만 폴백 허용하고 그 외 DB 오류는 상위로 전파
    if (!String(err?.message || '').toLowerCase().includes('reason')) {
      throw err;
    }
    res = db.prepare(`
      INSERT INTO order_intents (
        client_order_id, bot_id, symbol, side, market,
        requested_qty, requested_amount_krw, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
    `).run(
      cid,
      String(botId),
      String(symbol),
      String(side).toUpperCase(),
      String(market).toUpperCase(),
      Number(requestedQty || 0),
      Math.round(Number(requestedAmountKrw || 0)),
      nowIso,
      nowIso
    );
  }
  return {
    id: Number(res.lastInsertRowid || 0),
    clientOrderId: cid,
    status: 'PENDING',
  };
}

/**
 * [Antigravity-Comment]
 * 기존 `order_intents` 레코드의 상태(`CONFIRMED`, `FAILED`, `TIMEOUT_UNKNOWN` 등), 브로커 주문번호 및 오류 메시지를 갱신합니다.
 * - `COALESCE`를 사용해 새 값이 `null`이면 기존 값을 보존한다. 체결 확정 시 미확정 오류는 지운다.
 */
export function updateOrderIntentStatus(db, clientOrderId, {
  status,
  brokerOrderId = null,
  filledQty = null,
  avgFillPrice = null,
  errorMsg = null,
  nowIso = new Date().toISOString(),
  rethrow = false,
  reconciling = false,
}) {
  if (!db || !clientOrderId) return;
  try {
    return db.prepare(`
      UPDATE order_intents
      SET status = ?,
          broker_order_id = COALESCE(?, broker_order_id),
          filled_qty = COALESCE(?, filled_qty),
          avg_fill_price = COALESCE(?, avg_fill_price),
          error_msg = CASE WHEN ? = 'CONFIRMED' THEN NULL ELSE COALESCE(?, error_msg) END,
          updated_at = ?
      WHERE client_order_id = ? ${reconciling ? "AND status IN ('PENDING','TIMEOUT_UNKNOWN')" : ''}
    `).run(
      String(status),
      brokerOrderId ? String(brokerOrderId) : null,
      filledQty, avgFillPrice, String(status),
      errorMsg ? String(errorMsg).slice(0, 500) : null,
      nowIso,
      String(clientOrderId)
    );
  } catch (err) {
    if (rethrow) throw err;
  }
}

/**
 * [Antigravity-Comment]
 * 타임아웃으로 체결 여부가 미확정(`TIMEOUT_UNKNOWN`) 상태인 실전 주문을 브로커 상태 및 실잔고와 대사(Reconciliation)합니다.
 * - 3단계 대사 흐름:
 *   1) 브로커 주문 상태 직접 조회(`orderStatusFn`): 종료 상태와 누적 체결 수량을 함께 확인하고 미체결 취소만 실패 처리
 *   2) 토스 실시간 보유 잔고(`tossBal.holdings`) 기반 폴백: `holdingsVerified !== false`인 검증된 실잔고일 때만
 *      매수(BUY)는 신규 편입 또는 보유 수량 증가 시 `CONFIRMED`, 매도(SELL)는 전량 청산 또는 수량 감소 시 `CONFIRMED` 처리
 *   3) 만료 타임아웃(`maxUnknownAgeMs`, 기본 5분): 끝내 확인되지 않으면 `FAILED`로 만료 처리하여 주문 락(Lock) 교착 상태를 해소
 * - 반환값: `{ checked, confirmed, failed }`
 */
export async function reconcileTimeoutOrderIntents(db, {
  tossBal = null,
  orderStatusFn = null,
  nowIso = new Date().toISOString(),
  maxUnknownAgeMs = 5 * 60 * 1000,
  pendingGraceMs = 90 * 1000,
} = {}) {
  if (!db) return { checked: 0, confirmed: 0, failed: 0, stillUnknown: 0, pendingSwept: 0 };
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT * FROM order_intents
      WHERE status IN ('TIMEOUT_UNKNOWN', 'PENDING')
      ORDER BY id ASC
    `).all();
  } catch (_) {
    return { checked: 0, confirmed: 0, failed: 0, stillUnknown: 0, pendingSwept: 0 };
  }
  if (!rows || rows.length === 0) return { checked: 0, confirmed: 0, failed: 0, stillUnknown: 0, pendingSwept: 0 };

  const nowMs = Date.parse(nowIso) || Date.now();
  const holdingsSet = new Set(
    Array.isArray(tossBal?.holdings)
      ? tossBal.holdings.filter((h) => safeFinite(h?.qty ?? h?.quantity, 0) > 0).map((h) => String(h.stockCode || h.symbol))
      : []
  );

  let confirmed = 0;
  let failed = 0;
  let stillUnknown = 0;
  let pendingSwept = 0;

  for (const intent of rows) {
    // 기동 대사와 정기 대사가 겹쳐도 먼저 확정한 주문을 덮어쓰지 않는다.
    const updatePending = patch => updateOrderIntentStatus(db, intent.client_order_id, { ...patch, reconciling: true });
    const createdMs = Date.parse(intent.created_at || '');
    if (intent.status === 'PENDING') {
      if (Number.isFinite(createdMs) && (nowMs - createdMs) < pendingGraceMs) {
        continue;
      }
      updatePending({
        status: 'TIMEOUT_UNKNOWN',
        errorMsg: '고아 PENDING 인텐트 감지 — 브로커 대사 전환',
        nowIso,
      });
      pendingSwept += 1;
    }

    let brokerVerified = false;
    let st = null;
    if (typeof orderStatusFn === 'function') {
      try { st = await orderStatusFn(intent); } catch { /* 잔고 대사로 재확인 */ }
    }
    if (st?.found) {
      const status = String(st.status || '').toUpperCase();
      const qty = Math.max(confirmedQuantity(st), confirmedQuantity(intent));
      const cancelled = ['CANCELED', 'CANCELLED', 'REJECTED', 'FAILED', 'EXPIRED'].includes(status);
      const complete = ['FILLED', 'CONFIRMED', 'EXECUTED', 'DONE', 'COMPLETED', 'PARTIAL_CANCELLED'].includes(status);
      const details = {
        brokerOrderId: st.orderId || intent.broker_order_id,
        filledQty: qty || null,
        // 브로커 통화 기준 평균 체결가 (KRW 또는 USD)
        avgFillPrice: Number(st.avgPrice) > 0 ? Number(st.avgPrice) : null,
        nowIso, rethrow: true,
      };
      if ((cancelled || complete) && qty > 0) {
        const changed = updatePending({ ...details, status: 'CONFIRMED' });
        if (changed?.changes === 0) continue;
        confirmed += 1;
        if (intent.side === 'BUY' && changed?.changes === 1) {
          try {
            const bot = db.prepare('SELECT name, nickname FROM bots WHERE bot_id=?').get(intent.bot_id);
            const price = details.avgFillPrice || Number(intent.avg_fill_price) || null;
            const amount = Number(st.raw?.execution?.filledAmount);
            NotificationService.notifyRealTrade({
              side: 'BUY', stockCode: intent.symbol, botName: bot?.name || intent.bot_id, botNickname: bot?.nickname,
              orderId: details.brokerOrderId || intent.client_order_id, qty, price,
              currency: intent.market === 'US' ? 'USD' : 'KRW',
              amount: amount > 0 ? amount : price ? price * qty : null,
              reason: '[지연 체결 확인] ' + (intent.reason || '브로커 주문 조회로 확인'),
            });
          } catch { console.warn('[대사] 매수 체결 알림 처리 실패', intent.symbol); }
        }
      } else if (cancelled) {
        updatePending({
          ...details, status: 'FAILED', errorMsg: `Broker status: ${status}`,
        });
        failed += 1;
      } else {
        // OPEN, 부분체결 진행 중, 체결 수량 누락은 시간 경과만으로 실패 확정하지 않는다.
        updatePending({ ...details, status: 'TIMEOUT_UNKNOWN' });
        stillUnknown += 1;
      }
      continue;
    }

    // 2) 토스 실시간 보유 잔고 기반 대사 폴백 (holdingsVerified=false 부분 장애 시 오판 차단)
    if (tossBal && !tossBal.isMock && tossBal.holdingsVerified !== false && Array.isArray(tossBal.holdings)) {
      brokerVerified = true;
      const sym = String(intent.symbol);
      const side = String(intent.side).toUpperCase();
      if (side === 'BUY' && holdingsSet.has(sym)) {
        let localOpenRow = null;
        try {
          localOpenRow = db.prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(qty), 0) AS total_qty FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' AND stock_code = ?"
          ).get(sym);
        } catch (_) {}
        const holdingItem = tossBal.holdings.find((h) => String(h.stockCode) === sym);
        const localCnt = safeFinite(localOpenRow?.cnt, 0);
        const localQty = safeFinite(localOpenRow?.total_qty, 0);
        const brokerQty = safeFinite(holdingItem?.qty, 0);
        if (localCnt === 0 || (holdingItem && brokerQty > localQty + 1e-6)) {
          updatePending({ status: 'CONFIRMED', nowIso });
          confirmed += 1;
          continue;
        }
      }
      if (side === 'SELL') {
        let localOpenRow = null;
        try {
          localOpenRow = db.prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(qty), 0) AS total_qty FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' AND stock_code = ?"
          ).get(sym);
        } catch (_) {}
        const holdingItem = tossBal.holdings.find((h) => String(h.stockCode) === sym);
        const localQty = safeFinite(localOpenRow?.total_qty, 0);
        const brokerQty = safeFinite(holdingItem?.qty, 0);
        if (!holdingsSet.has(sym) || (localQty > 0 && brokerQty < localQty - 1e-6)) {
          updatePending({ status: 'CONFIRMED', nowIso });
          confirmed += 1;
          continue;
        }
      }
    }

    // 3) 5분 경과 후에도 브로커 조회/잔고 검증이 실제로 성공한 경우에만 미체결(FAILED) 확정.
    //    브로커 확인 불가 시 FAILED로 단정하지 않고 TIMEOUT_UNKNOWN 유지 + 재시도 대상 보존.
    if (brokerVerified && !intent.broker_order_id && !confirmedQuantity(intent) && Number.isFinite(createdMs) && (nowMs - createdMs) >= maxUnknownAgeMs) {
      updatePending({
        status: 'FAILED',
        errorMsg: '타임아웃 대사 만료 (브로커 미체결 확인)',
        nowIso,
      });
      failed += 1;
    } else {
      stillUnknown += 1;
    }
  }

  return { checked: rows.length, confirmed, failed, stillUnknown, pendingSwept };
}
