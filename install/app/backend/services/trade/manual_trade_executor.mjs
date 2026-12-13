import { getActiveSymbolCooldown } from '../../common/pre_trade_guard.mjs';
import { confirmedQuantity, fillDetails, needsReconciliation } from "../../common/order_fill.mjs";
/**
 * 웹 수동 매수/매도 실행기 (가상 아레나 및 KR/US 온주·소수점·부분청산 실전 매매)
 */
import { getDb, runTransaction } from "../../db/index.mjs";
import { kiwoomClient, tossClient, ALL_CANDIDATE_STOCKS } from "../market_service.mjs";
import { virtualEngine, BotService } from "../bot_service.mjs";
import {
  getUsMarketSessionStatus,
  calculateUsLimitPrice,
  loadUs23hSettings,
} from "../../common/market_session.mjs";
import { NotificationService } from "../../common/notification_service.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";
import {
  calculateOrderBuyFee,
  calculateOrderSellCosts,
  openTradeAndPosition,
  closeTradeAndPosition,
} from "../../common/trade_ledger.mjs";
import {
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  isTimeoutError,
} from "../../common/risk_guard.mjs";
import { pythonBridge, executeProtectedRealOrder } from "./protected_order_gateway.mjs";
import { registerSymbolCooldown } from "../../common/pre_trade_guard.mjs";

