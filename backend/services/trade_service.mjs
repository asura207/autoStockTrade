/**
 * [Antigravity-Comment]
 * @file trade_service.mjs
 * @description 백엔드 거래 서비스(TradeService) 및 중앙 보호 실전 주문 게이트웨이(executeProtectedRealOrder) 모듈.
 *
 * [아키텍처 내 위치]
 * - API 라우터(거래 내역, 포지션, 통계, 수동 매매) 및 자동 매매 스케줄러 하위의 핵심 서비스 계층(Service Layer)입니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - DB / 트랜잭션: `../db/index.mjs` (`getDb`, `runTransaction`, `safeNum`)
 * - 시세 / 계좌 브로커: `./market_service.mjs` (`tossClient`: 토스증권 실계좌·해외주식, `kiwoomClient`: 키움증권 국내주식)
 * - 가상 매매 / 봇 상태: `./bot_service.mjs` (`virtualEngine`, `BotService`)
 * - 실전 주문 실행 브리지: `../common/python_executor_bridge.mjs` (`PythonExecutorBridge` -> Python 토스 주문 스크립트 호출)
 * - 사전 리스크 방어: `../common/pre_trade_guard.mjs`, `../common/risk_guard.mjs` (`order_intents`, 락, 쿨다운, 연속 오류 서킷 브레이커)
 * - 원장 / 수수료 계산: `../common/trade_ledger.mjs` (`trades`, `bot_positions` 원자적 개시/청산 기록)
 * - 퀀트 / 자산 스냅샷 / 이벤트 / 알림: `quant_algorithms.mjs`, `asset_snapshot_service.mjs`, `event_bus.mjs`, `notification_service.mjs`
 */
import { getDb, runTransaction, safeNum } from '../db/index.mjs';
import { PROJECT_ROOT } from '../config/env.mjs';
import { kiwoomClient, tossClient, ALL_CANDIDATE_STOCKS } from './market_service.mjs';
import { virtualEngine, BotService } from './bot_service.mjs';
import { PythonExecutorBridge } from '../common/python_executor_bridge.mjs';
import { evaluatePureQuantAlgorithm } from '../common/quant_algorithms.mjs';
import {
  getUsMarketSessionStatus,
  calculateUsLimitPrice,
  loadUs23hSettings,
} from '../common/market_session.mjs';
import { NotificationService } from '../common/notification_service.mjs';
import { dashboardEventBus } from '../common/event_bus.mjs';
import { AssetSnapshotService } from './asset_snapshot_service.mjs';
import { getEffectiveGatePasscode, verifyGatePasscode } from '../common/auth_session.mjs';
import {
  calculateOrderBuyFee,
  calculateOrderSellCosts,
  openTradeAndPosition,
  closeTradeAndPosition,
} from '../common/trade_ledger.mjs';
import {
  validatePreTradeOrder,
  acquireOrderLock,
  releaseOrderLock,
  markSymbolReconcileRequired,
  registerSymbolCooldown,
  recordOrderError,
  resetConsecutiveOrderErrors,
  logRiskGuardEvent,
} from '../common/pre_trade_guard.mjs';
import {
  isTimeoutError,
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
} from '../common/risk_guard.mjs';

