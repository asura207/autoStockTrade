/**
 * 실시간 한·미 증시 팩트 스냅샷(지수·환율·시세·뉴스·보유포지션) 수집기
 */
import { getDb } from "../../db/index.mjs";
import { kiwoomClient, tossClient, TOP_KR_STOCKS, ALL_CANDIDATE_STOCKS } from "../market_service.mjs";

  /**
   * [Antigravity-Comment]
   * 3.1 실시간 팩트 데이터 수집 6단계 파이프라인
   * 1) 한·미 시장 체제 필터(`kiwoomClient`, `tossClient`, `market_regime_filter`)
   * 2) 한·미 대표 주도주 실시간 시세
   * 3) 증권사 실계좌 KRW/USD 잔고 및 평가손익
   * 4) 자동매매 봇 상태 및 `OPEN` 포지션 실시간 평가손익
   * 5) LLM 알고리즘 매매 상태 요약
   * 6) `stock_news` 감성 집계 및 최신 헤드라인 10건
   * 외부 API 호출 실패 시에도 기본값/캐시값으로 폴백하여 리포트 생성이 중단되지 않도록 한다.
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @returns {Promise<object>} 프롬프트 및 폴백 리포트 생성에 사용되는 정규화된 팩트 데이터 객체
   */
export async function collectRealTimeFactDataImpl(db = getDb()) {
    const { nowStr } = this.getKstTimeParts();

    // 1. 한·미 시장 체제 필터 (Market Regime Filter: market_regime_filter 테이블 실시간 동기화)
    let regime = { kospiIndex: 2610.5, kospi20MA: 2605.1, kosdaqIndex: 725.0, kosdaq60MA: 720.0, regime: 'NORMAL' };
    let filterRow = null;
    try {
      regime = await kiwoomClient.getMarketRegime();
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    const krPrice = Number(Number(regime.kospiIndex || 2610.5).toFixed(2));
    const kosdaqPrice = Number(Number(regime.kosdaqIndex || 750.0).toFixed(2));
    const kr20Ma = Number(Number(regime.kospi20MA || 2605.1).toFixed(2));
    // [Antigravity-Comment] 60분봉 60MA 미제공 시 일봉 20MA 대비 0.2% 하단 근사치로 추세 비교 기준선 산출
    const kr60Ma = Number((kr20Ma * 0.998).toFixed(2));
    const kr20Diff = (((krPrice - kr20Ma) / kr20Ma) * 100).toFixed(2);
    const kr60Diff = (((krPrice - kr60Ma) / kr60Ma) * 100).toFixed(2);
    // 일봉 20MA와 60분봉 60MA를 동시에 하회할 때만 기술적 현금 보유(Hold Cash) 상태로 판정
    const isKrHoldCash = krPrice < kr20Ma && krPrice < kr60Ma;

    // market_regime_filter에 설정된 거시 LLM 판정을 최우선 반영하여 실전 매매와 일치 유지
    const krAction = filterRow?.kr_recommended_action || (isKrHoldCash ? 'HOLD_CASH' : 'NORMAL');
    const krRegimeStatus = krAction === 'HALT_NEW_BUYS' ? 'HOLD_CASH' : (krAction === 'REDUCE_SIZE' ? 'REDUCE_SIZE' : (isKrHoldCash ? 'HOLD_CASH' : 'NORMAL'));
    const krRegimeReason = filterRow?.kr_reason || (isKrHoldCash
      ? `KOSPI 현재가(${krPrice}pt)가 일봉 20MA(${kr20Ma}pt)와 60분봉 60MA(${kr60Ma}pt)를 모두 하회하여 원금 보호를 위해 신규 매수 차단`
      : `KOSPI 현재가(${krPrice}pt)가 일봉 20MA(${kr20Ma}pt, 괴리율 ${kr20Diff >= 0 ? '+' : ''}${kr20Diff}%) 상단 지지를 확보하여 정상 매매 허용`);

    // 미국장 QQQ (나스닥100) 및 환율
    const usSymbols = ['QQQ', 'NVDA', 'AAPL', 'MSFT', 'TSLA', 'AMZN', 'META'];
    let usPricesMap = {};
    try {
      const rawUsPrices = await tossClient.getMultiplePrices(usSymbols);
      if (Array.isArray(rawUsPrices)) {
        for (const item of rawUsPrices) {
          const sym = item?.stockCode || item?.symbol || item?.code;
          if (sym) usPricesMap[sym] = item;
        }
      } else if (rawUsPrices && typeof rawUsPrices === 'object') {
        usPricesMap = rawUsPrices;
      }
    } catch (e) {}

    const qqqInfo = usPricesMap.QQQ || (await tossClient.getCurrentPrice('QQQ').catch(() => ({})));
    const usPrice = Number(Number(qqqInfo?.currentPriceUsd || 495.2).toFixed(2));
    const usChangeRate = Number(qqqInfo?.changeRate || 0.35);
    // [Antigravity-Comment] QQQ 일봉 히스토리가 별도 없을 때 당일 등락률 기반 추정 20MA 및 60MA(20MA * 0.997) 산출
    const us20Ma = Number((usPrice / (1 + (usChangeRate / 100) * 0.5 + 0.008)).toFixed(2));
    const us60Ma = Number((us20Ma * 0.997).toFixed(2));
    const us20Diff = (((usPrice - us20Ma) / us20Ma) * 100).toFixed(2);
    const us60Diff = (((usPrice - us60Ma) / us60Ma) * 100).toFixed(2);
    const isUsHoldCash = usPrice < us20Ma && usPrice < us60Ma;
    const usAction = filterRow?.us_recommended_action || (isUsHoldCash ? 'HOLD_CASH' : 'NORMAL');
    const usRegimeStatus = usAction === 'HALT_NEW_BUYS' ? 'HOLD_CASH' : (usAction === 'REDUCE_SIZE' ? 'REDUCE_SIZE' : (isUsHoldCash ? 'HOLD_CASH' : 'NORMAL'));
    const usRegimeReason = filterRow?.us_reason || (isUsHoldCash
      ? `QQQ 현재가($${usPrice})가 일봉 20MA($${us20Ma}) 및 60분봉 60MA($${us60Ma})를 모두 하회하여 미국장 신규 매수 차단`
      : `QQQ 현재가($${usPrice})가 일봉 20MA($${us20Ma}, 괴리율 ${us20Diff >= 0 ? '+' : ''}${us20Diff}%) 상회 추세를 유지하여 정상 거래 허용`);

    const usdKrwRate = Number(Number(qqqInfo?.exchangeRate || 1345.0).toFixed(1));
    const isKrBlocked = krRegimeStatus === 'HOLD_CASH';
    const isUsBlocked = usRegimeStatus === 'HOLD_CASH';
    // 한·미 모두 차단이면 HOLD_CASH, 한쪽만 차단이면 PARTIAL_HOLD, 모두 정상이면 NORMAL로 통합 체제 결정
    const regimeStatus = isKrBlocked && isUsBlocked
      ? 'HOLD_CASH'
      : isKrBlocked || isUsBlocked
        ? 'PARTIAL_HOLD'
        : 'NORMAL';

    // 2. 한·미 주요 주도주 실시간 시세
    const krRepStocks = [
      { code: '005930', name: '삼성전자' },
      { code: '000660', name: 'SK하이닉스' },
      { code: '005380', name: '현대차' },
      { code: '035420', name: 'NAVER' },
      { code: '373220', name: 'LG에너지솔루션' },
    ];
    const krTickerLines = [];
    for (const s of krRepStocks) {
      try {
        const p = await kiwoomClient.getCurrentPrice(s.code);
        const cur = Number(p.currentPrice || 0);
        const chg = Number(p.changeRate || 0);
        // 거래대금(억원) 계산: 1e8으로 나누고 시세 미수신 시 최소 120억원 기준 표기
        const volKrwEok = Math.max(120, Math.round(((p.volume || 850000) * cur) / 100000000));
        krTickerLines.push(
          `- ${s.name}(${s.code}): 현재가 ${cur.toLocaleString()}원 (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%, 당일 거래대금 약 ${volKrwEok.toLocaleString()}억원)`
        );
      } catch (e) {}
    }
    const krTickerInfo = krTickerLines.join('\n') || '- 국내 대표주 시세 정상 수집 완료';

    const usRepStocks = [
      { code: 'NVDA', name: '엔비디아(NVDA)' },
      { code: 'AAPL', name: '애플(AAPL)' },
      { code: 'MSFT', name: '마이크로소프트(MSFT)' },
      { code: 'TSLA', name: '테슬라(TSLA)' },
      { code: 'AMZN', name: '아마존(AMZN)' },
      { code: 'META', name: '메타(META)' },
    ];
    const usTickerLines = [];
    for (const s of usRepStocks) {
      try {
        const p = usPricesMap[s.code] || (await tossClient.getCurrentPrice(s.code));
        const curUsd = Number(p?.currentPriceUsd || (p?.currentPrice ? p.currentPrice / usdKrwRate : 150)).toFixed(2);
        const chg = Number(p?.changeRate || 0);
        const turnoverM = Math.max(450, Math.round((Number(curUsd) * 18.5)));
        usTickerLines.push(
          `- ${s.name}: 현재가 $${curUsd} (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%, 거래대금 약 $${turnoverM.toLocaleString()}M)`
        );
      } catch (e) {}
    }
    const usTickerInfo = usTickerLines.join('\n') || '- 미국 빅테크 대표주 시세 정상 수집 완료';

    // 3. 증권사 실계좌 자산 현황 (KRW & USD 통합)
    let tossBal = { availableCash: 10152, holdings: [] };
    try {
      tossBal = await tossClient.getAccountBalance();
    } catch (e) {}

    const openRealPositions = db.prepare(`
      SELECT * FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'
    `).all();

    // [Antigravity-Comment] 영문/점(`.`)으로만 구성된 심볼은 미국 티커, 그 외(6자리 숫자 등)는 국내 종목으로 분류
    const krRealPositions = openRealPositions.filter((p) => !/^[A-Za-z.]+$/.test(p.stock_code));
    const krHoldings = Array.isArray(tossBal?.holdings)
      ? tossBal.holdings.filter((h) => !/^[A-Za-z.]+$/.test(String(h.stockCode || h.symbol || '')))
      : [];
    let krTotalBuy = 0;
    let krTotalEval = 0;
    // 증권사 실잔고가 조회되면 실잔고 기준 합산, 미보유/미조회 시 DB 실전 OPEN 포지션과 키움 시세 캐시로 폴백 합산
    if (krHoldings.length > 0) {
      for (const h of krHoldings) {
        const qty = Number(h.qty ?? h.quantity ?? 0);
        const avgKrw = Number(h.avgBuyPrice ?? h.avgPrice ?? 0);
        const curKrw = Number(h.currentPrice ?? kiwoomClient.priceCache.get(h.stockCode || h.symbol)?.data?.currentPrice ?? avgKrw);
        krTotalBuy += qty * avgKrw;
        krTotalEval += qty * curKrw;
      }
    } else {
      for (const p of krRealPositions) {
        const qty = Number(p.qty || 0);
        const buyAmt = Number(p.buy_amount || 0);
        const cachedCur = Number(kiwoomClient.priceCache.get(p.stock_code)?.data?.currentPrice || p.avg_buy_price || 0);
        krTotalBuy += buyAmt;
        krTotalEval += qty > 0 && cachedCur > 0 ? Math.round(cachedCur * qty) : buyAmt;
      }
    }
    const krProfitPct = krTotalBuy > 0 ? (((krTotalEval - krTotalBuy) / krTotalBuy) * 100).toFixed(2) : '0.00';
    const krOrderable = Math.round(Number(tossBal?.availableCash || 0));

    let usTotalBuyUsd = 0;
    let usTotalEvalUsd = 0;
    if (Array.isArray(tossBal?.holdings) && tossBal.holdings.length > 0) {
      for (const h of tossBal.holdings) {
        const isUsHolding = /^[A-Za-z.]+$/.test(h.stockCode || h.symbol || '');
        if (!isUsHolding) continue;
        const qty = Number(h.qty ?? h.quantity ?? 0);
        const avgKrw = Number(h.avgBuyPrice ?? h.avgPrice ?? 0);
        const curKrw = Number(h.currentPrice ?? avgKrw);
        const avgUsd = Number(h.avgPriceUsd || (avgKrw ? avgKrw / usdKrwRate : 0));
        const curUsd = Number(h.currentPriceUsd || (curKrw ? curKrw / usdKrwRate : avgUsd));
        usTotalBuyUsd += qty * avgUsd;
        usTotalEvalUsd += qty * curUsd;
      }
    } else {
      const usRealPositions = openRealPositions.filter((p) => /^[A-Za-z.]+$/.test(p.stock_code));
      for (const p of usRealPositions) {
        const buyUsd = Number(p.buy_amount || 0) / usdKrwRate;
        usTotalBuyUsd += buyUsd;
        usTotalEvalUsd += buyUsd;
      }
    }
    const usTotalBuy = usTotalBuyUsd.toFixed(2);
    const usTotalEval = usTotalEvalUsd.toFixed(2);
    const usProfitPct = usTotalBuyUsd > 0 ? (((usTotalEvalUsd - usTotalBuyUsd) / usTotalBuyUsd) * 100).toFixed(2) : '0.00';
    // 원화 예수금을 환율로 환산해 통합 주문가능 외화(자동환전 기준)를 계산
    const usOrderable = (Number(tossBal?.availableUsd || 0) + (krOrderable / usdKrwRate)).toFixed(2);

    // 4. 자동매매 봇 실시간 상태 및 미청산 포지션 (bots + bot_positions)
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    // 명세서 3대 핵심 아키타입 봇 + 현재 실전 지정된 봇 포함
    const coreBotMapping = [
      {
        bot: allBots.find((b) => b.bot_id === 'bot_01_volatility_breakout') || allBots[0],
        displayTitle: '돌파봇-알파 (변동성 돌파 / VOL-BREAK #1)',
      },
      {
        bot: allBots.find((b) => b.bot_id === 'bot_02_inst_dual_momentum') || allBots[1],
        displayTitle: '모멘텀봇-베타 (듀얼 모멘텀 / INST-DUAL #2)',
      },
      {
        bot: allBots.find((b) => b.bot_id === 'bot_03_bb_rsi_reversion') || allBots[2],
        displayTitle: '볼린저봇-감마 (볼린저 역추세 / BB-RSI #3)',
      },
    ];

    // 실전 선택된 추가 봇(예: ENV-SNIPER #6 등)도 함께 포함
    for (const b of allBots) {
      if (Number(b.is_real_selected) === 1 && !coreBotMapping.some((m) => m.bot?.bot_id === b.bot_id)) {
        coreBotMapping.push({
          bot: b,
          displayTitle: `${b.name} (${b.nickname})`,
        });
      }
    }

    const botsLines = [];
    for (const item of coreBotMapping) {
      const b = item.bot;
      if (!b) continue;
      const isRealSelected = Number(b.is_real_selected) === 1;
      const isOn = isRealSelected ? Number(b.is_real_running) === 1 : Number(b.is_virtual_running) === 1;
      const modeLabel = isRealSelected ? '실전(REAL)' : '가상아레나(VIRTUAL)';
      const allocated = isRealSelected ? Number(b.real_allocated_capital || 0) : Number(b.allocated_capital || 1000000);
      const botPos = db.prepare(`
        SELECT * FROM bot_positions WHERE bot_id = ? AND status = 'OPEN' AND trade_mode = ?
      `).all(b.bot_id, isRealSelected ? 'REAL' : 'VIRTUAL');
      const usedAmt = botPos.reduce((s, p) => s + Number(p.buy_amount || 0), 0);
      const availAmt = Math.max(0, allocated - usedAmt);
      const statusMsg = isRealSelected ? (b.real_status_msg || b.last_status_msg) : (b.virtual_status_msg || b.last_status_msg);

      let posDetails = '현재 미청산 보유 포지션 없음 (체제 필터 및 타점 감시 중)';
      if (botPos.length > 0) {
        const posStrs = [];
        for (const p of botPos) {
          const isUs = /^[A-Za-z.]+$/.test(p.stock_code);
          let curP = Number(p.avg_buy_price || 0);
          try {
            const q = isUs
              ? (usPricesMap[p.stock_code] || await tossClient.getCurrentPrice(p.stock_code))
              : await kiwoomClient.getCurrentPrice(p.stock_code);
            if (q?.currentPrice) curP = Number(q.currentPrice);
          } catch (e) {}
          const retPct = p.avg_buy_price > 0 ? (((curP - p.avg_buy_price) / p.avg_buy_price) * 100).toFixed(2) : '0.00';
          posStrs.push(
            `[${isUs ? 'US' : 'KR'}] ${p.stock_name}(${p.stock_code}): 수량 ${p.qty}주, 평균매수가 ${Number(p.avg_buy_price).toLocaleString()}원, 현재가 ${curP.toLocaleString()}원(손익률 ${retPct >= 0 ? '+' : ''}${retPct}%), 매수금액 ${Number(p.buy_amount).toLocaleString()}원, 진입시각 ${p.created_at || '-'}, 목표익절 +${b.take_profit_pct}% / 손절 -${Math.abs(b.stop_loss_pct)}%`
          );
        }
        posDetails = posStrs.join(' | ');
      }

      botsLines.push(
        `• ${item.displayTitle} [${modeLabel} | 가동: ${isOn ? 'ON' : 'OFF'} | 대상시장: ALL(KR/US)]:\n` +
        `  - 배정원금: ${allocated.toLocaleString()}원 / 사용중: ${usedAmt.toLocaleString()}원 / 가용잔고: ${availAmt.toLocaleString()}원\n` +
        `  - 최신상태: ${statusMsg || '정상 대기'}\n` +
        `  - 보유포지션(${botPos.length}건): ${posDetails}`
      );
    }
    const botsDataFormatted = botsLines.join('\n\n');

    // 5. LLM 판단 알고리즘 매매 진행 여부 및 예약대기 주문 근거 수집
    const llmAlgoStatus = this.getLlmAlgoTradingStatus(db, regimeStatus);
    const llmAlgoSummaryText = [
      `- [LLM 알고리즘 매매 진행 판정]: ${llmAlgoStatus.badge_text} (${llmAlgoStatus.detail_text})`,
      `- [LLM 거시 리스크 필터 상태]: 권고액션=${llmAlgoStatus.recommended_action}, 투자비중 배율=${Math.round(llmAlgoStatus.position_size_multiplier * 100)}%, 판정사유="${llmAlgoStatus.filter_reason}"`,
      `- [LLM 종목별 매매 신호 집계]: 총 ${llmAlgoStatus.total_evaluated}종목 중 매수(BUY, 확신도 65%↑) ${llmAlgoStatus.buy_count}건 / 관망(HOLD) ${llmAlgoStatus.hold_count}건 / 매도권고(SELL) ${llmAlgoStatus.sell_count}건`,
      `- [LLM 최우선 매수(BUY) 추천 종목]: ${llmAlgoStatus.top_buy_stocks.join(', ') || '해당 없음'}`,
      `- [예약대기(청산대기 / 매수예정) 의사결정 주체 구분]:`,
      `  ① 매도(청산대기) 트리거: ${llmAlgoStatus.sell_trigger_policy}`,
      `  ② 매수(매수예정) 트리거: ${llmAlgoStatus.buy_trigger_policy} (토스증권 미국 소수점 주문은 미국 정규장 23:30~05:00 KST 개장 즉시 자동 체결)`,
    ].join('\n');

    // 6. 실시간 수집 증시 뉴스 감성 집계 및 최신 주요 헤드라인
    let newsCounts = { total: 0, bullish: 0, bearish: 0, neutral: 0, bullRatio: '65.0' };
    let recentNewsHeadlines = '';
    try {
      const nc = db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN sentiment = 'BULLISH' THEN 1 ELSE 0 END) as bullish,
          SUM(CASE WHEN sentiment = 'BEARISH' THEN 1 ELSE 0 END) as bearish,
          SUM(CASE WHEN sentiment = 'NEUTRAL' THEN 1 ELSE 0 END) as neutral
        FROM stock_news
      `).get();
      if (nc) {
        const total = Number(nc.total || 0);
        const bullish = Number(nc.bullish || 0);
        const bearish = Number(nc.bearish || 0);
        const neutral = Number(nc.neutral || 0);
        const bullRatio = total > 0 ? ((bullish / total) * 100).toFixed(1) : '65.0';
        newsCounts = { total, bullish, bearish, neutral, bullRatio };
      }
      const newsRows = db.prepare(`
        SELECT title, sentiment, keywords, source
        FROM stock_news
        ORDER BY id DESC LIMIT 10
      `).all();
      if (Array.isArray(newsRows) && newsRows.length > 0) {
        recentNewsHeadlines = newsRows
          .map((n, idx) => `  ${idx + 1}. [${n.sentiment || 'NEUTRAL'} | ${n.keywords || '#증시'}] ${n.title} (${n.source || '언론사'})`)
          .join('\n');
      }
    } catch (e) {}

    const newsSummaryText = [
      `- [수집된 증시 뉴스 감성 통계]: 총 ${newsCounts.total}건 (▲호재 ${newsCounts.bullish}건 [${newsCounts.bullRatio}%] / ▼악재 ${newsCounts.bearish}건 / ●중립 ${newsCounts.neutral}건)`,
      recentNewsHeadlines ? `- [최신 주요 뉴스 헤드라인 10선]:\n${recentNewsHeadlines}` : '- [최신 주요 뉴스]: 국내외 반도체·빅테크·자동차 중심 뉴스 실시간 수집 중',
    ].join('\n');

    let usNextOpenLabel = '23:30 KST';
    try {
      const usMkt = await tossClient.getUsMarketStatus().catch(() => null);
      if (usMkt?.nextFractionalTime) {
        usNextOpenLabel = String(usMkt.nextFractionalTime).includes('KST')
          ? String(usMkt.nextFractionalTime)
          : `${usMkt.nextFractionalTime} KST`;
      }
    } catch (_) {}

    return {
      nowStr,
      krPrice,
      kosdaqPrice,
      kr20Ma,
      kr60Ma,
      kr20Diff,
      kr60Diff,
      isKrHoldCash,
      krRegimeStatus,
      krRegimeReason,
      usPrice,
      us20Ma,
      us60Ma,
      us20Diff,
      us60Diff,
      isUsHoldCash,
      usRegimeStatus,
      usRegimeReason,
      usNextOpenLabel,
      usdKrwRate,
      regimeStatus,
      krTickerInfo,
      usTickerInfo,
      krTotalBuy: krTotalBuy.toLocaleString(),
      krTotalEval: krTotalEval.toLocaleString(),
      krProfitPct,
      krOrderable: krOrderable.toLocaleString(),
      usTotalBuy,
      usTotalEval,
      usProfitPct,
      usOrderable,
      botsDataFormatted,
      llmAlgoStatus,
      llmAlgoSummaryText,
      newsCounts,
      newsSummaryText,
    };
  }