export async function executeManualTradeImpl({ botId, side, stockCode, positionId }) {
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
            if (getActiveSymbolCooldown(targetStock.code, { db })) throw new Error(`[${targetStock.code}] 재진입 쿨다운 활성`);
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
            if (needsReconciliation(orderRes) || orderRes.success === false) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: needsReconciliation(orderRes) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
                ...fillDetails(orderRes),
                brokerOrderId: orderRes?.orderId,
                errorMsg: orderRes?.message || '미국 1주 온주 실전 매수 주문 실행 실패',
                nowIso,
              });
              throw new Error(orderRes?.message || '미국 1주 온주 실전 매수 주문 실행 실패 (가용 예산 보존)');
            }
            const actualUnitPriceKrw = Number(orderRes.executionPrice) > 0
              ? Math.round(Number(orderRes.executionPrice))
              : unitPriceKrw;
            const actualFilledQty = confirmedQuantity(orderRes);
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
                  ...fillDetails(orderRes),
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
                ...fillDetails(orderRes),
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
              price: actualUnitPriceKrw,
              qty: actualFilledQty,
              amount: actualTotalCostKrw,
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

            if (getActiveSymbolCooldown(targetStock.code, { db })) throw new Error(`[${targetStock.code}] 재진입 쿨다운 활성`);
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
            if (needsReconciliation(orderRes) || orderRes.success === false) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: needsReconciliation(orderRes) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
                ...fillDetails(orderRes),
                brokerOrderId: orderRes?.orderId,
                errorMsg: orderRes?.message || '미국 소수점 실전 매수 주문 실행 실패',
                nowIso,
              });
              throw new Error(orderRes?.message || '미국 소수점 실전 매수 주문 실행 실패 (가용 예산 보존)');
            }

            const executionPrice = Number(orderRes.executionPrice) > 0
              ? Math.round(Number(orderRes.executionPrice))
              : priceInfo.currentPrice;
            const fractionalQty = confirmedQuantity(orderRes);
            const actualSpentKrw = Math.round(executionPrice * fractionalQty);
            const spentUsd = actualSpentKrw / usdRate;
            const fee = calculateOrderBuyFee(actualSpentKrw, targetStock.code, 'US');
            const orderNo = orderRes.orderId || `TORD_${Date.now()}`;

            if (tossBal) {
              if (tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= spentUsd) {
                tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd) - spentUsd).toFixed(2)));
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
                  ...fillDetails(orderRes),
                  brokerOrderId: orderNo,
                  nowIso,
                  rethrow: true,
                });
                const manualMsg = `[🐍 Python 실전매수(수동)] 미국 소수점: ${targetStock.name} ($${spentUsd.toFixed(2)}, 약 ${fractionalQty}주)`;
                db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
                  .run(manualMsg, manualMsg, nowIso, botId);
              });
            } catch (txErr) {
              updateOrderIntentStatus(db, intent.clientOrderId, {
                status: 'LEDGER_SYNC_FAILED',
                ...fillDetails(orderRes),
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
              amount: actualSpentKrw,
              reason: buyReason,
              orderId: orderRes.orderId,
            });

            return {
              success: true,
              message: `[실전 Python] 미국 소수점 금액 매수 성공: ${targetStock.name} ($${spentUsd.toFixed(2)}, 약 ${fractionalQty}주)`,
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

          if (getActiveSymbolCooldown(targetStock.code, { db })) throw new Error(`[${targetStock.code}] 재진입 쿨다운 활성`);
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
          if (needsReconciliation(orderRes) || orderRes.success === false) {
            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: needsReconciliation(orderRes) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
              ...fillDetails(orderRes),
              brokerOrderId: orderRes?.orderId,
              errorMsg: orderRes?.message || '국내 1주 온주 실전 매수 주문 실행 실패',
              nowIso,
            });
            throw new Error(orderRes?.message || '국내 1주 온주 실전 매수 주문 실행 실패 (가용 예산 보존)');
          }

          const executionPrice = Number(orderRes.executionPrice) > 0
            ? Math.round(Number(orderRes.executionPrice))
            : priceInfo.currentPrice;
          const actualBuyQty = confirmedQuantity(orderRes);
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
                ...fillDetails(orderRes),
                brokerOrderId: orderNo,
                nowIso,
                rethrow: true,
              });
              const manualMsg = `[🐍 Python 실전매수(수동)] ${targetStock.name} ${actualBuyQty}주 (${actualTotalCost.toLocaleString()}원)`;
              db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
                .run(manualMsg, manualMsg, nowIso, botId);
            });
          } catch (txErr) {
            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'LEDGER_SYNC_FAILED',
              ...fillDetails(orderRes),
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
            qty: actualBuyQty,
            amount: actualTotalCost,
            reason: buyReason,
            orderId: orderRes.orderId,
          });

          return {
            success: true,
            message: `[실전 Python] 국내 1주 온주 매수 성공: ${targetStock.name} ${actualBuyQty}주`,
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
        if (needsReconciliation(orderRes)) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'TIMEOUT_UNKNOWN',
            ...fillDetails(orderRes),
            brokerOrderId: orderRes?.orderId || null,
            errorMsg: orderRes?.message || '수동 매도 체결 미확정 — 원장 기록 보류 및 대사 대기',
            nowIso,
          });
          return {
            success: false,
            isPendingFill: true,
            orderStatus: orderRes?.orderStatus || 'SUBMITTED',
            message: orderRes?.message || '수동 매도 주문이 접수되었으나 체결이 아직 확정되지 않아 원장 기록을 보류했습니다.',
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
        const resolvedSellQty = Math.min(posQty, confirmedQuantity(orderRes));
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

        if (isPartialFill && orderRes.orderStatus !== 'PARTIAL_CANCELLED' && orderRes.orderId) {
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
              ...fillDetails(orderRes),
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
            ...fillDetails(orderRes),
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
          price: resolvedExecPrice,
          qty: resolvedSellQty,
          amount: sellAmount,
          profitKrw,
          profitPct,
          reason: '웹 수동 실전 매도 청산',
          orderId: orderRes.orderId,
        });

        return {
          success: true,
          message: `[실전 Python] ${isPartialFill ? "부분 매도" : "매도 청산 완료"}: ${targetPos.stock_name} ${resolvedSellQty}주 (손익: ${profitKrw.toLocaleString()}원)`,
          orderRes,
        };
      }
    }

    throw new Error('side는 BUY 또는 SELL이어야 합니다.');
  }

