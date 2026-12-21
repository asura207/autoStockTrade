/**
 * [Antigravity-Comment]
 * backend/common/quant_algorithms.mjs
 *
 * - 전체 역할: 11대 퀀트 알고리즘 봇의 순수 기술적 지표 기반 매수 진입(Entry) 평가,
 *   전략별 맞춤 청산(Exit) 및 트레일링 스탑 판정, ATR·신뢰도 결합 동적 포지션 사이징을 수행하는 핵심 전략 엔진입니다.
 * - 아키텍처 내 위치: `backend/common`의 의사결정 핵심 모듈로서, `indicator_calculator.mjs`가 계산한 지표와
 *   `trade_ledger.mjs`의 왕복 수수료·세금 추정치를 결합해 가상/실전 매매 오케스트레이터에 매매 신호를 반환합니다.
 * - 주요 의존 모듈/외부 연동:
 *   - `./trade_ledger.mjs`: `getEstimatedRoundTripCostPct`(시장별 왕복 거래비용 추정), `isUsSymbol`(미국 티커 판별)
 *   - `./indicator_calculator.mjs`: `calcSMA`, `calcEMA`, `calcStdDev`, `calcMACD`, `calcATRAndADX`, `calcStochRSI`
 * - 특징: Gemini LLM 호출을 일절 수행하지 않으며, DB `bot.config_json`의 동적 파라미터를 실시간 반영합니다.
 */

import { getEstimatedRoundTripCostPct, isUsSymbol } from './trade_ledger.mjs';
import {
  ichimokuCloud,
  previousSqueeze,
  calcSMA,
  calcEMA,
  calcStdDev,
  calcMACD,
  calcATRAndADX,
  calcStochRSI,
  calcSuperTrendUpper,
} from './indicator_calculator.mjs';

/**
 * [Antigravity-Comment]
 * 유한한 숫자 변환 헬퍼
 * - 매개변수: `val`(원본 값), `fallback`(유효 숫자가 아닐 때 대체할 기본값)
 * - 반환값: 유한 숫자 또는 `fallback`
 */
