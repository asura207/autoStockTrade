import { getActiveSymbolCooldown } from '../../common/pre_trade_guard.mjs';
import { confirmedQuantity, fillDetails, needsReconciliation } from "../../common/order_fill.mjs";
/**
 * AI 즉시 매수 실전 주문 실행기 (order_intents + Pre-Trade Guard + 원장 기록)
 */
import { runTransaction } from "../../db/index.mjs";
import { tossClient } from "../market_service.mjs";
import { executeProtectedRealOrder } from "../trade_service.mjs";
import { BotService } from "../bot_service.mjs";
import { NotificationService } from "../../common/notification_service.mjs";
import { calculateOrderBuyFee, openTradeAndPosition } from "../../common/trade_ledger.mjs";
import { createOrderIntent, updateOrderIntentStatus, hasActiveOrderIntent, isTimeoutError } from "../../common/risk_guard.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";
import { metricsCollector } from "../../common/metrics_collector.mjs";

/**
 * [Antigravity-Comment]
 * AI 추천 실전 매수 주문을 `order_intents` 중복 방지 가드 및 DB 트랜잭션 원장 동기화와 함께 안전하게 실행한다.
 *
 * 실행 흐름:
 * 1) 60초 내 동일 `(botId, symbol, BUY)` 진행 중 주문 의도가 있으면 `duplicateIntentBlocks` 메트릭 증가 후 차단
 * 2) `createOrderIntent()` 생성 후 `executeProtectedRealOrder()`로 브로커 주문 전송
 * 3) 실패/타임아웃 시 `order_intents` 상태를 `TIMEOUT_UNKNOWN` 또는 `FAILED`로 마킹
 * 4) 체결 성공 시 단일 DB 트랜잭션 안에서 포지션/거래원장 개설(`openTradeAndPosition`), 봇 가용원화 차감,
 *    `order_intents` 확정(`CONFIRMED`)을 원자적으로 처리 (실패 시 `LEDGER_SYNC_FAILED` 마킹 및 재발생)
 * 5) 계좌 잔고 메모리 캐시 갱신, 활성 실전 봇 예산 재동기화, 알림 발송, `dashboardEventBus` 이벤트 발행
 *
 * @param {object} params - 주문 대상 봇·종목·수량/금액·예산·환율·잔고 객체
 * @returns {Promise<object>} 브로커 주문 결과에 `symbol`, `mode: 'REAL'`, `isFractional`을 병합한 객체
 */
