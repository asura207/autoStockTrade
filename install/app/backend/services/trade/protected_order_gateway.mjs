import { confirmedQuantity, needsReconciliation } from "../../common/order_fill.mjs";
/**
 * 중앙 보호 실전 주문 게이트웨이 (Pre-Trade Guard + 체결 확정 게이트 + In-Flight 락)
 */
import { PROJECT_ROOT } from "../../config/env.mjs";
import { PythonExecutorBridge } from "../../common/python_executor_bridge.mjs";
import { getEffectiveGatePasscode, verifyGatePasscode } from "../../common/auth_session.mjs";
import {
  validatePreTradeOrder,
  acquireOrderLock,
  releaseOrderLock,
  markSymbolReconcileRequired,
  registerSymbolCooldown,
  recordOrderError,
  resetConsecutiveOrderErrors,
  logRiskGuardEvent,
} from "../../common/pre_trade_guard.mjs";
import { isTimeoutError } from "../../common/risk_guard.mjs";
import { closeTradeAndPosition, calculateOrderSellCosts } from "../../common/trade_ledger.mjs";
import { runTransaction } from "../../db/index.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";

export const pythonBridge = new PythonExecutorBridge(PROJECT_ROOT);

/**
 * [Antigravity-Comment]
 * 브로커 주문 거부 메시지가 시스템 장애가 아닌 정상적인 업무/장시간 규칙 거부인지 판별합니다.
 * - 매도 가능 수량 부족(`insufficient-sellable-quantity`, `매도 가능 수량이 부족`)이나
 *   정규장 외 시간(`outside-regular-hours`) 오류는 연속 주문 오류 서킷 브레이커 카운터에 누적하지 않기 위해 사용합니다.
 *
 * @param {string} errMsg - 브로커 또는 실행기가 반환한 오류 메시지
 * @returns {boolean} 비시스템적(업무적) 거부 오류이면 true, 시스템/네트워크/미확인 오류이면 false
 */
function isNonSystemicBusinessOrderError(errMsg) {
  const msg = String(errMsg || '').toLowerCase();
  return (
    msg.includes('insufficient-sellable-quantity') ||
    msg.includes('매도 가능 수량이 부족') ||
    msg.includes('outside-regular-hours')
  );
}