function finiteOr(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * [Antigravity-Comment]
 * 한국 표준시(KST, Asia/Seoul) 기준 현재 시각을 `HHMM` 형태 4자리 정수로 반환합니다 (예: 15시 10분 -> `1510`).
 * - 용도: 변동성 돌파 전략의 국내장 마감 임박 진입 차단(15:10~15:30) 및 당일 시간 청산(15:15~15:30) 판별
 */
export function getKstHHMM(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const rawHour = Number(map.hour);
  // 자정 24시를 0시로 정규화하여 0000~2359 범위 유지
  const hour = rawHour === 24 ? 0 : rawHour;
  return hour * 100 + Number(map.minute);
}

/**
 * [Antigravity-Comment]
 * 봇 객체의 `config_json` 필드를 안전하게 파싱합니다.
 * - 문자열이면 `JSON.parse`, 이미 객체면 그대로 반환하며 파싱 오류 시 빈 객체(`{}`)로 폴백합니다.
 */
export function parseBotConfig(bot, market) {
  try {
    const config = typeof bot.config_json === 'string'
      ? JSON.parse(bot.config_json || '{}')
      : (bot.config_json || {});
    const resolved = { ...config, ...config?.markets?.[market] };
    if (bot.bot_id === 'bot_06_envelope_sniper' && market === 'US') resolved.reentry_min ??= 30;
    return resolved;
  } catch (_) {
    return {};
  }
}

/**
 * [Antigravity-Comment]
 * 후보 종목 시세 배열에서 시장 브레드스(20일 이동평균선 상회 종목 비율, 0.0~1.0)를 계산합니다.
 * - 유효 시세(비모의, current_price > 0, ma20 > 0)가 `minSample`(기본 5개) 미만이면 통계적 신뢰도 부족으로 `null`을 반환합니다.
 * - 용도: 하락/조정장(예: 브레드스 < 40%)에서 돌파·추세추종 전략군의 헛돌파 진입을 차단하고 약세장 포지션 비중을 축소하는 레짐 게이트에 활용됩니다.
 */
export function computeMarketBreadth(quotes, minSample = 5) {
  if (!Array.isArray(quotes) || quotes.length < minSample) return null;
  let valid = 0;
  let above = 0;
  for (const q of quotes) {
    if (!q || q.isMock) continue;
    const p = Number(q.current_price || q.price || q.currentPrice || 0);
    const m20 = Number(q.ma20 || 0);
    if (p > 0 && m20 > 0) {
      valid += 1;
      if (p >= m20) above += 1;
    }
  }
  return valid >= minSample ? (above / valid) : null;
}

// 한 시점의 후보를 시장별로 나눈다. 표본 부족 시 다른 시장의 비율을 빌리지 않는다.
export function createMarketBreadthLookup(quotes) {
  const marketOf = q => isUsSymbol(q.code || q.symbol, q.market) ? 'US' : 'KR';
  const groups = { KR: [], US: [] };
  for (const quote of quotes) {
    if (quote && (quote.market || quote.code || quote.symbol)) groups[marketOf(quote)].push(quote);
  }
  const breadth = {
    KR: computeMarketBreadth(groups.KR),
    US: computeMarketBreadth(groups.US),
  };
  return quote => breadth[marketOf(quote)];
}

/**
 * [Antigravity-Comment]
 * 11대 퀀트 봇 순수 알고리즘 진입(Entry) 평가
 * - 역할: 유동성/거래비용 게이트 및 선택적 시장 브레드스 방어 게이트를 먼저 통과시킨 뒤, `bot.strategy_type`에 해당하는 11개 전략 중 하나를 실행해 매수 여부와 신뢰도 점수를 산출합니다.
 * - 매개변수:
 *   - `bot`: 봇 레코드(`strategy_type`, `config_json`, `min_volume_krw`, `take_profit_pct` 등 포함)
 *   - `stock`: `enrichStockWithIndicators`로 기술적 지표가 주입된 종목 시세 객체
 *   - `options`: 선택적 컨텍스트 (`{ marketBreadth?: number|null, breadthThreshold?: number, onCondition?: Function }`)
 * - 반환값: `{ shouldBuy: boolean, score: number, reason: string }`
 */
export function evaluatePureQuantAlgorithm(bot, stock, options = {}) {
  // 오프라인/모의 폴백 시세(`isMock: true`), 합성 캔들(`isSyntheticCandles: true`) 또는 0 이하 비정상 가격에서는 매수 진입 원천 차단
  if (!stock || stock.isMock) {
    return { shouldBuy: false, score: 0, reason: '모의/오프라인 폴백 시세 진입 차단' };
  }
  if (stock.isSyntheticCandles && !options?.allowSynthetic) {
    return { shouldBuy: false, score: 0, reason: '유효 일봉 캔들 부족(합성 지표) 진입 차단' };
  }
  const price = finiteOr(stock.current_price || stock.price || stock.currentPrice, 0);
  if (price <= 0) return { shouldBuy: false, score: 0, reason: '유효 시세 없음' };

  // 필수 보조지표 및 20봉 이상 유효 캔들이 모두 누락된 원시 객체에서는 추정값 기반 오신호 방지를 위해 진입 차단
  const hasRealCandles = Array.isArray(stock.candles) && stock.candles.length >= 20;
  const hasExplicitIndicators =
    stock.ma20 !== undefined ||
    stock.rsi14 !== undefined ||
    stock.vwap !== undefined ||
    stock.prev_range !== undefined ||
    stock.bbLower !== undefined ||
    stock.macdLine !== undefined ||
    stock.supertrendUpper !== undefined ||
    stock.tenkan !== undefined ||
    stock.kcUpper !== undefined;
  if (!hasRealCandles && !hasExplicitIndicators) {
    return { shouldBuy: false, score: 0, reason: '필수 기술적 보조지표 누락 진입 차단' };
  }

  if (stock.hasInsufficientData === true && !hasRealCandles) {
    return { shouldBuy: false, score: 0, reason: '필수 기술적 보조지표 부족(hasInsufficientData) 진입 차단' };
  }
  const cfg = parseBotConfig(bot, isUsSymbol(stock.code, stock.market) ? 'US' : 'KR');
  const changePct = finiteOr(stock.change_pct ?? stock.changeRate ?? stock.changePercent, 0);
  const rawVolRatio = stock.volume_ratio ?? stock.volumeRatio;
  const volumeRatio = rawVolRatio !== undefined && rawVolRatio !== null ? finiteOr(rawVolRatio, NaN) : NaN;
  // 실제 시가·고가·저가가 없는 경우 대체 시세를 만들지 않는다.
  const openPrice = finiteOr(stock.open || stock.openPrice, NaN);
  const high = finiteOr(stock.high || stock.highPrice, NaN);
  const low = finiteOr(stock.low || stock.lowPrice, NaN);

  const candles = Array.isArray(stock.candles) && stock.candles.length >= 20 ? stock.candles : null;
  const closes = candles ? candles.map((c) => Number(c.close)).filter((v) => Number.isFinite(v) && v > 0) : null;

  const ma5 = stock.ma5 !== undefined && stock.ma5 !== null ? finiteOr(stock.ma5, NaN) : NaN;
  const ma20 = stock.ma20 !== undefined && stock.ma20 !== null ? finiteOr(stock.ma20, NaN) : NaN;
  // MA60이 없으면 현재가*0.98로 추정하지 않는다. 없으면 NaN으로 두고,
  // 60일선을 쓰는 봇(bot_02, bot_10)은 NaN 비교로 자동 차단되거나 명시적으로 차단한다.
  const ma60 = stock.ma60 !== undefined && stock.ma60 !== null ? finiteOr(stock.ma60, NaN) : NaN;
  const ema20 = stock.ema20 !== undefined && stock.ema20 !== null ? finiteOr(stock.ema20, NaN) : NaN;
  const rsi = stock.rsi14 !== undefined && stock.rsi14 !== null ? finiteOr(stock.rsi14, NaN) : NaN;
  const prevRsi = stock.prevRsi14 !== undefined && stock.prevRsi14 !== null ? finiteOr(stock.prevRsi14, NaN) : NaN;
  // 전일 변동폭: 명시값이 없으면 직전 캔들(캔들이 있을 때만)로 계산한다.
  // 당일 고저폭이나 현재가*1.5%로 추정하지 않는다. 둘 다 없으면 NaN이고 bot_01이 차단한다.
  const prevRangeFromCandles = candles && candles.length >= 2
    ? Math.max(1, Number(candles[candles.length - 2].high) - Number(candles[candles.length - 2].low))
    : NaN;
  const prevRangeRaw = stock.prev_range ?? stock.prevRange;
  const prevRange = prevRangeRaw !== undefined && prevRangeRaw !== null && Number.isFinite(Number(prevRangeRaw))
    ? Math.max(1, Number(prevRangeRaw))
    : prevRangeFromCandles;
  const atr = finiteOr(stock.atr, NaN);
  // ADX가 없으면 25(기준값과 동일)로 추정하지 않는다. 없으면 NaN이고 bot_05가 차단한다.
  const adx = stock.adx !== undefined && stock.adx !== null ? finiteOr(stock.adx, NaN) : NaN;
  const vwap = stock.vwap !== undefined && stock.vwap !== null ? finiteOr(stock.vwap, NaN) : NaN;

  // 원래 비교 결과는 그대로 반환한다. 자료가 없는 조건은 통계 분모에서만 제외한다.
  // 같은 단계의 조건들은 각각 검사하며, 조기 반환 이후의 조건은 기록하지 않는다.
  const check = (name, passed, available = true) => {
    options?.onCondition?.(name, available ? passed : null);
    return passed;
  };
  const hasData = (name, available) => check(name, available, available);
  const rsiCheck = (name, passed) => check(name, passed, Number.isFinite(rsi));
  const volumeCheck = passed => check('거래량 배수', passed, Number.isFinite(volumeRatio));

  // 공통 최소 거래대금(min_volume_krw) 유동성 필터 (국내 KRW 및 미국 USD 환산 공통 지원)
  const minVolumeKrw = finiteOr(bot?.min_volume_krw ?? cfg.min_volume_krw, 0);
  if (minVolumeKrw > 0) {
    let estVolumeKrw = finiteOr(
      stock.volumeKrw ?? stock.trading_value_krw ?? stock.tradingValueKrw,
      NaN
    );
    if (!Number.isFinite(estVolumeKrw) && stock.volume !== undefined && Number(stock.volume) > 0) {
      // 미국 종목이 USD 원본 가격으로 들어온 경우 환율(기본 1345원)을 곱해 원화 거래대금으로 환산
      const isUsdRawPrice =
        isUsSymbol(stock.code || stock.symbol, stock.market) &&
        (stock.currency === 'USD' ||
          (stock.currentPriceUsd !== undefined && Math.abs(price - Number(stock.currentPriceUsd)) < 0.01));
      const priceKrw = isUsdRawPrice ? price * finiteOr(stock.exchangeRate, 1345) : price;
      estVolumeKrw = priceKrw * Number(stock.volume);
    }
    const hasValue = Number.isFinite(estVolumeKrw) && estVolumeKrw > 0;
    if (!check('최소 거래대금', !hasValue || estVolumeKrw >= minVolumeKrw, hasValue)) {
      return {
        shouldBuy: false,
        score: 10,
        reason: `[거래대금미달] 당일 거래대금(${(estVolumeKrw / 1e8).toFixed(1)}억 원) < 최소 기준(${(minVolumeKrw / 1e8).toFixed(1)}억 원)`,
      };
    }
  }

  // 공통 호가 스프레드 + 왕복 수수료·세금 기반 실질 기대값(Net EV) 진입 게이트
  // 스프레드 자체가 1.5%를 초과하거나, (스프레드 + 왕복비용)이 목표 익절폭의 55% 이상이면 기대수익이 훼손되므로 진입 차단
  const askPrice1 = finiteOr(stock.askPrice1 ?? stock.ask_price_1, 0);
  const bidPrice1 = finiteOr(stock.bidPrice1 ?? stock.bid_price_1, 0);
  if (askPrice1 > 0 && bidPrice1 > 0 && askPrice1 >= bidPrice1) {
    const spreadPct = ((askPrice1 - bidPrice1) / bidPrice1) * 100;
    const roundTripCostPct = getEstimatedRoundTripCostPct(stock.code || stock.symbol, stock.market);
    const totalFrictionPct = spreadPct + roundTripCostPct;
    const takeProfitPct = Math.abs(finiteOr(bot?.take_profit_pct, 4.0));
    const spreadOk = check('호가 간격', spreadPct <= 1.5);
    const costOk = check('왕복 비용과 호가 간격', totalFrictionPct < takeProfitPct * 0.55);
    if (!spreadOk || !costOk) {
      return {
        shouldBuy: false,
        score: 12,
        reason: `[슬리피지/비용초과] 스프레드(${spreadPct.toFixed(2)}%)+왕복비용(${roundTripCostPct.toFixed(2)}%)=${totalFrictionPct.toFixed(2)}% (목표익절 ${takeProfitPct}% 대비 과다)`,
      };
    }
  }

  // [Antigravity-Comment]
  // 시장 브레드스(20일선 상회 비율) 기반 전략군 방어 게이트:
  // 하락/조정장(기본 40% 미만)에서는 돌파(BREAKOUT)·추세추종(TREND) 전략군의 헛돌파 진입을 차단하고,
  // 과매도 반등을 노리는 평균회귀(REVERSION) 전략군만 선별 진입을 허용합니다.
  const marketBreadth = options?.marketBreadth;
  const breadthThreshold = finiteOr(options?.breadthThreshold, 0.40);
  const hasBreadth = Number.isFinite(marketBreadth);
  if (getBotStrategyFamily(bot) !== 'REVERSION' &&
      !check('시장 강도', !hasBreadth || marketBreadth >= breadthThreshold, hasBreadth)) {
    return {
      shouldBuy: false,
      score: 14,
      reason: `[시장브레드스방어] 20일선 상회 비율 ${(marketBreadth * 100).toFixed(0)}% < ${(breadthThreshold * 100).toFixed(0)}% — 약세장 돌파·추세 진입 보류`,
    };
  }

  // 캔들 길이보다 긴 이평 기간이 요청되면 null을 반환한다.
  // 예전처럼 최초 봉 종가로 부족분을 채워 60일선을 추정하지 않는다.
  // null을 받은 봇은 진입을 차단해야 한다.
  const calcExtendedSMA = (arr, period) => {
    if (!arr || arr.length === 0) return null;
    if (period <= arr.length) return calcSMA(arr, period);
    return null;
  };

  // VWAP 핵심 봇(bot_08, bot_11)용 가드: 진짜 VWAP가 아니면 차단한다.
  // enrich가 Typical Price로 대체한 경우 isVwapApproximate=true이다.
  // 단, 일봉 백테스트 등에서 호출자가 명시적으로 허용한 경우(options.allowApproximateVwap)
  // 에는 통과시키되, 그 결과는 장중 VWAP 검증이 아니라는 점을 호출자가 알아야 한다.
  const isApproximateVwap = stock.isVwapApproximate === true;
  if (cfg.downtrend_bars > 0 && ['MEAN_REVERSION', 'ENVELOPE_REVERSAL'].includes(bot.strategy_type)) {
    const recent = stock.candles?.slice(-1 - cfg.downtrend_bars).map(c => Number(c.close));
    if (!recent || recent.length <= cfg.downtrend_bars || !recent.every(p => p > 0))
      return { shouldBuy: false, score: 0, reason: '[하락 검사] 일봉 부족' };
    if (!check('연속 하락 방어', !recent.every((p, i) => !i || p < recent[i - 1])))
      return { shouldBuy: false, score: 0, reason: '[하락 지속] 역추세 진입 차단' };
  }
  const vwapBlocked = isApproximateVwap && !options?.allowApproximateVwap;

  const requiresOpen = ['VOLATILITY_BREAKOUT', 'MEAN_REVERSION', 'SUPERTREND',
    'ICHIMOKU_BREAKOUT', 'JACK_KELLOGG_VWAP', 'MA_PULLBACK'].includes(bot.strategy_type);
  const requiresLow = ['MEAN_REVERSION', 'ENVELOPE_REVERSAL'].includes(bot.strategy_type);
  const missing = [];
  if (requiresOpen && !hasData('시가 자료', openPrice > 0)) missing.push('시가');
  if (bot.strategy_type === 'JACK_KELLOGG_VWAP' && !hasData('고가 자료', high > 0)) missing.push('고가');
  if (requiresLow && !hasData('저가 자료', low > 0)) missing.push('저가');
  if (missing.length) {
    const session = stock.usSessionAtQuote;
    const context = !session ? '전략 필수' : session === 'US_REGULAR' ? '미국 정규장 중' : '미국 정규장 외 일봉 대기';
    return { shouldBuy: false, score: 0, reason: `${context} ${missing.join('·')} 데이터 부족` };
  }

  switch (bot.strategy_type) {
    // 1. 래리 윌리엄스 변동성 돌파 (VOL-BREAK #1)
    case 'VOLATILITY_BREAKOUT': {
      if (!hasData('전일 변동폭 자료', Number.isFinite(prevRange))) {
        return { shouldBuy: false, score: 0, reason: '[VOL-BREAK] 전일 변동폭 데이터 없음 진입 차단' };
      }
      // [Entry-Exit Symmetry] 국내장은 장 마감(15:10~15:30) 직전 신규 돌파 매수 금지 (15:20 강제 청산과 충돌 방지)
      const isDomestic = stock.isDomestic !== undefined
        ? Boolean(stock.isDomestic)
        : !isUsSymbol(stock.code || stock.symbol, stock.market);
      const hhmm = stock.hhmm !== undefined ? Number(stock.hhmm) : getKstHHMM();
      const isClosingCutoff = isDomestic && hhmm >= 1510;

      const kFactor = finiteOr(cfg.k_factor, 0.5);
      const volSurge = finiteOr(cfg.vol_surge_ratio, 2.0);
      // 돌파 목표가 = 당일 시가 + (전일 고저 변동폭 × K 계수)
      const targetPrice = openPrice + prevRange * kFactor;
      const hasVolume = volumeRatio >= volSurge;
      const triggered = [
        !isDomestic || check('마감 전 진입 가능', !isClosingCutoff),
        check('목표가 돌파', price >= targetPrice),
        check('시가 상회', price > openPrice),
        volumeCheck(hasVolume),
        rsiCheck('RSI 상한', rsi < 80),
      ].every(Boolean);
      const breakoutPct = targetPrice > 0 ? ((price - targetPrice) / targetPrice) * 100 : 0;
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(98, Math.round(84 + volumeRatio * 3 + breakoutPct * 2)) : 20,
        reason: isClosingCutoff
          ? `[VOL-BREAK] 국내장 마감 임박(${hhmm} KST) 신규 돌파 진입 차단`
          : !triggered ? `[VOL-BREAK] 진입 조건 미충족 (거래량 ${volumeRatio}배, 기준 ${volSurge}배)`
          : `[VOL-BREAK] 목표가(${Math.round(targetPrice).toLocaleString()}원, K=${kFactor}) 돌파 & 거래량 ${volumeRatio}배 ≥ ${volSurge}배`
      };
    }

    // 2. 외인·기관 양매수 듀얼 모멘텀 (INST-DUAL #2)
    case 'DUAL_MOMENTUM': {
      const lookbackDays = Math.max(2, Math.floor(finiteOr(cfg.lookback_days, 20)));
      const minInstStreak = finiteOr(cfg.min_inst_streak, 3);
      // FIX: 실제 외인·기관 순매수 데이터가 없으면 진입 차단한다.
      // 예전에는 양봉·거래량으로 streak를 추정해 최소 3일로 만들어서,
      // 수급 조건이 사실상 없는 단순 모멘텀 봇이 됐다.
      // 실데이터는 investor_flow_service -> market_service/virtual_engine을 통해 주입되며,
      // 데이터 미수집/미국 종목 등 값이 없으면 안전하게 진입을 차단한다.
      const instStreak = finiteOr(stock.inst_net_buy_streak, NaN);
      if (!hasData('외인·기관 수급 자료', Number.isFinite(instStreak))) {
        return { shouldBuy: false, score: 0, reason: '[INST-DUAL] 외인·기관 순매수 데이터 없음 진입 차단 (프록시 추정 사용 안 함)' };
      }
      // 20일 수익률도 당일 등락률*2.5로 추정하지 않는다. 명시값이 없으면 캔들로 계산하고, 캔들도 부족하면 차단한다.
      let retLookback = finiteOr(stock.ret20d, NaN);
      let maLookback = ma20;
      if (lookbackDays !== 20) {
        if (!closes || closes.length < lookbackDays) {
          return { shouldBuy: false, score: 0, reason: `[INST-DUAL] ${lookbackDays}일 수익률 계산용 캔들 부족 진입 차단` };
        }
        const refIdx = Math.max(0, closes.length - lookbackDays);
        const refClose = closes[refIdx];
        if (refClose > 0) retLookback = ((price - refClose) / refClose) * 100;
        maLookback = calcExtendedSMA(closes, lookbackDays);
        if (maLookback === null) {
          return { shouldBuy: false, score: 0, reason: `[INST-DUAL] ${lookbackDays}일 이동평균 계산용 캔들 부족 진입 차단` };
        }
      } else if (!Number.isFinite(retLookback) && closes && closes.length >= 20) {
        const refClose = closes[closes.length - 20];
        if (refClose > 0) retLookback = ((price - refClose) / refClose) * 100;
      }
      if (!Number.isFinite(retLookback)) {
        return { shouldBuy: false, score: 0, reason: '[INST-DUAL] 20일 수익률 데이터 없음 진입 차단' };
      }
      if (!Number.isFinite(ma60)) {
        return { shouldBuy: false, score: 0, reason: '[INST-DUAL] 60일선 데이터 없음 진입 차단' };
      }
      const triggered = [
        check('현재가가 기준 이평선 상회', price > maLookback, Number.isFinite(maLookback)),
        check('기준 이평선이 60일선 이상', maLookback >= ma60, Number.isFinite(maLookback)),
        check('기간 수익률', retLookback >= 2.0),
        check('외인·기관 연속 순매수', instStreak >= minInstStreak),
        rsiCheck('RSI 범위', rsi >= 50 && rsi <= 75),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(97, Math.round(83 + retLookback * 0.8 + instStreak * 2)) : 20,
        reason: triggered
          ? `[INST-DUAL] ${lookbackDays}일 모멘텀(+${retLookback.toFixed(1)}%) & 외인·기관 수급(${instStreak}일) + 정배열`
          : `[INST-DUAL] 진입 조건 미충족`
      };
    }

    // 3. 볼린저 밴드 + RSI 평균회귀 (BB-RSI #3)
    case 'MEAN_REVERSION': {
      const bbPeriod = Math.max(3, Math.floor(finiteOr(cfg.bb_period, 20)));
      const bbStd = finiteOr(cfg.bb_std, 2.0);
      const rsiLow = finiteOr(cfg.rsi_low, 30);
      // FIX: 표준편차가 없으면 이평선*1.8%로 추정하지 않는다.
      // 명시 std20이 없으면 캔들로 계산하고, 캔들도 부족하면 차단한다.
      // 단, stock.bbLower가 명시돼 있으면 그 값을 그대로 쓴다(테스트·외부 주입 경로).
      const useCustomPeriod = bbPeriod !== 20 && closes && closes.length >= 3;
      let bbMa = ma20;
      if (useCustomPeriod) {
        bbMa = calcExtendedSMA(closes, bbPeriod);
        if (bbMa === null) {
          return { shouldBuy: false, score: 0, reason: '[BB-RSI] 볼린저 기간 계산용 캔들 부족 진입 차단' };
        }
      }
      let bbStdDev;
      const explicitStd20 = finiteOr(stock.std20, NaN);
      const explicitBbLower = finiteOr(stock.bbLower, NaN);
      if (useCustomPeriod) {
        bbStdDev = calcStdDev(closes, Math.min(bbPeriod, closes.length), bbMa);
      } else if (Number.isFinite(explicitStd20) && explicitStd20 > 0) {
        bbStdDev = explicitStd20;
      } else if (closes && closes.length >= 3) {
        bbStdDev = calcStdDev(closes, Math.min(20, closes.length), bbMa);
      } else if (Number.isFinite(explicitBbLower) && explicitBbLower > 0) {
        bbStdDev = (bbMa - explicitBbLower) / bbStd;
      } else {
        return { shouldBuy: false, score: 0, reason: '[BB-RSI] 볼린저 표준편차 데이터 없음 진입 차단' };
      }
      const bbLower = (bbMa - bbStdDev * bbStd);
      // 저가가 볼린저 하단(-bbStd σ)을 터치/이탈한 뒤 양봉으로 복귀하며 RSI 과매도 탈출
      const isBullishRebound = price >= openPrice;
      const isOversoldExit = rsi <= rsiLow || (prevRsi <= rsiLow && rsi > prevRsi);
      const triggered = [
        check('볼린저 하단 접촉', low <= bbLower * 1.005, Number.isFinite(bbLower)),
        check('볼린저 하단 복귀', price >= bbLower, Number.isFinite(bbLower)),
        check('양봉 반등', isBullishRebound),
        rsiCheck('RSI 과매도 또는 반등', isOversoldExit),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(96, Math.round(88 + Math.max(0, rsiLow - rsi) * 0.8)) : 15,
        reason: triggered
          ? `[BB-RSI] 볼린저 하단(${Math.round(bbLower).toLocaleString()}원, ${bbPeriod}일/${bbStd}σ) 복귀 & RSI(${rsi.toFixed(1)}) 과매도 반등`
          : `[BB-RSI] 진입 조건 미충족`
      };
    }

    // 4. MACD 골든크로스 거래량 폭발 (MACD-SURGE #4)
    case 'MACD_VOLUME': {
      const fastP = Math.max(2, Math.floor(finiteOr(cfg.fast, 12)));
      const slowP = Math.max(fastP + 1, Math.floor(finiteOr(cfg.slow, 26)));
      const sigP = Math.max(2, Math.floor(finiteOr(cfg.signal, 9)));
      const volMult = finiteOr(cfg.vol_mult, 3.0);
      let hist = finiteOr(stock.macdHistogram, NaN);
      let prevHist = finiteOr(stock.prevMacdHistogram, NaN);
      let macdLine = finiteOr(stock.macdLine, NaN);
      let signalLine = finiteOr(stock.signalLine, NaN);
      // 커스텀 (fast, slow, signal) 파라미터가 지정된 경우 종가 시계열로 동적 재계산
      if ((fastP !== 12 || slowP !== 26 || sigP !== 9) && closes && closes.length >= 4) {
        const dynMacd = calcMACD(closes, fastP, slowP, sigP);
        macdLine = dynMacd.macdLine;
        signalLine = dynMacd.signalLine;
        hist = dynMacd.histogram;
        prevHist = dynMacd.prevHistogram;
      }
      // FIX: 직전 히스토그램이 없으면 -1로 추정해 양전환으로 만들지 않는다. 없으면 차단한다.
      if (!hasData('MACD 자료', [hist, prevHist, macdLine, signalLine].every(Number.isFinite))) {
        return { shouldBuy: false, score: 0, reason: '[MACD-SURGE] MACD 히스토그램 데이터 없음 진입 차단' };
      }
      // MACD선이 0선과 시그널선 위에서 히스토그램 양전환 또는 20% 이상 가속 확장 시 골든크로스 인정
      const isVolumeSurge = volumeRatio >= volMult;
      const triggered = [
        check('MACD 양수', macdLine > 0),
        check('MACD 시그널선 상회', macdLine > signalLine),
        check('히스토그램 양수', hist > 0),
        check('히스토그램 전환 또는 가속', prevHist <= 0 || hist > prevHist * 1.2),
        volumeCheck(isVolumeSurge),
        check('20일선 상회', price > ma20, Number.isFinite(ma20)),
        rsiCheck('RSI 상한', rsi < 82),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(98, Math.round(84 + volumeRatio * 3.2)) : 20,
        reason: triggered
          ? `[MACD-SURGE] MACD(${fastP},${slowP},${sigP}) 상승(Hist +${hist.toFixed(2)}) & 거래량 ${volumeRatio}배 ≥ ${volMult}배`
          : `[MACD-SURGE] 진입 조건 미충족 (거래량 ${volumeRatio}배, 기준 ${volMult}배)`
      };
    }

    // 5. 슈퍼트렌드 ATR 추세추종 (SUPER-ATR #5)
    case 'SUPERTREND': {
      const atrPeriod = Math.max(2, Math.floor(finiteOr(cfg.atr_period, 10)));
      const mult = finiteOr(cfg.multiplier, 3.0);
      const minAdx = Math.max(5, finiteOr(cfg.min_adx, 25));
      // FIX: ADX가 없으면 차단한다. 예전에는 adx 기본값 25가 min_adx 25와 같아서
      // 데이터가 없어도 정확히 통과했다.
      if (atrPeriod === 10 && !hasData('ADX 자료', Number.isFinite(adx))) {
        return { shouldBuy: false, score: 0, reason: '[SUPER-ATR] ADX 데이터 없음 진입 차단' };
      }
      let effectiveAtr = atr;
      let effectiveAdx = adx;
      if (atrPeriod !== 10 && candles) {
        const dyn = calcATRAndADX(candles, atrPeriod, 14);
        effectiveAtr = dyn.atr;
        effectiveAdx = dyn.adx;
      }
      if (!Number.isFinite(effectiveAdx) || !Number.isFinite(effectiveAtr) || effectiveAtr <= 0) {
        return { shouldBuy: false, score: 0, reason: '[SUPER-ATR] ATR/ADX 데이터 없음 진입 차단' };
      }
      const prevHigh = (candles && candles.length >= 2) ? Number(candles[candles.length - 2].high) : high;
      const prevLow = (candles && candles.length >= 2) ? Number(candles[candles.length - 2].low) : low;
      const useCustomSt = (cfg.multiplier !== undefined && mult !== 3.0) || atrPeriod !== 10 || !stock.supertrendUpper;
      const computedSt = calcSuperTrendUpper(prevHigh, prevLow, effectiveAtr, mult);
      const supertrendUpper = useCustomSt
        ? finiteOr(computedSt, NaN)
        : finiteOr(stock.supertrendUpper, computedSt);
      if (!Number.isFinite(supertrendUpper)) {
        return { shouldBuy: false, score: 0, reason: '[SUPER-ATR] SuperTrend 계산 불가 진입 차단' };
      }
      const triggered = [
        check('슈퍼트렌드 돌파', price >= supertrendUpper),
        check('ADX 추세 강도', effectiveAdx >= minAdx),
        check('20일선 상회', price > ma20, Number.isFinite(ma20)),
        check('시가 상회', price > openPrice),
        rsiCheck('RSI 상한', rsi < 80),
        volumeCheck(volumeRatio >= 1.1),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(97, Math.round(82 + Math.max(0, effectiveAdx - minAdx) * 0.7 + changePct * 1.5)) : 20,
        reason: triggered
          ? `[SUPER-ATR] SuperTrend(${Math.round(supertrendUpper).toLocaleString()}원, ATR${atrPeriod}×${mult}) 돌파 & ADX(${effectiveAdx.toFixed(1)}≥${minAdx}) 강세`
          : `[SUPER-ATR] 진입 조건 미충족`
      };
    }

    // 6. 엔벨로프 낙폭과대 스나이퍼 (ENV-SNIPER #6)
    case 'ENVELOPE_REVERSAL': {
      const maPeriod = Math.max(3, Math.floor(finiteOr(cfg.ma_period, 20)));
      const rawEnvPct = finiteOr(cfg.envelope_pct, -7.0);
      const maxRsi = finiteOr(cfg.rsi_max, 40);
      // 설정값이 양수(예: 7.0)로 입력되어도 하단 이격 기준(-7.0%)으로 자동 음수 정규화
      const envPct = rawEnvPct > 0 ? -Math.abs(rawEnvPct) : rawEnvPct;
      let envMa = ma20;
      if (maPeriod !== 20) {
        if (!closes || closes.length < 3) {
          return { shouldBuy: false, score: 0, reason: '[ENV-SNIPER] 엔벨로프 이동평균 계산용 캔들 부족 진입 차단' };
        }
        envMa = calcExtendedSMA(closes, maPeriod);
        if (envMa === null) {
          return { shouldBuy: false, score: 0, reason: '[ENV-SNIPER] 엔벨로프 이동평균 계산용 캔들 부족 진입 차단' };
        }
      }
      const disparity = envMa > 0 ? ((price - envMa) / envMa) * 100 : 0;
      const lowDisparity = envMa > 0 ? ((low - envMa) / envMa) * 100 : 0;
      const isDeepDip = lowDisparity <= envPct;
      // FIX: 반등은 저점 대비 +0.8% 이상 아랫꼬리일 때만 인정한다.
      // 예전 OR 조건은 "저가보다 살짝 높고 양봉"이면 됐어서, -6% 빠진 상태에서도
      // 저가에서 0.01%만 올라도 진입했다. 음봉 아랫꼬리 반등(기존 테스트 의도)은
      // 저점 대비 +0.8% 조건으로 그대로 허용된다.
      const isTickRebound = price >= low * 1.008;
      const triggered = [
        check('엔벨로프 하단 접촉', isDeepDip, envMa > 0),
        check('저점 대비 반등', isTickRebound),
        rsiCheck('RSI 상한', rsi <= maxRsi),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(96, Math.round(85 + Math.abs(disparity) * 1.5)) : 15,
        reason: triggered
          ? `[ENV-SNIPER] ${maPeriod}일선 이격도(${disparity.toFixed(2)}%) 엔벨로프 하단(${envPct}%, 저가 ${lowDisparity.toFixed(2)}%) 터치 후 틱 반등`
          : `[ENV-SNIPER] 진입 조건 미충족`
      };
    }

    // 7. 일목균형표 구름대 돌파 (ICHIMOKU #7)
    case 'ICHIMOKU_BREAKOUT': {
      const tenkanP = Math.max(2, Math.floor(finiteOr(cfg.tenkan, 9)));
      const kijunP = Math.max(2, Math.floor(finiteOr(cfg.kijun, 26)));
      const senkouP = Math.max(2, Math.floor(finiteOr(cfg.senkou, 52)));
      const minVolRatio = finiteOr(cfg.min_vol_ratio, 1.05);
      const maxChasePct = finiteOr(cfg.max_cloud_chase_pct, 3.5);
      // FIX: 전환선·기준선·구름대가 없으면 20일선 등으로 추정하지 않는다. 없으면 차단한다.
      // 커스텀 기간일 때는 캔들로 재계산하므로 그 경로는 아래에서 처리한다.
      const required = Math.max(tenkanP, kijunP, senkouP) + 1;
      if (!hasData('구름대 계산 일봉', Boolean(candles && candles.length >= required))) {
        return { shouldBuy: false, score: 0, reason: `[ICHIMOKU] 직전 구름대 비교에 ${required}봉 필요` };
      }
      const { tenkan, kijun, cloudTop, senkouSpanA: spanA, senkouSpanB: spanB } =
        ichimokuCloud(candles, tenkanP, kijunP, senkouP);
      const previousTop = ichimokuCloud(candles.slice(0, -1), tenkanP, kijunP, senkouP).cloudTop;
      const previousClose = Number(candles.at(-2)?.close);
      if (!check('직전 종가가 구름대 상단 이하', previousClose > 0 && previousClose <= previousTop && Number.isFinite(cloudTop),
          previousClose > 0 && Number.isFinite(previousTop) && Number.isFinite(cloudTop))) {
        return { shouldBuy: false, score: 0, reason: '[ICHIMOKU] 직전 종가의 구름대 상단 이하 조건 미충족' };
      }
      if (!check('음운 회피', !(spanA < spanB), Number.isFinite(spanA) && Number.isFinite(spanB))) {
        return { shouldBuy: false, score: 0, reason: '[ICHIMOKU] 음운 구름대 진입 차단' };
      }
      const isTKCross = tenkan >= kijun;
      // 시가가 구름대 상단 과열권(설정 추격 한도 이내) 아래에서 출발해 현재가가 구름대 위로 안착하고 음봉 밀림이 없는 경우 포착
      const triggered = [
        check('전환선이 기준선 이상', isTKCross, Number.isFinite(tenkan) && Number.isFinite(kijun)),
        check('구름대 상단 돌파', price > cloudTop),
        check('시가 추격 한도', openPrice <= cloudTop * (1 + maxChasePct / 100)),
        check('시가 대비 하락 한도', price >= openPrice * 0.995),
        volumeCheck(volumeRatio >= minVolRatio),
        rsiCheck('RSI 상한', rsi < 80),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(95, Math.round(84 + volumeRatio * 2.5 + changePct * 1.5)) : 20,
        reason: triggered
          ? `[ICHIMOKU] 전환선(${Math.round(tenkan).toLocaleString()}원)≥기준선(${kijun}원) & 직전 종가 ${previousClose}원 ≤ 직전 상단 ${previousTop}원, 구름대 상단(${Math.round(cloudTop).toLocaleString()}원) 돌파`
          : `[ICHIMOKU] 진입 조건 미충족`
      };
    }

    // 8. 스토캐스틱 RSI + VWAP 초단타 (VWAP-SCALP #8)
    case 'VWAP_STOCH_SCALP': {
      // FIX: 진짜 VWAP가 아니면 차단한다. enrich의 Typical Price 대체값은 VWAP가 아니다.
      hasData('실측 VWAP 자료', !vwapBlocked && Number.isFinite(vwap) && vwap > 0);
      if (vwapBlocked) {
        return { shouldBuy: false, score: 0, reason: '[VWAP-SCALP] 진짜 VWAP 없음(근사값) 진입 차단 - 장중 누적 VWAP 확정 후 재평가' };
      }
      const explicitVwapScalp = finiteOr(stock.vwap, NaN);
      if (!Number.isFinite(explicitVwapScalp) || explicitVwapScalp <= 0) {
        return { shouldBuy: false, score: 0, reason: '[VWAP-SCALP] VWAP 데이터 없음 진입 차단' };
      }
      // FIX: Stoch-RSI가 없으면 기본값 50으로 두지 않는다. 없으면 차단한다.
      if (stock.stochK === undefined || stock.stochD === undefined) {
        return { shouldBuy: false, score: 0, reason: '[VWAP-SCALP] Stoch-RSI 데이터 없음 진입 차단' };
      }
      const stochKPeriod = Math.max(2, Math.floor(finiteOr(cfg.stoch_k, 14)));
      const stochDPeriod = Math.max(2, Math.floor(finiteOr(cfg.stoch_d, 3)));
      const vwapMargin = finiteOr(cfg.vwap_margin, 0.002);
      let stochK = finiteOr(stock.stochK, NaN);
      let stochD = finiteOr(stock.stochD, NaN);
      let prevStochK = finiteOr(stock.prevStochK, NaN);
      let prevStochD = finiteOr(stock.prevStochD, NaN);
      if ((stochKPeriod !== 14 || stochDPeriod !== 3) && closes && closes.length >= 6) {
        const dynStoch = calcStochRSI(closes, 14, stochKPeriod, 3, stochDPeriod);
        stochK = dynStoch.stochK;
        stochD = dynStoch.stochD;
        prevStochK = dynStoch.prevStochK;
        prevStochD = dynStoch.prevStochD;
      }

      if (![stochK, stochD, prevStochK, prevStochD].every(Number.isFinite)) {
        return { shouldBuy: false, score: 0, reason: '[VWAP] Stoch RSI 데이터 부족' };
      }
      const isVwapSupported = price >= vwap * (1 + vwapMargin);
      // 과매도 영역(%K <= 30)에서 %K가 %D를 상향 돌파하는 골든크로스 확인
      const triggered = [
        check('VWAP 지지', isVwapSupported),
        check('스토캐스틱 RSI 과매도', stochK <= 30),
        check('스토캐스틱 RSI 상향 교차', stochK > stochD && prevStochK <= prevStochD),
        volumeCheck(volumeRatio >= 1.2),
        rsiCheck('RSI 상한', rsi < 75),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(96, Math.round(86 + (30 - stochK) * 0.5 + volumeRatio * 2)) : 20,
        reason: triggered
          ? `[VWAP-SCALP] VWAP(${Math.round(vwap).toLocaleString()}원) 상단 지지 & Stoch-RSI(%K ${stochK.toFixed(1)}) 골든크로스`
          : `[VWAP-SCALP] 진입 조건 미충족`
      };
    }

    // 9. 켈트너 채널 스퀴즈 폭발 (KELTNER #9)
    case 'KELTNER_SQUEEZE': {
      const hist = finiteOr(stock.macdHistogram, NaN);
      if (!hasData('MACD 자료', Number.isFinite(hist))) {
        return { shouldBuy: false, score: 0, reason: '[KELTNER] MACD 히스토그램 데이터 없음 진입 차단' };
      }
      const emaPeriod = Math.max(3, Math.floor(finiteOr(cfg.ema_period, 20)));
      const atrMult = finiteOr(cfg.atr_mult, 1.5);
      const minVolRatio = finiteOr(cfg.min_vol_ratio, 1.15);
      // FIX: 볼린저 상단이 없으면 MA20+ATR*1.6으로 추정하지 않는다. 캔들로 계산하거나 차단한다.
      let bbUpper;
      const explicitBbUpper = finiteOr(stock.bbUpper, NaN);
      if (Number.isFinite(explicitBbUpper) && explicitBbUpper > 0) {
        bbUpper = explicitBbUpper;
      } else if (closes && closes.length >= 3) {
        const bbMaTmp = calcSMA(closes, 20);
        bbUpper = bbMaTmp + calcStdDev(closes, 20, bbMaTmp) * 2.0;
      } else {
        return { shouldBuy: false, score: 0, reason: '[KELTNER] 볼린저 상단 데이터 없음 진입 차단' };
      }


      // 직전 봉 스퀴즈 응축 상태에서 켈트너·볼린저 상단을 양(+)의 MACD 모멘텀과 함께 동시 돌파
      const wasSqueezed = previousSqueeze(candles, emaPeriod, atrMult);
      if (!hasData('스퀴즈 계산 일봉', wasSqueezed !== null)) {
        return { shouldBuy: false, score: 0, reason: '[KELTNER] 직전 스퀴즈 계산용 캔들 부족' };
      }
      const kcEma = emaPeriod === 20 ? ema20 : calcEMA(closes, emaPeriod);
      if (!(kcEma > 0 && atr > 0 && atrMult > 0)) {
        return { shouldBuy: false, score: 0, reason: '[KELTNER] EMA/ATR 데이터 부족' };
      }
      const kcUpper = kcEma + atr * atrMult;
      const triggered = [
        check('직전 봉 스퀴즈', wasSqueezed),
        check('켈트너 상단 돌파', price > kcUpper),
        check('볼린저 상단 도달', price >= bbUpper * 0.998, Number.isFinite(bbUpper)),
        check('MACD 히스토그램 양수', hist > 0),
        volumeCheck(volumeRatio >= minVolRatio),
        rsiCheck('RSI 상한', rsi < 82),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(98, Math.round(87 + volumeRatio * 2.5 + changePct * 1.5)) : 20,
        reason: triggered
          ? `[KELTNER] 볼린저-켈트너 스퀴즈 응축 후 상단(${Math.round(kcUpper).toLocaleString()}원, EMA${emaPeriod}/${atrMult}ATR) 폭발 돌파`
          : `[KELTNER] 진입 조건 미충족`
      };
    }

    // 11. 잭 켈로그 VWAP 핵심레벨 돌파 (KELLOGG-VWAP #11)
    case 'JACK_KELLOGG_VWAP': {
      // FIX: 진짜 VWAP가 아니면 차단한다. bot_08과 같은 이유다.
      hasData('실측 VWAP 자료', !vwapBlocked && Number.isFinite(vwap) && vwap > 0);
      if (vwapBlocked) {
        return { shouldBuy: false, score: 0, reason: '[KELLOGG-VWAP] 진짜 VWAP 없음(근사값) 진입 차단 - 장중 누적 VWAP 확정 후 재평가' };
      }
      const explicitVwapJk = finiteOr(stock.vwap, NaN);
      if (!Number.isFinite(explicitVwapJk) || explicitVwapJk <= 0) {
        return { shouldBuy: false, score: 0, reason: '[KELLOGG-VWAP] VWAP 데이터 없음 진입 차단' };
      }
      const minVolRatio = finiteOr(cfg.min_vol_ratio, 2.0);
      const maxDistHigh = finiteOr(cfg.max_dist_from_high_pct, 3.5);
      const maxRsi = finiteOr(cfg.max_rsi, 78);
      const vwapStopBuf = finiteOr(cfg.vwap_stop_buffer, 0.995);

      // 청산 기준선(vwap * vwap_stop_buffer, openPrice) 대비 최소 0.7%p(기본 1.002배) 상단 여유 확보 후 진입
      const entryVwapMult = Math.max(1.002, vwapStopBuf + 0.007);
      const isAboveVwap = price >= vwap * entryVwapMult;
      const hasVolumeSurge = volumeRatio >= minVolRatio;
      const distFromHighPct = high > 0 ? ((high - price) / high) * 100 : 99;
      const isNearHighBreakout = distFromHighPct <= maxDistHigh;
      const notOverheated = rsi <= maxRsi;

      const triggered = [
        check('VWAP 상회', isAboveVwap),
        check('시가 돌파', price > openPrice * 1.002),
        check('등락률 하한', changePct >= 1.5),
        volumeCheck(hasVolumeSurge),
        check('고점 이격 한도', isNearHighBreakout),
        rsiCheck('RSI 상한', notOverheated),
      ].every(Boolean);
      const score = triggered
        ? Math.min(99, 86 + volumeRatio * 2.5 + Math.max(0, maxDistHigh - distFromHighPct) * 1.5)
        : 20;

      return {
        shouldBuy: triggered,
        score: Number(score.toFixed(1)),
        reason: triggered
          ? `[KELLOGG-VWAP] VWAP(${Math.round(vwap).toLocaleString()}원)·시가 지지 + 거래량 ${(volumeRatio * 100).toFixed(0)}% 고점 이격 ${distFromHighPct.toFixed(2)}%`
          : `[KELLOGG-VWAP] 진입 조건 미충족`
      };
    }

    // 10. 5/20/60일 정배열 눌림목 스윙 (PULLBACK #10)
    case 'MA_PULLBACK': {
      const fastMaP = Math.max(3, Math.floor(finiteOr(cfg.fast_ma, 20)));
      const slowMaP = Math.max(5, Math.floor(finiteOr(cfg.slow_ma, 60)));
      const tolerance = finiteOr(cfg.pullback_tolerance, 0.8);
      // FIX: 캔들이 느린 이평 기간보다 짧으면 차단한다. calcExtendedSMA 패딩을 쓰지 않는다.
      let fastMa = ma20;
      let slowMa = ma60;
      if (fastMaP !== 20) {
        if (!closes || closes.length < fastMaP) {
          return { shouldBuy: false, score: 0, reason: `[PULLBACK] ${fastMaP}일선 계산용 캔들 부족 진입 차단` };
        }
        fastMa = calcExtendedSMA(closes, fastMaP);
        if (fastMa === null) {
          return { shouldBuy: false, score: 0, reason: `[PULLBACK] ${fastMaP}일선 계산용 캔들 부족 진입 차단` };
        }
      }
      if (slowMaP !== 60) {
        if (!closes || closes.length < slowMaP) {
          return { shouldBuy: false, score: 0, reason: `[PULLBACK] ${slowMaP}일선 계산용 캔들 부족 진입 차단` };
        }
        slowMa = calcExtendedSMA(closes, slowMaP);
        if (slowMa === null) {
          return { shouldBuy: false, score: 0, reason: `[PULLBACK] ${slowMaP}일선 계산용 캔들 부족 진입 차단` };
        }
      } else if (!Number.isFinite(slowMa)) {
        // 기본 60일선도 없으면 차단한다. 캔들이 있으면 그걸로 계산한다.
        if (closes && closes.length >= 60) {
          slowMa = calcSMA(closes, 60);
        } else {
          return { shouldBuy: false, score: 0, reason: '[PULLBACK] 60일선 데이터 없음 진입 차단' };
        }
      }
      const distFromMaPct = fastMa > 0 ? ((price - fastMa) / fastMa) * 100 : 0;
      // 단기 이평선 부근(-tolerance% ~ +tolerance*1.5%)까지 눌렸다가 양봉으로 지지 반등
      const isPullbackZone = distFromMaPct >= -tolerance && distFromMaPct <= tolerance * 1.5;
      // FIX: 거래량 조건이 아예 없었다. 저거래량 반등 진입을 막기 위해 최소 1.0배를 요구한다.
      const triggered = [
        check('5일선이 단기선 상회', ma5 > fastMa, Number.isFinite(ma5) && Number.isFinite(fastMa)),
        check('단기선이 장기선 상회', fastMa > slowMa, Number.isFinite(fastMa)),
        check('눌림목 구간', isPullbackZone, fastMa > 0),
        check('양봉 반등', price >= openPrice),
        check('단기선 지지', price >= fastMa * 0.998, fastMa > 0),
        rsiCheck('RSI 범위', rsi >= 42 && rsi <= 62),
        volumeCheck(volumeRatio >= 1.0),
      ].every(Boolean);
      return {
        shouldBuy: triggered,
        score: triggered ? Math.min(95, Math.round(86 + (tolerance * 1.5 - Math.abs(distFromMaPct)) * 5)) : 20,
        reason: triggered
          ? `[PULLBACK] 5/${fastMaP}/${slowMaP}일 정배열 + ${fastMaP}일선(이격 ${distFromMaPct.toFixed(2)}%) 눌림목 지지 반등`
          : `[PULLBACK] 진입 조건 미충족`
      };
    }

    default: {
      // FIX: 알 수 없는 전략명은 눌림목 봇으로 거래하지 않고 차단한다.
      return { shouldBuy: false, score: 0, reason: `[알 수 없는 전략] strategy_type=${String(bot?.strategy_type || '')} 진입 차단` };
    }
  }
}

