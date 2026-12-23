import { getActiveSymbolCooldown } from '../../common/pre_trade_guard.mjs';
import { analysisLabel } from "../../common/ai_health.mjs";
import { confirmedQuantity, fillDetails, needsReconciliation } from "../../common/order_fill.mjs";
/**
 * 실전 신규 매수 우선순위(KR_UNIT / US_UNIT / US_FRACTIONAL) 실행 및 미국 23시간 지정가 라우팅
 */
import { getBrokerAccountMode } from "../../config/env.mjs";
import { syncActiveRealBotsAvailableKrw } from "../bot_service.mjs";
import { executeProtectedRealOrder } from "../trade_service.mjs";
import {
  evaluatePureQuantAlgorithm,
  calculateDynamicPositionSize,
  validateUsExtendedLiquidity,
} from "../../common/quant_algorithms.mjs";
import {
  getUsMarketSessionStatus,
  calculateUsLimitPrice,
  loadUs23hSettings,
} from "../../common/market_session.mjs";
import { evaluateRegimeGateForNewEntry } from "../ai_service.mjs";
import { NotificationService } from "../../common/notification_service.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";
import {
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  isTimeoutError,
} from "../../common/risk_guard.mjs";
import {
  isUsSymbol,
  calculateOrderBuyFee,
  openTradeAndPosition,
} from "../../common/trade_ledger.mjs";
import {
  withDbTransaction,
  markRecentRealExecution,
  updateRealBotIdleStatus,
  getRealOrderCooldown,
  handleRealOrderFailureCooldown,
} from "./real_order_state.mjs";

export function resolveUsSessionForTrading(usMarket, us23hSettings = {}, nowMs = Date.now()) {
  const enabled23h = us23hSettings.us_23h_trading_enabled !== false;
  const allowAtsBuy = Boolean(us23hSettings.us_allow_ats_only_buy ?? false);
  const extMult = Number(us23hSettings.us_extended_size_multiplier ?? 0.65);

  let sessionObj;
  if (usMarket && usMarket.usSession && typeof usMarket.usSession === 'object') {
    sessionObj = { ...usMarket.usSession };
  } else if (usMarket && usMarket.phase) {
    const phase = String(usMarket.phase).toUpperCase();
    if (phase === 'REGULAR' || phase === 'US_REGULAR') {
      const canFrac = usMarket.isFractionalOrderable !== undefined ? Boolean(usMarket.isFractionalOrderable) : true;
      sessionObj = {
        session: 'US_REGULAR',
        label: canFrac ? '미국 정규장(온주·소수점)' : '미국 정규장(마감 1시간 전·온주전용)',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: canFrac,
        orderType: 'LIMIT',
        isExtended: false,
        sizeMultiplier: 1.0,
      };
    } else if (phase === 'DAY_MARKET' || phase === 'US_DAY_MARKET') {
      sessionObj = {
        session: 'US_DAY_MARKET',
        label: '미국 데이마켓(통합)',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: extMult,
      };
    } else if (phase === 'PRE_MARKET' || phase === 'US_PRE_MARKET') {
      sessionObj = {
        session: 'US_PRE_MARKET',
        label: '미국 프리마켓',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: Number(us23hSettings.us_extended_size_multiplier ?? 0.75),
      };
    } else if (phase === 'AFTER_MARKET' || phase === 'US_AFTER_MARKET') {
      sessionObj = {
        session: 'US_AFTER_MARKET',
        label: '미국 애프터마켓',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: Number(us23hSettings.us_extended_size_multiplier ?? 0.7),
      };
    } else if (phase === 'US_ATS_ONLY' || phase === 'ATS_ONLY') {
      sessionObj = {
        session: 'US_ATS_ONLY',
        label: 'ATS 단독 구간(저유동성)',
        canBuyUnit: allowAtsBuy,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: allowAtsBuy ? 0.5 : 0,
      };
    } else {
      sessionObj = {
        session: phase.startsWith('US_') ? phase : 'US_WEEKEND_CLOSED',
        label: usMarket.badge || '미국장 휴장/점검',
        canBuyUnit: false,
        canSellUnit: false,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: 0,
      };
    }
  } else {
    sessionObj = getUsMarketSessionStatus(new Date(nowMs), {
      allowAtsOnlyBuy: allowAtsBuy,
      extendedSizeMultiplier: extMult,
    });
  }

  if (!enabled23h && sessionObj.isExtended) {
    return {
      ...sessionObj,
      canBuyUnit: false,
      canSellUnit: false,
      canTradeFractional: false,
      sizeMultiplier: 0,
    };
  }
  return sessionObj;
}