/**
 * [Antigravity-Comment]
 * Python 실전 주문 실행 브리지 싱글톤 인스턴스.
 * - `PROJECT_ROOT`를 기준으로 Python 실행 환경과 스크립트 경로를 초기화하며,
 *   자동/수동 실전 주문 실행 및 외부 모듈의 브리지 재사용을 위해 export 됩니다.
 */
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
    nowMs,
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
    } catch (_) {}
  }

  try {
    const executor = typeof executeFn === 'function'
      ? executeFn
      : (params) => pythonBridge.executeOrder(params);
    let orderRes = await executor(orderParams);

    if (!orderRes || orderRes.success === false) {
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

    // 체결 확정 게이트: 미체결(isPendingFill / SUBMITTED + filledQty<=0) 응답은 재조회 후 미확정이면 원장 기록 보류
    const rawStatus = String(orderRes.orderStatus || orderRes.status || '').toUpperCase();
    const rawFilledQty = Number(orderRes.filledQty ?? orderRes.filled_qty ?? 0);
    const pendingByStatus = rawStatus === 'SUBMITTED' || rawStatus === 'PENDING' || rawStatus === 'OPEN';
    const isUnconfirmedFill = Boolean(orderRes.isPendingFill) || (pendingByStatus && !(Number.isFinite(rawFilledQty) && rawFilledQty > 0));

    if (isUnconfirmedFill) {
      let confirmedFilledQty = Number.isFinite(rawFilledQty) && rawFilledQty > 0 ? rawFilledQty : 0;
      let confirmedAvgPrice = Number(orderRes.executionPrice || 0);
      let confirmedStatus = rawStatus || 'SUBMITTED';

      if (typeof executeFn !== 'function' && typeof pythonBridge.getOrderStatus === 'function') {
        try {
          const st = await pythonBridge.getOrderStatus({
            orderId: orderRes.orderId || '',
            clientOrderId: lock.clientOrderId,
          });
          if (st?.found) {
            confirmedStatus = String(st.status || confirmedStatus).toUpperCase();
            if (Number(st.filledQty) > 0) confirmedFilledQty = Number(st.filledQty);
            if (Number(st.avgPrice) > 0) {
              confirmedAvgPrice = market === 'US'
                ? Math.round(Number(st.avgPrice) * (resolvedFxRate || 1340))
                : Math.round(Number(st.avgPrice));
            }
          }
        } catch (_) {}
      }

      const filledStatuses = new Set(['FILLED', 'COMPLETED', 'EXECUTED', 'PARTIAL', 'PARTIAL_CANCELLED']);
      if (!filledStatuses.has(confirmedStatus) && confirmedFilledQty <= 0) {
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
        filledQty: confirmedFilledQty > 0 ? confirmedFilledQty : orderRes.filledQty,
        executionPrice: confirmedAvgPrice > 0 ? confirmedAvgPrice : orderRes.executionPrice,
      };
    }

    // [Antigravity-Comment] 주문 정상 체결 응답 수신 시 연속 주문 오류 카운터를 0으로 리셋
    resetConsecutiveOrderErrors();
    return {
      ...orderRes,
      success: true,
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

/**
 * [Antigravity-Comment]
 * 거래 조회, 포지션 평가, 웹 수동 매매 집행, 수익 통계 분석 및 AI/퀀트 시그널 평가를 담당하는 핵심 서비스 클래스.
 */
export class TradeService {
  /**
   * [Antigravity-Comment]
   * 조건 필터링 및 페이지네이션을 적용하여 거래 원장(`trades`) 목록을 조회합니다.
   *
   * @param {Object} params - 조회 필터 및 페이징 옵션
   * @param {string} [params.mode] - 거래 모드 (`REAL`, `VIRTUAL`, `ALL`)
   * @param {string} [params.botId] - 특정 봇 ID 필터 (`ALL`이면 전체)
   * @param {number} [params.page=1] - 요청 페이지 번호 (최소 1)
   * @param {number} [params.limit=20] - 페이지당 건수 (1~200 범위로 제한)
   * @param {string} [params.status] - 체결 상태 (`OPEN`, `CLOSED`, `ALL`)
   * @param {string} [params.search] - 종목명 또는 종목코드 부분 일치 검색어
   * @param {string} [params.profitType] - 손익 구분 (`PROFIT`: 수익, `LOSS`: 손실)
   * @returns {{ trades: Array<Object>, pagination: { page: number, limit: number, totalCount: number, totalPages: number } }}
   */
  static getTrades({ mode, botId, page = 1, limit = 20, status, search, profitType }) {
    const db = getDb();
    let whereClause = ' WHERE 1=1';
    const params = [];

    if (mode === 'REAL') {
      // 실전 모드는 가상 모의 주문(VORD)이 아닌 실제 계좌에서 집행된 실전 거래 내역만 엄격하게 조회
      whereClause += " AND trades.trade_mode = 'REAL' AND (trades.buy_order_no NOT LIKE 'VORD_%' OR trades.buy_order_no IS NULL)";
    } else if (mode && mode !== 'ALL') {
      whereClause += ' AND trades.trade_mode = ?';
      params.push(mode);
    }
    if (botId && botId !== 'ALL') {
      whereClause += ' AND trades.bot_id = ?';
      params.push(botId);
    }
    if (status && status !== 'ALL') {
      whereClause += ' AND trades.status = ?';
      params.push(status);
    }
    if (profitType === 'PROFIT') {
      whereClause += ' AND trades.profit_krw > 0';
    } else if (profitType === 'LOSS') {
      whereClause += ' AND trades.profit_krw < 0';
    }
    if (search && search.trim()) {
      // SQLite ↔ PostgreSQL 공통 호환 (ILIKE는 SQLite 미지원)
      whereClause += ' AND (LOWER(trades.stock_name) LIKE LOWER(?) OR LOWER(trades.stock_code) LIKE LOWER(?))';
      const s = `%${search.trim()}%`;
      params.push(s, s);
    }

    // 1. 전체 건수 조회
    const countSql = `SELECT COUNT(*) as count FROM trades ${whereClause}`;
    const countRow = db.prepare(countSql).get(...params);
    const totalCount = Number(countRow?.count || 0);

    // 2. 페이징 데이터 조회 (봇 메타데이터 Left Join)
    // [Antigravity-Comment] 과도한 대량 조회 방지를 위해 페이지당 최대 200건으로 상한 제한
    const validLimit = Math.max(1, Math.min(200, Number(limit) || 20));
    const validPage = Math.max(1, Number(page) || 1);
    const offset = (validPage - 1) * validLimit;

    const dataSql = `
      SELECT trades.*, bots.name as bot_name, bots.nickname as bot_nickname
      FROM trades
      LEFT JOIN bots ON trades.bot_id = bots.bot_id
      ${whereClause}
      ORDER BY trades.id DESC
      LIMIT ? OFFSET ?
    `;
    const rows = db.prepare(dataSql).all(...params, validLimit, offset);
    const totalPages = Math.ceil(totalCount / validLimit) || 1;

    return {
      trades: rows,
      pagination: {
        page: validPage,
        limit: validLimit,
        totalCount,
        totalPages,
      },
    };
  }

  /**
   * [Antigravity-Comment]
   * 현재 보유 중인 미청산 포지션 목록과 실시간 평가 손익을 조회합니다.
   * - `REAL` 모드: 토스증권 실계좌 보유 종목(`tossClient.getAccountBalance`)을 우선 조회하고 로컬 `bot_positions` 메타데이터와 병합합니다.
   *   단, 토스 API 장애(`holdingsVerified === false` 또는 예외) 시에는 아래 로컬 DB + 실시간 시세 폴백으로 안전하게 전환됩니다.
   * - `VIRTUAL` / `ALL` 모드: 로컬 DB(`bot_positions`)의 `OPEN` 포지션에 국내(키움)/해외(토스) 실시간 현재가를 결합해 평가손익을 계산합니다.
   *
   * @param {Object} params - 조회 필터
   * @param {string} [params.mode] - 거래 모드 (`REAL`, `VIRTUAL`, `ALL`)
   * @param {string} [params.botId] - 특정 봇 ID 필터
   * @returns {Promise<Array<Object>>} 실시간 평가금액(`evalAmount`), 미실현 손익(`unrealizedProfitKrw`, `unrealizedProfitPct`)이 보강된 포지션 배열
   */
  static async getPositions({ mode, botId }) {
    const db = getDb();

    // 1. REAL 모드 요청 시: 토스증권 공식 실전 계좌의 실제 보유 종목(Holdings)을 100% 직접 연동하여 반환
    // 단, holdingsVerified === false (토스 /holdings 부분 장애/점검) 시에는 빈 배열 오반환을 차단하고 로컬 DB 폴백 수행
    if (mode === 'REAL') {
      try {
        const tossBal = await tossClient.getAccountBalance();
        if (tossBal && !tossBal.isMock && tossBal.holdingsVerified !== false && Array.isArray(tossBal.holdings)) {
          // DB에 기록된 실전 포지션 메타데이터(진입일시, bot_id 등) 매칭
          const realDbPositions = db.prepare("SELECT * FROM bot_positions WHERE status = 'OPEN' AND trade_mode = 'REAL'").all();
          const realPositions = tossBal.holdings.map((h) => {
            const matched = realDbPositions.find((p) => p.stock_code === h.stockCode);
            return {
              id: matched?.id || `toss_${h.stockCode}`,
              bot_id: matched?.bot_id || (botId || 'toss_real_account'),
              trade_mode: 'REAL',
              stock_code: h.stockCode,
              stock_name: h.stockName,
              order_no: matched?.order_no || `TOSS_HOLDING_${h.stockCode}`,
              qty: h.qty,
              avg_buy_price: h.avgBuyPrice,
              currentPrice: h.currentPrice,
              buy_amount: Number(matched?.buy_amount || Math.round(h.avgBuyPrice * h.qty)),
              buy_fee: Number(matched?.buy_fee || 0),
              trade_id: matched?.trade_id ?? null,
              highest_price: matched?.highest_price ?? h.currentPrice,
              trailing_active: matched?.trailing_active ?? 0,
              buy_reason: matched?.buy_reason ?? null,
              evalAmount: h.evalAmount,
              unrealizedProfitKrw: h.unrealizedProfitKrw,
              unrealizedProfitPct: h.unrealizedProfitPct,
              created_at: matched?.created_at || new Date().toISOString(),
              priceProvider: '토스증권(실전)',
            };
          });

          if (botId) {
            return realPositions.filter((p) => p.bot_id === botId);
          }
          return realPositions;
        }
      } catch (e) {
        console.warn('[TradeService] 실전 토스 보유 종목 조회 오류:', e.message);
      }
    }

    // 2. VIRTUAL 또는 ALL 모드 처리
    // [Antigravity-Comment] REAL 모드에서 토스 잔고 조회 실패 또는 holdingsVerified === false 인 경우에도 이 폴백 경로로 진입합니다.
    let query = "SELECT * FROM bot_positions WHERE status = 'OPEN'";
    const params = [];

    if (mode && mode !== 'ALL') {
      query += ' AND trade_mode = ?';
      params.push(mode);
    }
    if (botId) {
      query += ' AND bot_id = ?';
      params.push(botId);
    }
    query += ' ORDER BY id DESC';

    const openPositions = db.prepare(query).all(...params);

    // 국내(키움증권) 및 해외(토스증권) 실시간 호가/시세 기반 평가금액 산출
    const enriched = await Promise.all(
      openPositions.map(async (pos) => {
        // [Antigravity-Comment] 영문/점(.)으로만 구성된 심볼(예: AAPL, BRK.B)은 미국 주식으로 판별
        const isUs = /^[A-Za-z.]+$/.test(pos.stock_code);
        const priceInfo = isUs
          ? await tossClient.getCurrentPrice(pos.stock_code)
          : await kiwoomClient.getCurrentPrice(pos.stock_code);
        const currentPrice = Number(priceInfo?.currentPrice || pos.avg_buy_price || 0);
        const qty = Number(pos.qty || 0);
        const buyAmount = Number(pos.buy_amount || 0);
        const buyFee = Number(pos.buy_fee || 0);
        const evalAmount = Math.round(currentPrice * qty);
        // [Antigravity-Comment] 미실현 손익은 현재 평가액에서 원금(buyAmount)과 기지불 매수 수수료(buyFee)를 차감해 보수적으로 산출
        const unrealizedProfitKrw = evalAmount - buyAmount - buyFee;
        const unrealizedProfitPct = buyAmount > 0 ? parseFloat(((unrealizedProfitKrw / buyAmount) * 100).toFixed(2)) : 0;

        return {
          ...pos,
          qty,
          avg_buy_price: Number(pos.avg_buy_price || 0),
          buy_amount: buyAmount,
          buy_fee: buyFee,
          currentPrice,
          evalAmount,
          unrealizedProfitKrw,
          unrealizedProfitPct,
          priceProvider: isUs ? '토스증권' : '키움증권',
        };
      })
    );

    return enriched;
  }

  /**
   * [Antigravity-Comment]
   * 대시보드/API에서 사용자가 요청한 수동 매수(BUY) 또는 수동 매도(SELL) 주문을 가상 또는 실전 모드로 집행합니다.
   * - 가상 모드: `virtualEngine.executeVirtualBuy` / `executeVirtualSell` 호출
   * - 실전 모드(BUY): 실시간 시세 확인 -> 토스 실계좌 잔고 및 봇별 할당 예산 계산 -> 구매 우선순위(`US_UNIT` vs `US_FRACTIONAL` vs `KR_UNIT`) 결정 ->
   *   `order_intents` 중복 차단 및 생성 -> `executeProtectedRealOrder` 주문 실행 -> 원장(`openTradeAndPosition`) 트랜잭션 기록 ->
   *   봇 가용 원화 동기화, SSE 이벤트 발행, 텔레그램/알림 발송
   * - 실전 모드(SELL): Position Stickiness(봇 실전 선택 해제 시에도 기존 REAL 포지션은 실전 청산) 적용 ->
   *   `order_intents` 생성 -> `executeProtectedRealOrder` 실행 -> 외부 수동 청산(`externallyClosed`) 처리 또는
   *   체결 후 수수료·세금·손익 계산 -> `closeTradeAndPosition` 원장 청산 -> 재진입 쿨다운 등록 및 알림 발송
   *
   * @param {Object} params - 수동 매매 요청 파라미터
   * @param {string} params.botId - 대상 봇 ID
   * @param {string} params.side - 매매 방향 (`BUY` 또는 `SELL`)
   * @param {string} [params.stockCode] - 대상 종목 코드 (BUY 미지정 시 후보군 0번 기본 선택)
   * @param {number|string} [params.positionId] - 매도 시 특정 포지션 ID (미지정 시 최근 OPEN 포지션 자동 선택)
   * @returns {Promise<Object>} 체결 결과 및 사용자 안내 메시지 객체
   * @throws {Error} 봇 미존재, 미지원 종목, 예산/예수금 부족, 중복 주문 의도, 브로커 주문 실패 시 예외 발생
   */
  static async executeManualTrade({ botId, side, stockCode, positionId }) {
    const db = getDb();
    const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    if (!bot) throw new Error('해당 봇을 찾을 수 없습니다.');

    // [Antigravity-Comment] 봇의 현재 실전 모드 활성화 여부 및 후보 종목군 검증
    const isReal = Number(bot.is_real_selected) === 1;
    const requestedCode = stockCode !== undefined && stockCode !== null ? String(stockCode).trim() : '';
    const matchedCandidate = requestedCode
      ? ALL_CANDIDATE_STOCKS.find((s) => s.code === requestedCode)
      : ALL_CANDIDATE_STOCKS[0];
    if (side === 'BUY' && requestedCode && !matchedCandidate) {
      throw new Error(`지원하지 않거나 후보군에 등록되지 않은 매수 종목코드입니다: ${requestedCode}`);
    }
    const targetStock = matchedCandidate || ALL_CANDIDATE_STOCKS[0];
    const nowIso = new Date().toISOString();

    if (side === 'BUY') {
      if (!isReal) {
        // [Antigravity-Comment] 가상 수동 매수는 기본 요청 예산 2,000,000원 기준으로 가상 체결 엔진에 위임
        const result = await virtualEngine.executeVirtualBuy({
          botId,
          stockCode: targetStock.code,
          stockName: targetStock.name,
          requestedBudget: 2000000,
        });
        return {
          success: true,
          message: `[가상] 매수 체결: ${result.stockName} ${result.qty}주 (${targetStock.isFractional ? '미국 소수점' : '국내 온주'})`,
          result,
        };
      } else {
        // 실전 모드 매수 집행 (Python Core Executor 연동)
        const isUs = targetStock.market === 'US';
        const priceInfo = isUs
          ? await tossClient.getCurrentPrice(targetStock.code)
          : await kiwoomClient.getCurrentPrice(targetStock.code);
        // [Antigravity-Comment] 실전 매수는 모의(Mock) 시세 기반 오주문을 막기 위해 실거래 시세가 확인된 경우만 허용
        if (!priceInfo || priceInfo.isMock) {
          throw new Error(`[${targetStock.code}] 가상(Mock) 시세 상태에서는 실전 매수를 실행할 수 없습니다.`);
        }
        const tossBal = await tossClient.getAccountBalance();
        const dynamicRealBudget = BotService.syncDynamicRealBudget(db, tossBal);
        const freshBot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId) || bot;
        // [Antigravity-Comment] 봇별 실전 할당 자본(미설정 시 전체 동적 실전 예산 * 할당 비율, 기본 33.3%) 계산
        const botCap = Number(freshBot.real_allocated_capital || Math.floor(dynamicRealBudget * ((Number(freshBot.real_allocation_ratio || 33.3)) / 100)));
        // [Antigravity-Comment] 외부 토스 동기화(TOSS_SYNC_*) 포지션은 봇이 집행한 예산 점유에서 제외하고 실제 봇 진입 OPEN 포지션 매입금만 합산
        const usedCapRow = db.prepare("SELECT COALESCE(SUM(buy_amount), 0) as used FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)").get(botId);
        const usedCap = usedCapRow ? Number(usedCapRow.used || 0) : 0;
        const rProfitRow = db.prepare(`
          SELECT COALESCE(SUM(profit_krw), 0) as profit
          FROM trades
          WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
            AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
        `).get(botId);
        const realizedProfitKrw = Number(rProfitRow?.profit || 0);
        // 토스 실계좌 잔고에는 이미 과거 실현손익(이익/손실 모두)이 반영되어 있으므로 이중 가감 차단
        const effectiveRealizedProfit = (tossBal && !tossBal.isMock) ? 0 : realizedProfitKrw;
        const remainingCap = Math.max(0, botCap + effectiveRealizedProfit - usedCap);

        const availableCash = Math.min(Number(tossBal.availableCash || 0), remainingCap);

        // 구매 우선순위 확인
        // [Antigravity-Comment] system_settings의 `purchase_priority` JSON 배열을 읽어 미국 온주 vs 소수점 우선 여부를 결정
        const prioRow = db.prepare("SELECT value FROM system_settings WHERE key = 'purchase_priority'").get();
        let priorityList = ['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL'];
        if (prioRow && prioRow.value) {
          try {
            const parsed = JSON.parse(prioRow.value);
            if (Array.isArray(parsed) && parsed.length > 0) priorityList = parsed;
          } catch (e) {}
        }

        const preferUsUnit = priorityList.indexOf('US_UNIT') < priorityList.indexOf('US_FRACTIONAL');

        if (isUs) {
          // [Antigravity-Comment] 미국 주식 매수용 가용 자금 계산: 원화 예수금 + (달러 예수금 * 환율), 환율 미수신 시 1345원 폴백
          const unitPriceKrw = priceInfo.currentPrice;
          const usdRate = priceInfo.exchangeRate || tossBal.usdRate || 1345;
          const actualUsd = Number(tossBal.availableUsd || 0);
          const actualKrw = Number(tossBal.availableCash || 0);
          const totalCashPoolKrw = actualKrw + Math.floor(actualUsd * usdRate);
          const effectiveUsCash = Math.min(totalCashPoolKrw, remainingCap);
          const unitPriceUsdNum = Number(priceInfo.currentPriceUsd || (unitPriceKrw / usdRate));
          // [Antigravity-Comment] 단일 통화 구매력 체크: 외화(USD)만으로 충분하거나, 원화 통합주문(자동환전) 활성 시 환율 변동 대비 +5% 버퍼 포함 원화 잔고가 충분해야 함
          const hasSingleCurrencyPower = !tossBal || tossBal.isMock || (
            actualUsd >= unitPriceUsdNum ||
            (tossBal.autoFxEnabled !== false && actualKrw >= Math.ceil(unitPriceKrw * 1.05))
          );

          const us23hSettings = loadUs23hSettings(db);
          const usSession = getUsMarketSessionStatus(new Date(), {
            allowAtsOnlyBuy: us23hSettings.us_allow_ats_only_buy,
            extendedSizeMultiplier: us23hSettings.us_extended_size_multiplier,
          });
          // 우선순위가 미국 1주 온주 우선이고 단일 통화(USD 또는 원화 자동환전+5% 버퍼) 잔고가 1주 매수에 충분한 경우: 미국 1주 온주 매수
          if (preferUsUnit && effectiveUsCash >= unitPriceKrw && unitPriceKrw > 0 && hasSingleCurrencyPower) {
            if (hasActiveOrderIntent(db, { botId, symbol: targetStock.code, side: 'BUY', windowSec: 60 })) {
              throw new Error(`[${targetStock.code} BUY] 60초 내 진행 중인 실전 매수 의도(order_intents)가 존재하여 중복 수동 주문을 차단합니다.`);
            }
            const useExtendedLimit = Boolean(us23hSettings.us_23h_trading_enabled && usSession.isExtended);
            const manualLimitPrice = useExtendedLimit
              ? calculateUsLimitPrice('BUY', { ...priceInfo, currentPriceUsd: unitPriceUsdNum }, us23hSettings.us_extended_limit_buffer_pct)
              : null;
            const buyReason = useExtendedLimit
              ? `웹 수동 미국 1주 온주 지정가 매수 ($${manualLimitPrice} / ${usSession.label})`
              : `웹 수동 미국 1주 온주 매수 ($${priceInfo.currentPriceUsd})`;
            const intent = createOrderIntent(db, {
              botId,
              symbol: targetStock.code,
              side: 'BUY',
              market: 'US',
              requestedQty: 1,
              requestedAmountKrw: unitPriceKrw,
              nowIso,
            });
            let orderRes;
            try {
              orderRes = await executeProtectedRealOrder({
                db,
                bot: freshBot,
                stock: { ...priceInfo, code: targetStock.code, market: 'US', current_price: unitPriceKrw, exchangeRate: usdRate },
                symbol: targetStock.code,
                side: 'BUY',
                orderType: useExtendedLimit ? 'LIMIT' : 'MARKET',
                limitPrice: manualLimitPrice,
                sessionCode: usSession.session,
                timeoutSec: useExtendedLimit ? us23hSettings.us_limit_order_timeout_sec : null,
                market: 'US',
                qty: 1,
                price: unitPriceKrw,
                orderBudgetKrw: unitPriceKrw,
                exchangeRate: usdRate,
                brokerBalance: tossBal,
                reason: buyReason,
                isManual: true,
                clientOrderId: intent.clientOrderId,
                nowIso,
              });
            } catch (orderErr) {
              // [Antigravity-Comment] 브로커 예외 발생 시 타임아웃 여부에 따라 TIMEOUT_UNKNOWN 또는 FAILED로 인텐트 상태 전이
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: isTimeoutError(orderErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
                errorMsg: orderErr.message,
                nowIso,
              });
              throw orderErr;
            }
            if (!orderRes || orderRes.success === false) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: 'FAILED',
                errorMsg: orderRes?.message || '미국 1주 온주 실전 매수 주문 실행 실패',
                nowIso,
              });
              throw new Error(orderRes?.message || '미국 1주 온주 실전 매수 주문 실행 실패 (가용 예산 보존)');
            }
            const actualUnitPriceKrw = Number(orderRes.executionPrice) > 0
              ? Math.round(Number(orderRes.executionPrice))
              : unitPriceKrw;
            const actualFilledQty = Number(orderRes.filledQty) > 0
              ? Number(orderRes.filledQty)
              : 1;
            const actualTotalCostKrw = Math.round(actualUnitPriceKrw * actualFilledQty);
            const fee = calculateOrderBuyFee(actualTotalCostKrw, targetStock.code, 'US');
            const orderNo = orderRes.orderId || `TORD_${Date.now()}`;

            // [Antigravity-Comment] 봇 가용 원화 재계산(`syncActiveRealBotsAvailableKrw`)에 즉시 반영되도록 메모리상 토스 잔고 캐시 선차감
            if (tossBal) {
              const unitUsd = Number(priceInfo.currentPriceUsd || (actualUnitPriceKrw / usdRate)) * actualFilledQty;
              if (tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= unitUsd) {
                tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd) - unitUsd).toFixed(2)));
              } else if (tossBal.availableCash !== undefined) {
                tossBal.availableCash = Math.max(0, Number(tossBal.availableCash) - actualTotalCostKrw - fee);
              }
            }

            try {
              // [Antigravity-Comment] 거래/포지션 원장 생성, 주문 인텐트 CONFIRMED 확정, 봇 상태 메시지 갱신을 단일 DB 트랜잭션으로 원자적 처리
              runTransaction(() => {
                openTradeAndPosition(db, {
                  botId,
                  tradeMode: 'REAL',
                  stockCode: targetStock.code,
                  stockName: targetStock.name,
                  orderNo,
                  posOrderNo: orderRes.orderId || `TPOS_${Date.now()}`,
                  price: actualUnitPriceKrw,
                  qty: actualFilledQty,
                  amount: actualTotalCostKrw,
                  buyFee: fee,
                  buyDate: nowIso,
                  highestPrice: actualUnitPriceKrw,
                  buyReason,
                });
                updateOrderIntentStatus(db, intent.clientOrderId, {
                  status: 'CONFIRMED',
                  brokerOrderId: orderNo,
                  nowIso,
                  rethrow: true,
                });
                const manualMsg = `[🐍 Python 실전매수(수동)] 미국 1주: ${targetStock.name} ($${priceInfo.currentPriceUsd})`;
                db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
                  .run(manualMsg, manualMsg, nowIso, botId);
              });
            } catch (txErr) {
              // [Antigravity-Comment] 브로커 체결은 성공했으나 로컬 원장 DB 트랜잭션 실패 시 사후 정합성 복구 대상(LEDGER_SYNC_FAILED)으로 표시
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: 'LEDGER_SYNC_FAILED',
                brokerOrderId: orderNo,
                errorMsg: `수동 매수 체결 후 원장 기록 실패: ${txErr.message}`,
                nowIso,
              });
              throw txErr;
            }
            try { BotService.syncActiveRealBotsAvailableKrw(db, tossBal); } catch (_) {}
            try {
              dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', botId, symbol: targetStock.code });
              dashboardEventBus.publish('positions_updated', { mode: 'REAL', botId });
              dashboardEventBus.publish('bots_updated', { reason: 'manual_real_buy', botId });
            } catch (_) {}

            // 4.3 실전 매수 체결 알림 발송
            NotificationService.notifyRealTrade({
              botName: bot.name,
              botNickname: bot.nickname,
              side: 'BUY',
              stockName: targetStock.name,
              stockCode: targetStock.code,
              price: unitPriceKrw,
              qty: 1,
              amount: unitPriceKrw,
              reason: buyReason,
              orderId: orderRes.orderId,
            });

            return {
              success: true,
              message: `[실전 Python] 미국 1주 온주 매수 성공: ${targetStock.name} ($${priceInfo.currentPriceUsd}, ${unitPriceKrw.toLocaleString()}원)`,
              orderRes,
            };
          } else {
            // 1.1 미국 소수점 $1.00(1,000원 상당) 이상 금액 매수 Fallback 및 동적 환율 연동
            const minFractionalKrw = Math.ceil(usdRate * 1.0); // $1.00 상당 원화
            const hasBotCap = Number(botCap || 0) > 0;

            if (totalCashPoolKrw < minFractionalKrw || (hasBotCap && remainingCap < minFractionalKrw)) {
              throw new Error(`주문 가능 달러/예수금 또는 봇 할당 여력 부족 (최소 $1.00 상당 약 ${minFractionalKrw.toLocaleString()}원 필요, 계좌 가용: ${totalCashPoolKrw.toLocaleString()}원, 봇 여력: ${remainingCap.toLocaleString()}원)`);
            }

            // [Antigravity-Comment] 보유 외화($) 또는 원화 자동환전(5% 환율 버퍼 차감)과 봇 잔여 여력 중 최솟값을 소수점 둘째 자리까지 내림하여 매수 가능 USD 산출
            const actualKrw = Number(tossBal.availableCash || 0);
            const directUsdPool = actualUsd >= 1.0 ? actualUsd : 0;
            const krwFxUsdPool = tossBal.autoFxEnabled !== false ? (actualKrw / 1.05) / usdRate : 0;
            const accountMaxUsd = Math.max(directUsdPool, krwFxUsdPool);
            const botMaxUsd = hasBotCap ? (remainingCap / usdRate) : 10.0;
            const affordableUsd = Math.floor(Math.min(accountMaxUsd, botMaxUsd) * 100) / 100;
            if (affordableUsd < 1.0) {
              throw new Error(`주문 가능 달러/원화 환전 여유금 부족 (최소 $1.00 필요, 보유 외화: $${actualUsd.toFixed(2)}, 원화: ${actualKrw.toLocaleString()}원)`);
            }

            if (hasActiveOrderIntent(db, { botId, symbol: targetStock.code, side: 'BUY', windowSec: 60 })) {
              throw new Error(`[${targetStock.code} BUY] 60초 내 진행 중인 실전 매수 의도(order_intents)가 존재하여 중복 수동 주문을 차단합니다.`);
            }
            // [Antigravity-Comment] 수동 미국 소수점 매수는 과도한 단건 진입 방지를 위해 $1.00 ~ $10.00 범위로 클램핑
            const targetUsd = Math.max(1.0, Math.min(10.0, affordableUsd));
            const targetKrw = Math.round(targetUsd * usdRate);
            const buyReason = `웹 수동 미국 소수점 매수 ($${targetUsd.toFixed(2)})`;
            const intent = createOrderIntent(db, {
              botId,
              symbol: targetStock.code,
              side: 'BUY',
              market: 'US',
              requestedQty: 0,
              requestedAmountKrw: targetKrw,
              nowIso,
            });
            let orderRes;
            try {
              orderRes = await executeProtectedRealOrder({
                db,
                bot: freshBot,
                stock: { ...priceInfo, code: targetStock.code, market: 'US', current_price: priceInfo.currentPrice, exchangeRate: usdRate },
                symbol: targetStock.code,
                side: 'BUY',
                orderType: 'MARKET',
                market: 'US',
                orderAmount: targetUsd,
                price: priceInfo.currentPrice,
                orderBudgetKrw: targetKrw,
                exchangeRate: usdRate,
                brokerBalance: tossBal,
                reason: buyReason,
                isManual: true,
                clientOrderId: intent.clientOrderId,
                nowIso,
              });
            } catch (orderErr) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: isTimeoutError(orderErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
                errorMsg: orderErr.message,
                nowIso,
              });
              throw orderErr;
            }
            if (!orderRes || orderRes.success === false) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: 'FAILED',
                errorMsg: orderRes?.message || '미국 소수점 실전 매수 주문 실행 실패',
                nowIso,
              });
              throw new Error(orderRes?.message || '미국 소수점 실전 매수 주문 실행 실패 (가용 예산 보존)');
            }

            const executionPrice = Number(orderRes.executionPrice) > 0
              ? Math.round(Number(orderRes.executionPrice))
              : priceInfo.currentPrice;
            // [Antigravity-Comment] 브로커 실체결 수량이 있으면 우선 사용하고, 금액 주문 미확정 시 원화 주문금액/체결가 비율로 추정 기록
            const fractionalQty = Number(orderRes.filledQty) > 0
              ? parseFloat(Number(orderRes.filledQty).toFixed(6))
              : parseFloat((targetKrw / executionPrice).toFixed(6));
            const actualSpentKrw = Number(orderRes.executionPrice) > 0 && Number(orderRes.filledQty) > 0
              ? Math.round(executionPrice * fractionalQty)
              : targetKrw;
            const fee = calculateOrderBuyFee(actualSpentKrw, targetStock.code, 'US');
            const orderNo = orderRes.orderId || `TORD_${Date.now()}`;

            if (tossBal) {
              if (tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= targetUsd) {
                tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd) - targetUsd).toFixed(2)));
              } else if (tossBal.availableCash !== undefined) {
                tossBal.availableCash = Math.max(0, Number(tossBal.availableCash) - actualSpentKrw - fee);
              }
            }

            try {
              runTransaction(() => {
                openTradeAndPosition(db, {
                  botId,
                  tradeMode: 'REAL',
                  stockCode: targetStock.code,
                  stockName: targetStock.name,
                  orderNo,
                  posOrderNo: orderRes.orderId || `TPOS_${Date.now()}`,
                  price: executionPrice,
                  qty: fractionalQty,
                  amount: actualSpentKrw,
                  buyFee: fee,
                  buyDate: nowIso,
                  highestPrice: executionPrice,
                  buyReason,
                });
                updateOrderIntentStatus(db, intent.clientOrderId, {
                  status: 'CONFIRMED',
                  brokerOrderId: orderNo,
                  nowIso,
                  rethrow: true,
                });
                const manualMsg = `[🐍 Python 실전매수(수동)] 미국 소수점: ${targetStock.name} ($${targetUsd.toFixed(2)}, 약 ${fractionalQty}주)`;
                db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
                  .run(manualMsg, manualMsg, nowIso, botId);
              });
            } catch (txErr) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: 'LEDGER_SYNC_FAILED',
                brokerOrderId: orderNo,
                errorMsg: `수동 소수점 매수 체결 후 원장 기록 실패: ${txErr.message}`,
                nowIso,
              });
              throw txErr;
            }
            try { BotService.syncActiveRealBotsAvailableKrw(db, tossBal); } catch (_) {}
            try {
              dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', botId, symbol: targetStock.code });
              dashboardEventBus.publish('positions_updated', { mode: 'REAL', botId });
              dashboardEventBus.publish('bots_updated', { reason: 'manual_real_buy', botId });
            } catch (_) {}

            // 4.3 실전 매수 체결 알림 발송
            NotificationService.notifyRealTrade({
              botName: bot.name,
              botNickname: bot.nickname,
              side: 'BUY',
              stockName: targetStock.name,
              stockCode: targetStock.code,
              price: executionPrice,
              qty: fractionalQty,
              amount: targetKrw,
              reason: buyReason,
              orderId: orderRes.orderId,
            });

            return {
              success: true,
              message: `[실전 Python] 미국 소수점 금액 매수 성공: ${targetStock.name} ($${targetUsd.toFixed(2)}, 약 ${fractionalQty}주)`,
              orderRes,
            };
          }
        } else {
          // 국내 주식 1주 온주 주문
          const buyQty = 1;
          const totalCost = buyQty * priceInfo.currentPrice;

          if (availableCash < totalCost) {
            throw new Error(`주문 가능 예수금 부족 (필요: ${totalCost.toLocaleString()}원, 잔여: ${availableCash.toLocaleString()}원)`);
          }

          if (hasActiveOrderIntent(db, { botId, symbol: targetStock.code, side: 'BUY', windowSec: 60 })) {
            throw new Error(`[${targetStock.code} BUY] 60초 내 진행 중인 실전 매수 의도(order_intents)가 존재하여 중복 수동 주문을 차단합니다.`);
          }
          const buyReason = `웹 수동 국내 1주 온주 매수 (${buyQty}주)`;
          const intent = createOrderIntent(db, {
            botId,
            symbol: targetStock.code,
            side: 'BUY',
            market: 'KR',
            requestedQty: buyQty,
            requestedAmountKrw: totalCost,
            nowIso,
          });
          let orderRes;
          try {
            orderRes = await executeProtectedRealOrder({
              db,
              bot: freshBot,
              stock: { ...priceInfo, code: targetStock.code, market: 'KR', current_price: priceInfo.currentPrice },
              symbol: targetStock.code,
              side: 'BUY',
              orderType: 'MARKET',
              market: 'KR',
              qty: buyQty,
              price: priceInfo.currentPrice,
              orderBudgetKrw: totalCost,
              brokerBalance: tossBal,
              reason: buyReason,
              isManual: true,
              clientOrderId: intent.clientOrderId,
              nowIso,
            });
          } catch (orderErr) {
            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: isTimeoutError(orderErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
              errorMsg: orderErr.message,
              nowIso,
            });
            throw orderErr;
          }
          if (!orderRes || orderRes.success === false) {
            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'FAILED',
              errorMsg: orderRes?.message || '국내 1주 온주 실전 매수 주문 실행 실패',
              nowIso,
            });
            throw new Error(orderRes?.message || '국내 1주 온주 실전 매수 주문 실행 실패 (가용 예산 보존)');
          }

          const executionPrice = Number(orderRes.executionPrice) > 0
            ? Math.round(Number(orderRes.executionPrice))
            : priceInfo.currentPrice;
          const actualBuyQty = Number(orderRes.filledQty) > 0
            ? Number(orderRes.filledQty)
            : buyQty;
          const actualTotalCost = Math.round(executionPrice * actualBuyQty);
          const fee = calculateOrderBuyFee(actualTotalCost, targetStock.code, 'KR');
          const orderNo = orderRes.orderId || `TORD_${Date.now()}`;

          if (tossBal && tossBal.availableCash !== undefined) {
            tossBal.availableCash = Math.max(0, Number(tossBal.availableCash) - actualTotalCost - fee);
          }

          try {
            runTransaction(() => {
              openTradeAndPosition(db, {
                botId,
                tradeMode: 'REAL',
                stockCode: targetStock.code,
                stockName: targetStock.name,
                orderNo,
                posOrderNo: orderRes.orderId || `TPOS_${Date.now()}`,
                price: executionPrice,
                qty: actualBuyQty,
                amount: actualTotalCost,
                buyFee: fee,
                buyDate: nowIso,
                highestPrice: executionPrice,
                buyReason,
              });
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: 'CONFIRMED',
                brokerOrderId: orderNo,
                nowIso,
                rethrow: true,
              });
              const manualMsg = `[🐍 Python 실전매수(수동)] ${targetStock.name} ${buyQty}주 (${totalCost.toLocaleString()}원)`;
              db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
                .run(manualMsg, manualMsg, nowIso, botId);
            });
          } catch (txErr) {
            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'LEDGER_SYNC_FAILED',
              brokerOrderId: orderNo,
              errorMsg: `수동 국내 매수 체결 후 원장 기록 실패: ${txErr.message}`,
              nowIso,
            });
            throw txErr;
          }
          try { BotService.syncActiveRealBotsAvailableKrw(db, tossBal); } catch (_) {}
          try {
            dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', botId, symbol: targetStock.code });
            dashboardEventBus.publish('positions_updated', { mode: 'REAL', botId });
            dashboardEventBus.publish('bots_updated', { reason: 'manual_real_buy', botId });
          } catch (_) {}

          // 4.3 실전 매수 체결 알림 발송
          NotificationService.notifyRealTrade({
            botName: bot.name,
            botNickname: bot.nickname,
            side: 'BUY',
            stockName: targetStock.name,
            stockCode: targetStock.code,
            price: executionPrice,
            qty: buyQty,
            amount: totalCost,
            reason: buyReason,
            orderId: orderRes.orderId,
          });

          return {
            success: true,
            message: `[실전 Python] 국내 1주 온주 매수 성공: ${targetStock.name} ${buyQty}주`,
            orderRes,
          };
        }
      }
    } else if (side === 'SELL') {
      // Position Stickiness: 선택 해제(is_real_selected = 0)된 봇이 보유한 REAL 포지션도 수동 매도 시 실전 청산 경로로 라우팅
      const explicitSellPos = positionId
        ? db.prepare("SELECT id, trade_mode FROM bot_positions WHERE id = ? AND status = 'OPEN'").get(positionId)
        : requestedCode
          ? db.prepare("SELECT id, trade_mode FROM bot_positions WHERE bot_id = ? AND stock_code = ? AND trade_mode = 'REAL' AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(botId, requestedCode)
          : db.prepare("SELECT id, trade_mode FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(botId);
      const isRealSell = isReal || explicitSellPos?.trade_mode === 'REAL';

      if (!isRealSell) {
        if (!positionId) {
          const openPos = requestedCode
            ? db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND stock_code = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(botId, requestedCode)
            : db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(botId);
          if (!openPos) throw new Error('청산할 가상 포지션이 없습니다.');
          positionId = openPos.id;
        }
        const result = await virtualEngine.executeVirtualSell({ positionId, reason: '사용자 수동 청산' });
        return {
          success: true,
          message: `[가상] 매도 완료: ${result.stockName} (손익: ${result.profitKrw.toLocaleString()}원)`,
          result,
        };
      } else {
        const targetPos = positionId
          ? db.prepare("SELECT * FROM bot_positions WHERE id = ? AND trade_mode = 'REAL' AND status = 'OPEN'").get(positionId)
          : requestedCode
            ? db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND stock_code = ? AND trade_mode = 'REAL' AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(botId, requestedCode)
            : db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(botId);

        if (!targetPos) throw new Error('청산할 미청산 실전 포지션이 없습니다.');

        // [Antigravity-Comment] positionId 직접 지정 시 포지션 실제 소유 봇(`targetPos.bot_id`)을 우선 사용하여 원장·알림 정합성 유지
        const effectiveBotId = targetPos.bot_id || botId;
        const effectiveBot = effectiveBotId === botId
          ? bot
          : (db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(effectiveBotId) || bot);

        if (hasActiveOrderIntent(db, { botId: effectiveBotId, symbol: targetPos.stock_code, side: 'SELL', windowSec: 60 })) {
          throw new Error(`[${targetPos.stock_code} SELL] 60초 내 진행 중인 실전 매도 의도(order_intents)가 존재하여 중복 수동 청산을 차단합니다.`);
        }

        const sellReason = '웹 수동 실전 매도 청산';
        // [Antigravity-Comment] 숫자로 시작하는 종목코드(예: 005930)는 국내(KR), 영문 티커는 해외(US)로 구분
        const isKr = /^[0-9]/.test(targetPos.stock_code);
        const posQty = Number(targetPos.qty || 0);
        const posBuyAmt = Number(targetPos.buy_amount || 0);
        // [Antigravity-Comment] 매도 전 외부 수동 청산 여부를 정확히 판별하기 위해 토스 계좌 잔고를 강제 새로고침(`forceRefresh: true`)
        const tossBalSell = await tossClient.getAccountBalance({ forceRefresh: true }).catch(() => null);
        const priceInfo = isKr
          ? await kiwoomClient.getCurrentPrice(targetPos.stock_code)
          : await tossClient.getCurrentPrice(targetPos.stock_code);
        const executionPrice = Number(priceInfo?.currentPrice || targetPos.avg_buy_price || 0);

        const sellIntent = createOrderIntent(db, {
          botId: effectiveBotId,
          symbol: targetPos.stock_code,
          side: 'SELL',
          market: isKr ? 'KR' : 'US',
          requestedQty: posQty,
          requestedAmountKrw: Math.round(executionPrice * posQty),
          reason: sellReason,
          nowIso,
        });
        let orderRes;
        try {
          orderRes = await executeProtectedRealOrder({
            db,
            bot: effectiveBot,
            stock: { ...(priceInfo || {}), code: targetPos.stock_code, market: isKr ? 'KR' : 'US', current_price: executionPrice },
            symbol: targetPos.stock_code,
            side: 'SELL',
            orderType: 'MARKET',
            market: isKr ? 'KR' : 'US',
            qty: posQty,
            price: executionPrice,
            brokerBalance: tossBalSell,
            reason: sellReason,
            pos: targetPos,
            isManual: true,
            clientOrderId: sellIntent.clientOrderId,
            nowIso,
          });
        } catch (sellErr) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: isTimeoutError(sellErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
            errorMsg: sellErr.message,
            nowIso,
          });
          throw sellErr;
        }
        // [Antigravity-Comment] 토스 실계좌 보유수량 0 감지로 이미 로컬 원장이 닫힌 경우 인텐트도 CONFIRMED로 마무리하고 정상 응답 반환
        if (orderRes?.externallyClosed) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'CONFIRMED',
            brokerOrderId: 'EXTERNAL_MANUAL_CLOSE',
            nowIso,
          });
          BotService.syncActiveRealBotsAvailableKrw(db, tossBalSell);
          return {
            success: true,
            externallyClosed: true,
            message: `[원장 자동 동기화] ${targetPos.stock_name}은 토스 실계좌에서 이미 수동 매도되어 로컬 포지션을 안전 종료(EXTERNAL_MANUAL_CLOSE)했습니다.`,
            orderRes,
          };
        }
        if (orderRes?.isPendingFill) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'TIMEOUT_UNKNOWN',
            brokerOrderId: orderRes.orderId || null,
            errorMsg: orderRes.message || '수동 매도 체결 미확정 — 원장 기록 보류 및 대사 대기',
            nowIso,
          });
          return {
            success: false,
            isPendingFill: true,
            orderStatus: orderRes.orderStatus || 'SUBMITTED',
            message: orderRes.message || '수동 매도 주문이 접수되었으나 체결이 아직 확정되지 않아 원장 기록을 보류했습니다.',
            orderRes,
          };
        }
        if (!orderRes || orderRes.success === false) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes?.message || '실전 매도 청산 주문 실행 실패',
            nowIso,
          });
          throw new Error(orderRes?.message || '실전 매도 청산 주문 실행 실패');
        }

        // [Antigravity-Comment] 체결가·체결수량은 브로커 확정값(orderRes.executionPrice/filledQty) 우선 적용
        const resolvedSellQty = Number(orderRes.filledQty) > 0
          ? Math.min(posQty, Number(orderRes.filledQty))
          : posQty;
        const resolvedExecPrice = Number(orderRes.executionPrice) > 0
          ? Number(orderRes.executionPrice)
          : executionPrice;
        const isPartialFill = resolvedSellQty < posQty - 1e-6;
        const soldRatio = posQty > 0 ? (resolvedSellQty / posQty) : 1;
        const soldBuyAmt = Math.round(posBuyAmt * soldRatio);
        const soldBuyFee = Math.round(Number(targetPos.buy_fee || 0) * soldRatio);

        // [Antigravity-Comment] 매도 금액 및 제비용(매도 수수료+제세금+기지불 매수 수수료) 차감 후 순손익(KRW/%) 산출
        const sellAmount = Math.round(resolvedExecPrice * resolvedSellQty);
        const { totalSellCosts } = calculateOrderSellCosts(sellAmount, targetPos.stock_code, isKr ? 'KR' : 'US');
        const feeAndTax = totalSellCosts + soldBuyFee;
        const profitKrw = (sellAmount - soldBuyAmt) - feeAndTax;
        const profitPct = soldBuyAmt > 0 ? parseFloat(((profitKrw / soldBuyAmt) * 100).toFixed(2)) : 0;
        const sellOrderNo = orderRes.orderId || `TORD_S_${Date.now()}`;

        if (isPartialFill && orderRes.orderId) {
          try {
            await pythonBridge.cancelOrder({ orderId: orderRes.orderId, clientOrderId: sellIntent.clientOrderId });
          } catch (_) {}
        }

        // [Antigravity-Comment] 실계좌 매도 대금을 메모리 잔고 캐시에 반영해 봇 가용 원화 재계산 정확도 유지
        if (tossBalSell && !tossBalSell.isMock) {
          const netProceedsKrw = Math.max(0, sellAmount - totalSellCosts);
          if (isKr && tossBalSell.availableCash !== undefined) {
            tossBalSell.availableCash = Number(tossBalSell.availableCash || 0) + netProceedsKrw;
          } else if (!isKr && tossBalSell.availableUsd !== undefined) {
            const usdRate = Number(tossBalSell.usdRate || priceInfo?.exchangeRate || 1345);
            if (usdRate > 0) {
              tossBalSell.availableUsd = Number(tossBalSell.availableUsd || 0) + (netProceedsKrw / usdRate);
            }
          }
        }

        try {
          runTransaction(() => {
            closeTradeAndPosition(db, {
              positionId: targetPos.id,
              tradeId: targetPos.trade_id,
              sellOrderNo,
              sellPrice: resolvedExecPrice,
              sellQty: resolvedSellQty,
              sellAmount,
              sellDate: nowIso,
              feeAndTax,
              profitKrw,
              profitPct,
              sellReason: isPartialFill ? `${sellReason} (부분체결 ${resolvedSellQty}/${posQty})` : sellReason,
              allowPartial: isPartialFill,
            });
            updateOrderIntentStatus(db, sellIntent.clientOrderId, {
              status: 'CONFIRMED',
              brokerOrderId: sellOrderNo,
              nowIso,
              rethrow: true,
            });
            const manualSellMsg = `[🐍 Python 실전매도(수동${isPartialFill ? '·부분' : ''})] ${targetPos.stock_name} ${resolvedSellQty}주 (${profitPct >= 0 ? '+' : ''}${profitPct}%)`;
            db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
              .run(manualSellMsg, manualSellMsg, nowIso, effectiveBotId);
          });
        } catch (txErr) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'LEDGER_SYNC_FAILED',
            brokerOrderId: sellOrderNo,
            errorMsg: `수동 매도 체결 후 원장 기록 실패: ${txErr.message}`,
            nowIso,
          });
          throw txErr;
        }
        try { BotService.syncActiveRealBotsAvailableKrw(db, tossBalSell); } catch (_) {}
        try {
          dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'SELL', botId: effectiveBotId, symbol: targetPos.stock_code });
          dashboardEventBus.publish('positions_updated', { mode: 'REAL', botId: effectiveBotId });
          dashboardEventBus.publish('bots_updated', { reason: 'manual_real_sell', botId: effectiveBotId });
        } catch (_) {}

        // 손절(손실) 시 손절 쿨다운(기본 60분), 일반 청산 시 5분 재진입 쿨다운 영속 등록
        try {
          registerSymbolCooldown(
            targetPos.stock_code,
            profitKrw < 0 ? `수동 손실 청산 (${profitPct}%)` : `수동 청산 (${profitPct}%)`,
            effectiveBotId,
            null,
            { isStopLoss: profitKrw < 0, db }
          );
        } catch (_) {}

        // 4.3 실전 매도 체결 알림 발송
        NotificationService.notifyRealTrade({
          botName: effectiveBot.name,
          botNickname: effectiveBot.nickname,
          side: 'SELL',
          stockName: targetPos.stock_name,
          stockCode: targetPos.stock_code,
          price: executionPrice,
          qty: posQty,
          amount: sellAmount,
          profitKrw,
          profitPct,
          reason: '웹 수동 실전 매도 청산',
          orderId: orderRes.orderId,
        });

        return {
          success: true,
          message: `[실전 Python] 매도 청산 완료: ${targetPos.stock_name} ${targetPos.qty}주 (손익: ${profitKrw.toLocaleString()}원)`,
          orderRes,
        };
      }
    }

    throw new Error('side는 BUY 또는 SELL이어야 합니다.');
  }

  /**
   * [Antigravity-Comment]
   * 지정된 거래 모드(`REAL`/`VIRTUAL`/`ALL`)와 집계 단위(`daily`/`weekly`/`monthly`)에 따라
   * 기간별 손익 타임라인, 누적 수익금, 종목별 수익 랭킹, 승률 및 월별 자산 스냅샷 분석 결과를 산출합니다.
   *
   * @param {string|Object} [options={}] - 모드 문자열 또는 `{ mode, tradeMode, period }` 옵션 객체
   * @returns {Promise<Object>} `{ baseDate, totalProfitKrw, totalTrades, winRate, timeline, stockRanking, monthlyAssets }`
   */
  static async getStats(options = {}) {
    const normalizedOpts = typeof options === 'string'
      ? { mode: options, period: 'daily' }
      : (options && typeof options === 'object' ? options : {});
    const mode = String(normalizedOpts.mode || normalizedOpts.tradeMode || 'REAL').toUpperCase();
    const period = normalizedOpts.period || 'daily';
    const db = getDb();
    // [Antigravity-Comment] 대시보드 통계 공식 기준 시작일 (이전 테스트/구버전 데이터 배제)
    const baseDate = '2026-10-01';

    // 최신 이번 달 1일 시점 및 현재 시점 평가자산 스냅샷 동기화
    let monthlyAssets = null;
    try {
      monthlyAssets = await AssetSnapshotService.recordOrUpdateCurrentSnapshot();
    } catch (e) {
      console.warn('[TradeService] 월별 자산 스냅샷 갱신 경고:', e.message);
      monthlyAssets = AssetSnapshotService.getMonthlyAssetAnalysis(db);
    }

    // [Antigravity-Comment] UTC 타임스탬프를 한국 표준시(KST, Asia/Seoul) YYYY-MM-DD 문자열로 변환하는 헬퍼
    const toKstDateString = (dateInput = new Date()) => {
      const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
      if (isNaN(d.getTime())) return null;
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Seoul',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    };

    // [Antigravity-Comment] YYYY-MM-DD 날짜 문자열로부터 해당 연도의 주차 키(`YYYY-WNN`)를 계산하는 헬퍼
    const getWeekKeyFromDateStr = (ymd) => {
      const [y, m, day] = ymd.split('-').map(Number);
      const d = new Date(Date.UTC(y, m - 1, day));
      const oneJan = new Date(Date.UTC(y, 0, 1));
      const weekNum = Math.ceil(((d - oneJan) / 86400000 + oneJan.getUTCDay() + 1) / 7);
      return `${y}-W${String(weekNum).padStart(2, '0')}`;
    };

    // 통계는 기본값(REAL) 시 가상 매매를 제외하고 실전 매매(REAL) 데이터만 엄격하게 집계하되, VIRTUAL/ALL 요청 시 해당 모드로 조회 지원
    // 단, TOSS_SYNC 중복 정리 및 미보유 정합성 보정(0원 강제종료) 합성 행은 거래수·승률 분모 오염 방지를 위해 제외
    let sql = `
      SELECT * FROM trades
      WHERE status = 'CLOSED'
        AND buy_date >= ?
        AND (sell_order_no NOT LIKE 'DUP_CLEANUP_%' OR sell_order_no IS NULL)
        AND COALESCE(sell_reason, '') NOT IN ('DUPLICATE_TOSS_SYNC_CLEANUP', '[토스잔고동기화] 기존 포지션 종료 정합성 보정')
    `;
    const params = [baseDate];
    if (mode === 'VIRTUAL') {
      sql += " AND trade_mode = 'VIRTUAL'";
    } else if (mode !== 'ALL') {
      sql += " AND trade_mode = 'REAL' AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)";
    }
    sql += ' ORDER BY buy_date ASC';

    const trades = db.prepare(sql).all(...params);

    const periodMap = new Map();
    const stockContribMap = new Map();

    // 거래가 없는 날(또는 주/월)도 모두 0으로 표기되도록 기준일(baseDate)부터 오늘(KST)까지 빈 슬롯을 0으로 사전 생성
    const todayKst = toKstDateString(new Date()) || baseDate;
    const [startY, startM, startD] = baseDate.split('-').map(Number);
    const [endY, endM, endD] = todayKst.split('-').map(Number);
    const curDate = new Date(Date.UTC(startY, startM - 1, startD));
    const endDateObj = new Date(Date.UTC(endY, endM - 1, endD));

    while (curDate <= endDateObj) {
      const y = curDate.getUTCFullYear();
      const m = String(curDate.getUTCMonth() + 1).padStart(2, '0');
      const d = String(curDate.getUTCDate()).padStart(2, '0');
      const ymd = `${y}-${m}-${d}`;

      let slotKey = ymd;
      if (period === 'monthly') {
        slotKey = `${y}-${m}`;
      } else if (period === 'weekly') {
        slotKey = getWeekKeyFromDateStr(ymd);
      }

      if (!periodMap.has(slotKey)) {
        periodMap.set(slotKey, {
          period: slotKey,
          profitKrw: 0,
          buyAmountSum: 0,
          profitPctSum: 0,
          tradesCount: 0,
          winCount: 0,
        });
      }

      curDate.setUTCDate(curDate.getUTCDate() + 1);
    }

    // [Antigravity-Comment] 청산 거래 목록을 순회하며 기간별 손익·매입원금·승수 및 종목별 기여도를 합산
    for (const t of trades) {
      const tradeYmd = toKstDateString(t.sell_date || t.buy_date);
      if (!tradeYmd) continue;

      const profitKrw = Math.round(safeNum(t.profit_krw, 0));
      const rawBuyAmt = safeNum(t.buy_amount, 0);
      const buyAmount = rawBuyAmt > 0 ? rawBuyAmt : Math.round(safeNum(t.buy_price, 0) * safeNum(t.buy_qty ?? t.qty, 0));
      const profitPct = safeNum(t.profit_pct, 0);

      let key = tradeYmd;
      if (period === 'monthly') {
        key = tradeYmd.slice(0, 7);
      } else if (period === 'weekly') {
        key = getWeekKeyFromDateStr(tradeYmd);
      }

      if (!periodMap.has(key)) {
        periodMap.set(key, {
          period: key,
          profitKrw: 0,
          buyAmountSum: 0,
          profitPctSum: 0,
          tradesCount: 0,
          winCount: 0,
        });
      }
      const pObj = periodMap.get(key);
      pObj.profitKrw += profitKrw;
      pObj.buyAmountSum += buyAmount;
      pObj.profitPctSum += profitPct;
      pObj.tradesCount += 1;
      if (profitKrw > 0) pObj.winCount += 1;

      const sKey = `${t.stock_code}_${t.stock_name}`;
      if (!stockContribMap.has(sKey)) {
        stockContribMap.set(sKey, {
          stockCode: t.stock_code,
          stockName: t.stock_name,
          totalProfitKrw: 0,
          tradesCount: 0,
          wins: 0,
        });
      }
      const sObj = stockContribMap.get(sKey);
      sObj.totalProfitKrw += profitKrw;
      sObj.tradesCount += 1;
      if (profitKrw > 0) sObj.wins += 1;
    }

    // [Antigravity-Comment] 기간 수익률 계산에 사용할 기준 자본(월초 시작 자산 우선, 미존재 시 현재 평가자산 폴백)
    const baseCapital = safeNum(
      monthlyAssets?.currentMonth?.monthStartAsset ??
        monthlyAssets?.currentMonth?.month_start_asset ??
        monthlyAssets?.currentMonth?.currentAsset ??
        monthlyAssets?.currentMonth?.current_asset ??
        0,
      0
    );

    let runningProfit = 0;
    const timeline = Array.from(periodMap.values()).map((p) => {
      const pProfit = safeNum(p.profitKrw, 0);
      runningProfit += pProfit;

      // [Antigravity-Comment] 기간 수익률(%) 3단계 산출 폴백:
      // 1) 해당 기간 총 매입원금이 양수면 (기간 손익 / 매입원금 합계) * 100
      // 2) 매입원금 누락 시 거래당 기록된 수익률(profit_pct) 단순 평균
      // 3) 그 외 손익만 존재할 경우 월 기준 자본 대비 수익률
      let returnPct = 0;
      if (p.buyAmountSum > 0) {
        returnPct = parseFloat(((pProfit / p.buyAmountSum) * 100).toFixed(2));
      } else if (p.tradesCount > 0 && p.profitPctSum !== 0) {
        returnPct = parseFloat((p.profitPctSum / p.tradesCount).toFixed(2));
      } else if (pProfit !== 0 && baseCapital > 0) {
        returnPct = parseFloat(((pProfit / baseCapital) * 100).toFixed(2));
      }

      return {
        ...p,
        profitKrw: pProfit,
        returnPct,
        cumulativeProfitKrw: runningProfit,
        tradesCount: p.tradesCount || 0,
        winRate: p.tradesCount > 0 ? parseFloat(((p.winCount / p.tradesCount) * 100).toFixed(1)) : 0,
      };
    });

    const stockRanking = Array.from(stockContribMap.values())
      .map((s) => ({
        ...s,
        totalProfitKrw: safeNum(s.totalProfitKrw, 0),
        winRate: s.tradesCount > 0 ? parseFloat(((s.wins / s.tradesCount) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.totalProfitKrw - a.totalProfitKrw);

    const totalProfit = trades.reduce((sum, t) => sum + Math.round(safeNum(t.profit_krw, 0)), 0);
    const winCount = trades.filter((t) => Number(t.profit_krw || 0) > 0).length;
    const totalTrades = trades.length;

    return {
      baseDate,
      totalProfitKrw: totalProfit,
      totalTrades,
      winRate: totalTrades > 0 ? parseFloat(((winCount / totalTrades) * 100).toFixed(1)) : 0,
      timeline,
      stockRanking,
      monthlyAssets,
    };
  }

  /**
   * [Antigravity-Comment]
   * 현재 월별 자산 스냅샷을 갱신하고 월간 자산 분석 데이터를 반환합니다 (`AssetSnapshotService` 위임).
   * @returns {Promise<Object>} 월별 자산 분석 결과
   */
  static async getMonthlyAssets() {
    return await AssetSnapshotService.recordOrUpdateCurrentSnapshot();
  }

  /**
   * [Antigravity-Comment]
   * 가상 매매 봇들의 수익률 리더보드 순위를 조회합니다 (`virtualEngine` 위임).
   * @returns {Array<Object>} 봇 리더보드 목록
   */
  static getLeaderboard() {
    return virtualEngine.getLeaderboard();
  }

  /**
   * [Antigravity-Comment]
   * 지정된 초기 자본으로 고속 리플레이 백테스트를 실행합니다 (`virtualEngine` 위임).
   * @param {number} seedCapital - 백테스트 초기 자본금 (KRW)
   * @returns {Promise<Object>} 리플레이 테스트 결과
   */
  static async runFastReplayTest(seedCapital) {
    return await virtualEngine.runFastReplayTest(seedCapital);
  }

  /**
   * [Antigravity-Comment]
   * 전진 분석(Walk-Forward) 백테스트를 실행합니다 (`virtualEngine` 위임).
   * @param {Object} [params={}] - 백테스트 파라미터
   * @returns {Promise<Object>} Walk-Forward 검증 결과
   */
  static async runWalkForwardBacktest(params = {}) {
    return await virtualEngine.runWalkForwardBacktest(params);
  }

  /**
   * [Antigravity-Comment]
   * 우수 가상 봇을 실전 매매 후보/운용 상태로 승격합니다 (`virtualEngine` 위임).
   * @param {string} botId - 승격할 봇 ID
   * @returns {Object} 승격 처리 결과
   */
  static promoteToReal(botId) {
    return virtualEngine.promoteToReal(botId);
  }

  /**
   * [Antigravity-Comment]
   * [하이브리드(Flash + Pro) 기반 거래 여부 최종 판단 엔진]
   * - 30분 단위 Flash 종합 판단(단기 속보 뉴스 및 수급)과
   * - 1시간 단위 Pro 심층 분석(거시 지표, 20MA/60MA 이평선 괴리율, 중기 추세)의
   *   로컬 DB(`ai_trade_decisions`) 결과를 불러와 크로스체크(Cross-check/Merge) 후 최종 매수/매도/관망(HOLD) 결정
   * - 주요 안전장치:
   *   1) TTL 컷오프(Flash 90분, Pro 150분) 및 `created_at <= nowIso` 조건으로 만료·미래 결정 누수 차단
   *   2) 최신 `MARKET` 레짐이 `BEARISH_DEFENSE`이면 그 이전에 생성된 오래된 `BUY` 시그널을 `HOLD`로 강제 무효화
   *   3) Ollama 등 `symbol='MARKET'` 단독 저장 시 `avoid_tickers_json`을 방어적 `SELL`로 합성해 허위 만장일치 방지
   *   4) 매도는 합집합(어느 한쪽이라도 SELL이면 방어적 매도), 매수는 교집합(양쪽 모두 BUY일 때만 만장일치 매수) 원칙 적용
   *
   * [서킷 브레이커 & Fallback]
   * - LLM 장애 또는 서킷 브레이커 OPEN 감지 시 fallbackMode = true 플래그를 설정하여
   *   실전 매매 엔진이 순수 퀀트 알고리즘(evaluatePureQuantAlgorithm) 50% 비중 분기 모드로 자동 전환되도록 유도
   *
   * @param {Array<Object>} [candidates=ALL_CANDIDATE_STOCKS] - 평가 대상 후보 종목 목록
   * @param {Object} [options={}] - 평가 옵션 (`db`, `isCircuitOpen`, `nowMs`)
   * @returns {Array<Object>} 종목별 하이브리드 판단 객체 배열 (배열 프로퍼티로 `isCircuitOpen`, `isFallback` 부착)
   */
  static evaluateWithHybridLLM(candidates = ALL_CANDIDATE_STOCKS, { db = getDb(), isCircuitOpen = false, nowMs = Date.now() } = {}) {
    if (!db) return [];

    try {
      // 1. DB에서 유효 TTL 내 최신 Flash(90분) 및 Pro(150분) 결정 조회 (만료된 과거 BUY 및 기준 시각 이후 미래 결정 누수 방지)
      const nowIso = new Date(nowMs).toISOString();
      const flashCutoffIso = new Date(nowMs - 90 * 60 * 1000).toISOString();
      const proCutoffIso = new Date(nowMs - 150 * 60 * 1000).toISOString();
      let latestMarketRegimeRow = null;
      try {
        latestMarketRegimeRow = db.prepare(`
          SELECT market_regime, created_at FROM ai_trade_decisions
          WHERE symbol = 'MARKET' AND created_at <= ?
          ORDER BY id DESC LIMIT 1
        `).get(nowIso) || null;
      } catch (_) {}
      // [Antigravity-Comment] 최신 시장 레짐이 약세 방어(BEARISH_DEFENSE)로 전환된 경우, 전환 시점 이전의 과거 BUY 판단은 모두 HOLD로 무효화
      const bearishMarketTs = latestMarketRegimeRow && String(latestMarketRegimeRow.market_regime || '').toUpperCase() === 'BEARISH_DEFENSE'
        ? Date.parse(latestMarketRegimeRow.created_at || '')
        : NaN;
      const sanitizeStaleBuy = (rows) => {
        if (!Number.isFinite(bearishMarketTs)) return rows;
        return rows.map((r) => {
          const rowTs = Date.parse(r.created_at || '');
          if (String(r.action || '').toUpperCase() === 'BUY' && Number.isFinite(rowTs) && rowTs <= bearishMarketTs) {
            return {
              ...r,
              action: 'HOLD',
              reasoning: `[만료 BUY 무효화: 최신 BEARISH_DEFENSE 레짐 전환] ${r.reasoning || ''}`,
            };
          }
          return r;
        });
      };

      let flashRows = [];
      let proRows = [];
      try {
        flashRows = sanitizeStaleBuy(db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE model_type = 'FLASH'
            AND symbol != 'MARKET'
            AND created_at >= ?
            AND created_at <= ?
            AND id IN (
              SELECT MAX(id) FROM ai_trade_decisions
              WHERE model_type = 'FLASH' AND symbol != 'MARKET' AND created_at >= ? AND created_at <= ?
              GROUP BY symbol
            )
        `).all(flashCutoffIso, nowIso, flashCutoffIso, nowIso) || []);
      } catch (e) {}

      try {
        proRows = sanitizeStaleBuy(db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE model_type = 'PRO'
            AND symbol != 'MARKET'
            AND created_at >= ?
            AND created_at <= ?
            AND id IN (
              SELECT MAX(id) FROM ai_trade_decisions
              WHERE model_type = 'PRO' AND symbol != 'MARKET' AND created_at >= ? AND created_at <= ?
              GROUP BY symbol
            )
        `).all(proCutoffIso, nowIso, proCutoffIso, nowIso) || []);
      } catch (e) {}

      const targetList = Array.isArray(candidates) && candidates.length > 0
        ? candidates
        : ALL_CANDIDATE_STOCKS;

      // 아직 model_type 구분이 축적되지 않은 초기 상태 시 전체 레코드 폴백 (TTL 내)
      if (flashRows.length === 0 && proRows.length === 0) {
        try {
          const fallbackRows = sanitizeStaleBuy(db.prepare(`
            SELECT * FROM ai_trade_decisions
            WHERE symbol != 'MARKET'
              AND created_at >= ?
              AND created_at <= ?
              AND id IN (
                SELECT MAX(id) FROM ai_trade_decisions
                WHERE symbol != 'MARKET' AND created_at >= ? AND created_at <= ?
                GROUP BY symbol
              )
          `).all(proCutoffIso, nowIso, proCutoffIso, nowIso) || []);
          flashRows = fallbackRows;
          proRows = fallbackRows;
        } catch (e) {}
      }

      // 로컬 Ollama(symbol='MARKET' 단독 저장) 구동 시:
      // 1) 한쪽 모델만 종목 행이 있고 다른 쪽은 MARKET 행만 있으면 avoid_tickers만 방어적 SELL로 보강 (허위 자기복제 CONSENSUS 원천 차단)
      // 2) 두 모델 모두 종목 행이 없고 MARKET 행만 유효 TTL 내에 존재하면 MARKET 레짐/avoid_tickers 기반으로 종목 행 합성 (NO_DATA_HOLD 마비 방지)
      const buildRowsFromMarketRow = (marketRow, onlyAvoidTickers = false) => {
        if (!marketRow) return [];
        let avoidSet = new Set();
        try {
          const parsedAvoid = JSON.parse(marketRow.avoid_tickers_json || '[]');
          if (Array.isArray(parsedAvoid)) {
            avoidSet = new Set(parsedAvoid.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean));
          }
        } catch (_) {}
        const synthesized = [];
        for (const t of targetList) {
          const sym = String(t.code || t.symbol || '').trim().toUpperCase();
          if (!sym) continue;
          const isAvoid = avoidSet.has(sym);
          if (onlyAvoidTickers && !isAvoid) continue;
          synthesized.push({
            ...marketRow,
            symbol: sym,
            stock_name: t.name || t.stock_name || sym,
            market: t.market || (sym.length === 6 && /^\d+$/.test(sym) ? 'KR' : 'US'),
            action: isAvoid ? 'SELL' : 'HOLD',
            confidence: Number(marketRow.confidence || 65),
            sentiment_score: isAvoid ? Math.min(-5, Number(marketRow.sentiment_score || -5)) : Number(marketRow.sentiment_score || 0),
            reasoning: isAvoid
              ? `[${marketRow.model_tier || marketRow.model_type} 악재 회피(avoid_tickers) 지정] ${marketRow.reasoning || ''}`
              : `[${marketRow.model_tier || marketRow.model_type} 시장 종합(${marketRow.market_regime || 'NEUTRAL_BOX'})] ${marketRow.reasoning || ''}`,
          });
        }
        return synthesized;
      };

      const bothStockRowsEmpty = flashRows.length === 0 && proRows.length === 0;
      if (flashRows.length === 0) {
        try {
          const flashMarketRow = db.prepare(`
            SELECT * FROM ai_trade_decisions
            WHERE model_type = 'FLASH' AND symbol = 'MARKET' AND created_at >= ? AND created_at <= ?
            ORDER BY id DESC LIMIT 1
          `).get(flashCutoffIso, nowIso);
          if (flashMarketRow) {
            flashRows = buildRowsFromMarketRow(flashMarketRow, !bothStockRowsEmpty);
          }
        } catch (_) {}
      }
      if (proRows.length === 0) {
        try {
          const proMarketRow = db.prepare(`
            SELECT * FROM ai_trade_decisions
            WHERE model_type = 'PRO' AND symbol = 'MARKET' AND created_at >= ? AND created_at <= ?
            ORDER BY id DESC LIMIT 1
          `).get(proCutoffIso, nowIso);
          if (proMarketRow) {
            proRows = buildRowsFromMarketRow(proMarketRow, !bothStockRowsEmpty);
          }
        } catch (_) {}
      }

      // 서킷 브레이커 OPEN 상태이거나 DB에 유효 결정이 전무한 경우 순수 퀀트 Fallback 모드 시그널 반환
      const isFallback = isCircuitOpen || (flashRows.length === 0 && proRows.length === 0);

      const flashMap = new Map(flashRows.map((r) => [r.symbol, r]));
      const proMap = new Map(proRows.map((r) => [r.symbol, r]));

      const hybridDecisions = targetList.map((target) => {
        const code = target.code || target.symbol;
        const name = target.name || target.stock_name || code;
        const market = target.market || (code.length === 6 && /^\d+$/.test(code) ? 'KR' : 'US');
        const isFractional = target.isFractional !== undefined ? !!target.isFractional : market === 'US';

        const flash = flashMap.get(code) || null;
        const pro = proMap.get(code) || null;

        // 서킷 브레이커 OPEN 또는 데이터 부재 시 순수 퀀트 Fallback 모드 객체 생성
        if (isFallback || (!flash && !pro)) {
          return {
            symbol: code,
            name,
            market,
            action: 'HOLD', // LLM 신호 자체는 관망이나 fallbackMode = true로 실전 엔진에 순수 퀀트 분기 유도
            confidence: 50,
            sentimentScore: 0,
            reasoning: isCircuitOpen
              ? '🛡️ LLM 서킷 브레이커(OPEN) 발동으로 순수 퀀트 알고리즘 50% 분할 매매 Fallback 모드가 적용됩니다.'
              : 'Flash 및 Pro 분석 데이터 수집 대기 중 (보수적 관망)',
            related_news: '',
            consensusType: isCircuitOpen ? 'CIRCUIT_OPEN_FALLBACK' : 'NO_DATA_HOLD',
            isFractional,
            fallbackMode: true,
            flashDecision: null,
            proDecision: null,
            evaluatedAt: new Date().toISOString(),
          };
        }

        // 한쪽만 있는 경우 해당 모델 기준으로 안전 할인 적용
        // [Antigravity-Comment] 단일 모델만 유효할 때는 교차 검증 부재를 반영해 확신도에서 5점을 차감(하한 40)
        if (flash && !pro) {
          return {
            symbol: code,
            name,
            market,
            action: flash.action,
            confidence: Math.max(40, Number(flash.confidence || 50) - 5),
            sentimentScore: Number(flash.sentiment_score || 0),
            reasoning: `[Flash 30분 단독 시그널 | Pro 대기] ${flash.reasoning || ''}`,
            related_news: flash.related_news || '',
            consensusType: 'FLASH_ONLY',
            isFractional,
            fallbackMode: false,
            flashDecision: flash,
            proDecision: null,
            evaluatedAt: new Date().toISOString(),
          };
        }

        if (!flash && pro) {
          return {
            symbol: code,
            name,
            market,
            action: pro.action,
            confidence: Math.max(40, Number(pro.confidence || 50) - 5),
            sentimentScore: Number(pro.sentiment_score || 0),
            reasoning: `[Pro 1시간 심층 단독 시그널 | Flash 대기] ${pro.reasoning || ''}`,
            related_news: pro.related_news || '',
            consensusType: 'PRO_ONLY',
            isFractional,
            fallbackMode: false,
            flashDecision: null,
            proDecision: pro,
            evaluatedAt: new Date().toISOString(),
          };
        }

        const flashAction = String(flash.action || 'HOLD').toUpperCase();
        const proAction = String(pro.action || 'HOLD').toUpperCase();
        const flashConf = Number(flash.confidence || 50);
        const proConf = Number(pro.confidence || 50);
        const flashSent = Number(flash.sentiment_score || 0);
        const proSent = Number(pro.sentiment_score || 0);

        let finalAction = 'HOLD';
        let hybridConfidence = 50;
        let hybridSentiment = 0;
        let consensusType = 'NEUTRAL_HOLD';
        let reasoning = '';
        const relatedNews = flash.related_news || pro.related_news || '';

        // =========================================================================
        // [1] 방어적 긴급 매도 (Defensive SELL - 자본 보호 최우선 합집합 원칙)
        // =========================================================================
        if (flashAction === 'SELL' && proAction === 'SELL') {
          finalAction = 'SELL';
          hybridConfidence = Math.min(100, Math.max(flashConf, proConf) + 5);
          hybridSentiment = Math.min(flashSent, proSent);
          consensusType = 'CONSENSUS_SELL';
          reasoning = `🚨 [Flash 30분 속보 악재 ⨉ Pro 1시간 거시 추세 이탈 만장일치 매도] Flash: ${flash.reasoning} | Pro: ${pro.reasoning}`;
        } else if (flashAction === 'SELL' && proAction !== 'SELL') {
          // [Antigravity-Comment] 단기 악재 주도 매도: Flash 가중치 70% + Pro 30%, 최소 확신도 65 보장
          finalAction = 'SELL';
          hybridConfidence = Math.max(65, Math.round(flashConf * 0.7 + proConf * 0.3));
          hybridSentiment = Math.min(flashSent, -3.0);
          consensusType = 'FLASH_DEFENSIVE_SELL';
          reasoning = `⚡ [Flash 30분 단기 악재 긴급 매도 권고] ${flash.reasoning} (Pro 심층 의견: ${proAction}, 중기 이평선 지지 여부와 별개로 단기 악재 리스크 선제 차단)`;
        } else if (proAction === 'SELL' && flashAction !== 'SELL') {
          // [Antigravity-Comment] 중기 거시 추세 붕괴 매도: Pro 가중치 75% + Flash 25%, 최소 확신도 65 보장
          finalAction = 'SELL';
          hybridConfidence = Math.max(65, Math.round(proConf * 0.75 + flashConf * 0.25));
          hybridSentiment = Math.min(proSent, -3.0);
          consensusType = 'PRO_MACRO_SELL';
          reasoning = `🏛️ [Pro 1시간 거시 퀀트 추세 붕괴 매도 권고] ${pro.reasoning} (Flash 단기 의견: ${flashAction}, 단기 반등 소음 배제 및 중기 리스크 방어 청산)`;
        }
        // =========================================================================
        // [2] 보수적 교집합 매수 (Conservative Consensus BUY - 만장일치 우선 원칙)
        // =========================================================================
        else if (flashAction === 'BUY' && proAction === 'BUY') {
          // [Antigravity-Comment] 만장일치 매수: Pro 비중(55%)을 Flash(45%)보다 높게 반영하고 합의 보너스 +5 가산
          finalAction = 'BUY';
          hybridConfidence = Math.min(100, Math.round(flashConf * 0.45 + proConf * 0.55) + 5);
          hybridSentiment = parseFloat((flashSent * 0.4 + proSent * 0.6).toFixed(1));
          consensusType = 'CONSENSUS_BUY';
          reasoning = `💎 [Flash 30분 속보 호재 ⨉ Pro 1시간 거시 심층 퀀트 만장일치 매수] Flash: ${flash.reasoning} | Pro: ${pro.reasoning}`;
        }
        // =========================================================================
        // [3] 의견 엇갈림 (Divergence - 한쪽 BUY, 다른쪽 HOLD)
        // =========================================================================
        else if (flashAction === 'BUY' && proAction === 'HOLD') {
          finalAction = 'HOLD';
          hybridConfidence = Math.round(flashConf * 0.4 + proConf * 0.6);
          hybridSentiment = parseFloat((flashSent * 0.4 + proSent * 0.6).toFixed(1));
          consensusType = 'FLASH_ALONE_HOLD';
          reasoning = `⚠️ [단기 호재 vs 거시 관망 엇갈림] Flash 30분 속보 호재(확신도 ${flashConf}%)가 포착되었으나, Pro 1시간 심층 분석(확신도 ${proConf}%)이 거시 관망(HOLD)을 권고하여 보수적 자본 보호를 위해 신규 매수를 유보하고 관망(HOLD)합니다.`;
        } else if (proAction === 'BUY' && flashAction === 'HOLD') {
          finalAction = 'HOLD';
          hybridConfidence = Math.round(proConf * 0.55 + flashConf * 0.45);
          hybridSentiment = parseFloat((proSent * 0.6 + flashSent * 0.4).toFixed(1));
          consensusType = 'PRO_ALONE_HOLD';
          reasoning = `⏳ [거시 유망 vs 단기 수급 미확인 엇갈림] Pro 1시간 심층 퀀트(확신도 ${proConf}%)는 중기 상승 추세를 지지하나, Flash 30분 단기 수급 모멘텀(확신도 ${flashConf}%)이 미확인 상태이므로 안전한 분할 타점 형성을 위해 관망(HOLD)합니다.`;
        }
        // =========================================================================
        // [4] 둘 다 HOLD (Neutral HOLD)
        // =========================================================================
        else {
          finalAction = 'HOLD';
          hybridConfidence = Math.round(flashConf * 0.5 + proConf * 0.5);
          hybridSentiment = parseFloat(((flashSent + proSent) / 2).toFixed(1));
          consensusType = 'NEUTRAL_HOLD';
          reasoning = `⚖️ [방향성 탐색 중립 관망] Flash(30분)와 Pro(1시간) 양대 모델 모두 뚜렷한 모멘텀 없이 중립 지지선을 테스트 중이므로 관망(HOLD)을 유지합니다.`;
        }

        return {
          symbol: code,
          name,
          market,
          action: finalAction,
          confidence: hybridConfidence,
          sentimentScore: hybridSentiment,
          reasoning,
          related_news: relatedNews,
          consensusType,
          isFractional,
          fallbackMode: false,
          flashDecision: {
            action: flashAction,
            confidence: flashConf,
            sentimentScore: flashSent,
            reasoning: flash.reasoning || '',
          },
          proDecision: {
            action: proAction,
            confidence: proConf,
            sentimentScore: proSent,
            reasoning: pro.reasoning || '',
          },
          evaluatedAt: new Date().toISOString(),
        };
      });

      // 배열에 서킷 브레이커/Fallback 상태 속성 부착
      hybridDecisions.isCircuitOpen = !!isCircuitOpen;
      hybridDecisions.isFallback = isFallback;
      return hybridDecisions;
    } catch (err) {
      // [Antigravity-Comment] DB 조회나 파싱 중 예기치 않은 오류 시 전 종목 HOLD + ERROR_FALLBACK으로 안전 전환해 매매 중단 및 오매수 방지
      console.warn('[TradeService] evaluateWithHybridLLM 예외 발생 -> Fallback 모드 전환:', err.message);
      const fallbackList = ALL_CANDIDATE_STOCKS.map((stock) => ({
        symbol: stock.code,
        name: stock.name,
        market: stock.market,
        action: 'HOLD',
        confidence: 50,
        sentimentScore: 0,
        reasoning: `🛡️ 하이브리드 LLM 예외(${err.message})로 인해 순수 퀀트 Fallback 모드로 안전 전환됩니다.`,
        related_news: '',
        consensusType: 'ERROR_FALLBACK',
        isFractional: !!stock.isFractional,
        fallbackMode: true,
        evaluatedAt: new Date().toISOString(),
      }));
      fallbackList.isCircuitOpen = true;
      fallbackList.isFallback = true;
      return fallbackList;
    }
  }

  /**
   * [Antigravity-Comment]
   * [Fallback 전용] LLM 서킷 브레이커 차단(OPEN) 또는 예외 발생 시 순수 퀀트 모드 전환
   * - 실전 담당 봇(`is_real_running = 1`)의 `evaluatePureQuantAlgorithm()` 점수만으로 매매 판단
   * - `ACTION = pureAlgorithmResult.shouldBuy ? 'BUY' : 'HOLD'`
   * - 주문 금액은 평소 배정 예산의 50% 수준(`budgetMultiplier: 0.5`)으로 축소하여 리스크를 제한합니다.
   *
   * @param {Object} params - 퀀트 폴백 평가 파라미터
   * @param {Object} params.bot - 실행 대상 봇 레코드
   * @param {Array<Object>} [params.candidateQuotes=[]] - 후보 종목 현재가/지표 시세 배열
   * @param {number} [params.budgetMultiplier=0.5] - 기본 예산 대비 축소 승수 (기본 0.5 = 50%)
   * @returns {Array<Object>} 순수 퀀트 기반 매매 시그널 목록
   */
  static evaluatePureQuantFallback({ bot, candidateQuotes = [], budgetMultiplier = 0.5 }) {
    if (!bot || !Array.isArray(candidateQuotes) || candidateQuotes.length === 0) {
      return [];
    }

    return candidateQuotes.map((quote) => {
      const pureResult = evaluatePureQuantAlgorithm(bot, quote);
      const shouldBuy = Boolean(pureResult && pureResult.shouldBuy);
      const action = shouldBuy ? 'BUY' : 'HOLD';
      const confidence = pureResult?.score ? Number(pureResult.score) : (shouldBuy ? 80 : 35);
      const symbol = quote.code || quote.symbol;

      return {
        symbol,
        name: quote.name || symbol,
        market: quote.market || (symbol && symbol.length === 6 && /^\d+$/.test(symbol) ? 'KR' : 'US'),
        action,
        confidence,
        sentimentScore: 0,
        reasoning: `[🛡️순수퀀트 Fallback 모드 (예산 ${Math.round(budgetMultiplier * 100)}%)] ${pureResult?.reason || '순수 알고리즘 지표 판정'}`,
        related_news: '',
        consensusType: 'PURE_QUANT_FALLBACK',
        isFractional: quote.isFractional !== undefined ? !!quote.isFractional : quote.market === 'US',
        fallbackMode: true,
        budgetMultiplier,
        pureAlgorithmResult: pureResult,
        evaluatedAt: new Date().toISOString(),
      };
    });
  }
}