/**
 * [Antigravity-Comment]
 * 11대 퀀트 봇의 전략 유형을 3대 전략군(Strategy Family)으로 분류
 * - 용도: 동일 종목/동일 전략군 중복 집중 투자 제한(포트폴리오 다변화 가드)에 활용됩니다.
 * - 분류:
 *   - BREAKOUT: 돌파·모멘텀군
 *   - TREND: 추세·수급군
 *   - REVERSION: 평균회귀·역추세·스캘핑군
 */
export function getBotStrategyFamily(bot) {
  const type = String(bot?.strategy_type || '').toUpperCase();
  switch (type) {
    case 'VOLATILITY_BREAKOUT':
    case 'MACD_VOLUME':
    case 'KELTNER_SQUEEZE':
    case 'JACK_KELLOGG_VWAP':
      return 'BREAKOUT';

    case 'DUAL_MOMENTUM':
    case 'SUPERTREND':
    case 'ICHIMOKU_BREAKOUT':
    case 'MA_PULLBACK':
      return 'TREND';

    case 'MEAN_REVERSION':
    case 'ENVELOPE_REVERSAL':
    case 'VWAP_STOCH_SCALP':
    default:
      return 'REVERSION';
  }
}

/**
 * [Antigravity-Comment]
 * 11대 퀀트 봇 전략별 맞춤 기술적 청산(Exit) 및 트레일링 스탑 판정
 * - 역할: 보유 포지션(`pos`)과 실시간 시세(`quote`)를 평가하여 청산 여부, 갱신된 최고가(`highestPrice`), 트레일링 활성 상태를 반환합니다.
 * - 판정 우선순위(5단계):
 *   1) 목표 익절선 도달 (`netProfitPct >= takeProfitPct`) — 왕복 수수료·세금 차감 후 순수익 기준
 *   2) 고정/ATR 적응형 손절선 도달 — 체결 직후 45초 호가 노이즈 유예, 단 -8% 이상 급락 시 즉시 손절
 *   3) 고점 추적 트레일링 스탑 — 최고 수익률의 40% 이상 반납 시(단 순익 +1.0% 이상일 때만) 수익 보전 익절
 *   4) 전략별 고유 기술적 청산 — 최소 보유시간 경과 후 각 전략의 추세 이탈/목표 회귀 조건 충족 시 청산
 *   5) 고속 테스트 모드(`options.fastCycleEnabled`) 전용 단기 시간 청산
 * - 반환값: `{ shouldExit, highestPrice, trailingActive, exitReason, reason }`
 */