export async function executeAiRealBuyWithIntent({
  db = getDb(),
  bot,
  stock,
  market,
  qty,
  orderAmount = null,
  price,
  orderBudgetKrw,
  exchangeRate = null,
  tossBal = null,
  buyReason,
  isFractional = false,
  nowIso = new Date().toISOString(),
}) {
  const botId = bot?.bot_id;
  const nowMs = Date.parse(nowIso) || Date.now();
  // [Antigravity-Comment] 동일 봇·종목에 대한 60초 이내 중복 실전 매수 요청을 order_intents 기반으로 차단
  if (getActiveSymbolCooldown(stock.code, { db, nowMs })) throw new Error(`[${stock.code}] 재진입 쿨다운 활성`);
  if (hasActiveOrderIntent(db, { botId, symbol: stock.code, side: 'BUY', windowSec: 60, nowMs })) {
    metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
    throw new Error(`[${stock.code} BUY] 60초 내 진행 중인 주문 의도(order_intents)가 존재하여 중복 AI 실전 매수를 차단합니다.`);
  }
  const intent = createOrderIntent(db, {
    botId,
    symbol: stock.code,
    side: 'BUY',
    market,
    requestedQty: isFractional ? 0 : qty,
    requestedAmountKrw: orderBudgetKrw,
    reason: buyReason,
    nowIso,
  });

  const orderPayload = {
    db,
    bot,
    stock: { ...stock, code: stock.code, market, current_price: price, exchangeRate },
    symbol: stock.code,
    side: 'BUY',
    orderType: 'MARKET',
    market,
    price,
    orderBudgetKrw,
    exchangeRate,
    brokerBalance: tossBal,
    reason: buyReason,
    clientOrderId: intent.clientOrderId,
    nowIso,
  };
  if (orderAmount !== null && orderAmount !== undefined) {
    orderPayload.orderAmount = orderAmount;
  } else {
    orderPayload.qty = qty;
  }

  let orderRes;
  try {
    orderRes = await executeProtectedRealOrder(orderPayload);
  } catch (err) {
    updateOrderIntentStatus(db, intent.clientOrderId, {
      status: isTimeoutError(err) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
      errorMsg: err.message,
      nowIso,
    });
    throw err;
  }

  if (needsReconciliation(orderRes) || orderRes.success === false) {
    const failMsg = orderRes?.message || 'AI 실전 매수 주문 실패';
    updateOrderIntentStatus(db, intent.clientOrderId, {
      status: needsReconciliation(orderRes) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
      ...fillDetails(orderRes),
      brokerOrderId: orderRes?.orderId,
      errorMsg: failMsg,
      nowIso,
    });
    throw new Error(failMsg);
  }

  const actualPrice = Number(orderRes.executionPrice) > 0
    ? Math.round(Number(orderRes.executionPrice))
    : price;
  const actualQty = confirmedQuantity(orderRes);
  const actualAmountKrw = Math.round(actualPrice * actualQty);
  const fee = calculateOrderBuyFee(actualAmountKrw, stock.code, market);
  const orderId = orderRes.orderId || `TORD_${Date.now()}`;
  const deductCost = actualAmountKrw + fee;

  // [Antigravity-Comment] 체결 완료 후 원장 기록, 봇 가용원화 차감, 주문 의도 CONFIRMED 전이를 하나의 트랜잭션으로 묶어 부분 반영 방지
  try {
    const txFn = () => {
      openTradeAndPosition(db, {
        botId,
        tradeMode: 'REAL',
        stockCode: stock.code,
        stockName: stock.name,
        orderNo: orderId,
        price: actualPrice,
        qty: actualQty,
        amount: actualAmountKrw,
        buyFee: fee,
        buyDate: nowIso,
        highestPrice: actualPrice,
        buyReason,
      });
      const aiBuyMsg = `[🐍 Python 실전매수(AI)] ${stock.name} (${Math.round(actualAmountKrw).toLocaleString()}원)`;
      db.prepare(`
        UPDATE bots
        SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
            real_status_msg = ?,
            last_status_msg = ?,
            updated_at = ?
        WHERE bot_id = ?
      `).run(deductCost, deductCost, aiBuyMsg, aiBuyMsg, nowIso, botId);
      updateOrderIntentStatus(db, intent.clientOrderId, {
        status: 'CONFIRMED',
        ...fillDetails(orderRes),
        brokerOrderId: orderId,
        nowIso,
        rethrow: true,
      });
    };
    if (typeof db.transaction === 'function') {
      db.transaction(txFn)();
    } else {
      runTransaction(txFn);
    }
  } catch (txErr) {
    updateOrderIntentStatus(db, intent.clientOrderId, {
      status: 'LEDGER_SYNC_FAILED',
      ...fillDetails(orderRes),
      brokerOrderId: orderId,
      errorMsg: `AI 실전 매수 체결 후 원장 기록 실패: ${txErr.message}`,
      nowIso,
    });
    txErr.isLedgerSyncFailed = true;
    throw txErr;
  }

  // 실계좌 잔고 객체가 전달된 경우 메모리상의 가용 달러/원화를 즉시 차감해 후속 봇 동기화 오차를 줄임
  if (tossBal && !tossBal.isMock) {
    const usdRate = Number(exchangeRate || tossBal.usdRate || 1345);
    const spentUsd = actualAmountKrw / usdRate;
    if (market === 'US' && tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= spentUsd) {
      tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd) - spentUsd).toFixed(2)));
    } else if (tossBal.availableCash !== undefined) {
      tossBal.availableCash = Math.max(0, Number(tossBal.availableCash) - deductCost);
    }
  }
  try { BotService.syncActiveRealBotsAvailableKrw(db, tossBal); } catch (_) {}

  try {
    const aiDecisionCutoffIso = new Date((Date.parse(nowIso) || Date.now()) - 2 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
      .run(orderId, stock.code, aiDecisionCutoffIso);
  } catch (_) {}

  try {
    NotificationService.notifyRealTrade({
      botName: bot?.name,
      botNickname: bot?.nickname,
      side: 'BUY',
      stockName: stock.name,
      stockCode: stock.code,
      price: actualPrice,
      qty: actualQty,
      amount: actualAmountKrw,
      reason: buyReason,
      orderId,
    });
  } catch (_) {}

  try {
    dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', botId, symbol: stock.code });
    dashboardEventBus.publish('positions_updated', { mode: 'REAL', botId });
    dashboardEventBus.publish('bots_updated', { reason: 'ai_real_buy', botId });
  } catch (_) {}

  return { ...orderRes, symbol: stock.code, mode: 'REAL', isFractional };
}

// [Antigravity-Comment] 공통 LLM 모듈의 시장 레짐 정규화 유틸리티를 외부 서비스/테스트에서 재사용할 수 있도록 재수출
