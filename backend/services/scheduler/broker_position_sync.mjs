/**
 * 토스증권 실계좌 보유 잔고 <-> 로컬 DB(bot_positions/trades) 동기화 및 고스트/중복 정리 구현체
 */
import { safeNum } from "../../db/index.mjs";
import {
  isUsSymbol,
  calculateOrderBuyFee,
  calculateOrderSellCosts,
  openTradeAndPosition,
  closeTradeAndPosition,
  recoverPartialSell,
} from "../../common/trade_ledger.mjs";
import { updateOrderIntentStatus } from "../../common/risk_guard.mjs";
import { withDbTransaction } from "./real_order_state.mjs";

export function syncRealHoldingsWithDbImpl(db, activeRealBots, tossBal, nowIso, allBots = null, options = {}) {
    if (!tossBal || tossBal.isMock || tossBal.holdingsVerified === false || !Array.isArray(tossBal.holdings)) {
      return;
    }

    const forceGhostCleanup = Boolean(options?.forceGhostCleanup);
    const settlementGraceMs = Number(options?.settlementGraceMs ?? 120000);
    const nowMs = Date.parse(nowIso) || Date.now();
    const openRealPositions = db.prepare("SELECT * FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'").all();
    const heldSymbolsInToss = new Set(tossBal.holdings.filter((h) => Number(h.qty) > 0).map((h) => h.stockCode));

    // 1) 토스 실계좌에서 이미 전량 매도되어 잔고가 0인 DB 포지션은 CLOSED 정리 (체결 유예 120초 보호, 단 확정/실패 매도 의도 존재 시 즉시 복원)
    let closedGhostRealPos = false;
    for (const pos of openRealPositions) {
      if (!heldSymbolsInToss.has(pos.stock_code)) {
        // 매도 체결 후 DB 기록 실패(LEDGER_SYNC_FAILED) 또는 타임아웃 대사(CONFIRMED) 의도가 남아 있으면 120초 매수 유예보다 우선하여 원 주문번호·손익 복원
        let failedSellIntent = null;
        try {
          const sellIntentCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
          const sellCandidates = db.prepare(`
            SELECT * FROM order_intents
            WHERE symbol = ? AND side = 'SELL' AND status IN ('LEDGER_SYNC_FAILED', 'CONFIRMED')
              AND (broker_order_id IS NULL OR broker_order_id != 'EXTERNAL_MANUAL_CLOSE')
              AND (created_at >= ? OR updated_at >= ?)
            ORDER BY id DESC LIMIT 5
          `).all(pos.stock_code, sellIntentCutoffIso, sellIntentCutoffIso);
          for (const it of sellCandidates) {
            if (it.broker_order_id === 'EXTERNAL_MANUAL_CLOSE') continue;
            const keys = [it.broker_order_id, it.client_order_id].filter(Boolean);
            const alreadyUsed = keys.length > 0
              ? db.prepare(`SELECT id FROM trades WHERE sell_order_no IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(...keys)
              : null;
            if (!alreadyUsed) {
              failedSellIntent = it;
              break;
            }
          }
        } catch (_) {}

        if (!failedSellIntent && !forceGhostCleanup && pos.created_at) {
          const rawTs = String(pos.created_at);
          // [Antigravity-Comment] SQLite `YYYY-MM-DD HH:MM:SS` 형식과 ISO-8601 `T...Z` 형식을 모두 UTC로 일관 파싱
          const createdMs = rawTs.includes('T')
            ? Date.parse(rawTs)
            : Date.parse(`${rawTs.replace(' ', 'T')}Z`);
          if (Number.isFinite(createdMs) && createdMs > 0 && (nowMs - createdMs) < settlementGraceMs) {
            continue;
          }
        }

        closedGhostRealPos = true;

        if (failedSellIntent && pos.trade_id) {
          const posQty = Number(pos.qty || failedSellIntent.requested_qty || 0);
          const posBuyAmt = Number(pos.buy_amount || 0);
          const estSellAmt = Math.round(Number(failedSellIntent.requested_amount_krw || posBuyAmt));
          const estSellPrice = posQty > 0 ? Math.round(estSellAmt / posQty) : Number(pos.avg_buy_price || 0);
          const { totalSellCosts } = calculateOrderSellCosts(estSellAmt, pos.stock_code, failedSellIntent.market || null);
          const feeAndTax = totalSellCosts + Number(pos.buy_fee || 0);
          const profitKrw = (estSellAmt - posBuyAmt) - feeAndTax;
          const profitPct = posBuyAmt > 0 ? parseFloat(((profitKrw / posBuyAmt) * 100).toFixed(2)) : 0;
          const recoveredSellOrderNo = failedSellIntent.broker_order_id || failedSellIntent.client_order_id;
          const recoveryTag = failedSellIntent.status === 'LEDGER_SYNC_FAILED' ? '매도 체결 후 동기화 재복원' : '타임아웃 매도 체결 확인 후 손익 복원';
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: recoveredSellOrderNo,
              sellPrice: estSellPrice,
              sellQty: posQty,
              sellAmount: estSellAmt,
              sellDate: failedSellIntent.updated_at || nowIso,
              feeAndTax,
              profitKrw,
              profitPct,
              sellReason: `[원장복원] ${recoveryTag} (${failedSellIntent.client_order_id})`,
            });
            if (failedSellIntent.status === 'LEDGER_SYNC_FAILED') {
              updateOrderIntentStatus(db, failedSellIntent.client_order_id, {
                status: 'CONFIRMED',
                brokerOrderId: recoveredSellOrderNo,
                nowIso,
                rethrow: true,
              });
            }
          });
        } else {
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: `TOSS_SYNC_CLOSE_${Date.now()}_${pos.id}`,
              sellPrice: Number(pos.avg_buy_price || 0),
              sellQty: Number(pos.qty || 0),
              sellAmount: Math.round(Number(pos.buy_amount || (Number(pos.avg_buy_price || 0) * Number(pos.qty || 0)))),
              sellDate: nowIso,
              feeAndTax: Number(pos.buy_fee || 0),
              profitKrw: 0,
              profitPct: 0,
              sellReason: '[토스잔고동기화] 계좌 보유 미존재(외부/직접 청산)',
            });
          });
        }
        const ownerRow = db.prepare('SELECT is_real_selected FROM bots WHERE bot_id = ?').get(pos.bot_id);
        if (ownerRow && Number(ownerRow.is_real_selected) === 0) {
          const remRow = db.prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(buy_amount), 0) AS amt FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'"
          ).get(pos.bot_id);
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
            `).run(nowIso, pos.bot_id);
          } else {
            const remAmt = Math.round(Number(remRow.amt || 0));
            db.prepare(
              "UPDATE bots SET real_allocated_capital = ?, allocated_capital = ?, real_status_msg = '청산 대기 중 (보유 포지션 자동 관리)', updated_at = ? WHERE bot_id = ?"
            ).run(remAmt, remAmt, nowIso, pos.bot_id);
          }
          try {
            dashboardEventBus.publish('bots_updated', { reason: 'ghost_real_pos_closed', botId: pos.bot_id });
          } catch (_) {}
        }
      }
    }
    if (closedGhostRealPos) {
      try {
        syncActiveRealBotsAvailableKrw(db, tossBal);
      } catch (_) {}
    }

    // 활성 실전 봇이 없으면 실전 선택(is_real_selected = 1) 봇으로만 제한 (가상 전용 봇 오귀속 방지)
    const assignmentPool = activeRealBots.length > 0
      ? activeRealBots
      : (Array.isArray(allBots) && allBots.length > 0
          ? allBots.filter((b) => Number(b.is_real_selected) === 1)
          : db.prepare('SELECT * FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC').all());
    // assignmentPool이 비어도 타임아웃 대사 복원(원 주문 봇 귀속)은 수행하고, TOSS_SYNC 신규 편입만 건너뜀

    // 2) 토스 실계좌에 보유 중이나 DB(bot_positions)에 OPEN으로 등록되지 않은 종목을 실전 봇에 자동 매핑
    for (const holding of tossBal.holdings) {
      const qty = Number(holding.qty || 0);
      if (qty <= 0) continue;

      const existingList = db.prepare(
        "SELECT * FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' AND stock_code = ? ORDER BY id ASC"
      ).all(holding.stockCode);
      if (existingList.length > 0) {
        const realRows = existingList.filter((p) => !String(p.order_no || '').startsWith('TOSS_SYNC_'));
        const primary = realRows[0] || existingList[0];

        // 정상 실주문 포지션은 환율 변동에 따른 avg_buy_price/buy_amount 왜곡을 막기 위해 수량 불일치 또는 TOSS_SYNC 행만 단가·금액 갱신
        if (existingList.length === 1 && Number(primary.qty) > qty &&
            withDbTransaction(db, () => recoverPartialSell(db, primary, qty, tossBal.usdRate))) continue;
        const isPrimaryTossSync = String(primary.order_no || '').startsWith('TOSS_SYNC_');
        const qtyChanged = Math.abs(Number(primary.qty || 0) - qty) > 0.000001;
        const priceBroken = !primary.avg_buy_price || Number(primary.avg_buy_price) <= 0;
        const shouldRefreshCostBasis = isPrimaryTossSync || qtyChanged || priceBroken;
        const safeAvgPrice = Number(holding.avgBuyPrice) > 0
          ? Number(holding.avgBuyPrice)
          : Number(primary.avg_buy_price || 0);
        const resolvedAvgPrice = shouldRefreshCostBasis && safeAvgPrice > 0
          ? safeAvgPrice
          : Number(primary.avg_buy_price || safeAvgPrice || 0);
        const buyAmt = shouldRefreshCostBasis && resolvedAvgPrice > 0
          ? Math.max(1, Math.round(resolvedAvgPrice * qty))
          : Number(primary.buy_amount || Math.max(1, Math.round(resolvedAvgPrice * qty)));
        const nextHighest = Math.max(Number(primary.highest_price || 0), resolvedAvgPrice);

        withDbTransaction(db, () => {
          for (const dup of existingList) {
            if (dup.id === primary.id) continue;
            if (String(dup.order_no || '').startsWith('TOSS_SYNC_')) {
              closeTradeAndPosition(db, {
                positionId: dup.id,
                tradeId: dup.trade_id,
                sellOrderNo: `DUP_CLEANUP_${Date.now()}_${dup.id}`,
                sellPrice: Number(dup.avg_buy_price || 0),
                sellQty: Number(dup.qty || 0),
                sellAmount: Number(dup.buy_amount || 0),
                sellDate: nowIso,
                feeAndTax: Number(dup.buy_fee || 0),
                profitKrw: 0,
                profitPct: 0,
                sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
              });
            }
          }
          db.prepare("UPDATE bot_positions SET qty = ?, avg_buy_price = ?, buy_amount = ?, highest_price = ? WHERE id = ?")
            .run(qty, resolvedAvgPrice, buyAmt, nextHighest, primary.id);
          if (primary.trade_id) {
            db.prepare("UPDATE trades SET bot_id = COALESCE(?, bot_id), buy_price = ?, buy_qty = ?, buy_amount = ? WHERE id = ? AND status = 'HOLDING'")
              .run(primary.bot_id || null, resolvedAvgPrice, qty, buyAmt, primary.trade_id);
          }
          // 로컬 포지션이 이미 실계좌와 동기화되었으므로 잔류 LEDGER_SYNC_FAILED 매수 인텐트 잠금을 해소
          db.prepare(`
            UPDATE order_intents
            SET status = 'CONFIRMED',
                error_msg = COALESCE(error_msg, '실계좌 잔고 동기화로 원장 일치 확인'),
                updated_at = ?
            WHERE symbol = ? AND side = 'BUY' AND status = 'LEDGER_SYNC_FAILED'
          `).run(nowIso, holding.stockCode);
        });
        continue;
      }

      const safeHoldingAvgPrice = Number(holding.avgBuyPrice || 0);

      // 타임아웃 대사(CONFIRMED) 또는 체결 후 원장 실패(LEDGER_SYNC_FAILED) 매수 의도가 있으면
      // 직전 120초 청산 유예(recentlyClosed)보다 우선하여 원 주문 봇(bot_id)·주문번호로 원장 복원
      let recoveredIntent = null;
      try {
        const intentCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const candidates = db.prepare(`
          SELECT * FROM order_intents
          WHERE symbol = ? AND side = 'BUY'
            AND (status = 'LEDGER_SYNC_FAILED' OR (status = 'CONFIRMED' AND (created_at >= ? OR updated_at >= ?)))
          ORDER BY id DESC LIMIT 5
        `).all(holding.stockCode, intentCutoffIso, intentCutoffIso);
        for (const it of candidates) {
          const keys = [it.broker_order_id, it.client_order_id].filter(Boolean);
          const already = keys.length > 0
            ? db.prepare(`SELECT id FROM bot_positions WHERE order_no IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(...keys)
            : null;
          const ownerExists = db.prepare('SELECT bot_id FROM bots WHERE bot_id = ?').get(it.bot_id);
          if (!already && ownerExists) {
            recoveredIntent = it;
            break;
          }
        }
      } catch (_) {}

      if (recoveredIntent && safeHoldingAvgPrice > 0) {
        const buyAmt = Math.max(1, Math.round(safeHoldingAvgPrice * qty));
        const recoveredOrderNo = recoveredIntent.broker_order_id || recoveredIntent.client_order_id;
        const fee = calculateOrderBuyFee(buyAmt, holding.stockCode);
        const recoveryPrefix = recoveredIntent.status === 'LEDGER_SYNC_FAILED' ? '[원장실패 복원]' : '[타임아웃 대사 복원]';
        withDbTransaction(db, () => {
          openTradeAndPosition(db, {
            botId: recoveredIntent.bot_id,
            tradeMode: 'REAL',
            stockCode: holding.stockCode,
            stockName: holding.stockName,
            orderNo: recoveredOrderNo,
            price: safeHoldingAvgPrice,
            qty,
            amount: buyAmt,
            buyFee: fee,
            buyDate: recoveredIntent.created_at || nowIso,
            highestPrice: safeHoldingAvgPrice,
            buyReason: recoveredIntent.reason
              ? `${recoveryPrefix} ${recoveredIntent.reason}`
              : `${recoveryPrefix} 주문(${recoveredIntent.client_order_id}) 실계좌 체결 확인 후 원장 복원`,
          });
          if (recoveredIntent.status === 'LEDGER_SYNC_FAILED') {
            updateOrderIntentStatus(db, recoveredIntent.client_order_id, {
              status: 'CONFIRMED',
              brokerOrderId: recoveredOrderNo,
              nowIso,
              rethrow: true,
            });
          }
          db.prepare(`
            UPDATE bots
            SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                updated_at = ?
            WHERE bot_id = ?
          `).run(buyAmt + fee, buyAmt + fee, nowIso, recoveredIntent.bot_id);
        });
        continue;
      }

      // 직전 청산(120초 이내) 직후 브로커 잔고 캐시/정산 지연으로 인한 고스트 TOSS_SYNC 부활 방지
      const recentClosedCutoffIso = new Date((Date.parse(nowIso) || Date.now()) - 120000).toISOString();
      const recentlyClosed = db.prepare(`
        SELECT id FROM bot_positions
        WHERE trade_mode = 'REAL' AND status = 'CLOSED' AND stock_code = ? AND closed_at >= ?
        ORDER BY id DESC LIMIT 1
      `).get(holding.stockCode, recentClosedCutoffIso);
      if (recentlyClosed) {
        continue;
      }

      if (safeHoldingAvgPrice <= 0) {
        continue;
      }
      const buyAmt = Math.max(1, Math.round(safeHoldingAvgPrice * qty));

      // 가장 보유 포지션 수가 적은 활성 실전 봇 선택
      if (assignmentPool.length === 0) continue;
      const botCounts = assignmentPool.map((b) => {
        const cnt = Number(
          db.prepare("SELECT COUNT(*) as cnt FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'").get(b.bot_id)?.cnt || 0
        );
        return { bot: b, cnt };
      }).sort((a, b) => a.cnt - b.cnt);

      const targetBot = botCounts[0].bot;
      const baseSyncOrderNo = `TOSS_SYNC_${holding.stockCode}`;
      const existingSyncOrder = db.prepare("SELECT id FROM bot_positions WHERE order_no = ?").get(baseSyncOrderNo);
      const syncOrderNo = existingSyncOrder ? `${baseSyncOrderNo}_${Date.now()}` : baseSyncOrderNo;
      const syncReason = '[토스잔고동기화] 실계좌 기존 보유 종목 자동 편입';

      // 기존 CLOSED 이력을 덮어쓰지 않고 항상 신규 원장(trades + bot_positions)으로 원자적 편입
      withDbTransaction(db, () => {
        openTradeAndPosition(db, {
          botId: targetBot.bot_id,
          tradeMode: 'REAL',
          stockCode: holding.stockCode,
          stockName: holding.stockName,
          orderNo: syncOrderNo,
          price: holding.avgBuyPrice,
          qty,
          amount: buyAmt,
          buyFee: 0,
          buyDate: nowIso,
          highestPrice: holding.avgBuyPrice,
          buyReason: syncReason,
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // [TRACK B: 내부 실행 함수] 실전 거래 사이클 (Soft Regime Routing + Position Stickiness)
  // ---------------------------------------------------------------------------