export function evaluatePureQuantExit(bot, pos, quote, options = { fastCycleEnabled: false }) {
  quote = quote || {};
  const avgBuyPrice = Number(pos.avg_buy_price || quote.current_price || quote.price || 0);
  const prevHighest = Number(pos.highest_price || avgBuyPrice);
  const prevTrailing = Boolean(pos.trailing_active);

  // 오프라인 폴백 시세에서는 잘못된 손절/익절 체결을 막기 위해 청산 평가를 보류
  if (quote.isMock) {
    return {
      shouldExit: false,
      highestPrice: prevHighest,
      trailingActive: prevTrailing,
      exitReason: '모의 폴백 시세 청산 보류',
      reason: '모의 폴백 시세 청산 보류',
    };
  }

  const curPrice = Number(quote.current_price || quote.price || quote.currentPrice || avgBuyPrice);
  const highestPrice = Math.max(prevHighest, curPrice);

  // 세전 수익률 및 왕복 수수료·세금 차감 순수익률 계산
  const sym = String(pos.symbol || pos.stock_code || quote.code || quote.symbol || '');
  const roundTripCostPct = options.roundTripCostPct !== undefined
    ? Number(options.roundTripCostPct)
    : getEstimatedRoundTripCostPct(sym, quote.market);

  const rawProfitPct = avgBuyPrice > 0 ? ((curPrice - avgBuyPrice) / avgBuyPrice) * 100 : 0;
  const netProfitPct = rawProfitPct - roundTripCostPct;
  const peakProfitPct = avgBuyPrice > 0 ? ((highestPrice - avgBuyPrice) / avgBuyPrice) * 100 : 0;
  const drawdownFromPeakPct = highestPrice > 0 ? ((curPrice - highestPrice) / highestPrice) * 100 : 0;

  const takeProfitPct = Number(bot.take_profit_pct || 4.5);
  const baseStopLossPct = -Math.abs(Number(bot.stop_loss_pct || -2.5));
  const cfg = parseBotConfig(bot, isUsSymbol(sym, quote.market) ? 'US' : 'KR');
  const quoteAtrPct = Number(quote.atr_pct ?? quote.atrPct ?? 0);
  const useAdaptiveAtrStop = Boolean(options.adaptiveAtrStop || cfg.adaptive_atr_stop);
  // 적응형 ATR 손절 옵션 활성 시: 변동성 털림을 완화하되 손익비 역전 방지를 위해
  // 상한을 (기본 손절폭 vs min(3.5%, 목표익절/1.5))으로 캡핑해 최소 1:1.5 손익비를 보장합니다.
  const baseSlAbs = Math.abs(baseStopLossPct);
  const maxAtrStopCap = Number(cfg.max_atr_stop_pct || 3.5);
  const rrCappedSlAbs = Math.max(baseSlAbs, Math.min(maxAtrStopCap, takeProfitPct / 1.5));
  const stopLossPct = (useAdaptiveAtrStop && quoteAtrPct > 0)
    ? -Number(Math.min(rrCappedSlAbs, Math.max(baseSlAbs, quoteAtrPct * Number(cfg.atr_stop_mult || 1.4))).toFixed(2))
    : baseStopLossPct;

  const nowMs = options.nowMs !== undefined ? Number(options.nowMs) : Date.now();
  const minHoldSec = options.minHoldSec !== undefined
    ? Number(options.minHoldSec)
    : (options.fastCycleEnabled ? 0 : 60);
  const heldSec = pos.created_at ? Math.max(0, (nowMs - new Date(pos.created_at).getTime()) / 1000) : Infinity;
  const canTechnicalExit = Boolean(options.fastCycleEnabled) || !Number.isFinite(heldSec) || heldSec >= minHoldSec;
  const canStopLoss = Boolean(options.fastCycleEnabled)
    || !Number.isFinite(heldSec)
    || heldSec >= Math.min(minHoldSec, 45)
    || rawProfitPct <= Math.min(-8.0, stopLossPct * 2.5);

  // 최고 수익률이 (목표 익절의 75% 또는 왕복비용 + 1.5%) 이상에 도달해야 트레일링 스탑 감시 활성화 (조기 익절 방지)
  const trailingActive = peakProfitPct >= Math.max(takeProfitPct * 0.75, roundTripCostPct + 1.5);

  // 1) 목표 익절선 도달 (왕복 수수료/세금 차감 후 순수익 기준)
  if (netProfitPct >= takeProfitPct) {
    const reason = `[목표익절] 세후 +${netProfitPct.toFixed(2)}% (세전 +${rawProfitPct.toFixed(2)}%, 목표 +${takeProfitPct}%)`;
    return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
  }

  // 2) 고정 손절선 도달 (체결 직후 45초 호가/평단가 동기화 노이즈 유예, 단 -8% 이상 급락은 즉시 방어)
  if (canStopLoss && rawProfitPct <= stopLossPct) {
    const reason = `[원칙손절] ${rawProfitPct.toFixed(2)}% 도달 (한도 ${stopLossPct}%)`;
    return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
  }

  // 3) 고점 추적 트레일링 스탑 (수수료 차감 후 최소 +1.0% 또는 왕복비용×2 이상 순익 확보 + 고점 대비 40%(최소 1.0%p) 하락 시 발동)
  const minTrailingNetProfitPct = Math.max(1.0, roundTripCostPct * 2);
  const trailingDrawdownThreshold = -Math.max(1.0, peakProfitPct * 0.40);
  if (trailingActive && netProfitPct >= minTrailingNetProfitPct && drawdownFromPeakPct <= trailingDrawdownThreshold) {
    const reason = `[트레일링스탑] 최고 +${peakProfitPct.toFixed(2)}% 도달 후 고점 대비 ${drawdownFromPeakPct.toFixed(2)}% 수익보전 익절 (순익 +${netProfitPct.toFixed(2)}%)`;
    return { shouldExit: true, highestPrice, trailingActive: true, exitReason: reason, reason };
  }

  // 4) 전략별 고유 기술적 청산(Technical Exit) 규칙 (최소 보유시간 및 세후 순익 여유 검증)
  const ma5 = Number(quote.ma5 || curPrice);
  const ma20 = Number(quote.ma20 || NaN);
  const vwap = Number(quote.vwap);
  const openPrice = Number(quote.open || curPrice);
  const rsi = Number(quote.rsi14 ?? 50);

  if (!options.dailyReplay && cfg.max_hold_min > 0 && Number.isFinite(heldSec) && heldSec >= cfg.max_hold_min * 60) {
    const reason = `[시간청산] 최대 보유 ${cfg.max_hold_min}분 도달`;
    return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
  }
  const lossExit = cfg.loss_exit_pct > 0 && rawProfitPct <= -cfg.loss_exit_pct;
  if (canTechnicalExit) {
    switch (bot.strategy_type) {
      case 'VOLATILITY_BREAKOUT': {
        // 정규장 15:15~15:30 동시호가 전 당일 시간 청산 (오버나잇 배제)
        const hhmm = quote.hhmm !== undefined
          ? Number(quote.hhmm)
          : getKstHHMM(new Date(nowMs));
        const isDomestic = quote.isDomestic !== undefined
          ? Boolean(quote.isDomestic)
          : !isUsSymbol(sym, quote.market);
        if (isDomestic && hhmm >= 1515 && hhmm <= 1530) {
          const reason = `[변동성돌파 시간청산] 15:15 장마감 당일 청산 원칙`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'DUAL_MOMENTUM': {
        // 순익권 진입 후 단기 5일선(MA5) 하향 이탈 시 추세 둔화 청산
        if ((lossExit || netProfitPct >= 0.7) && curPrice < ma5 * 0.995) {
          const reason = `[듀얼모멘텀 추세이탈] 5일 이평선(${Math.round(ma5).toLocaleString()}원) 하향 이탈 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'JACK_KELLOGG_VWAP': {
        // 매수 평단가, VWAP 버퍼선, 당일 시가를 모두 하회하고 최소 -0.8% 이상 실질 이탈 시에만 칼손절 (보합권 -0.01% 휩쏘 방지)
        // 진입 후 10분 미만 초기 변동성 구간에서는 -1.2% 이하 실질 급락일 때만 발동
        const vwapBuffer = Number(cfg.vwap_stop_buffer ?? 0.995);
        const passedHoldGrace = !Number.isFinite(heldSec) || heldSec >= 600 || rawProfitPct <= -1.2;
        if (!quote.isVwapApproximate && Number.isFinite(vwap) && passedHoldGrace && rawProfitPct <= -0.8 && curPrice < avgBuyPrice && curPrice < vwap * vwapBuffer && curPrice < openPrice) {
          const reason = `[잭켈로그 칼손절] VWAP 및 당일 시가 핵심 지지선 동시 이탈 (수익률 ${rawProfitPct.toFixed(2)}%)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'MEAN_REVERSION':
      case 'ENVELOPE_REVERSAL': {
        // 역추세 평균회귀 전략은 20일 중심선 회복 및 세후 +0.7% 이상 확보 시 청산
        if (netProfitPct >= 0.7 && (curPrice >= ma20 || rsi >= 68)) {
          const condition = curPrice >= ma20
            ? `20일 중심선(${Math.round(ma20).toLocaleString()}원) 회복`
            : `RSI ${rsi.toFixed(1)} ≥ 68`;
          const reason = `[평균회귀완료] ${condition} 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'MACD_VOLUME': {
        const hist = Number(quote.macdHistogram ?? 0);
        const prevHist = Number(quote.prevMacdHistogram ?? 0);
        if ((lossExit || netProfitPct >= 0.6) && hist < 0 && prevHist >= 0) {
          const reason = `[MACD데드크로스] 히스토그램 음전환 추세 종료 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'ICHIMOKU_BREAKOUT': {
        const tenkan = Number(quote.tenkan || NaN);
        const kijun = Number(quote.kijun || curPrice);
        if ((lossExit || netProfitPct >= 0.6) && tenkan < kijun && curPrice < kijun) {
          const reason = `[일목기준선이탈] 전환선과 현재가가 기준선 미만 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'VWAP_STOCH_SCALP': {
        const stochK = Number(quote.stochK ?? 50);
        const stochD = Number(quote.stochD ?? 50);
        const vwapPrice = Number(quote.vwap || 0);
        if (netProfitPct >= 0.6 && stochK >= 80 && stochK < stochD) {
          const reason = `[스캘핑과열청산] Stoch-RSI 과매수 K(${stochK}) < D(${stochD}) 익절 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        const exitPct = options.vwapExitPct ?? 0.5;
        if (vwapPrice > 0 && !quote.isVwapApproximate && curPrice < vwapPrice * (1 - exitPct / 100)) {
          const reason = `[VWAP이탈청산] 현재가(${Math.round(curPrice).toLocaleString()}원) VWAP(${Math.round(vwapPrice).toLocaleString()}원) -${exitPct}% 하향 이탈 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'SUPERTREND': {
        const stUpper = Number(quote.supertrendUpper || 0);
        if (stUpper > 0 && (lossExit || netProfitPct >= 0.8) && curPrice < stUpper * 0.995 && curPrice < ma20) {
          const reason = `[슈퍼트렌드 추세이탈] SuperTrend·20일선 하향 이탈 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'KELTNER_SQUEEZE': {
        const ema20 = Number(quote.ema20 || 0);
        const hist = quote.macdHistogram !== undefined ? Number(quote.macdHistogram) : 0;
        if (ema20 > 0 && quote.macdHistogram !== undefined && (lossExit || netProfitPct >= 0.8) && curPrice < ema20 && hist < 0) {
          const reason = `[켈트너 모멘텀종료] 20EMA 하회 및 MACD 히스토그램 음수 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      case 'MA_PULLBACK': {
        if (quote.ma5 > 0 && quote.ma20 > 0 && (lossExit || netProfitPct >= 0.8) && curPrice < ma20 * 0.992 && Number(quote.ma5) < ma20) {
          const reason = `[눌림목 추세이탈] 5일선 < 20일선 및 지지 이탈 청산 (${netProfitPct >= 0 ? '+' : ''}${netProfitPct.toFixed(2)}% net)`;
          return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
        }
        break;
      }

      default:
        break;
    }
  }

  // 5) 옵션: 초단기 고속 테스트 모드(virtual_fast_cycle_mode === true 또는 '1')일 때만 시간 청산 작동
  if (options.fastCycleEnabled) {
    const heldSec = (Date.now() - new Date(pos.created_at).getTime()) / 1000;
    if ((heldSec >= 25 && (rawProfitPct >= 0.5 || rawProfitPct <= -1.0)) || heldSec >= 75) {
      const reason = `[고속테스트모드] 보유 ${Math.round(heldSec)}초 경과 순환 청산 (${rawProfitPct >= 0 ? '+' : ''}${rawProfitPct.toFixed(2)}%)`;
      return { shouldExit: true, highestPrice, trailingActive, exitReason: reason, reason };
    }
  }

  return { shouldExit: false, highestPrice, trailingActive, exitReason: '보유 유지', reason: '보유 유지' };
}

/**
 * [Antigravity-Comment]
 * 시그널 신뢰도(score) + 종목 변동성(ATR%) + LLM 레짐 가중치(regimeMultiplier) 결합 동적 포지션 사이징
 * - 역할: 가용 현금 대비 1회 주문 투입 비율(기본 30%, 최소 12%~최대 40% 범위)을 동적으로 계산해 원화(KRW) 주문 금액을 반환합니다.
 * - 지원 시그니처 (하위 호환 오버로딩):
 *   - `calculateDynamicPositionSize(bot, signalScore, stock, availableKrw, regimeMultiplier = 1.0)` (신형)
 *   - `calculateDynamicPositionSize(bot, availableKrw, score, stockOrAtrPct, regimeMultiplier = 1.0)` (구형 B)
 *   - `calculateDynamicPositionSize(bot, score, atrPct, availableKrw, regimeMultiplier = 1.0)` (구형 A)
 * - 반환값: 내림(`Math.floor`) 처리된 원화 주문 가능 금액 (`regimeMultiplier <= 0` 또는 `availableKrw <= 0`이면 `0`)
 */
export function calculateDynamicPositionSize(bot, arg2, arg3, arg4, regimeMultiplier = 1.0) {
  let availableKrw = 1000000;
  let score = 80;
  let atrPct = 2.0;

  // 호출부 하위 호환을 위해 인자 타입과 크기(100 이하 점수 vs 1000 초과 원화금액)로 시그니처를 자동 판별
  if (typeof arg3 === 'object' && arg3 !== null) {
    // 신형 시그니처: (bot, signalScore, stock, availableKrw, regimeMultiplier)
    score = typeof arg2 === 'number' ? arg2 : 80;
    atrPct = Number(arg3?.atr_pct ?? arg3?.atrPct ?? 2.0) || 2.0;
    availableKrw = typeof arg4 === 'number' ? arg4 : 1000000;
  } else if (typeof arg2 === 'number' && typeof arg4 === 'number' && arg2 <= 100 && arg4 > 1000) {
    // 구형 시그니처 A: (bot, score, atrPct, availableKrw)
    score = arg2;
    atrPct = Number(arg3) || 2.0;
    availableKrw = arg4;
  } else {
    // 구형 시그니처 B: (bot, availableKrw, score, stockOrAtrPct)
    availableKrw = typeof arg2 === 'number' ? arg2 : 1000000;
    score = typeof arg3 === 'number' ? arg3 : 80;
    atrPct = typeof arg4 === 'object' && arg4 !== null
      ? (Number(arg4?.atr_pct ?? arg4?.atrPct ?? 2.0) || 2.0)
      : (Number(arg4) || 2.0);
  }

  const safeRegimeMult = Math.min(1.2, Math.max(0.0, Number(regimeMultiplier ?? 1.0)));
  if (safeRegimeMult <= 0 || Number(availableKrw) <= 0) return 0;

  const scoreWeight = Math.min(1.25, Math.max(0.7, Number(score || 80) / 85));
  // 목표 일일 변동성(targetAtrPct = 2.0%) 기준 연속형 ATR 변동성 타겟팅 감쇠 (0.45 ~ 1.15)
  const safeAtrPct = Number.isFinite(Number(atrPct)) && Number(atrPct) > 0 ? Number(atrPct) : 2.0;
  const volatilityDamper = Math.min(1.15, Math.max(0.45, 2.0 / Math.max(0.8, safeAtrPct)));

  const baseFraction = 0.30; // 기본 1종목당 가용 현금의 30% (최대 3종목 분산)
  const minFraction = 0.12 * Math.min(1.0, safeRegimeMult);
  const finalFraction = Math.min(
    0.40,
    Math.max(minFraction, baseFraction * scoreWeight * volatilityDamper * safeRegimeMult)
  );
  return Math.floor(Number(availableKrw) * finalFraction);
}

/**
 * [Antigravity-Comment]
 * 미국 데이마켓·프리마켓·애프터마켓(정규장 외 시간외 구간) 유동성·호가 스프레드 방어 및 허수 돌파 필터
 * - 호가 스프레드(`(ask - bid) / mid * 100`)가 허용치(`us_extended_max_spread_pct`, 기본 0.45%)를 초과하면 신규 매수 차단
 * - 데이마켓($50,000) / 프리·애프터마켓($100,000) 최소 거래대금 미달 시 차단
 * - `BREAKOUT` 전략군 및 `VWAP_STOCH_SCALP` 초단타 봇은 시간외 진입 점수 컷오프를 88점 이상으로 상향(+6점 가드레일)
 *
 * @param {object} bot - 대상 봇 레코드
 * @param {object} stock - 시세/지표 객체
 * @param {object} usSession - `getUsMarketSessionStatus()` 결과 객체
 * @param {object} quantSig - `evaluatePureQuantAlgorithm()` 시그널 결과
 * @param {object} [settings={}] - `us_extended_max_spread_pct` 등 설정값
 * @returns {{ passed: boolean, sizeMultiplier: number, reason: string }}
 */
export function validateUsExtendedLiquidity(bot, stock, usSession, quantSig, settings = {}) {
  if (!usSession?.isExtended) {
    return { passed: true, sizeMultiplier: 1.0, reason: '정규장 유동성 정상' };
  }

  const usdRate = Number(stock?.exchangeRate || 1345);
  const priceUsd = Number(stock?.currentPriceUsd || stock?.current_price_usd || 0) ||
    (Number(stock?.current_price || stock?.price || 0) > 0 && usdRate > 0
      ? Number(stock?.current_price || stock?.price || 0) / (Number(stock?.current_price || stock?.price || 0) > 10000 ? usdRate : 1)
      : 0);
  const ask = Number(stock?.ask_price_usd || stock?.ask_price || stock?.ask || 0);
  const bid = Number(stock?.bid_price_usd || stock?.bid_price || stock?.bid || 0);
  const maxSpreadPct = Number(settings.us_extended_max_spread_pct ?? 0.45);

  // 1) 호가 스프레드 과다 차단 (슬리피지 방어)
  if (ask > 0 && bid > 0 && ask >= bid) {
    const mid = (ask + bid) / 2;
    const spreadPct = ((ask - bid) / mid) * 100;
    if (spreadPct > maxSpreadPct) {
      return {
        passed: false,
        sizeMultiplier: 0,
        reason: `[시간외스프레드차단] 호가 스프레드 ${spreadPct.toFixed(2)}% > 허용치 ${maxSpreadPct}%`,
      };
    }
  }

  // 2) 데이마켓/시간외 최소 거래대금 필터 (허수 호가 방어)
  const tradingValueUsd = Number(stock?.trading_value_usd || (Number(stock?.volume || 0) * priceUsd));
  const minValueUsd = usSession.session === 'US_DAY_MARKET' ? 50000 : 100000;
  if (tradingValueUsd > 0 && tradingValueUsd < minValueUsd) {
    return {
      passed: false,
      sizeMultiplier: 0,
      reason: `[시간외유동성부족] 거래대금 $${Math.round(tradingValueUsd).toLocaleString()} < 기준 $${minValueUsd.toLocaleString()}`,
    };
  }

  // 3) 돌파형(BREAKOUT) 및 초단타(VWAP_STOCH_SCALP) 봇의 데이마켓 허수 돌파 방어
  const family = getBotStrategyFamily(bot);
  const isBreakoutOrScalp =
    family === 'BREAKOUT' || String(bot?.strategy_type || '').toUpperCase() === 'VWAP_STOCH_SCALP';

  if (isBreakoutOrScalp && Number(quantSig?.score || 0) < 88) {
    return {
      passed: false,
      sizeMultiplier: 0,
      reason: `[데이마켓허수방어] ${bot?.nickname || bot?.bot_id || 'BOT'} 시간외 진입 점수(${quantSig?.score ?? 0}) < 88점 보류`,
    };
  }

  const sizeMultiplier = Number(usSession.sizeMultiplier || settings.us_extended_size_multiplier || 0.65);
  return {
    passed: true,
    sizeMultiplier,
    reason: `[${usSession.label || usSession.session}] 유동성 검증 통과 (비중 ${(sizeMultiplier * 100).toFixed(0)}%)`,
  };
}
