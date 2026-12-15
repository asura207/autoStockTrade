import { selectEntryQuotes } from '../../common/quote_safety.mjs';
import { entryLimits, signalBatch } from '../../common/strategy_controls.mjs';
import { confirmedQuantity, fillDetails, needsReconciliation } from "../../common/order_fill.mjs";
/**
 * Track B 실전 매매 통합 파이프라인 (Phase B-1 보유 포지션 청산 + Phase B-2 신규 매수 Soft Regime Routing)
 */
import { tossClient } from "../market_service.mjs";
import { syncActiveRealBotsAvailableKrw } from "../bot_service.mjs";
import { pythonBridge, executeProtectedRealOrder } from "../trade_service.mjs";
import {
  checkAndTriggerDailyKillSwitch,
  registerSymbolCooldown,
  reconcileLocalWithBroker,
} from "../../common/pre_trade_guard.mjs";
import {
  parseBotConfig,
  evaluatePureQuantAlgorithm,
  evaluatePureQuantExit,
  calculateDynamicPositionSize,
  getBotStrategyFamily,
  createMarketBreadthLookup,
  validateUsExtendedLiquidity,
} from "../../common/quant_algorithms.mjs";
import { evaluateRegimeGateForNewEntry } from "../ai_service.mjs";
import { NotificationService } from "../../common/notification_service.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";
import {
  evaluateDailyKillSwitch,
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  reconcileTimeoutOrderIntents,
  isTimeoutError,
} from "../../common/risk_guard.mjs";
import {
  isUsSymbol,
  calculateOrderSellCosts,
  closeTradeAndPosition,
} from "../../common/trade_ledger.mjs";
import {
  getUsMarketSessionStatus,
  calculateUsLimitPrice,
  loadUs23hSettings,
} from "../../common/market_session.mjs";
import {
  withDbTransaction,
  markRecentRealExecution,
  updateRealBotIdleStatus,
  getRealOrderCooldown,
  handleRealOrderFailureCooldown,
} from "./real_order_state.mjs";
import { resolveUsSessionForTrading, executeDefaultPriorityRealBuy } from "./real_buy_executor.mjs";