/**
 * [Antigravity-Comment]
 * 중앙 보호 실전 주문 게이트웨이 (executeProtectedRealOrder)
 * - 자동 스케줄러 / AI 즉시 매매 / 웹 수동 실전 매매 등 모든 토스 실전 주문 경로를 단일 방화벽으로 강제 통과시킵니다.
 * - 실행 단계: (1) 사전 리스크 가드 5대 규칙 검증 -> (2) 외부 수동 청산 감지 시 로컬 원장 동기화 후 조기 종료 ->
 *   (3) In-Flight 종목/방향별 동시 주문 락 획득 -> (4) Python 브리지(또는 주입된 `executeFn`) 주문 실행 ->
 *   (5) 성공 시 연속 오류 초기화 / 타임아웃 모호 오류 시 잔고 재조정(Reconcile) 예약 / 락 해제.
 *
 * @param {Object} [params={}] - 주문 실행 옵션 객체
 * @param {Object} [params.db=getDb()] - SQLite/PostgreSQL 호환 DB 핸들
 * @param {Object|null} [params.bot=null] - 주문을 요청한 봇 레코드
 * @param {Object|null} [params.stock=null] - 종목 시세 및 메타데이터 객체
 * @param {string|null} [params.symbol=null] - 종목 코드 (미지정 시 `stock` 또는 `pos`에서 추출)
 * @param {string} [params.side='BUY'] - 매매 방향 (`BUY` 또는 `SELL`)
 * @param {string} [params.orderType='MARKET'] - 주문 유형 (기본 시장가 `MARKET`)
 * @param {string} [params.market='KR'] - 시장 구분 (`KR` 또는 `US`)
 * @param {number|null} [params.qty=null] - 주문 수량 (주)
 * @param {number|null} [params.quantity=null] - `qty`의 대체 수량 파라미터
 * @param {number|null} [params.orderAmount=null] - 금액 지정 주문 시 주문 금액 (미국 소수점 매수의 경우 USD)
 * @param {number|null} [params.price=null] - 기준 단가 (KRW)
 * @param {number|null} [params.orderBudgetKrw=null] - 원화 환산 주문 예산 (KRW)
 * @param {number|null} [params.exchangeRate=null] - 원/달러 환율 (미지정 시 기본 폴백 1345원/USD)
 * @param {Object|null} [params.brokerBalance=null] - 토스 계좌 잔고 스냅샷
 * @param {string} [params.reason=''] - 주문 사유 문자열
 * @param {Object|null} [params.pos=null] - 매도 시 대상 미청산 포지션 레코드 (`bot_positions`)
 * @param {boolean} [params.isManual=false] - 사용자 웹 수동 주문 여부
 * @param {string|null} [params.clientOrderId=null] - 멱등성 추적용 클라이언트 주문 ID (`order_intents`)
 * @param {string} [params.nowIso] - 기준 시각 ISO 문자열 (테스트 시점 주입 가능)
 * @param {Function|null} [params.executeFn=null] - 테스트용 또는 커스텀 브로커 실행 함수 (미지정 시 `pythonBridge.executeOrder`)
 * @returns {Promise<Object>} 주문 결과 객체 (`success`, `blocked`, `ruleCode`, `clientOrderId`, `externallyClosed` 등 포함)
 * @throws {Error} 브로커 실행 중 예외 발생 시 오류 기록 및 타임아웃 재조정 마킹 후 그대로 재전파
 */