export async function executeDefaultPriorityRealBuy({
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
  usSession = null,
  us23hSettings = null,
  defaultUsdRate,
  minFractionalKrw,
  pendingBotSellMsgs,
  reservedSymbolsInCycle,
  nowIso,
}) {
  let realExecuted = false;
  let executedDetail = null;
  let statusUpdatedInBuy = false;
  let forceIdleStatus = false;
  let deferredWaitStatus = null;
  let budgetShortageCandidate = null;
  let preCheckSkipMsg = null;
  let lastBuyErrorMsg = null;
  const nowMs = Date.parse(nowIso) || Date.now();
  // [Antigravity-Comment] 동일 봇에 장외 매도 대기 중인 포지션이 있으면 매수 대기 문구 앞에 접두사로 병기
  const sellPrefix = pendingBotSellMsgs.has(realBot.bot_id) ? `${pendingBotSellMsgs.get(realBot.bot_id)} | ` : '';

  if (getRealOrderCooldown('API_429', nowMs)) {
    updateRealBotIdleStatus(
      db,
      realBot,
      `[⏳ API 쿨다운 대기] ${sellPrefix}토스 API 요청 제한(429) 보호 쿨다운 대기 중`,
      nowIso
    );
    return false;
  }

  const krRealTradingRow = db?.prepare?.("SELECT value FROM system_settings WHERE key = 'kr_real_trading_enabled'")?.get();
  const krRealTradingDisabled = krRealTradingRow && String(krRealTradingRow.value).toLowerCase() === 'false';

  for (const priority of priorityList) {
    if (realExecuted) break;

    if (priority === 'KR_UNIT') {
      if (krRealTradingDisabled || krHalt || krHeldCount >= MAX_KR_SLOTS) continue;
      const candidate = entryCandidates.find((c) => c.market === 'KR' && !reservedSymbolsInCycle.has(c.stock.code));
      if (!candidate) continue;

      const { stock, quantSig, gate } = candidate;
      if (stock.isMock || stock.isSyntheticCandles) continue;
      if (getRealOrderCooldown(`KR_BUYING_POWER:${stock.code}`, nowMs)) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 예수금부족 대기(5분 쿨다운)] ${sellPrefix}${stock.name} — 주문가능 원화 부족 보호 쿨다운 중`;
        }
        continue;
      }

      if (tossBal && !tossBal.isMock && tossBal.krwCashVerified === false) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 토스 잔고 점검 대기] ${sellPrefix}원화 주문가능 예수금 미검증(점검/부분장애) — 정상화 대기 중`;
        }
        continue;
      }

      // [Antigravity-Comment] 거시 시장 배수(krMult) × LLM 레짐 배수(gate.regimeMultiplier)로 봇 잔여 한도를 스케일링
      const effectiveKrMult = (krMult > 0 ? krMult : 1.0) * gate.regimeMultiplier;
      const krScaledRemaining = Math.floor(remainingCap * effectiveKrMult);
      const availableKrCash = Math.min(tossBal?.availableCash ?? krScaledRemaining, krScaledRemaining);
      if (availableKrCash <= 0) {
        if (!budgetShortageCandidate && Number(stock.current_price || 0) > 0) {
          budgetShortageCandidate = {
            market: 'KR',
            name: stock.name,
            neededKrw: Number(stock.current_price),
            availableKrw: 0,
          };
        }
        continue;
      }

      const priceInfo = (typeof stock.current_price === 'number' && stock.current_price > 0 && stock.isMock === false)
        ? { currentPrice: stock.current_price, isMock: false }
        : await kiwoomClient.getCurrentPrice(stock.code);
      if (!priceInfo || priceInfo.isMock) continue;
      const unitPrice = Number(priceInfo.currentPrice || stock.current_price || 0);

      if (availableKrCash < unitPrice && unitPrice > 0) {
        if (!budgetShortageCandidate) {
          budgetShortageCandidate = {
            market: 'KR',
            name: stock.name,
            neededKrw: unitPrice,
            availableKrw: availableKrCash,
          };
        }
        continue;
      }

      if (availableKrCash >= unitPrice && unitPrice > 0) {
        const krPhase = marketStatus?.kr?.phase || marketStatus?.phase;
        if (krPhase && krPhase !== 'REGULAR') {
          if (!deferredWaitStatus) {
            deferredWaitStatus = {
              msg: `[⏳ 국내장 개장대기] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} 1주 (${unitPrice.toLocaleString()}원) — 정규장(09:00) 자동 집행`,
            };
          }
          continue;
        }

        // [Antigravity-Comment] 동일 봇·종목·방향 중복 주문 의도(OrderIntent) 차단
        if (getActiveSymbolCooldown(stock.code, { db, nowMs })) continue;
        if (hasActiveOrderIntent(db, { botId: realBot.bot_id, symbol: stock.code, side: 'BUY' })) {
          metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
          continue;
        }
        const execReason = `${analysisLabel()} [${realBot.nickname}][${gate.regime} x${gate.regimeMultiplier}] ${quantSig.reason || stock.name + ' 퀀트 진입'} | ${gate.reason}`;
        const intent = createOrderIntent(db, {
          botId: realBot.bot_id,
          symbol: stock.code,
          side: 'BUY',
          market: 'KR',
          requestedQty: 1,
          requestedAmountKrw: unitPrice,
          reason: execReason,
          nowIso,
        });
        let orderRes;
        try {
          orderRes = await executeProtectedRealOrder({
            db,
            bot: realBot,
            stock,
            symbol: stock.code,
            side: 'BUY',
            orderType: 'MARKET',
            market: 'KR',
            qty: 1,
            price: unitPrice,
            orderBudgetKrw: unitPrice,
            brokerBalance: tossBal,
            reason: execReason,
            clientOrderId: intent.clientOrderId,
            nowIso,
          });
        } catch (krErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: isTimeoutError(krErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
            errorMsg: krErr.message,
            nowIso,
          });
          handleRealOrderFailureCooldown('KR', stock.code, krErr.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 오류 대기] ${sellPrefix}${stock.name} — ${String(krErr.message || 'KR 주문 오류').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] KR_UNIT 매수 실패 -> 하위 우선순위 Fallback 진행: ${krErr.message}`);
          if (isTimeoutError(krErr)) return false;
          continue;
        }

        if (needsReconciliation(orderRes)) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'TIMEOUT_UNKNOWN', brokerOrderId: orderRes?.orderId,
            ...fillDetails(orderRes),
            errorMsg: orderRes?.message || '체결 미확정 — 대사 대기', nowIso,
          });
          reservedSymbolsInCycle.add(stock.code);
          updateRealBotIdleStatus(db, realBot, `[체결 확인 대기] ${stock.name}`, nowIso);
          return false;
        }
        if (!orderRes || orderRes.success === false) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes?.message || 'KR_UNIT 주문 거부',
            nowIso,
          });
          handleRealOrderFailureCooldown('KR', stock.code, orderRes?.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 거부 대기] ${sellPrefix}${stock.name} — ${String(orderRes?.message || 'KR 주문 거부').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] KR_UNIT 매수 거부(${orderRes?.message || '실패'}) -> 하위 우선순위 Fallback 진행`);
          continue;
        }
        reservedSymbolsInCycle.add(stock.code);
        const filledPrice = Number(orderRes.executionPrice) > 0 ? Math.round(Number(orderRes.executionPrice)) : unitPrice;
        const filledQty = confirmedQuantity(orderRes);
        const filledAmt = filledPrice * filledQty;
        const fee = calculateOrderBuyFee(filledAmt, stock.code, 'KR');
        const orderId = orderRes.orderId || `TORD_${Date.now()}`;
        const botLogPrefix = gate.regime === 'FALLBACK_PURE_QUANT'
          ? '[🐍 Python 실전매수(Fallback 50%)]'
          : `[🐍 Python 실전매수(${gate.regime} x${gate.regimeMultiplier})]`;

        try {
          withDbTransaction(db, () => {
            openTradeAndPosition(db, {
              botId: realBot.bot_id,
              tradeMode: 'REAL',
              stockCode: stock.code,
              stockName: stock.name,
              orderNo: orderId,
              price: filledPrice,
              qty: filledQty,
              amount: filledAmt,
              buyFee: fee,
              buyDate: nowIso,
              highestPrice: filledPrice,
              buyReason: execReason,
            });

            const deductCost = filledAmt + fee;
            const buyStatusMsg = `${botLogPrefix} ${stock.name} (${filledPrice.toLocaleString()}원, ${quantSig.score}점)`;
            db.prepare(`
              UPDATE bots
              SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                  real_status_msg = ?,
                  last_status_msg = ?,
                  updated_at = ?
              WHERE bot_id = ?
            `).run(
              deductCost,
              deductCost,
              buyStatusMsg,
              `${botLogPrefix} 매수: ${stock.name}`,
              nowIso,
              realBot.bot_id
            );
            realBot.real_status_msg = buyStatusMsg;
            markRecentRealExecution(realBot.bot_id, nowMs);

            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'CONFIRMED',
              ...fillDetails(orderRes),
              brokerOrderId: orderRes.orderId || intent.clientOrderId,
              nowIso,
              rethrow: true,
            });
          });
          try {
            const recentCutoffIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
            db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
              .run(orderId, stock.code, recentCutoffIso);
          } catch (_) {}
        } catch (txErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'LEDGER_SYNC_FAILED',
            ...fillDetails(orderRes),
            brokerOrderId: orderId,
            errorMsg: `체결 후 원장 기록 실패: ${txErr.message}`,
            nowIso,
          });
          txErr.isLedgerSyncFailed = true;
          throw txErr;
        }

        if (tossBal && tossBal.availableCash !== undefined) {
          tossBal.availableCash = Math.max(0, Number(tossBal.availableCash || 0) - filledAmt - fee);
        }
        realExecuted = true;
        executedDetail = {
          stockCode: stock.code,
          regime: gate.regime,
          regimeMultiplier: gate.regimeMultiplier,
          orderBudgetKrw: filledAmt,
        };

        try {
          NotificationService.notifyRealTrade({
            botName: realBot.name,
            botNickname: realBot.nickname,
            side: 'BUY',
            stockName: stock.name,
            stockCode: stock.code,
            qty: filledQty,
            price: filledPrice,
            amount: filledAmt,
            reason: execReason,
            orderId,
          });
        } catch (_) {}
      }
    } else if (priority === 'US_UNIT') {
      if (usHalt || usHeldCount >= MAX_US_SLOTS) continue;
      if (getRealOrderCooldown('US_BUYING_POWER', nowMs)) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 재시도 보호 중`;
        }
        continue;
      }
      const candidate = entryCandidates.find((c) => c.market === 'US' && !reservedSymbolsInCycle.has(c.stock.code));
      if (!candidate) continue;

      const { stock, quantSig, gate } = candidate;
      if (stock.isMock || stock.isSyntheticCandles) continue;
      if (tossBal && !tossBal.isMock && tossBal.usdCashVerified === false && tossBal.krwCashVerified === false) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 토스 잔고 점검 대기] ${sellPrefix}외화/원화 주문가능 예수금 미검증(점검/부분장애) — 정상화 대기 중`;
        }
        continue;
      }
      const effectiveUsMult = (usMult > 0 ? usMult : 1.0) * gate.regimeMultiplier;
      const usScaledRemaining = Math.floor(remainingCap * effectiveUsMult);
      const actualUsd = tossBal?.availableUsd !== undefined ? Number(tossBal.availableUsd) : 0;
      const actualKrw = tossBal?.availableCash !== undefined ? Number(tossBal.availableCash) : 0;
      const accountPurchasingPowerKrw = tossBal ? (actualKrw + (actualUsd * defaultUsdRate)) : usScaledRemaining;
      const availableUsCash = Math.min(accountPurchasingPowerKrw, usScaledRemaining);
      if (availableUsCash <= 0) {
        if (!budgetShortageCandidate && Number(stock.current_price || 0) > 0) {
          budgetShortageCandidate = {
            market: 'US',
            name: stock.name,
            neededKrw: Number(stock.current_price),
            availableKrw: 0,
          };
        }
        continue;
      }

      const priceInfo = (typeof stock.current_price === 'number' && stock.current_price > 0 && stock.isMock === false)
        ? {
            currentPrice: stock.current_price,
            currentPriceUsd: stock.currentPriceUsd,
            exchangeRate: stock.exchangeRate || defaultUsdRate,
            isMock: false,
          }
        : await tossClient.getCurrentPrice(stock.code);
      if (!priceInfo || priceInfo.isMock) continue;
      const unitPriceKrw = Number(priceInfo.currentPrice || stock.current_price || 0);
      const unitPriceUsdNum = Number(priceInfo.currentPriceUsd || (unitPriceKrw / (priceInfo.exchangeRate || defaultUsdRate || 1345)));
      const unitPriceUsd = unitPriceUsdNum.toFixed(2);

      if (availableUsCash < unitPriceKrw && unitPriceKrw > 0) {
        if (!budgetShortageCandidate) {
          budgetShortageCandidate = {
            market: 'US',
            name: stock.name,
            neededKrw: unitPriceKrw,
            availableKrw: availableUsCash,
          };
        }
        continue;
      }

      if (availableUsCash >= unitPriceKrw && unitPriceKrw > 0) {
        if (tossBal && (tossBal.availableUsd !== undefined || tossBal.availableCash !== undefined)) {
          const hasUsdPower = actualUsd >= unitPriceUsdNum;
          // [Antigravity-Comment] 원화 자동환전 매수 시 환율 변동·수수료 버퍼 5% 가산 확인
          const hasAutoFxKrwPower = tossBal.autoFxEnabled !== false && actualKrw >= Math.ceil(unitPriceKrw * 1.05);
          if (!hasUsdPower && !hasAutoFxKrwPower) {
            if (!budgetShortageCandidate) {
              budgetShortageCandidate = {
                market: 'US',
                name: stock.name,
                neededKrw: unitPriceKrw,
                availableKrw: availableUsCash,
              };
            }
            continue;
          }
        }

        const resolvedUs23h = us23hSettings || loadUs23hSettings(db);
        const resolvedUsSession = usSession || resolveUsSessionForTrading(usMarket, resolvedUs23h, nowMs);
        if (!resolvedUsSession.canBuyUnit || resolvedUsSession.isOpeningNoiseWindow) {
          if (!deferredWaitStatus) {
            deferredWaitStatus = {
              msg: resolvedUsSession.isOpeningNoiseWindow
                ? `[⏳ 미국 개장 노이즈 유예] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} 1주 ($${unitPriceUsd}) — 개장 직후 10분(09:30~09:40 ET) 경과 후 자동 체결`
                : `[⏳ 미국장 개장대기] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} 1주 ($${unitPriceUsd}) — ${resolvedUsSession.label || resolvedUsSession.session} (주문 허용 구간 대기)`,
            };
          }
          continue;
        }

        if (getActiveSymbolCooldown(stock.code, { db, nowMs })) continue;
        if (hasActiveOrderIntent(db, { botId: realBot.bot_id, symbol: stock.code, side: 'BUY' })) {
          metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
          continue;
        }
        const useExtendedLimit = Boolean(resolvedUsSession.isExtended);
        const limitBufferPct = Number(resolvedUs23h.us_extended_limit_buffer_pct ?? 0.35);
        const usLimitPrice = useExtendedLimit
          ? calculateUsLimitPrice(
              'BUY',
              {
                ...stock,
                ...priceInfo,
                currentPriceUsd: unitPriceUsdNum,
              },
              limitBufferPct
            )
          : null;
        const usOrderType = useExtendedLimit ? 'LIMIT' : 'MARKET';
        const execReason = `${analysisLabel()} [${realBot.nickname}][${gate.regime} x${gate.regimeMultiplier}][${resolvedUsSession.session}] ${quantSig.reason || stock.name + ' 퀀트 진입'} | ${gate.reason}`;
        const intent = createOrderIntent(db, {
          botId: realBot.bot_id,
          symbol: stock.code,
          side: 'BUY',
          market: 'US',
          requestedQty: 1,
          requestedAmountKrw: unitPriceKrw,
          reason: execReason,
          nowIso,
        });
        let orderRes;
        try {
          orderRes = await executeProtectedRealOrder({
            db,
            bot: realBot,
            stock,
            symbol: stock.code,
            side: 'BUY',
            orderType: usOrderType,
            limitPrice: usLimitPrice,
            sessionCode: resolvedUsSession.session,
            timeoutSec: useExtendedLimit ? resolvedUs23h.us_limit_order_timeout_sec : null,
            market: 'US',
            qty: 1,
            price: unitPriceKrw,
            orderBudgetKrw: unitPriceKrw,
            exchangeRate: priceInfo.exchangeRate || defaultUsdRate,
            brokerBalance: tossBal,
            reason: execReason,
            clientOrderId: intent.clientOrderId,
            nowIso,
          });
        } catch (usUnitErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: isTimeoutError(usUnitErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
            errorMsg: usUnitErr.message,
            nowIso,
          });
          handleRealOrderFailureCooldown('US', stock.code, usUnitErr.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 오류 대기] ${sellPrefix}${stock.name} — ${String(usUnitErr.message || 'US 온주 오류').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] US_UNIT 매수 실패 -> 하위 우선순위 Fallback 진행: ${usUnitErr.message}`);
          if (isTimeoutError(usUnitErr)) return false;
          continue;
        }

        if (needsReconciliation(orderRes)) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'TIMEOUT_UNKNOWN', brokerOrderId: orderRes?.orderId,
            ...fillDetails(orderRes),
            errorMsg: orderRes?.message || '체결 미확정 — 대사 대기', nowIso,
          });
          reservedSymbolsInCycle.add(stock.code);
          updateRealBotIdleStatus(db, realBot, `[체결 확인 대기] ${stock.name}`, nowIso);
          return false;
        }
        if (!orderRes || orderRes.success === false) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes?.message || 'US_UNIT 주문 거부',
            nowIso,
          });
          handleRealOrderFailureCooldown('US', stock.code, orderRes?.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 거부 대기] ${sellPrefix}${stock.name} — ${String(orderRes?.message || 'US 온주 거부').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] US_UNIT 매수 거부(${orderRes?.message || '실패'}) -> 하위 우선순위 Fallback 진행`);
          continue;
        }
        reservedSymbolsInCycle.add(stock.code);
        const filledPriceKrw = Number(orderRes.executionPrice) > 0 ? Math.round(Number(orderRes.executionPrice)) : unitPriceKrw;
        const filledQtyUs = confirmedQuantity(orderRes);
        const filledAmtKrw = Math.round(filledPriceKrw * filledQtyUs);
        const spentUsd = filledAmtKrw / (priceInfo.exchangeRate || defaultUsdRate || 1345);
        const fee = calculateOrderBuyFee(filledAmtKrw, stock.code, 'US');
        const orderId = orderRes.orderId || `TORD_${Date.now()}`;
        const botLogPrefix = gate.regime === 'FALLBACK_PURE_QUANT'
          ? '[🐍 Python 실전매수(Fallback 50%)]'
          : `[🐍 Python 실전매수(${gate.regime} x${gate.regimeMultiplier})]`;

        try {
          withDbTransaction(db, () => {
            openTradeAndPosition(db, {
              botId: realBot.bot_id,
              tradeMode: 'REAL',
              stockCode: stock.code,
              stockName: stock.name,
              orderNo: orderId,
              price: filledPriceKrw,
              qty: filledQtyUs,
              amount: filledAmtKrw,
              buyFee: fee,
              buyDate: nowIso,
              highestPrice: filledPriceKrw,
              buyReason: execReason,
            });

            const deductCost = filledAmtKrw + fee;
            const buyStatusMsg = `${botLogPrefix} 미국 1주: ${stock.name} ($${unitPriceUsd}, ${quantSig.score}점)`;
            db.prepare(`
              UPDATE bots
              SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                  real_status_msg = ?,
                  last_status_msg = ?,
                  updated_at = ?
              WHERE bot_id = ?
            `).run(
              deductCost,
              deductCost,
              buyStatusMsg,
              `${botLogPrefix} 1주 매수: ${stock.name}`,
              nowIso,
              realBot.bot_id
            );
            realBot.real_status_msg = buyStatusMsg;
            markRecentRealExecution(realBot.bot_id, nowMs);

            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'CONFIRMED',
              ...fillDetails(orderRes),
              brokerOrderId: orderRes.orderId || intent.clientOrderId,
              nowIso,
              rethrow: true,
            });
          });
          try {
            const recentCutoffIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
            db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
              .run(orderId, stock.code, recentCutoffIso);
          } catch (_) {}
        } catch (txErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'LEDGER_SYNC_FAILED',
            ...fillDetails(orderRes),
            brokerOrderId: orderId,
            errorMsg: `체결 후 원장 기록 실패: ${txErr.message}`,
            nowIso,
          });
          txErr.isLedgerSyncFailed = true;
          throw txErr;
        }

        if (tossBal) {
          if (tossBal.availableUsd !== undefined && actualUsd >= spentUsd) {
            tossBal.availableUsd = Math.max(0, parseFloat((actualUsd - spentUsd).toFixed(2)));
          } else if (tossBal.availableCash !== undefined) {
            tossBal.availableCash = Math.max(0, actualKrw - filledAmtKrw - fee);
          }
        }
        realExecuted = true;
        executedDetail = {
          stockCode: stock.code,
          regime: gate.regime,
          regimeMultiplier: gate.regimeMultiplier,
          orderBudgetKrw: filledAmtKrw,
        };

        try {
          NotificationService.notifyRealTrade({
            botName: realBot.name,
            botNickname: realBot.nickname,
            side: 'BUY',
            stockName: stock.name,
            stockCode: stock.code,
            qty: filledQtyUs,
            price: filledPriceKrw,
            amount: filledAmtKrw,
            reason: execReason,
            orderId,
          });
        } catch (_) {}
      }
    } else if (priority === 'US_FRACTIONAL') {
      if (usHalt || usHeldCount >= MAX_US_SLOTS) continue;
      if (getRealOrderCooldown('US_BUYING_POWER', nowMs)) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 재시도 보호 중`;
        }
        continue;
      }

      const candidate = entryCandidates.find((c) => c.market === 'US' && !reservedSymbolsInCycle.has(c.stock.code));
      if (!candidate) continue;

      const { stock, quantSig, gate, orderBudgetKrw } = candidate;
      if (stock.isMock || stock.isSyntheticCandles) continue;

      if (tossBal && !tossBal.isMock && tossBal.usdCashVerified === false) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 토스 잔고 점검 대기] ${sellPrefix}외화 주문가능 예수금 미검증(점검/부분장애) — 정상화 대기 중`;
        }
        continue;
      }

      const priceInfo = (typeof stock.current_price === 'number' && stock.current_price > 0 && stock.isMock === false)
        ? {
            currentPrice: stock.current_price,
            currentPriceUsd: stock.currentPriceUsd,
            exchangeRate: stock.exchangeRate || defaultUsdRate,
            isMock: false,
          }
        : await tossClient.getCurrentPrice(stock.code);
      if (!priceInfo || priceInfo.isMock) continue;

      const usdRate = priceInfo.exchangeRate || defaultUsdRate || 1345;
      const effectiveUsMult = (usMult > 0 ? usMult : 1.0) * gate.regimeMultiplier;
      const usScaledRemaining = Math.floor(remainingCap * effectiveUsMult);

      const hasExplicitBal = Boolean(tossBal && (tossBal.availableUsd !== undefined || tossBal.availableCash !== undefined));
      const actualUsd = tossBal?.availableUsd !== undefined ? Number(tossBal.availableUsd) : 0;
      const actualKrw = tossBal?.availableCash !== undefined ? Number(tossBal.availableCash) : 0;
      const accountTotalPurchasingPowerKrw = hasExplicitBal ? (actualKrw + (actualUsd * usdRate)) : usScaledRemaining;

      // [Antigravity-Comment] 토스증권 미국 소수점 주문 최소 단위($1.00)
      const minOrderUsd = 1.0;
      const minOrderKrw = Math.max(minFractionalKrw, Math.ceil(usdRate * minOrderUsd));

      // 소액 계좌 데드락 해소:
      // 1) 미청산 포지션 0건이면 계좌 합산 유휴자금(배수 적용) 허용
      // 2) 기보유가 있더라도 봇 잔여 가용금(remainingCap)과 계좌 총가용금이 최소 소수점 주문금($1.00) 이상이고
      //    허용 레짐(effectiveUsMult > 0)이면 이중 축소로 인한 $1 미만 데드락을 방지해 최소 주문 단위($1.00) 바닥 보장
      let effectiveUsScaledRemaining = usScaledRemaining;
      if (effectiveUsMult > 0 && accountTotalPurchasingPowerKrw >= minOrderKrw && usScaledRemaining < minOrderKrw) {
        const openRealCntRow = db.prepare(
          "SELECT COUNT(*) AS cnt FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)"
        ).get();
        if (Number(openRealCntRow?.cnt || 0) === 0) {
          effectiveUsScaledRemaining = Math.max(usScaledRemaining, Math.floor(accountTotalPurchasingPowerKrw * effectiveUsMult));
        } else if (remainingCap >= minOrderKrw) {
          effectiveUsScaledRemaining = minOrderKrw;
        }
      }

      const maxAffordableByUsd = Math.floor(actualUsd * 100) / 100;
      const maxAffordableByKrwFx = tossBal?.autoFxEnabled !== false
        ? Math.floor(((actualKrw / 1.05) / usdRate) * 100) / 100
        : maxAffordableByUsd;
      const maxAffordableUsd = hasExplicitBal ? Math.max(maxAffordableByUsd, maxAffordableByKrwFx) : 50;

      // 레짐 비중 및 동적 포지션 사이징 반영 (계좌 실제 가용 한도 내 캡핑 + 토스 최소 소수점 주문 $1.00 보장)
      const botBudgetCapKrw = Math.max(minOrderKrw, effectiveUsScaledRemaining);
      const rawDesiredKrw = Math.min(Math.max(orderBudgetKrw, minOrderKrw), botBudgetCapKrw, 50 * usdRate);
      const desiredUsd = Math.max(minOrderUsd, Math.floor((rawDesiredKrw / usdRate) * 100) / 100);
      const targetUsd = maxAffordableUsd >= minOrderUsd ? Math.max(minOrderUsd, Math.min(desiredUsd, maxAffordableUsd)) : minOrderUsd;
      const targetKrw = Math.round(targetUsd * usdRate);

      if (accountTotalPurchasingPowerKrw < targetKrw) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[예수금 부족 대기] ${sellPrefix}최소 소수점 주문금($${targetUsd.toFixed(2)} / 약 ${targetKrw.toLocaleString()}원) 미달 (현재 가용: ${Math.round(accountTotalPurchasingPowerKrw).toLocaleString()}원)`;
        }
        continue;
      }

      if (effectiveUsScaledRemaining < Math.min(targetKrw, minOrderKrw)) {
        if (!budgetShortageCandidate) {
          budgetShortageCandidate = {
            market: 'US',
            name: stock.name,
            neededKrw: Math.min(targetKrw, minOrderKrw),
            availableKrw: effectiveUsScaledRemaining,
          };
        }
        continue;
      }

      if (tossBal && (tossBal.availableUsd !== undefined || tossBal.availableCash !== undefined)) {
        const hasDirectUsd = actualUsd >= targetUsd;
        const hasAutoFxKrw = tossBal.autoFxEnabled !== false && actualKrw >= Math.ceil(targetKrw * 1.05);
        if (!hasDirectUsd && !hasAutoFxKrw) {
          if (!preCheckSkipMsg) {
            preCheckSkipMsg = `[달러/예수금 부족 대기] ${sellPrefix}주문 가능 달러($${targetUsd.toFixed(2)}) 또는 원화 자동환전 여유금(${Math.ceil(targetKrw * 1.05).toLocaleString()}원) 부족`;
          }
          continue;
        }
      }

      const resolvedUs23hFrac = us23hSettings || loadUs23hSettings(db);
      const resolvedUsSessionFrac = usSession || resolveUsSessionForTrading(usMarket, resolvedUs23hFrac, nowMs);
      if (!resolvedUsSessionFrac.canTradeFractional || resolvedUsSessionFrac.isOpeningNoiseWindow) {
        if (!deferredWaitStatus) {
          deferredWaitStatus = {
            msg: resolvedUsSessionFrac.isOpeningNoiseWindow
              ? `[⏳ 미국 개장 노이즈 유예] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} $${targetUsd.toFixed(2)} (약 ${targetKrw.toLocaleString()}원) — 개장 직후 10분(09:30~09:40 ET) 경과 후 자동 체결`
              : `[⏳ 소수점 예약대기] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} $${targetUsd.toFixed(2)} (약 ${targetKrw.toLocaleString()}원) — 미국 정규장 소수점 가능 시간(${usMarket?.nextFractionalTime || '23:30'}) 개장 즉시 자동 체결`,
            lastStatusMsg: resolvedUsSessionFrac.isOpeningNoiseWindow
              ? `[⏳ 미국 개장 노이즈 유예] ${stock.name} $${targetUsd.toFixed(2)} (개장 10분 경과 후 자동 주문)`
              : `[⏳ 소수점 예약대기] ${stock.name} $${targetUsd.toFixed(2)} (${usMarket?.nextFractionalTime || '23:30'} 개장 시 자동 주문)`,
          };
        }
        // 미국 정규장 소수점 창(09:30~15:00 ET) 외 또는 개장 직후 10분 노이즈 구간에는 소수점 발주를 안전 스킵
        continue;
      }

      if (getActiveSymbolCooldown(stock.code, { db, nowMs })) continue;
      if (hasActiveOrderIntent(db, { botId: realBot.bot_id, symbol: stock.code, side: 'BUY' })) {
        metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
        continue;
      }
      const execReason = `${analysisLabel()} [${realBot.nickname}][${gate.regime} x${gate.regimeMultiplier}] ${quantSig.reason || stock.name + ' 소수점 진입'} | ${gate.reason}`;
      const intent = createOrderIntent(db, {
        botId: realBot.bot_id,
        symbol: stock.code,
        side: 'BUY',
        market: 'US',
        requestedQty: 0,
        requestedAmountKrw: targetKrw,
        reason: execReason,
        nowIso,
      });
      let orderRes;
      try {
        orderRes = await executeProtectedRealOrder({
          db,
          bot: realBot,
          stock,
          symbol: stock.code,
          side: 'BUY',
          orderType: 'MARKET',
          market: 'US',
          orderAmount: targetUsd,
          price: Number(priceInfo.currentPrice || stock.current_price || 0),
          orderBudgetKrw: targetKrw,
          exchangeRate: priceInfo.exchangeRate || defaultUsdRate,
          brokerBalance: tossBal,
          reason: execReason,
          clientOrderId: intent.clientOrderId,
          nowIso,
        });
      } catch (fracErr) {
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: isTimeoutError(fracErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
          errorMsg: fracErr.message,
          nowIso,
        });
        const cd = handleRealOrderFailureCooldown('US', stock.code, fracErr.message, nowMs);
        if (cd?.kind === 'INSUFFICIENT_POWER') {
          lastBuyErrorMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 토스 앱에서 달러(USD) 환전 필요`;
          forceIdleStatus = true;
        } else {
          lastBuyErrorMsg = `[⚠️ 실전 매수 오류 대기] ${sellPrefix}${stock.name} — ${String(fracErr.message || '소수점 주문 오류').replace(/\s+/g, ' ').slice(0, 70)}`;
        }
        // KR_UNIT / US_UNIT과 동일하게 하위 우선순위 Fallback 진행 (throw 시 KR_UNIT 기회 상실 및 오인 쿨다운 방지)
        console.warn(`[SchedulerService] US_FRACTIONAL 매수 실패 -> 하위 우선순위 Fallback 진행: ${fracErr.message}`);
        if (isTimeoutError(fracErr)) return false;
        continue;
      }

      if (needsReconciliation(orderRes)) {
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: 'TIMEOUT_UNKNOWN', brokerOrderId: orderRes?.orderId,
          ...fillDetails(orderRes),
          errorMsg: orderRes?.message || '체결 미확정 — 대사 대기', nowIso,
        });
        reservedSymbolsInCycle.add(stock.code);
        updateRealBotIdleStatus(db, realBot, `[체결 확인 대기] ${stock.name}`, nowIso);
        return false;
      }
      if (!orderRes || orderRes.success === false) {
        const failText = orderRes?.message || '미국 소수점 실전 매수 주문 실행 실패';
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: 'FAILED',
          errorMsg: failText,
          nowIso,
        });
        const cd = handleRealOrderFailureCooldown('US', stock.code, failText, nowMs);
        if (cd?.kind === 'INSUFFICIENT_POWER') {
          lastBuyErrorMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 토스 앱에서 달러(USD) 환전 필요`;
          forceIdleStatus = true;
        } else {
          lastBuyErrorMsg = `[⚠️ 실전 매수 거부 대기] ${sellPrefix}${stock.name} — ${String(failText).replace(/\s+/g, ' ').slice(0, 70)}`;
        }
        console.warn(`[SchedulerService] US_FRACTIONAL 매수 거부(${failText}) -> 하위 우선순위 Fallback 진행`);
        continue;
      }
      reservedSymbolsInCycle.add(stock.code);
      const unitPriceKrw = Number(orderRes.executionPrice) > 0
        ? Math.round(Number(orderRes.executionPrice))
        : Number(priceInfo.currentPrice || stock.current_price || 1);
      const fractionalQty = confirmedQuantity(orderRes);
      const actualCostKrw = Math.max(1, Math.round(unitPriceKrw * fractionalQty));
      const spentUsd = actualCostKrw / usdRate;
      const fee = calculateOrderBuyFee(actualCostKrw, stock.code, 'US');
      const orderId = orderRes.orderId || `TORD_${Date.now()}`;
      const botLogPrefix = gate.regime === 'FALLBACK_PURE_QUANT'
        ? '[🐍 Python 실전매수(Fallback 50%)]'
        : `[🐍 Python 실전매수(${gate.regime} x${gate.regimeMultiplier})]`;

      try {
        withDbTransaction(db, () => {
          openTradeAndPosition(db, {
            botId: realBot.bot_id,
            tradeMode: 'REAL',
            stockCode: stock.code,
            stockName: stock.name,
            orderNo: orderId,
            price: unitPriceKrw,
            qty: fractionalQty,
            amount: actualCostKrw,
            buyFee: fee,
            buyDate: nowIso,
            highestPrice: unitPriceKrw,
            buyReason: execReason,
          });

          const deductCost = actualCostKrw + fee;
          const buyStatusMsg = `${botLogPrefix} 미국 소수점: ${stock.name} $${spentUsd.toFixed(2)} (${fractionalQty}주, ${quantSig.score}점)`;
          db.prepare(`
            UPDATE bots
            SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                real_status_msg = ?,
                last_status_msg = ?,
                updated_at = ?
            WHERE bot_id = ?
          `).run(
            deductCost,
            deductCost,
            buyStatusMsg,
            `${botLogPrefix} 소수점 매수: ${stock.name} ($${spentUsd.toFixed(2)})`,
            nowIso,
            realBot.bot_id
          );
          realBot.real_status_msg = buyStatusMsg;
          markRecentRealExecution(realBot.bot_id, nowMs);

          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'CONFIRMED',
            ...fillDetails(orderRes),
            brokerOrderId: orderRes.orderId || intent.clientOrderId,
            nowIso,
            rethrow: true,
          });
        });
        try {
          const recentCutoffIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
          db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
            .run(orderId, stock.code, recentCutoffIso);
        } catch (_) {}
      } catch (txErr) {
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: 'LEDGER_SYNC_FAILED',
          ...fillDetails(orderRes),
          brokerOrderId: orderId,
          errorMsg: `체결 후 원장 기록 실패: ${txErr.message}`,
          nowIso,
        });
        txErr.isLedgerSyncFailed = true;
        throw txErr;
      }

      if (tossBal) {
        if (tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= spentUsd) {
          tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd || 0) - spentUsd).toFixed(2)));
        } else if (tossBal.availableCash !== undefined) {
          tossBal.availableCash = Math.max(0, Number(tossBal.availableCash || 0) - actualCostKrw - fee);
        }
      }
      realExecuted = true;
      statusUpdatedInBuy = true;
      executedDetail = {
        stockCode: stock.code,
        regime: gate.regime,
        regimeMultiplier: gate.regimeMultiplier,
        orderBudgetKrw: actualCostKrw,
      };

      try {
        NotificationService.notifyRealTrade({
          botName: realBot.name,
          botNickname: realBot.nickname,
          side: 'BUY',
          stockName: stock.name,
          stockCode: stock.code,
          qty: fractionalQty,
          price: unitPriceKrw,
          amount: actualCostKrw,
          reason: execReason,
          orderId,
        });
      } catch (_) {}
    }
  }

  // [Antigravity-Comment] 모든 우선순위에서 매수 미체결 시 사용자에게 가장 명확한 대기 사유를 우선순위대로 표시
  if (!realExecuted && !statusUpdatedInBuy) {
    if (!lastBuyErrorMsg && !deferredWaitStatus && !preCheckSkipMsg && !budgetShortageCandidate && entryCandidates.length > 0) {
      const enabledMarkets = new Set();
      if (priorityList.includes('KR_UNIT')) enabledMarkets.add('KR');
      if (priorityList.includes('US_UNIT') || priorityList.includes('US_FRACTIONAL')) enabledMarkets.add('US');
      const hasMatchingMarketCandidate = entryCandidates.some((c) => enabledMarkets.has(c.market));
      if (!hasMatchingMarketCandidate) {
        const topCand = entryCandidates[0];
        preCheckSkipMsg = `[⏸️ 우선순위 설정 스킵] ${sellPrefix}매수 후보 ${topCand.stock?.name || topCand.stock?.code}(${topCand.market}) 시장이 구매 우선순위(${priorityList.join(',')})에서 제외됨`;
      }
    }
    if (lastBuyErrorMsg) {
      updateRealBotIdleStatus(db, realBot, lastBuyErrorMsg, nowIso, { force: forceIdleStatus });
    } else if (deferredWaitStatus) {
      updateRealBotIdleStatus(db, realBot, deferredWaitStatus.msg, nowIso, {
        lastStatusMsg: deferredWaitStatus.lastStatusMsg || null,
      });
    } else if (preCheckSkipMsg) {
      updateRealBotIdleStatus(db, realBot, preCheckSkipMsg, nowIso);
    } else {
      const fallbackMsg = budgetShortageCandidate
        ? `[💸 예산 부족 대기] ${sellPrefix}매수 후보 ${budgetShortageCandidate.name} (${Math.round(budgetShortageCandidate.neededKrw).toLocaleString()}원) > 가용금 ${Math.round(budgetShortageCandidate.availableKrw).toLocaleString()}원 — 매수 가능 종목 탐색 중`
        : `[🔍 진입 조건 탐색 중] ${sellPrefix}주문 가능 조건 충족 종목 대기 중 (가용 ${Math.round(remainingCap).toLocaleString()}원)`;
      updateRealBotIdleStatus(db, realBot, fallbackMsg, nowIso);
    }
  }

  return executedDetail || realExecuted;
}