export async function runRealTradingTrackWithSoftRouting({
  db,
  allBots = [],
  activeRealBots = null,
  enrichedCandidates = [],
  candidateQuotes = null,
  marketStatus = null,
  regimeInfo = null,
  tossBal = null,
  usMarket = null,
  latestHybridDecisions = [],
  evaluateGateFn = evaluateRegimeGateForNewEntry,
  executeRealSellOrder = null,
  executeRealBuyOrderWithPriority = null,
  nowIso = new Date().toISOString(),
  entryClock = () => Date.parse(nowIso),
}) {
  const quotes = candidateQuotes || enrichedCandidates || [];
  const botMap = new Map(allBots.map((b) => [b.bot_id, b]));
  const resolvedActiveRealBots = Array.isArray(activeRealBots)
    ? activeRealBots
    : allBots.filter((b) => Number(b.is_real_selected) === 1 && Number(b.is_real_running) === 1);

  // [Antigravity-Comment] 봇별 장외 청산 대기 문구 및 사이클 실행 이벤트 누적 컬렉션
  const pendingBotSellMsgs = new Map();
  const exitEvents = [];
  const entryEvents = [];
  const closedOwnerBotIds = new Set();

  // 타임아웃 미확정 실전 주문(TIMEOUT_UNKNOWN)이 존재할 경우 브로커/잔고 대사 선행 수행
  try {
    await reconcileTimeoutOrderIntents(db, {
      tossBal,
      orderStatusFn: process.env.AUTOSTOCK_TEST_MODE === '1'
        ? null
        : (intent) => pythonBridge.getOrderStatus({ clientOrderId: intent.client_order_id, orderId: intent.broker_order_id }),
      nowIso,
    });
  } catch (_) {}

  // =========================================================================
  // [Phase B-1: Position Stickiness & Orphan Protection]
  // 선택/가동 여부와 무관하게 모든 REAL OPEN 포지션을 원 소유 봇의 청산 공식으로 감시
  // =========================================================================
  const allOpenRealPositions = db.prepare(`
    SELECT * FROM bot_positions
    WHERE trade_mode = 'REAL' AND status = 'OPEN'
    ORDER BY id ASC
  `).all();

  for (const pos of allOpenRealPositions) {
    const ownerBot = botMap.get(pos.bot_id) || allBots[0];
    if (!ownerBot) continue;

    const quote = quotes.find((c) => c.code === pos.stock_code) || null;
    const holdingItem = tossBal?.holdings?.find((h) => h.stockCode === pos.stock_code);
    if (!holdingItem && quote?.isMock) {
      continue;
    }
    const curPrice = Number(holdingItem?.currentPrice || quote?.current_price || quote?.currentPrice || pos.avg_buy_price);
    const returnPct = holdingItem?.unrealizedProfitPct !== undefined
      ? Number(holdingItem.unrealizedProfitPct)
      : (pos.avg_buy_price > 0 ? ((curPrice - pos.avg_buy_price) / pos.avg_buy_price) * 100 : 0);

    const exitQuote = quote && !quote.isMock
      ? { ...quote, current_price: Number(quote.current_price || quote.currentPrice || curPrice), isMock: false }
      : { current_price: curPrice, isMock: false };

    // 원 소유 봇(pos.bot_id)의 정통 퀀트 청산 + 트레일링 스탑 + ATR 적응형 손절 판정 (LLM 시황/교체로 강제 청산 금지)
    const exitEval = evaluatePureQuantExit(ownerBot, pos, exitQuote, { fastCycleEnabled: false, adaptiveAtrStop: true });

    if (exitEval.highestPrice > (pos.highest_price || 0) || (exitEval.trailingActive ? 1 : 0) !== (pos.trailing_active || 0)) {
      db.prepare("UPDATE bot_positions SET highest_price = ?, trailing_active = ? WHERE id = ?")
        .run(exitEval.highestPrice, exitEval.trailingActive ? 1 : 0, pos.id);
    }

    if (!exitEval.shouldExit) {
      const curMsg = String(ownerBot.real_status_msg || '');
      const needsStickinessReset =
        Number(ownerBot.is_real_selected) === 0 &&
        !pendingBotSellMsgs.has(ownerBot.bot_id) &&
        (curMsg.includes('청산대기:') || (!curMsg.includes('청산 대기 중') && !curMsg.includes('주간 로테이션')));
      if (needsStickinessReset) {
        const waitHoldMsg = '청산 대기 중 (보유 포지션 자동 관리)';
        try {
          db.prepare("UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?")
            .run(waitHoldMsg, waitHoldMsg, nowIso, ownerBot.bot_id);
          ownerBot.real_status_msg = waitHoldMsg;
          ownerBot.last_status_msg = waitHoldMsg;
          dashboardEventBus.publish('bots_updated', { reason: 'stickiness_status_changed', botId: ownerBot.bot_id });
        } catch (_) {}
      }
      continue;
    }

    const sellReason = `실전 ${exitEval.exitReason || '원칙 청산'}`;
    const isKr = /^[0-9]/.test(pos.stock_code);
    const isFractionalPos = !isKr && (Number(pos.qty) < 1 || (Number(pos.qty) % 1 !== 0));
    const nowMs = Date.parse(nowIso) || Date.now();
    const sellUs23hSettings = loadUs23hSettings(db);
    const sellUsSession = !isKr ? resolveUsSessionForTrading(usMarket, sellUs23hSettings, nowMs) : null;

    // 장운영 시간 확인 (미국 23시간 세션: 점검/전환/주말은 매도 대기, 소수점은 09:30~15:00 ET만 즉시 매도)
    if (!isKr && sellUsSession && ((isFractionalPos && !sellUsSession.canTradeFractional) || (!isFractionalPos && !sellUsSession.canSellUnit))) {
      const waitSellText = `청산대기: ${pos.stock_name} ${pos.qty}주 (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
      pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
      continue;
    }

    const krPhase = marketStatus?.kr?.phase || marketStatus?.phase;
    if (isKr && krPhase && krPhase !== 'REGULAR') {
      const waitSellText = `청산대기: ${pos.stock_name} ${pos.qty}주 (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
      pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
      continue;
    }

    if (!executeRealSellOrder && getRealOrderCooldown('API_429', nowMs)) {
      continue;
    }

    if (!executeRealSellOrder && hasActiveOrderIntent(db, { botId: ownerBot.bot_id, symbol: pos.stock_code, side: 'SELL', windowSec: 60, nowMs })) {
      metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
      continue;
    }

    let sellIntent = null;
    let sellLedgerCommitted = false;
    try {
      const posQty = Number(pos.qty || 0);
      const posBuyAmt = Number(pos.buy_amount || 0);
      const useExtendedSellLimit = Boolean(!isKr && !isFractionalPos && sellUsSession?.isExtended);
      const sellFxRate = Number(exitQuote.exchangeRate || usMarket?.exchangeRate || 1345);
      const sellCurUsd = Number(exitQuote.currentPriceUsd || (sellFxRate > 0 ? curPrice / sellFxRate : 0));
      const sellLimitPrice = useExtendedSellLimit
        ? calculateUsLimitPrice(
            'SELL',
            { ...exitQuote, currentPriceUsd: sellCurUsd },
            Math.max(0.5, Number(sellUs23hSettings.us_extended_limit_buffer_pct ?? 0.35))
          )
        : null;
      if (!executeRealSellOrder) {
        sellIntent = createOrderIntent(db, {
          botId: ownerBot.bot_id,
          symbol: pos.stock_code,
          side: 'SELL',
          market: isKr ? 'KR' : 'US',
          requestedQty: posQty,
          requestedAmountKrw: Math.round(curPrice * posQty),
          nowIso,
        });
      }
      const orderRes = executeRealSellOrder
        ? await executeRealSellOrder({
            ownerBot,
            bot: ownerBot,
            pos,
            curPrice,
            returnPct,
            exitEval,
            reason: sellReason,
          })
        : await executeProtectedRealOrder({
            db,
            bot: ownerBot,
            stock: exitQuote,
            symbol: pos.stock_code,
            side: 'SELL',
            orderType: useExtendedSellLimit ? 'LIMIT' : 'MARKET',
            limitPrice: sellLimitPrice,
            sessionCode: sellUsSession?.session || '',
            timeoutSec: useExtendedSellLimit ? sellUs23hSettings.us_limit_order_timeout_sec : null,
            market: isKr ? 'KR' : 'US',
            qty: posQty,
            price: curPrice,
            brokerBalance: tossBal,
            reason: sellReason,
            pos,
            clientOrderId: sellIntent?.clientOrderId,
            nowIso,
          });

      // [Antigravity-Comment] 주문 전 검증 단계에서 이미 실계좌 미보유(외부 수동 청산)로 정리된 경우 봇 정리 대상에만 추가하고 종료
      if (orderRes?.externallyClosed) {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'CONFIRMED',
            brokerOrderId: 'EXTERNAL_MANUAL_CLOSE',
            nowIso,
          });
        }
        closedOwnerBotIds.add(ownerBot.bot_id);
        continue;
      }

      if (needsReconciliation(orderRes)) {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'TIMEOUT_UNKNOWN',
            ...fillDetails(orderRes),
            brokerOrderId: orderRes?.orderId || null,
            errorMsg: orderRes?.message || '자동 매도 체결 미확정 — 원장 기록 보류 및 대사 대기',
            nowIso,
          });
        }
        continue;
      }
      if (orderRes && orderRes.success === false) {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes.message || '실전 매도 거부',
            nowIso,
          });
        }
        const failSellMsg = String(orderRes.message || '');
        handleRealOrderFailureCooldown(isKr ? 'KR' : 'US', pos.stock_code, failSellMsg, nowMs, 'SELL');
        const isInsufficientSellQtyFail = failSellMsg.includes('insufficient-sellable-quantity') || failSellMsg.includes('매도 가능 수량이 부족');
        if (isInsufficientSellQtyFail) {
          if (String(pos.order_no || '').startsWith('TOSS_SYNC_')) {
            try {
              withDbTransaction(db, () => {
                closeTradeAndPosition(db, {
                  positionId: pos.id,
                  tradeId: pos.trade_id,
                  sellOrderNo: `DUP_CLEANUP_${Date.now()}`,
                  sellPrice: Number(pos.avg_buy_price || 0),
                  sellQty: Number(pos.qty || 0),
                  sellAmount: Number(pos.buy_amount || 0),
                  sellDate: nowIso,
                  feeAndTax: Number(pos.buy_fee || 0),
                  profitKrw: 0,
                  profitPct: 0,
                  sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
                });
              });
              closedOwnerBotIds.add(ownerBot.bot_id);
            } catch (_) {}
          } else {
            try {
              await reconcileLocalWithBroker({
                db,
                fetchBalanceFn: (opts) => tossClient.getAccountBalance(opts),
                forceRefresh: true,
                isManual: true,
                nowIso,
                onReconciled: (d, bal) => syncActiveRealBotsAvailableKrw(d, bal),
              });
            } catch (_) {}
          }
        }
        continue;
      }
      const resolvedSellQty = Math.min(posQty, confirmedQuantity(orderRes));
      const isPartialFill = resolvedSellQty < posQty - 1e-6;
      const executionPrice = Number(orderRes?.executionPrice || curPrice);
      const soldRatio = posQty > 0 ? (resolvedSellQty / posQty) : 1;
      const soldBuyAmt = Math.round(posBuyAmt * soldRatio);
      const soldBuyFee = Math.round(Number(pos.buy_fee || 0) * soldRatio);
      const sellAmount = Math.round(executionPrice * resolvedSellQty);
      const { totalSellCosts } = calculateOrderSellCosts(sellAmount, pos.stock_code, isKr ? 'KR' : 'US');
      const feeAndTax = totalSellCosts + soldBuyFee;
      const profitKrw = (sellAmount - soldBuyAmt) - feeAndTax;
      const profitPct = soldBuyAmt > 0 ? parseFloat(((profitKrw / soldBuyAmt) * 100).toFixed(2)) : 0;

      if (isPartialFill && orderRes?.orderStatus !== "PARTIAL_CANCELLED" && orderRes?.orderId && typeof pythonBridge?.cancelOrder === 'function') {
        try {
          await pythonBridge.cancelOrder({ orderId: orderRes.orderId, clientOrderId: sellIntent?.clientOrderId || '' });
        } catch (_) {}
      }

      // [Antigravity-Comment] 테스트 훅(`executeRealSellOrder`)이 자체 DB를 갱신하지 않은 경우에만 원장 청산 트랜잭션 실행
      if (!orderRes?.handledDb) {
        try {
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: orderRes?.orderId || `TORD_S_${Date.now()}`,
              sellPrice: executionPrice,
              sellQty: resolvedSellQty,
              sellAmount,
              sellDate: nowIso,
              feeAndTax,
              profitKrw,
              profitPct,
              sellReason: isPartialFill ? `${sellReason} (부분체결 ${resolvedSellQty}/${posQty})` : sellReason,
              allowPartial: isPartialFill,
            });
            if (sellIntent) {
              updateOrderIntentStatus(db, sellIntent.clientOrderId, {
                status: 'CONFIRMED',
                ...fillDetails(orderRes),
                brokerOrderId: orderRes?.orderId || sellIntent.clientOrderId,
                nowIso,
                rethrow: true,
              });
            }
          });
          sellLedgerCommitted = true;
        } catch (txErr) {
          if (sellIntent) {
            updateOrderIntentStatus(db, sellIntent.clientOrderId, {
              status: 'LEDGER_SYNC_FAILED',
              ...fillDetails(orderRes),
              brokerOrderId: orderRes?.orderId || sellIntent.clientOrderId,
              errorMsg: `매도 체결 후 원장 기록 실패: ${txErr.message}`,
              nowIso,
            });
          }
          txErr.isLedgerSyncFailed = true;
          throw txErr;
        }
      } else {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'CONFIRMED',
            ...fillDetails(orderRes),
            brokerOrderId: orderRes?.orderId || sellIntent.clientOrderId,
            nowIso,
          });
        }
        sellLedgerCommitted = true;
      }

      if (tossBal && !tossBal.isMock) {
        const netProceedsKrw = Math.max(0, sellAmount - totalSellCosts);
        if (isKr && tossBal.availableCash !== undefined) {
          tossBal.availableCash = Number(tossBal.availableCash || 0) + netProceedsKrw;
        } else if (!isKr && tossBal.availableUsd !== undefined) {
          const usdRate = Number(tossBal.usdRate || usMarket?.exchangeRate || 1345);
          if (usdRate > 0) {
            tossBal.availableUsd = Number(tossBal.availableUsd || 0) + (netProceedsKrw / usdRate);
          }
        }
        // 동일 사이클 내 중복 포지션 422 매도 방지: 메모리상 tossBal.holdings에서도 매도 수량 즉시 차감
        if (Array.isArray(tossBal.holdings)) {
          const soldCode = String(pos.stock_code || '').toUpperCase();
          tossBal.holdings = tossBal.holdings
            .map((h) => {
              const hCode = String(h?.stockCode || h?.symbol || '').toUpperCase();
              if (hCode !== soldCode) return h;
              const nextQty = Math.max(0, Number(h.qty || 0) - resolvedSellQty);
              return nextQty > 0.000001 ? { ...h, qty: nextQty } : null;
            })
            .filter(Boolean);
        }
      }

      if (!isPartialFill) closedOwnerBotIds.add(ownerBot.bot_id);
      // 1.2 손절 청산 시 손절 쿨다운(기본 60분), 일반 청산 시 5분 재진입 쿨다운 영속 등록
      try {
        const isStopLossExit = profitKrw < 0 || /손절|칼손절|stoploss/i.test(sellReason);
        registerSymbolCooldown(
          pos.stock_code,
          sellReason,
          ownerBot.bot_id,
          null,
          { isStopLoss: isStopLossExit, db, nowMs }
        );
      } catch (_) {}
      exitEvents.push({
        botId: ownerBot.bot_id,
        stockCode: pos.stock_code,
        reason: sellReason,
        profitKrw,
        profitPct,
      });

      const sellStatusMsg = `[🐍 Python 실전매도(${ownerBot.nickname})] ${pos.stock_name} ${resolvedSellQty}주 @ ${executionPrice.toLocaleString()}원 (${profitPct >= 0 ? '+' : ''}${profitPct}%, 이유: ${sellReason})`;
      ownerBot.real_status_msg = sellStatusMsg;
      markRecentRealExecution(ownerBot.bot_id, nowMs);
      try {
        db.prepare("UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?").run(
          sellStatusMsg,
          `[🐍 Python 실전매도] ${pos.stock_name} ${isPartialFill ? "부분 매도" : "매도 완료"}`,
          nowIso,
          ownerBot.bot_id
        );
      } catch (_) {}

      try {
        const sellDecisionCutoffIso = new Date((Date.parse(nowIso) || Date.now()) - 2 * 60 * 60 * 1000).toISOString();
        db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL_SELL' WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)").run(pos.stock_code, sellDecisionCutoffIso);
      } catch (_) {}

      if (!executeRealSellOrder) {
        try {
          NotificationService.notifyRealTrade({
            botName: ownerBot.name,
            botNickname: ownerBot.nickname,
            side: 'SELL',
            stockName: pos.stock_name,
            stockCode: pos.stock_code,
            price: executionPrice,
            qty: resolvedSellQty,
            amount: sellAmount,
            profitKrw,
            profitPct,
            reason: sellReason,
            orderId: orderRes?.orderId,
          });
        } catch (_) {}
      }
    } catch (err) {
      if (err?.isLedgerSyncFailed || sellLedgerCommitted) {
        console.error('[SchedulerService] Python 실전 매도 체결 후 후처리 경고 (원장 보존):', err.message);
        continue;
      }
      if (sellIntent) {
        updateOrderIntentStatus(db, sellIntent.clientOrderId, {
          status: isTimeoutError(err) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
          errorMsg: err.message,
          nowIso,
        });
      }
      handleRealOrderFailureCooldown(isKr ? 'KR' : 'US', pos.stock_code, err.message, nowMs, 'SELL');
      console.error('[SchedulerService] Python 실전 매도 에러:', err.message);
      const errMsg = String(err.message || '');
      const isInsufficientSellQty = errMsg.includes('insufficient-sellable-quantity') || errMsg.includes('매도 가능 수량이 부족');
      if (isInsufficientSellQty) {
        if (String(pos.order_no || '').startsWith('TOSS_SYNC_')) {
          try {
            withDbTransaction(db, () => {
              closeTradeAndPosition(db, {
                positionId: pos.id,
                tradeId: pos.trade_id,
                sellOrderNo: `DUP_CLEANUP_${Date.now()}_${pos.id}`,
                sellPrice: Number(pos.avg_buy_price || 0),
                sellQty: Number(pos.qty || 0),
                sellAmount: Number(pos.buy_amount || 0),
                sellDate: nowIso,
                feeAndTax: Number(pos.buy_fee || 0),
                profitKrw: 0,
                profitPct: 0,
                sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
              });
            });
            closedOwnerBotIds.add(ownerBot.bot_id);
          } catch (_) {}
        } else {
          try {
            await reconcileLocalWithBroker({
              db,
              fetchBalanceFn: (opts) => tossClient.getAccountBalance(opts),
              forceRefresh: true,
              isManual: true,
              nowIso,
              onReconciled: (d, bal) => syncActiveRealBotsAvailableKrw(d, bal),
            });
          } catch (_) {}
        }
      } else if (errMsg.includes('outside-regular-hours') || errMsg.includes('422') || errMsg.includes('429')) {
        const waitSellText = `청산대기: ${pos.stock_name} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
        pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
      } else if (errMsg.includes('잔고') || errMsg.includes('보유') || errMsg.includes('404')) {
        // 브로커 잔고 조회가 정상 검증(holdingsVerified !== false)되고 실제 보유 목록에 없을 때만 미보유 자동 종료
        const canVerifyNotHeld = Boolean(
          tossBal &&
          !tossBal.isMock &&
          tossBal.holdingsVerified !== false &&
          Array.isArray(tossBal.holdings)
        );
        const stillHeldInBroker = canVerifyNotHeld
          ? tossBal.holdings.some((h) => h.stockCode === pos.stock_code && Number(h.qty || 0) > 0)
          : true;

        if (canVerifyNotHeld && !stillHeldInBroker) {
          console.warn(`[SchedulerService] 실전 미보유 확인 포지션(${pos.stock_name}, 사유: ${errMsg}) 자동 닫힘 처리`);
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: `EXT_NOTFOUND_${Date.now()}_${pos.id}`,
              sellPrice: Number(pos.avg_buy_price || 0),
              sellQty: Number(pos.qty || 0),
              sellAmount: Math.round(Number(pos.buy_amount || (Number(pos.avg_buy_price || 0) * Number(pos.qty || 0)))),
              sellDate: nowIso,
              feeAndTax: Number(pos.buy_fee || 0),
              profitKrw: 0,
              profitPct: 0,
              sellReason: `[실전매도 정리] ${errMsg}`,
            });
          });
          closedOwnerBotIds.add(ownerBot.bot_id);
        } else {
          console.warn(`[SchedulerService] 실전 매도 오류 발생(${pos.stock_name}: ${errMsg}) — 실계좌 보유 중이거나 잔고 미검증 상태로 포지션 강제 닫힘 차단`);
          const waitSellText = `청산대기: ${pos.stock_name} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
          pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
        }
      }
    }
  }

  // 선택 해제되었던 봇의 Stickiness 포지션 청산 후 상태 정리 및 활성 실전 봇 가용 예산 즉시 재동기화
  for (const botId of closedOwnerBotIds) {
    const ownerBot = botMap.get(botId);
    if (ownerBot && Number(ownerBot.is_real_selected) === 0) {
      const remRow = db.prepare(`
        SELECT COUNT(*) AS cnt, COALESCE(SUM(buy_amount), 0) AS amt
        FROM bot_positions
        WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
      `).get(botId);
      if (!remRow || Number(remRow.cnt) === 0) {
        db.prepare(`
          UPDATE bots
          SET real_allocated_capital = 0,
              real_available_krw = 0,
              allocated_capital = 0,
              allocation_ratio = 0,
              real_status_msg = '가상 아레나 전용 (실전 미선택)',
              last_status_msg = CASE
                WHEN last_status_msg LIKE '[🐍 Python 실전%'
                  OR last_status_msg LIKE '%청산 대기%'
                  OR last_status_msg LIKE '%주간 로테이션%'
                THEN '가상 아레나 전용 (실전 미선택)'
                ELSE last_status_msg
              END,
              updated_at = ?
          WHERE bot_id = ?
        `).run(nowIso, botId);
      } else {
        const waitMsg = String(ownerBot.real_status_msg || '').includes('주간 로테이션')
          ? ownerBot.real_status_msg
          : '청산 대기 중 (보유 포지션 자동 관리)';
        db.prepare(`
          UPDATE bots
          SET real_allocated_capital = ?,
              allocated_capital = ?,
              real_status_msg = ?,
              updated_at = ?
          WHERE bot_id = ?
        `).run(Math.round(Number(remRow.amt || 0)), Math.round(Number(remRow.amt || 0)), waitMsg, nowIso, botId);
      }
    }
  }

  for (const [botId, waitSellText] of pendingBotSellMsgs.entries()) {
    const ownerBot = botMap.get(botId);
    if (ownerBot && Number(ownerBot.is_real_selected) === 0 && !closedOwnerBotIds.has(botId)) {
      const nextMsg = `청산 대기 중 (${waitSellText})`;
      if (ownerBot.real_status_msg !== nextMsg || ownerBot.last_status_msg !== nextMsg) {
        try {
          db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
            .run(nextMsg, nextMsg, nowIso, botId);
          ownerBot.real_status_msg = nextMsg;
          ownerBot.last_status_msg = nextMsg;
          dashboardEventBus.publish('bots_updated', { reason: 'stickiness_sell_pending', botId });
        } catch (_) {}
      }
    }
  }

  if (closedOwnerBotIds.size > 0 || exitEvents.length > 0) {
    try {
      syncActiveRealBotsAvailableKrw(db, tossBal);
      for (let i = 0; i < resolvedActiveRealBots.length; i++) {
        const refreshed = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(resolvedActiveRealBots[i].bot_id);
        if (refreshed) resolvedActiveRealBots[i] = refreshed;
      }
      dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'SELL', count: exitEvents.length });
      dashboardEventBus.publish('positions_updated', { mode: 'REAL' });
      dashboardEventBus.publish('bots_updated', { reason: 'real_exit' });
    } catch (_) {}
  }

  // =========================================================================
  // [Phase B-2: Soft Regime Routing + 글로벌 일일 킬스위치 (Pre-Trade Guard & Track A 통합)]
  // 일시 정지(is_real_selected = 1 AND is_real_running = 0) 봇의 Stale 상태 문구 정리
  // =========================================================================
  for (const b of allBots) {
    if (Number(b.is_real_selected) === 1 && Number(b.is_real_running) === 0) {
      const hasOpen = db.prepare(
        "SELECT 1 FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' LIMIT 1"
      ).get(b.bot_id);
      const pausedMsg = pendingBotSellMsgs.has(b.bot_id)
        ? `일시 정지 중 (${pendingBotSellMsgs.get(b.bot_id)})`
        : (hasOpen ? '일시 정지 중 (보유 포지션 청산 감시 유지)' : '일시 정지 중 (사용자 수동 중지)');
      const curMsg = String(b.real_status_msg || '');
      if (!hasOpen || pendingBotSellMsgs.has(b.bot_id) || !curMsg.includes('주간 로테이션')) {
        updateRealBotIdleStatus(db, b, pausedMsg, nowIso);
      }
    }
  }

  if (resolvedActiveRealBots.length === 0) {
    return { exitCount: exitEvents.length, exitEvents, entryCount: 0, entryEvents };
  }

  // [Antigravity-Comment] 일일 누적 손실이 한도를 초과하면 신규 매수만 전면 차단하고 기존 포지션 청산 감시는 계속 유지
  const guardKs = checkAndTriggerDailyKillSwitch({ tossBal, db, nowIso });
  const killSwitch = guardKs.active
    ? {
        triggered: true,
        newlyTriggered: guardKs.newlyTriggered,
        dailyPnlPct: guardKs.dailyPnlPct,
        limitPct: guardKs.limitPct,
        reason: guardKs.reason,
        ...guardKs,
      }
    : evaluateDailyKillSwitch(db, { tossBal, nowIso });
  if (killSwitch.triggered) {
    if (killSwitch.newlyTriggered && !guardKs.newlyTriggered) {
      metricsCollector.incrementCounter('killSwitchTriggers', 1);
      dashboardEventBus.publish('kill_switch_updated', { active: true, killSwitch });
    }
    const ksMsg = `[🛑 일일 손실 Kill-Switch 발동] 금일 실전 손익 ${killSwitch.dailyPnlPct.toFixed(2)}% ≤ 한도 ${killSwitch.limitPct.toFixed(2)}% — 신규 매수 전면 중단 (보유 청산 유지)`;
    for (const rb of resolvedActiveRealBots) {
      updateRealBotIdleStatus(db, rb, ksMsg, nowIso, { force: true });
    }
    return {
      exitCount: exitEvents.length,
      exitEvents,
      entryCount: 0,
      entryEvents,
      killSwitchTriggered: true,
      killSwitch,
    };
  }

  // [Antigravity-Comment] DB 거시 시장 필터(market_regime_filter)에서 한·미 매수 차단 여부, 비중 배수, 블랙리스트 로드
  const filterRow = db.prepare("SELECT * FROM market_regime_filter WHERE id = 1").get();
  const krAction = filterRow?.kr_recommended_action || filterRow?.recommended_action || 'NORMAL';
  const krMult = Math.max(0.0, Math.min(1.0, Number(filterRow?.kr_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
  const krHalt = krAction === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1 || regimeInfo?.isKrHalt || regimeInfo?.regime === 'HOLD_CASH';

  const usAction = filterRow?.us_recommended_action || filterRow?.recommended_action || 'NORMAL';
  const usMult = Math.max(0.0, Math.min(1.0, Number(filterRow?.us_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
  const usHalt = usAction === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;

  if (krHalt && usHalt) {
    console.log(`[LLM 방어 작동] 한·미 양대 시장 신규 매수 전면 차단 (🇰🇷KR: ${krAction}, 🇺🇸US: ${usAction})`);
    for (const rb of resolvedActiveRealBots) {
      const haltPrefix = pendingBotSellMsgs.has(rb.bot_id) ? `${pendingBotSellMsgs.get(rb.bot_id)} | ` : '';
      const haltMsg = `[🛡️ LLM 시장 방어 대기] ${haltPrefix}한·미 양대 시장 신규 매수 차단 중 (KR: ${krAction} / US: ${usAction})`;
      updateRealBotIdleStatus(db, rb, haltMsg, nowIso);
    }
    return { exitCount: exitEvents.length, exitEvents, entryCount: 0, entryEvents };
  }

  let krBlacklist = [];
  let usBlacklist = [];
  try {
    krBlacklist = JSON.parse(filterRow?.kr_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
    usBlacklist = JSON.parse(filterRow?.us_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
  } catch (_) {}

  const prioRow = db.prepare("SELECT value FROM system_settings WHERE key = 'purchase_priority'").get();
  let priorityList = ['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL'];
  if (prioRow && prioRow.value) {
    try {
      const parsed = JSON.parse(prioRow.value);
      if (Array.isArray(parsed) && parsed.length > 0) priorityList = parsed;
    } catch (_) {}
  }

  const realBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
  const realTotalBudget = realBudgetRow ? parseInt(realBudgetRow.value, 10) : 10000000;

  let defaultUsdRate = 1345;
  let minFractionalKrw = 1345;
  if (!executeRealBuyOrderWithPriority) {
    defaultUsdRate = usMarket?.exchangeRate || (await tossClient.getExchangeRate()) || 1345;
    minFractionalKrw = await tossClient.getMinFractionalOrderBudgetKrw();
  }

  const us23hSettings = loadUs23hSettings(db);
  // 잔고 대사와 매도 처리 중 시세가 만료될 수 있으므로 매수 평가 직전에 다시 확인한다.
  const cycleNowMs = entryClock() || Date.now();
  const usSession = resolveUsSessionForTrading(usMarket, us23hSettings, cycleNowMs);
  const entryQuotes = selectEntryQuotes(quotes, cycleNowMs, {
    krPhase: marketStatus?.kr?.phase || marketStatus?.phase,
    usSession, priorityList, allowAtsOnlyBuy: us23hSettings.us_allow_ats_only_buy,
  });
  const breadthFor = createMarketBreadthLookup(entryQuotes);
  const MAX_TOTAL_SLOTS = us23hSettings.max_total_positions_per_bot;
  const MAX_KR_SLOTS = us23hSettings.max_kr_positions_per_bot;
  const MAX_US_SLOTS = us23hSettings.max_us_positions_per_bot;

  // [Antigravity-Comment] 동일 7초 사이클 내에서 여러 활성 봇이 같은 종목을 중복 매수하지 않도록 선점 종목 집합 관리
  const reservedSymbolsInCycle = new Set();
  const cooling = new Set(db.prepare('SELECT stock_code, expires_at FROM symbol_cooldowns').all()
    .filter(row => Date.parse(row.expires_at) > cycleNowMs).map(row => row.stock_code));

  for (const realBot of resolvedActiveRealBots) {
    const sellPrefix = pendingBotSellMsgs.has(realBot.bot_id) ? `${pendingBotSellMsgs.get(realBot.bot_id)} | ` : '';
    const botPositions = db.prepare(
      "SELECT stock_code, trade_mode FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'"
    ).all(realBot.bot_id);
    if (botPositions.length >= MAX_TOTAL_SLOTS) {
      updateRealBotIdleStatus(
        db,
        realBot,
        `[📦 보유 한도 도달(${botPositions.length}/${MAX_TOTAL_SLOTS})] ${sellPrefix}보유 포지션 익절·손절 실시간 감시 중`,
        nowIso
      );
      continue;
    }

    const krHeldCount = botPositions.filter((p) => p.stock_code && p.stock_code.length === 6 && /^\d+$/.test(p.stock_code)).length;
    const usHeldCount = botPositions.filter((p) => !(p.stock_code && p.stock_code.length === 6 && /^\d+$/.test(p.stock_code))).length;

    const heldCodes = db.prepare("SELECT stock_code FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'").all().map((p) => p.stock_code);
    const botCap = Number(realBot.real_allocated_capital || 0) > 0
      ? Number(realBot.real_allocated_capital)
      : (Number(realBot.real_available_krw || 0) > 0
        ? Number(realBot.real_available_krw)
        : Math.floor(realTotalBudget * ((realBot.real_allocation_ratio || 33.3) / 100)));
    const usedCapRow = db.prepare(
      "SELECT COALESCE(SUM(buy_amount), 0) AS used FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)"
    ).get(realBot.bot_id);
    const usedCap = Number(usedCapRow?.used || 0);
    const rProfitRow = db.prepare(`
      SELECT COALESCE(SUM(profit_krw), 0) AS profit
      FROM trades
      WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
        AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
    `).get(realBot.bot_id);
    const realizedProfitKrw = Number(rProfitRow?.profit || 0);
    // 실계좌 동적 잔고(tossBal)는 이미 과거 손실이 반영되어 있으므로 음수 손실의 이중 차감을 방지 (상한은 dbAvailKrw로 캡핑)
    const effectiveRealizedProfit = (tossBal && !tossBal.isMock && realizedProfitKrw < 0) ? 0 : realizedProfitKrw;
    const compoundRemainingCap = Math.max(0, botCap + effectiveRealizedProfit - usedCap);
    const hasExplicitAvail = realBot.real_available_krw !== null && realBot.real_available_krw !== undefined;
    const dbAvailKrw = hasExplicitAvail ? Math.max(0, Number(realBot.real_available_krw)) : compoundRemainingCap;
    const availableBotKrw = Math.max(0, Math.min(compoundRemainingCap, dbAvailKrw));
    const remainingCap = availableBotKrw;
    if (availableBotKrw <= 0) {
      updateRealBotIdleStatus(
        db,
        realBot,
        `[💰 가용 예산 소진 대기] ${sellPrefix}배정 가용금 0원 — 보유 포지션 청산 후 재진입 대기`,
        nowIso
      );
      continue;
    }

    const signals = signalBatch(db, realBot, 'REAL', cycleNowMs);
    const limits = entryLimits(db, realBot.bot_id, 'REAL', cycleNowMs, {
      KR: parseBotConfig(realBot, 'KR'), US: parseBotConfig(realBot, 'US'),
    });
    const entryCandidates = [];
    let validQuoteCount = 0;
    const heldQuantBuyNames = [];
    const blockedByRegime = [];
    const blockedByLlmSell = [];
    let skippedByMarketHalt = 0;
    let skippedBySlotLimit = 0;
    let skippedByBlacklist = 0;

    for (const stock of entryQuotes) {
      if (cooling.has(stock.code) || limits.has(stock.code)) {
        signals.add(stock, limits.get(stock.code) || '재진입 대기');
        continue;
      }
      validQuoteCount += 1;

      const isAlreadyHeld = heldCodes.includes(stock.code) || reservedSymbolsInCycle.has(stock.code);
      if (isAlreadyHeld) {
        try {
          const heldSig = evaluatePureQuantAlgorithm(realBot, stock, { marketBreadth: breadthFor(stock) });
          if (heldSig && (heldSig.shouldBuy || heldSig.signal === 'BUY')) {
            heldQuantBuyNames.push(stock.name || stock.code);
          }
        } catch (_) {}
        continue;
      }

      const market = stock.market || (/^[0-9]/.test(stock.code) ? 'KR' : 'US');
      if (market === 'KR') {
        if (krHalt) { signals.add(stock, '시장 매수 중지'); skippedByMarketHalt += 1; continue; }
        if (krHeldCount >= MAX_KR_SLOTS) { signals.add(stock, '시장별 보유 한도'); skippedBySlotLimit += 1; continue; }
        if (krBlacklist.includes(stock.code)) { signals.add(stock, '제외 종목'); skippedByBlacklist += 1; continue; }
      }
      if (market === 'US') {
        if (usHalt) { signals.add(stock, '시장 매수 중지'); skippedByMarketHalt += 1; continue; }
        if (usHeldCount >= MAX_US_SLOTS) { signals.add(stock, '시장별 보유 한도'); skippedBySlotLimit += 1; continue; }
        if (usBlacklist.includes(stock.code)) { signals.add(stock, '제외 종목'); skippedByBlacklist += 1; continue; }
      }

      // 1) 봇 고유의 퀀트 알고리즘 진입 시그널 평가 (시장 브레드스 방어 게이트 포함)
      const marketBreadth = breadthFor(stock);
      const quantSig = evaluatePureQuantAlgorithm(realBot, stock, { marketBreadth });
      signals.add(stock, quantSig.shouldBuy ? 'BUY' : quantSig.reason);
      if (!quantSig || !(quantSig.shouldBuy || quantSig.signal === 'BUY')) continue;

      // 2) Soft Regime Router 게이트키퍼 평가 (허용 여부 + 예산 배수)
      const gate = await evaluateGateFn(realBot, stock, quantSig, { db });
      if (!gate || !gate.allowNewBuy || Number(gate.regimeMultiplier || 0) <= 0) {
        signals.add(stock, '시장 국면 차단');
        blockedByRegime.push({ stock, gate });
        continue;
      }

      // LLM이 개별 종목 SELL 경고를 냈다면 (Fallback 모드 제외) 진입 보류
      if (gate.regime !== 'FALLBACK_PURE_QUANT') {
        const llmItem = Array.isArray(latestHybridDecisions)
          ? latestHybridDecisions.find((d) => d.symbol === stock.code)
          : null;
        if (llmItem && llmItem.action === 'SELL') {
          signals.add(stock, 'AI 매도 의견');
          blockedByLlmSell.push(stock);
          continue;
        }
      }

      // 3) 미국 데이마켓/시간외 유동성·호가 스프레드 방어 필터
      let usSessionSizeMult = 1.0;
      if (market === 'US' && usSession?.isExtended) {
        const usLiquidityCheck = validateUsExtendedLiquidity(realBot, stock, usSession, quantSig, us23hSettings);
        if (!usLiquidityCheck.passed) {
          signals.add(stock, '시간외 유동성 차단');
          blockedByRegime.push({
            stock,
            gate: {
              ...gate,
              regime: usSession.session,
              reason: usLiquidityCheck.reason,
            },
          });
          continue;
        }
        usSessionSizeMult = Number(usLiquidityCheck.sizeMultiplier || us23hSettings.us_extended_size_multiplier || 0.65);
      }

      // 4) 시그널 점수 + ATR 변동성 + 레짐 가중치 + 시간외 세션 축소 계수 결합 동적 포지션 사이징
      const orderBudgetKrw = calculateDynamicPositionSize(
        realBot,
        quantSig.score,
        stock,
        availableBotKrw,
        gate.regimeMultiplier * usSessionSizeMult
      );
      if (orderBudgetKrw <= 0) { signals.add(stock, '주문 예산 부족'); continue; }

      entryCandidates.push({
        stock,
        market,
        quantSig,
        gate,
        orderBudgetKrw,
        // [Antigravity-Comment] 긍정 뉴스 촉매(hasNewsCatalyst) 종목에 +5점 정렬 가산점 부여
        sortScore: Number(quantSig.score || 0) + (gate.hasNewsCatalyst ? 5 : 0),
      });
    }

    signals.flush();
    if (entryCandidates.length === 0) {
      const family = getBotStrategyFamily(realBot);
      const krPhaseNow = marketStatus?.kr?.phase || marketStatus?.phase;
      const bothMarketsClosed = krPhaseNow === 'CLOSED' && usMarket && usMarket.phase === 'CLOSED';
      let idleMsg = '';
      if (bothMarketsClosed) {
        let closedProbeGate = null;
        try {
          closedProbeGate = await evaluateGateFn(realBot, { code: '', name: '', market: 'US' }, { score: 85, shouldBuy: false }, { db });
        } catch (_) {}
        const nextUsLabel = usMarket?.nextFractionalTime ? ` (미국 개장: ${usMarket.nextFractionalTime})` : '';
        if (closedProbeGate?.regime === 'BEARISH_DEFENSE' && !closedProbeGate.allowNewBuy) {
          idleMsg = family === 'REVERSION'
            ? `[🌙 휴장 대기 · 약세장 스나이핑] ${sellPrefix}한·미 증시 휴장 중${nextUsLabel} — 개장 시 극단 과매도(92점↑)만 제한 진입`
            : `[🌙 휴장 대기 · 레짐 방어] ${sellPrefix}한·미 증시 휴장 중${nextUsLabel} — BEARISH_DEFENSE로 ${family} 신규 매수 차단 중`;
        } else {
          idleMsg = `[🌙 휴장 대기] ${sellPrefix}한·미 증시 휴장 중${nextUsLabel} — 개장 시 자동 재개`;
        }
      } else if (blockedByRegime.length > 0) {
        const first = blockedByRegime[0];
        const gateReason = String(first.gate?.reason || '');
        const regimeLabel = first.gate?.regime || 'REGIME';
        const stockLabel = first.stock?.name || first.stock?.code || '';
        if (regimeLabel === 'BEARISH_DEFENSE') {
          idleMsg = `[🛡️ 레짐 방어 대기] ${sellPrefix}BEARISH_DEFENSE 약세장 — ${stockLabel} ${family} 신규 매수 차단 (현금 보호)`;
        } else if (gateReason.includes('회피 지정')) {
          idleMsg = `[🛡️ 회피 종목 차단 대기] ${sellPrefix}${regimeLabel} — ${stockLabel} LLM 회피 지정으로 진입 보류`;
        } else {
          idleMsg = `[🛡️ 레짐 필터 대기] ${sellPrefix}${regimeLabel} — ${stockLabel} 진입 보류 (${family})`;
        }
      } else if (blockedByLlmSell.length > 0) {
        const stockLabel = blockedByLlmSell[0]?.name || blockedByLlmSell[0]?.code || '';
        idleMsg = `[🛡️ AI 매도경고 보류] ${sellPrefix}${stockLabel} 개별 AI SELL 경고로 진입 보류`;
      } else {
        let probeGate = null;
        try {
          probeGate = await evaluateGateFn(realBot, { code: '', name: '', market: 'US' }, { score: 85, shouldBuy: false }, { db });
        } catch (_) {}

        if (probeGate?.regime === 'BEARISH_DEFENSE' && !probeGate.allowNewBuy) {
          idleMsg = family === 'REVERSION'
            ? `[🛡️ 약세장 스나이핑 대기] ${sellPrefix}BEARISH_DEFENSE — 극단 과매도(92점↑) 회귀 종목 탐색 중`
            : `[🛡️ 레짐 방어 대기] ${sellPrefix}BEARISH_DEFENSE 약세장 — ${family} 전략 신규 매수 차단 중 (보유 감시)`;
        } else if (heldQuantBuyNames.length > 0) {
          idleMsg = `[🔍 진입 조건 탐색 중] ${sellPrefix}신호 종목(${heldQuantBuyNames.slice(0, 2).join(', ')}) 기보유 — 미보유 신규 종목 탐색 중`;
        } else if (validQuoteCount === 0) {
          idleMsg = `[⏳ 실시간 시세 대기 중] ${sellPrefix}유효 시세·캔들 데이터 수신 대기 중`;
        } else if (skippedBySlotLimit > 0 && skippedBySlotLimit + skippedByMarketHalt + skippedByBlacklist >= validQuoteCount) {
          idleMsg = `[📦 시장별 슬롯 한도 도달] ${sellPrefix}가용 시장 보유 슬롯 만석(KR ${krHeldCount}/${MAX_KR_SLOTS}, US ${usHeldCount}/${MAX_US_SLOTS}) — 청산 후 재진입 대기`;
        } else if (skippedByBlacklist > 0 && skippedByBlacklist + skippedByMarketHalt + skippedBySlotLimit >= validQuoteCount) {
          idleMsg = `[🛡️ 블랙리스트 차단 대기] ${sellPrefix}매수 가능 후보가 LLM 블랙리스트로 차단되어 관망 중`;
        } else if (skippedByMarketHalt > 0 && skippedByMarketHalt >= validQuoteCount) {
          idleMsg = `[🛡️ 부분 시장 방어 대기] ${sellPrefix}신규 매수 차단 시장(KR:${krAction}/US:${usAction}) — 해제 대기 중`;
        } else {
          const regimeLabel = probeGate?.regime || 'NORMAL';
          idleMsg = `[🔍 진입 조건 탐색 중] ${sellPrefix}${regimeLabel} — ${family} 매수 조건 만족 종목 탐색 중 (가용 ${Math.round(availableBotKrw).toLocaleString()}원)`;
        }
      }
      updateRealBotIdleStatus(db, realBot, idleMsg, nowIso);
      continue;
    }
    entryCandidates.sort((a, b) => b.sortScore - a.sortScore);

    try {
      if (executeRealBuyOrderWithPriority) {
        const top = entryCandidates[0];
        const buyRes = await executeRealBuyOrderWithPriority({
          realBot,
          bot: realBot,
          stock: top.stock,
          quantSig: top.quantSig,
          gate: top.gate,
          orderBudgetKrw: top.orderBudgetKrw,
          candidates: entryCandidates,
          priorityList,
          remainingCap,
          krMult,
          usMult,
        });
        if (buyRes !== false) {
          reservedSymbolsInCycle.add(top.stock.code);
          entryEvents.push({
            botId: realBot.bot_id,
            stockCode: top.stock.code,
            regime: top.gate.regime,
            regimeMultiplier: top.gate.regimeMultiplier,
            orderBudgetKrw: top.orderBudgetKrw,
          });
        }
      } else {
        const executed = await executeDefaultPriorityRealBuy({
          db,
          realBot,
          entryCandidates,
          priorityList,
          remainingCap,
          krHalt,
          krMult,
          krHeldCount,
          MAX_KR_SLOTS,
          usHalt,
          usMult,
          usHeldCount,
          MAX_US_SLOTS,
          tossBal,
          marketStatus,
          usMarket,
          usSession,
          us23hSettings,
          defaultUsdRate,
          minFractionalKrw,
          pendingBotSellMsgs,
          reservedSymbolsInCycle,
          nowIso,
        });
        if (executed) {
          const detail = typeof executed === 'object' ? executed : null;
          entryEvents.push({
            botId: realBot.bot_id,
            stockCode: detail?.stockCode || entryCandidates[0].stock.code,
            regime: detail?.regime || entryCandidates[0].gate.regime,
            regimeMultiplier: detail?.regimeMultiplier ?? entryCandidates[0].gate.regimeMultiplier,
            orderBudgetKrw: detail?.orderBudgetKrw ?? entryCandidates[0].orderBudgetKrw,
          });
        }
      }
    } catch (rErr) {
      console.error('[SchedulerService] Python 실전 매수 에러:', rErr.message);
      if (rErr?.isLedgerSyncFailed) {
        updateRealBotIdleStatus(
          db,
          realBot,
          `[⚠️ 체결 후 원장 동기화 대기] ${sellPrefix}실계좌 체결 완료 — 다음 대사 사이클에서 자동 복원 대기`,
          nowIso,
          { force: true }
        );
        continue;
      }
      const errMsg = String(rErr?.message || '');
      const failedMarket = entryCandidates[0]?.market || 'US';
      const failedCode = entryCandidates[0]?.stock?.code || failedMarket;
      handleRealOrderFailureCooldown(failedMarket, failedCode, errMsg, Date.parse(nowIso) || Date.now());
      if (errMsg.includes('insufficient-buying-power') || errMsg.includes('주문가능 달러')) {
        const failMsg = '[⚠️ 달러부족 대기(5분 쿨다운)] 토스증권 주문가능 달러 부족 — 토스 앱에서 달러(USD) 환전 필요';
        updateRealBotIdleStatus(db, realBot, failMsg, nowIso, { force: true });
      } else {
        const shortErr = errMsg.replace(/\s+/g, ' ').slice(0, 80);
        updateRealBotIdleStatus(
          db,
          realBot,
          `[⚠️ 실전 매수 오류 대기] ${failedCode} — ${shortErr || '주문 실행 오류'}`,
          nowIso
        );
      }
    }
  }

  if (entryEvents.length > 0) {
    dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', count: entryEvents.length });
    dashboardEventBus.publish('positions_updated', { mode: 'REAL' });
    dashboardEventBus.publish('bots_updated', { reason: 'real_entry' });
  }

  return {
    exitCount: exitEvents.length,
    exitEvents,
    entryCount: entryEvents.length,
    entryEvents,
  };
}