export async function executeProtectedRealOrder({
  db = getDb(),
  bot = null,
  stock = null,
  symbol = null,
  side = 'BUY',
  orderType = 'MARKET',
  market = 'KR',
  qty = null,
  quantity = null,
  orderAmount = null,
  price = null,
  limitPrice = null,
  sessionCode = '',
  timeoutSec = null,
  orderBudgetKrw = null,
  exchangeRate = null,
  brokerBalance = null,
  reason = '',
  pos = null,
  isManual = false,
  clientOrderId = null,
  nowIso = new Date().toISOString(),
  executeFn = null,
} = {}) {
  // [Antigravity-Comment] 입력 파라미터 정규화: 종목코드, 수량(qty/quantity 통합), 기준가, 원화 예산(미지정 시 USD*환율 또는 단가*수량) 산출
  const normSide = String(side || 'BUY').toUpperCase();
  const sym = String(symbol || stock?.code || stock?.symbol || pos?.stock_code || '').trim();
  const resolvedQty = qty !== null && qty !== undefined ? Number(qty) : (quantity !== null && quantity !== undefined ? Number(quantity) : null);
  const resolvedPrice = price !== null && price !== undefined
    ? Number(price)
    : Number(stock?.current_price ?? stock?.currentPrice ?? stock?.price ?? pos?.avg_buy_price ?? 0);
  const resolvedBudget = orderBudgetKrw !== null && orderBudgetKrw !== undefined
    ? Number(orderBudgetKrw)
    : (orderAmount !== null && orderAmount !== undefined
        ? Math.round(Number(orderAmount) * Number(exchangeRate || stock?.exchangeRate || 1345))
        : (resolvedQty !== null ? Math.round(resolvedPrice * resolvedQty) : 0));
  const nowMs = Date.parse(nowIso) || Date.now();
  const botId = String(bot?.bot_id || pos?.bot_id || '');

  // 1) Pre-Trade Risk Guard 5대 규칙 검증
  const validation = validatePreTradeOrder({
    bot,
    stock: stock || { code: sym, market, current_price: resolvedPrice, exchangeRate },
    stockCode: sym,
    side: normSide,
    qty: resolvedQty,
    price: resolvedPrice,
    orderBudgetKrw: resolvedBudget,
    exchangeRate: exchangeRate ?? stock?.exchangeRate ?? brokerBalance?.usdRate,
    market,
    brokerBalance,
    isManual,
    db,
    // 수동 주문은 시세를 조회하기 전에 nowIso를 생성하므로 최종 검증은 수신 이후 시각을 사용한다.
    nowMs: stock?.fetchedAt != null ? Date.now() : nowMs,
  });

  if (!validation.allowed) {
    // 1.4 매도 전 토스 실계좌 수량 0 감지 시 브로커 주문 생략 & 로컬 원장 EXTERNAL_MANUAL_CLOSE 동기화
    // [Antigravity-Comment] 사용자가 토스 앱 등에서 이미 직접 매도한 종목을 봇이 중복 매도(또는 불필요한 에러 유발)하지 않도록
    // 로컬 DB 포지션만 외부 수동 청산(`EXTERNAL_MANUAL_CLOSE`, 손익 0 처리) 상태로 닫고 경보 알림만 발송합니다.
    if (normSide === 'SELL' && validation.ruleCode === 'EXTERNAL_MANUAL_CLOSE') {
      if (pos && db) {
        try {
          const closeFn = () => closeTradeAndPosition(db, {
            positionId: pos.id,
            tradeId: pos.trade_id,
            sellOrderNo: `EXT_CLOSE_${Date.now()}`,
            sellPrice: resolvedPrice || Number(pos.avg_buy_price || 0),
            sellQty: Number(pos.qty || resolvedQty || 0),
            sellAmount: Math.round((resolvedPrice || Number(pos.avg_buy_price || 0)) * Number(pos.qty || resolvedQty || 0)),
            sellDate: nowIso,
            feeAndTax: Number(pos.buy_fee || 0),
            profitKrw: 0,
            profitPct: 0,
            sellReason: 'EXTERNAL_MANUAL_CLOSE',
          });
          // [Antigravity-Comment] better-sqlite3 스타일(`db.transaction`)과 공통 래퍼(`runTransaction`) 모두 호환되도록 분기 실행
          if (typeof db.transaction === 'function') {
            db.transaction(closeFn)();
          } else {
            runTransaction(closeFn);
          }
        } catch (extErr) {
          console.warn(`[TradeService] EXTERNAL_MANUAL_CLOSE 원장 동기화 실패 (${sym}):`, extErr?.message || extErr);
        }
      }
      try {
        NotificationService.notifyRiskGuardAlert({
          eventType: 'EXTERNAL_MANUAL_CLOSE',
          title: `외부 수동 청산 감지 — 브로커 매도 생략 (${sym})`,
          stockCode: sym,
          botId,
          ruleCode: 'EXTERNAL_MANUAL_CLOSE',
          reason: validation.reason,
        });
      } catch (_) {}
      return {
        success: false,
        skippedBrokerCall: true,
        externallyClosed: true,
        blocked: true,
        ruleCode: 'EXTERNAL_MANUAL_CLOSE',
        message: validation.reason,
      };
    }

    // [Antigravity-Comment] 기타 사전 리스크 가드 위반(예산 초과, 서킷 브레이커, 쿨다운 등) 시 브로커 호출 없이 차단 결과 반환
    return {
      success: false,
      blocked: true,
      ruleCode: validation.ruleCode,
      message: validation.reason,
    };
  }

  // 2) In-Flight 이중 주문 락 획득 (TTL 60초)
  // [Antigravity-Comment] 동일 종목/방향에 대해 스케줄러·수동매매 등이 동시에 중복 주문을 넣는 경쟁 조건(Race Condition) 방지
  const lock = acquireOrderLock(sym, normSide, { botId, clientOrderId, nowMs });
  if (!lock.acquired) {
    const lockReason = `[${sym} ${normSide}] 동시 주문 진행 중(Lock: ${lock.existing?.clientOrderId}) — 중복 실행 차단`;
    logRiskGuardEvent(db, {
      eventType: 'BLOCKED',
      botId,
      stockCode: sym,
      side: normSide,
      ruleCode: 'IN_FLIGHT_LOCK',
      reason: lockReason,
      nowIso,
    });
    return {
      success: false,
      blocked: true,
      ruleCode: 'IN_FLIGHT_LOCK',
      message: lockReason,
    };
  }

  // [Antigravity-Comment] 브리지 전달용 주문 파라미터 조립: 금액 주문(소수점 등)과 수량 주문(온주)을 배타적으로 설정
  const orderParams = {
    clientOrderId: lock.clientOrderId,
    symbol: sym,
    side: normSide,
    orderType,
    market,
    reason,
  };
  if (orderAmount !== null && orderAmount !== undefined) {
    orderParams.orderAmount = orderAmount;
  } else if (resolvedQty !== null) {
    orderParams.quantity = resolvedQty;
  }
  const resolvedFxRate = Number(exchangeRate || stock?.exchangeRate || 0);
  if (Number.isFinite(resolvedFxRate) && resolvedFxRate > 0) {
    orderParams.exchangeRate = resolvedFxRate;
  }
  // [Antigravity-Comment] 토스/브리지 규약상 시장가(MARKET) 매도 주문 시 단가(price)를 0으로 명시해야 시장가 전량 청산으로 처리됨
  if (normSide === 'SELL' && orderType === 'MARKET') {
    orderParams.price = 0;
  }
  // [Antigravity-Comment] 미국 23시간 정규장 외 지정가(LIMIT) · 세션 코드 · 미체결 타임아웃 파라미터 전달
  if (orderType === 'LIMIT' && limitPrice !== null && limitPrice !== undefined && Number(limitPrice) > 0) {
    orderParams.limitPrice = Number(limitPrice);
    orderParams.price = Number(limitPrice);
  }
  if (sessionCode) {
    orderParams.sessionCode = String(sessionCode);
  }
  if (timeoutSec !== null && timeoutSec !== undefined && Number(timeoutSec) > 0) {
    orderParams.timeoutSec = Math.floor(Number(timeoutSec));
  }

  // 기본 입장코드('coin') 사용 중에는 실전 진입 차단 (테스트 모드 제외)
  if (process.env.AUTOSTOCK_TEST_MODE !== '1' && db) {
    try {
      const storedPass = getEffectiveGatePasscode(db);
      if (verifyGatePasscode('coin', storedPass)) {
        return {
          success: false,
          blocked: true,
          code: 'DEFAULT_PASSCODE_BLOCKED',
          clientOrderId: lock.clientOrderId,
          message: '[보안 차단] 기본 입장코드(coin) 사용 중에는 실전 주문을 실행할 수 없습니다. 설정에서 입장코드를 변경하세요.',
        };
      }
    } catch {
      return { success: false, blocked: true, code: 'GATE_UNAVAILABLE',
        clientOrderId: lock.clientOrderId, message: '입장 코드 설정 확인 실패로 실전 주문을 보류합니다.' };
    }
  }

  try {
    const executor = typeof executeFn === 'function'
      ? executeFn
      : (params) => pythonBridge.executeOrder(params);
    let orderRes = await executor(orderParams);

    if (!orderRes || (orderRes.success === false && needsReconciliation(orderRes))) {
      const message = orderRes?.message || '브로커 응답 미확정';
      markSymbolReconcileRequired(sym, message, { minutes: 10, db, botId, nowMs });
      return { ...orderRes, success: false, isPendingFill: true, clientOrderId: lock.clientOrderId, message };
    }
    if (orderRes.success === false) {
      const errMsg = orderRes?.message || '실전 주문 거부';
      // [Antigravity-Comment] 비시스템적 업무 거부(수량 부족, 장외 시간)가 아닐 때만 연속 주문 오류 카운터에 누적
      if (!isNonSystemicBusinessOrderError(errMsg)) {
        recordOrderError(errMsg, { db, stockCode: sym, botId, side: normSide, nowIso });
      }
      return {
        success: false,
        isPendingFill: Boolean(orderRes?.isPendingFill),
        orderStatus: orderRes?.orderStatus || orderRes?.status || 'FAILED',
        clientOrderId: lock.clientOrderId,
        message: errMsg,
        raw: orderRes,
      };
    }

    const rawStatus = String(orderRes.orderStatus || orderRes.status || '').toUpperCase();
    if (needsReconciliation(orderRes)) {
      let confirmedFilledQty = confirmedQuantity(orderRes);
      let confirmedAvgPrice = Number(orderRes.executionPrice || 0);
      let rawPrice = orderRes.executionPriceRaw;
      let confirmedStatus = rawStatus || 'SUBMITTED';

      if (typeof executeFn !== 'function' && typeof pythonBridge.getOrderStatus === 'function') {
        try {
          const st = await pythonBridge.getOrderStatus({
            orderId: orderRes.orderId || '',
            clientOrderId: lock.clientOrderId,
          });
          if (st?.found) {
            confirmedStatus = String(st.status || confirmedStatus).toUpperCase();
            if (confirmedQuantity(st)) confirmedFilledQty = confirmedQuantity(st);
            if (Number(st.avgPrice) > 0) {
              rawPrice = Number(st.avgPrice);
              confirmedAvgPrice = market === 'US'
                ? Math.round(Number(st.avgPrice) * (resolvedFxRate || 1340))
                : Math.round(Number(st.avgPrice));
            }
          }
        } catch (_) {}
      }

      if (!confirmedFilledQty) {
        markSymbolReconcileRequired(sym, `주문 접수 후 체결 미확정(${confirmedStatus}) — 원장 기록 보류 및 대사 대기`, {
          minutes: 10,
          db,
          botId,
          nowMs,
        });
        return {
          ...orderRes,
          success: false,
          isPendingFill: true,
          orderStatus: confirmedStatus,
          filledQty: 0,
          clientOrderId: lock.clientOrderId,
          message: `주문 접수됨(체결 미확정: ${confirmedStatus}) — 원장 기록 보류 후 대사 예정`,
        };
      }

      orderRes = {
        ...orderRes,
        orderStatus: confirmedStatus,
        isPendingFill: false,
        filledQty: confirmedFilledQty,
        executionPriceRaw: rawPrice,
        executionPrice: confirmedAvgPrice > 0 ? confirmedAvgPrice : orderRes.executionPrice,
      };
    }

    // [Antigravity-Comment] 주문 정상 체결 응답 수신 시 연속 주문 오류 카운터를 0으로 리셋
    resetConsecutiveOrderErrors();
    return {
      ...orderRes,
      success: true,
      filledQty: confirmedQuantity(orderRes),
      isPendingFill: false,
      clientOrderId: lock.clientOrderId,
    };
  } catch (err) {
    // [Antigravity-Comment] 타임아웃 계열 예외는 브로커 측 실제 체결 여부가 불명확하므로 10분간 해당 종목 잔고 재조정(Reconcile) 대상에 등록
    const ambiguous = Boolean(err?.isAmbiguousTimeout || err?.isTimeout || isTimeoutError(err));
    if (ambiguous) {
      markSymbolReconcileRequired(sym, err?.message || '브로커 타임아웃으로 체결 상태 불명확', {
        minutes: 10,
        db,
        botId,
        nowMs,
      });
    }
    if (!isNonSystemicBusinessOrderError(err?.message)) {
      recordOrderError(err?.message || '브로커 주문 예외', { db, stockCode: sym, botId, side: normSide, nowIso });
    }
    throw err;
  } finally {
    // [Antigravity-Comment] 성공/실패/예외 여부와 무관하게 획득한 In-Flight 주문 락을 반드시 해제
    releaseOrderLock(sym, normSide, lock.clientOrderId);
  }
}

