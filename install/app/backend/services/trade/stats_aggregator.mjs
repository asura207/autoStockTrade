/**
 * 실전/가상 기간별 매매 통계 집계기 (수익률, 승률, MDD, 자산 곡선, 월별 스냅샷)
 */
import { getDb, safeNum } from "../../db/index.mjs";
import { tossClient } from "../market_service.mjs";
import { AssetSnapshotService } from "../asset_snapshot_service.mjs";

export async function getStatsImpl(options = {}) {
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

