/**
 * [Antigravity-Comment]
 * backend/common/indicator_calculator.mjs
 *
 * - 전체 역할: 시세 캔들(OHLCV) 시계열 데이터를 입력받아 퀀트 전략 및 리스크 계산에 필요한
 *   핵심 기술적 보조지표를 순수 수학 연산으로 산출하는 정밀 지표 계산 엔진입니다.
 * - 아키텍처 내 위치: 백엔드 공통 레이어(`backend/common`)에 속하며, 브로커/시세 클라이언트(`kiwoom_client.mjs`)가
 *   수집한 캔들 데이터를 가공하여 퀀트 전략 엔진(`quant_algorithms.mjs`)과 매매 오케스트레이터에 공급합니다.
 * - 주요 의존 모듈/외부 연동: 외부 라이브러리나 DB/네트워크 의존성이 전혀 없는 순수 함수(Pure Function) 모듈입니다.
 * - 제공 지표 요약:
 *   - SMA/EMA (5, 9, 12, 20, 26, 52, 60)
 *   - Wilder RSI (14)
 *   - 표준편차 및 볼린저 밴드 (20, 2σ)
 *   - MACD (12, 26, 9) 라인, 시그널선, 히스토그램
 *   - ATR (10) 및 SuperTrend 상단선, ADX (14), +DI/-DI
 *   - 일목균형표 (전환선 9, 기준선 26, 선행스팬 1/2 구름대 52)
 *   - Stoch-RSI (%K, %D)
 *   - 켈트너 채널 (20, 1.5 ATR) 및 볼린저-켈트너 스퀴즈(Squeeze) 직전 봉 수축 판별
 */

/**
 * [Antigravity-Comment]
 * 유한한 실수(Finite Number) 변환 헬퍼
 * - 역할: 임의의 입력값을 숫자로 변환하고 `NaN`, `Infinity`, `-Infinity`가 아닌 경우에만 그대로 반환합니다.
 * - 매개변수:
 *   - `val`: 변환할 원본 값(숫자, 문자열, null/undefined 등)
 *   - `fallback` (기본값 `0`): 유효한 유한 숫자가 아닐 때 반환할 기본값
 * - 반환값: 검증된 유한 숫자 또는 `fallback`
 */
function safeFinite(val, fallback = 0) {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * [Antigravity-Comment]
 * 단순 이동평균(SMA: Simple Moving Average) 계산
 * - 역할: 최근 `period` 구간의 산술 평균을 구합니다.
 * - 매개변수:
 *   - `values`: 숫자 시계열 배열 (오래된 값 -> 최신 값 순서)
 *   - `period`: 이동평균 기간 (최소 1 이상의 정수로 보정, 유효하지 않으면 배열 전체 길이 사용)
 * - 반환값: 최근 `period`개 유효 숫자의 평균값 (빈 배열이거나 유효 값이 없으면 `0`)
 */
export function calcSMA(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  // 기간은 최소 1 이상의 정수로 정규화하여 음수/소수점/NaN 입력을 방어
  const p = Math.max(1, Math.floor(safeFinite(period, values.length)));
  // 배열 길이가 기간보다 짧으면 가용한 전체 데이터를 사용해 초기 구간에서도 0 반환을 방지
  const slice = (values.length < p ? values : values.slice(-p))
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
  if (slice.length === 0) return null;
  return slice.reduce((acc, v) => acc + v, 0) / slice.length;
}

/**
 * [Antigravity-Comment]
 * 지수 이동평균(EMA: Exponential Moving Average) 최종값 계산
 * - 역할: 최근 데이터에 더 높은 가중치(평활 계수 `k = 2 / (p + 1)`)를 부여한 지수 이동평균의 마지막 값을 반환합니다.
 * - 매개변수:
 *   - `values`: 숫자 시계열 배열
 *   - `period`: EMA 기간 (최소 1 이상 정수)
 * - 반환값: 시계열 전체를 순회해 산출한 최종 EMA 값 (유효 데이터가 없으면 `0`)
 */
export function calcEMA(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values.map((v) => Number(v)).filter((v) => Number.isFinite(v));
  if (clean.length === 0) return null;
  const p = Math.max(1, Math.floor(safeFinite(period, 1)));
  // 표준 EMA 평활 계수: k = 2 / (N + 1)
  const k = 2 / (p + 1);
  // 시드값은 첫 번째 유효 종가로 초기화한 뒤 순차적으로 지수 가중 누적
  let ema = clean[0];
  for (let i = 1; i < clean.length; i++) {
    ema = clean[i] * k + ema * (1 - k);
  }
  return Number.isFinite(ema) ? ema : null;
}

/**
 * [Antigravity-Comment]
 * 지수 이동평균(EMA) 전체 시계열 배열 계산
 * - 역할: MACD처럼 EMA 시계열 간의 차분이나 2차 EMA(시그널선)를 계산할 수 있도록 각 시점별 EMA 배열을 생성합니다.
 * - 매개변수:
 *   - `values`: 입력 시계열 배열
 *   - `period`: EMA 기간
 * - 반환값: 입력과 동일한 길이의 EMA 숫자 배열 (빈 배열이면 `[]`)
 */
export function calcEMASeries(values, period) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const p = Math.max(1, Math.floor(safeFinite(period, 1)));
  const k = 2 / (p + 1);
  const first = safeFinite(values[0], 0);
  const series = [first];
  for (let i = 1; i < values.length; i++) {
    // 중간에 비정상 값이 섞이면 직전 EMA 값을 대체값으로 사용해 시계열 단절을 방지
    const v = safeFinite(values[i], series[i - 1]);
    series.push(v * k + series[i - 1] * (1 - k));
  }
  return series;
}

/**
 * [Antigravity-Comment]
 * 모표준편차(Population Standard Deviation) 계산
 * - 역할: 볼린저 밴드 상/하단 폭 산출을 위해 최근 `period` 구간의 모표준편차(N으로 나누는 분산의 제곱근)를 계산합니다.
 * - 매개변수:
 *   - `values`: 숫자 시계열 배열
 *   - `period`: 계산 구간 길이
 *   - `meanVal` (선택, 기본값 `null`): 이미 계산된 평균(예: MA20)을 전달하면 재사용하여 불필요한 중복 합산을 생략
 * - 반환값: 최근 `count`개 구간의 표준편차 (유효 데이터 없음 시 `0`)
 */
export function calcStdDev(values, period, meanVal = null) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const p = Math.max(1, Math.floor(safeFinite(period, values.length)));
  const count = Math.min(values.length, p);
  const slice = values.slice(-count).map((v) => Number(v)).filter((v) => Number.isFinite(v));
  if (slice.length === 0) return 0;
  const mean = (meanVal !== null && Number.isFinite(Number(meanVal)))
    ? Number(meanVal)
    : slice.reduce((a, b) => a + b, 0) / slice.length;
  const variance = slice.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / slice.length;
  const std = Math.sqrt(Math.max(0, variance));
  return Number.isFinite(std) ? std : 0;
}

/**
 * [Antigravity-Comment]
 * Wilder 방식 상대강도지수(RSI: Relative Strength Index) 계산
 * - 역할: 단순 평균이 아닌 Wilder's Smoothing(`(prevAvg * (p - 1) + current) / p`)을 적용해 정밀한 RSI를 산출합니다.
 * - 매개변수:
 *   - `closes`: 종가 시계열 배열
 *   - `period` (기본값 `14`): RSI 산출 기간
 * - 반환값: 0~100 범위의 RSI 값 (데이터가 2개 미만이거나 변동이 전혀 없으면 중립값 `50`, 손실이 0이면 `100`)
 */
export function calcWilderRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < 2) return null;
  const clean = closes.map((v) => Number(v)).filter((v) => Number.isFinite(v));
  if (clean.length < 2) return null;
  const p = Math.max(1, Math.floor(safeFinite(period, 14)));
  // 데이터 길이가 기간(p) 이하인 초기 구간은 가용한 전체 등락폭의 단순 평균으로 근사 계산
  if (clean.length <= p) {
    let gains = 0;
    let losses = 0;
    for (let i = 1; i < clean.length; i++) {
      const diff = clean[i] - clean[i - 1];
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    if (gains === 0 && losses === 0) return 50;
    if (losses === 0) return 100;
    const rs = (gains / (clean.length - 1)) / (losses / (clean.length - 1));
    const rsi = 100 - 100 / (1 + rs);
    return Number.isFinite(rsi) ? rsi : 50;
  }

  // 1단계: 최초 p개 구간의 상승폭/하락폭 합계로 초기 평균 이득(avgGain)·손실(avgLoss) 시드 계산
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= p; i++) {
    const diff = clean[i] - clean[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / p;
  let avgLoss = losses / p;

  // 2단계: p+1번째 봉부터 Wilder 평활 누적 적용
  for (let i = p + 1; i < clean.length; i++) {
    const diff = clean[i] - clean[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (p - 1) + gain) / p;
    avgLoss = (avgLoss * (p - 1) + loss) / p;
  }
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  // RS = 평균 상승폭 / 평균 하락폭, RSI = 100 - 100 / (1 + RS)
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Number.isFinite(rsi) ? rsi : 50;
}

/**
 * [Antigravity-Comment]
 * MACD (Moving Average Convergence Divergence) 지표 계산
 * - 역할: 단기 EMA와 장기 EMA의 차이(MACD선), MACD선의 EMA(시그널선), 두 선의 괴리(히스토그램) 및 직전 히스토그램을 산출합니다.
 * - 매개변수:
 *   - `closes`: 종가 시계열 배열
 *   - `fast` (기본값 `12`): 단기 EMA 기간
 *   - `slow` (기본값 `26`): 장기 EMA 기간 (반드시 `fast + 1` 이상으로 보정)
 *   - `signal` (기본값 `9`): 시그널선 EMA 기간
 * - 반환값: `{ macdLine, signalLine, histogram, prevHistogram }` (골든/데드크로스 및 모멘텀 전환 판별에 사용)
 */
export function calcMACD(closes, fast = 12, slow = 26, signal = 9) {
  const f = Math.max(1, Math.floor(safeFinite(fast, 12)));
  const s = Math.max(f + 1, Math.floor(safeFinite(slow, 26)));
  const sig = Math.max(1, Math.floor(safeFinite(signal, 9)));
  if (!Array.isArray(closes) || closes.length < 2) {
    return { macdLine: null, signalLine: null, histogram: null, prevHistogram: null };
  }
  const fastSeries = calcEMASeries(closes, f);
  const slowSeries = calcEMASeries(closes, s);
  const macdSeries = closes.map((_, i) => fastSeries[i] - slowSeries[i]);
  const signalSeries = calcEMASeries(macdSeries, sig);

  const lastIdx = macdSeries.length - 1;
  const prevIdx = Math.max(0, lastIdx - 1);
  const macdLine = safeFinite(macdSeries[lastIdx], 0);
  const signalLine = safeFinite(signalSeries[lastIdx], 0);
  const histogram = safeFinite(macdSeries[lastIdx] - signalSeries[lastIdx], 0);
  // 직전 봉 히스토그램을 함께 반환해 히스토그램 양전환/음전환 크로스 감지를 지원
  const prevHistogram = safeFinite(macdSeries[prevIdx] - signalSeries[prevIdx], 0);
  return { macdLine, signalLine, histogram, prevHistogram };
}

/**
 * [Antigravity-Comment]
 * ATR (Average True Range) 및 ADX (Average Directional Index, +DI/-DI 포함) 계산
 * - 역할: 종목의 절대 가격 변동폭(ATR)과 추세 강도(ADX), 상승/하락 방향성 지표(+DI, -DI)를 함께 산출합니다.
 * - 매개변수:
 *   - `candles`: `{ high, low, close }` 속성을 포함한 캔들 객체 배열
 *   - `atrPeriod` (기본값 `10`): ATR 이동평균 기간 (SuperTrend 기준 10일)
 *   - `adxPeriod` (기본값 `14`): ADX 및 +DI/-DI 평활 기간
 * - 반환값: `{ atr, adx, plusDI, minusDI }` (캔들이 2개 미만이면 당일 고저폭 기반 폴백 반환)
 */
export function calcATRAndADX(candles, atrPeriod = 10, adxPeriod = 14) {
  if (!Array.isArray(candles) || candles.length < 2) {
    return { atr: null, adx: null, plusDI: null, minusDI: null };
  }

  const trList = [];
  const plusDMList = [];
  const minusDMList = [];

  // 각 봉마다 True Range(당일 고저폭, 전일종가-당일고가, 전일종가-당일저가 중 최대)와 방향성 이동량(+DM/-DM) 계산
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i] || {};
    const prev = candles[i - 1] || {};
    const prevClose = safeFinite(prev.close, safeFinite(cur.close, 0));
    const curHigh = safeFinite(cur.high, prevClose);
    const curLow = safeFinite(cur.low, prevClose);
    const prevHigh = safeFinite(prev.high, prevClose);
    const prevLow = safeFinite(prev.low, prevClose);
    const upMove = curHigh - prevHigh;
    const downMove = prevLow - curLow;

    const tr = Math.max(
      0,
      curHigh - curLow,
      Math.abs(curHigh - prevClose),
      Math.abs(curLow - prevClose)
    );
    trList.push(tr);
    // 상승 이동폭이 하락 이동폭보다 크고 양수일 때만 +DM 기록, 반대면 -DM 기록 (동시 기록 불가)
    plusDMList.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDMList.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  const atrP = Math.max(1, Math.floor(safeFinite(atrPeriod, 10)));
  const adxP = Math.max(1, Math.floor(safeFinite(adxPeriod, 14)));
  const atr = safeFinite(calcSMA(trList, atrP), 1);
  // 0 나눗셈 방지를 위해 smoothTR 하한선을 1e-9로 클램핑
  const smoothTR = Math.max(1e-9, safeFinite(calcEMA(trList, adxP), 1));
  const plusDI = safeFinite((calcEMA(plusDMList, adxP) / smoothTR) * 100, 0);
  const minusDI = safeFinite((calcEMA(minusDMList, adxP) / smoothTR) * 100, 0);

  // 각 시점별 롤링 윈도우 합계로 DX = (|+DI - -DI| / (+DI + -DI)) * 100 시계열 생성
  const dxList = trList.map((_, idx) => {
    const trSlice = trList.slice(Math.max(0, idx - adxP + 1), idx + 1);
    const pSlice = plusDMList.slice(Math.max(0, idx - adxP + 1), idx + 1);
    const mSlice = minusDMList.slice(Math.max(0, idx - adxP + 1), idx + 1);
    const trSum = trSlice.reduce((a, b) => a + b, 0);
    if (trSum <= 0) return 0;
    const pDI = (pSlice.reduce((a, b) => a + b, 0) / trSum) * 100;
    const mDI = (mSlice.reduce((a, b) => a + b, 0) / trSum) * 100;
    const sumDI = pDI + mDI;
    if (sumDI <= 0) return 0;
    return (Math.abs(pDI - mDI) / sumDI) * 100;
  });

  const adx = safeFinite(calcEMA(dxList.slice(-adxP), adxP), 20);
  return { atr, adx, plusDI, minusDI };
}

/**
 * [Antigravity-Comment]
 * 스토캐스틱 RSI (Stoch-RSI %K, %D) 계산
 * - 역할: 종가 기반 Wilder RSI 시계열에 스토캐스틱 오실레이터를 적용해 과매수/과매도 구간에서의 단기 반전 타점을 포착합니다.
 * - 매개변수:
 *   - `closes`: 종가 시계열 배열
 *   - `rsiPeriod` (기본값 `14`): 기반 RSI 산출 기간
 *   - `stochPeriod` (기본값 `14`): RSI 최고/최저 탐색 윈도우 길이
 *   - `kSmooth` (기본값 `3`): Fast %K를 평활화해 %K를 만드는 SMA 기간
 *   - `dSmooth` (기본값 `3`): %K를 다시 평활화해 %D 시그널선을 만드는 SMA 기간
 * - 반환값: `{ stochK, stochD, prevStochK, prevStochD }` (골든/데드크로스 판별용 직전 봉 값 포함)
 */
export function calcStochRSI(closes, rsiPeriod = 14, stochPeriod = 14, kSmooth = 3, dSmooth = 3) {
  const rP = Math.max(2, Math.floor(safeFinite(rsiPeriod, 14)));
  const sP = Math.max(2, Math.floor(safeFinite(stochPeriod, 14)));
  const kS = Math.max(1, Math.floor(safeFinite(kSmooth, 3)));
  const dS = Math.max(1, Math.floor(safeFinite(dSmooth, 3)));
  if (!Array.isArray(closes) || closes.length < 4) {
    return { stochK: null, stochD: null, prevStochK: null, prevStochD: null };
  }
  // 종가 배열 길이가 짧을 때는 유효 기간(effRP, effSP 등)을 동적으로 축소해 계산 실패를 방지
  const effRP = Math.min(rP, Math.max(2, closes.length - 2));
  const rsiSeries = [];
  for (let i = effRP + 1; i <= closes.length; i++) {
    const r = calcWilderRSI(closes.slice(0, i), effRP);
    if (Number.isFinite(r)) rsiSeries.push(r);
  }
  if (rsiSeries.length === 0) {
    return { stochK: null, stochD: null, prevStochK: null, prevStochD: null };
  }
  const effSP = Math.min(sP, rsiSeries.length);
  const rawK = [];
  for (let i = effSP - 1; i < rsiSeries.length; i++) {
    const window = rsiSeries.slice(i - effSP + 1, i + 1);
    const minRsi = Math.min(...window);
    const maxRsi = Math.max(...window);
    // 최고 RSI와 최저 RSI가 같으면(변동 없음) 0 나눗셈 대신 중립값 50을 할당
    const k = maxRsi === minRsi ? 50 : ((rsiSeries[i] - minRsi) / (maxRsi - minRsi)) * 100;
    rawK.push(safeFinite(k, 50));
  }
  const effKS = Math.min(kS, Math.max(1, rawK.length));
  const kSeries = [];
  for (let i = effKS - 1; i < rawK.length; i++) {
    kSeries.push(calcSMA(rawK.slice(0, i + 1), kS));
  }
  const effDS = Math.min(dS, Math.max(1, kSeries.length));
  const dSeries = [];
  for (let i = effDS - 1; i < kSeries.length; i++) {
    dSeries.push(calcSMA(kSeries.slice(0, i + 1), dS));
  }

  const lastKIdx = kSeries.length - 1;
  const lastDIdx = dSeries.length - 1;
  return {
    stochK: safeFinite(kSeries[lastKIdx], 50),
    stochD: safeFinite(dSeries[lastDIdx], 50),
    prevStochK: safeFinite(kSeries[Math.max(0, lastKIdx - 1)], 50),
    prevStochD: safeFinite(dSeries[Math.max(0, lastDIdx - 1)], 50)
  };
}

/**
 * [Antigravity-Comment]
 * 시세 캔들 히스토리가 비어있을 때 현재가 및 등락률을 기반으로
 * 60개 캔들 일봉 시계열을 사실적으로 재구성(Synthetic Generation)하여 지표가 항상 계산되도록 보장
 * - 매개변수:
 *   - `currentPrice`: 기준 현재가 (유효하지 않거나 0 이하이면 기본값 `10000` 사용)
 *   - `changePct` (기본값 `0`): 등락률(%) — 상하한폭 ±30%로 클램핑해 극단적 왜곡을 차단
 *   - `count` (기본값 `60`): 생성할 가상 캔들 개수
 * - 반환값: `{ open, high, low, close, volume }[]` 배열 (가장 오래된 봉 -> 최신 봉 순서)
 */
function createSeededRng(seed = 1337) {
  let s = (Math.floor(Number(seed)) >>> 0) || 1337;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * bot_05 SuperTrend 상단 기준선 단일 산식 (enrichStockWithIndicators & quant_algorithms 공용)
 */
export function calcSuperTrendUpper(prevHigh, prevLow, atr, multiplier = 3.0) {
  const hi = Number(prevHigh);
  const lo = Number(prevLow);
  const a = Number(atr);
  const m = Number.isFinite(Number(multiplier)) && Number(multiplier) > 0 ? Number(multiplier) : 3.0;
  if (!Number.isFinite(hi) || !Number.isFinite(lo) || !Number.isFinite(a) || a <= 0) return null;
  const hl2 = (hi + lo) / 2;
  return hl2 + a * (m * 0.25);
}

export function generateSyntheticCandles(currentPrice, changePct = 0, count = 60, seed = null) {
  const rawPrice = Number(currentPrice);
  const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 10000;
  const safeChangePct = Math.max(-30, Math.min(30, safeFinite(changePct, 0)));
  const safeCount = Math.max(1, Math.floor(safeFinite(count, 60)));
  const rng = createSeededRng(seed ?? (Math.round(price * 100) + safeCount * 31 + Math.round(safeChangePct * 100)));
  const candles = [];

  // 최근 60개 캔들의 시드 고정 결정론적 가상 시계열 생성 (Math.random 제거)
  for (let i = safeCount; i >= 1; i--) {
    const stepRatio = (safeCount - i) / safeCount;
    const target = Math.max(1, price * (1 - (1 - stepRatio) * (safeChangePct / 100) * 0.4));
    const dailyVol = Math.max(0.008, Math.min(0.035, 0.015 + Math.abs(safeChangePct) * 0.002));
    const noise = (Math.sin(i * 0.7) * 0.4 + (rng() - 0.5) * 0.6) * dailyVol;

    // 마지막 봉(i === 1)의 종가는 입력받은 실제 currentPrice와 정확히 일치시킴
    const close = i === 1 ? price : Math.max(1, Math.round(target * (1 + noise)));
    const open = Math.max(1, Math.round(close * (1 - (rng() - 0.48) * dailyVol * 0.8)));
    const high = Math.max(open, close, Math.round(Math.max(open, close) * (1 + rng() * dailyVol * 0.6)));
    const low = Math.max(1, Math.min(open, close, Math.round(Math.min(open, close) * (1 - rng() * dailyVol * 0.6))));
    const baseVol = price < 50000 ? Math.max(100000, Math.ceil(6000000000 / Math.max(1, price))) : 100000;
    const volume = Math.max(1, Math.round(baseVol + Math.abs(Math.sin(i)) * (baseVol * 3) + (i === 1 ? Math.abs(safeChangePct) * (baseVol * 0.5) : 0)));

    candles.push({ open, high, low, close, volume });
  }
  return candles;
}

/**
 * [Antigravity-Comment]
 * 종목 시세 객체(stock)와 캔들 히스토리(candles)를 결합하여 정밀 기술적 지표를 일괄 주입
 * - 역할: 실시간 시세 객체에 이동평균, 볼린저밴드, 켈트너 채널, 스퀴즈, RSI, MACD, ATR/ADX, SuperTrend,
 *   일목균형표, Stoch-RSI, VWAP, 20일 수익률 등을 모두 계산해 병합 반환합니다.
 * - 매개변수:
 *   - `stock`: 종목 현재가·거래량·등락률 등 기본 시세 메타 객체
 *   - `candles`: 일봉 OHLCV 배열 (유효 종가 20개 미만이면 `generateSyntheticCandles`로 자동 대체)
 * - 반환값: 원본 `stock` 필드를 유지하면서 계산된 기술적 지표 필드가 모두 보강된 새 객체 (부수효과 없음)
 */
export function enrichStockWithIndicators(stock = {}, candles = []) {
  const safeStock = stock && typeof stock === 'object' ? stock : {};
  const rawPrice = Number(safeStock.current_price || safeStock.price || safeStock.currentPrice || 0);
  const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0;
  const changePct = safeFinite(safeStock.change_pct ?? safeStock.changeRate ?? safeStock.changePercent, 0);

  // 캔들이 20봉 미만이면 합성 캔들로 자동 대체하지 않고 데이터 부족(fail-closed) 상태로 반환
  const validInputCandles = Array.isArray(candles)
    ? candles.filter((c) => c && Number.isFinite(Number(c.close)) && Number(c.close) > 0)
    : [];
  const hasExplicitVwapEarly = safeStock.vwap !== undefined && safeStock.vwap !== null && Number.isFinite(Number(safeStock.vwap)) && Number(safeStock.vwap) > 0;
  if (validInputCandles.length < 20) {
    const missing = [
      'candles_lt_20', 'ma5', 'ma20', 'ma60', 'ema20', 'std20', 'bbUpper', 'bbLower',
      'kcUpper', 'kcLower', 'rsi14', 'prevRsi14', 'macdLine', 'signalLine',
      'macdHistogram', 'prevMacdHistogram', 'atr', 'atr_pct', 'adx', 'plusDI', 'minusDI',
      'supertrendUpper', 'tenkan', 'kijun', 'cloudTop', 'cloudBottom',
      'senkouSpanA', 'senkouSpanB', 'stochK', 'stochD', 'prevStochK', 'prevStochD',
      'volume_ratio', 'prev_range', 'ret20d',
    ];
    if (!hasExplicitVwapEarly) missing.push('vwap');
    const curVol = safeFinite(safeStock.volume, 0);
    return {
      ...safeStock,
      isSyntheticCandles: Boolean(safeStock.isSyntheticCandles),
      isVwapApproximate: !hasExplicitVwapEarly,
      candleCount: validInputCandles.length,
      missingIndicators: missing,
      hasInsufficientData: true,
      candles: validInputCandles,
      current_price: price,
      price,
      change_pct: changePct,
      volume: curVol,
      volumeKrw: safeFinite(
        safeStock.volumeKrw ?? safeStock.trading_value_krw ?? safeStock.tradingValueKrw,
        Math.round(price * curVol)
      ),
      ma5: null,
      ma20: null,
      ma60: null,
      ema20: null,
      std20: null,
      bbUpper: null,
      bbLower: null,
      kcUpper: null,
      kcLower: null,
      wasSqueezed: false,
      rsi14: null,
      prevRsi14: null,
      macdLine: null,
      signalLine: null,
      macdHistogram: null,
      prevMacdHistogram: null,
      atr: null,
      atr_pct: null,
      atrPct: null,
      adx: null,
      plusDI: null,
      minusDI: null,
      supertrendUpper: null,
      tenkan: null,
      kijun: null,
      cloudTop: null,
      cloudBottom: null,
      senkouSpanA: null,
      senkouSpanB: null,
      stochK: null,
      stochD: null,
      prevStochK: null,
      prevStochD: null,
      volume_ratio: Number.isFinite(Number(safeStock.volume_ratio)) && Number(safeStock.volume_ratio) > 0 ? Number(safeStock.volume_ratio) : null,
      vwap: hasExplicitVwapEarly ? Number(safeStock.vwap) : null,
      prev_range: Number.isFinite(Number(safeStock.prev_range)) && Number(safeStock.prev_range) > 0 ? Number(safeStock.prev_range) : null,
      ret20d: null,
    };
  }

  const usedSyntheticCandles = Boolean(safeStock.isSyntheticCandles);
  const candleList = validInputCandles.map((c) => {
    const cl = Number(c.close);
    const op = Number.isFinite(Number(c.open)) && Number(c.open) > 0 ? Number(c.open) : cl;
    // 고가는 시가/종가 이상, 저가는 시가/종가 이하가 되도록 OHLC 정합성 보정
    const hi = Number.isFinite(Number(c.high)) && Number(c.high) > 0 ? Math.max(Number(c.high), op, cl) : Math.max(op, cl);
    const lo = Number.isFinite(Number(c.low)) && Number(c.low) > 0 ? Math.min(Number(c.low), op, cl) : Math.min(op, cl);
    const vol = Number.isFinite(Number(c.volume)) && Number(c.volume) > 0 ? Number(c.volume) : 1;
    return { ...c, open: op, high: hi, low: lo, close: cl, volume: vol };
  });

  const closes = candleList.map((c) => c.close);
  const highs = candleList.map((c) => c.high);
  const lows = candleList.map((c) => c.low);
  const volumes = candleList.map((c) => c.volume);
  const effectivePrice = price > 0 ? price : closes[closes.length - 1];

  // 1) 이동평균선 및 볼린저 밴드(20일 ± 2σ) 계산
  // 60봉 미만이면 ma60을 짧은 구간 평균으로 위장하지 않고 null 반환 (fail-closed)
  const ma5 = closes.length >= 5 ? calcSMA(closes, 5) : null;
  const ma20 = closes.length >= 20 ? calcSMA(closes, 20) : null;
  const ma60 = (!usedSyntheticCandles && validInputCandles.length < 60)
    ? null
    : (closes.length >= 60 ? calcSMA(closes, 60) : null);
  const ema20 = calcEMA(closes, 20);
  const missingIndicators = [];
  if (ma5 === null) missingIndicators.push('ma5');
  if (ma20 === null) missingIndicators.push('ma20');
  if (ma60 === null) missingIndicators.push('ma60');

  const std20 = ma20 !== null ? calcStdDev(closes, 20, ma20) : 0;
  const bbUpper = ma20 !== null ? (ma20 + std20 * 2.0) : null;
  const bbLower = ma20 !== null ? (ma20 - std20 * 2.0) : null;

  // 직전 캔들의 볼린저 밴드 vs 켈트너 채널 비교 (Squeeze 판정)
  const prevCloses = closes.slice(0, -1);
  const prevMa20 = calcSMA(prevCloses, 20);
  const prevStd20 = calcStdDev(prevCloses, 20, prevMa20);
  const prevBbUpper = prevMa20 + prevStd20 * 2.0;
  const prevBbLower = prevMa20 - prevStd20 * 2.0;

  // 2) ATR(10), ADX(14) 및 켈트너 채널(EMA20 ± 1.5*ATR) 계산
  const { atr, adx, plusDI, minusDI } = calcATRAndADX(candleList, 10, 14);
  const prevAtr = candleList.length > 2 ? calcATRAndADX(candleList.slice(0, -1), 10, 14).atr : atr;
  const kcUpper = ema20 + atr * 1.5;
  const kcLower = ema20 - atr * 1.5;
  const prevEma20 = calcEMA(prevCloses, 20);
  const prevKcUpper = prevEma20 + prevAtr * 1.5;
  const prevKcLower = prevEma20 - prevAtr * 1.5;

  // 직전 봉에서 볼린저 밴드가 켈트너 채널 내부에 수축(Squeeze)되어 있었는지 여부 (±0.5% 허용 오차)
  const wasSqueezed = prevBbUpper <= prevKcUpper * 1.005 && prevBbLower >= prevKcLower * 0.995;

  // 3) 모멘텀/오실레이터 지표 (RSI, MACD, Stoch-RSI)
  const rsi14 = calcWilderRSI(closes, 14);
  const prevRsi14 = calcWilderRSI(prevCloses, 14);
  const macd = calcMACD(closes, 12, 26, 9);
  const stochRsi = calcStochRSI(closes, 14, 14, 3, 3);

  // 일목균형표 (9, 26, 52)
  const high9 = Math.max(...highs.slice(-9));
  const low9 = Math.min(...lows.slice(-9));
  const tenkan = (high9 + low9) / 2;

  const high26 = Math.max(...highs.slice(-26));
  const low26 = Math.min(...lows.slice(-26));
  const kijun = (high26 + low26) / 2;

  const spanPeriod = Math.min(52, highs.length);
  const high52 = Math.max(...highs.slice(-spanPeriod));
  const low52 = Math.min(...lows.slice(-spanPeriod));
  const senkouSpanA = (tenkan + kijun) / 2;
  const senkouSpanB = (high52 + low52) / 2;
  const cloudTop = Math.max(senkouSpanA, senkouSpanB);
  const cloudBottom = Math.min(senkouSpanA, senkouSpanB);

  // 거래량 비율(장중 경과시간 RVOL 보정 포함) 및 당일 VWAP 근사 (일봉 10일 평균 왜곡 대신 당일 고·저·종가 대표가 기반)
  const avgVol20 = Math.max(1, calcSMA(volumes.slice(0, -1), Math.min(20, Math.max(1, volumes.length - 1))));
  const currentVol = safeFinite(safeStock.volume, volumes[volumes.length - 1] || avgVol20);
  const rawProgress = Number(safeStock.sessionProgress);
  const sessionProgress = Number.isFinite(rawProgress) && rawProgress > 0 && rawProgress <= 1
    ? Math.max(0.25, rawProgress)
    : 1.0;
  const expectedVolAtTime = Math.max(1, avgVol20 * sessionProgress);
  const volumeRatio = Number(Math.max(0, currentVol / expectedVolAtTime).toFixed(2));

  const lastCandle = candleList[candleList.length - 1] || {};
  const curHigh = safeFinite(safeStock.high || safeStock.highPrice || lastCandle.high, effectivePrice);
  const curLow = safeFinite(safeStock.low || safeStock.lowPrice || lastCandle.low, effectivePrice);
  const todayTypicalPrice = effectivePrice > 0 ? (curHigh + curLow + effectivePrice) / 3 : safeFinite(lastCandle.close, 0);
  // VWAP는 브로커/트래커가 명시적으로 준 값만 진짜 VWAP이다.
  // 없으면 당일 고·저·종가 평균(Typical Price)으로 대체하는데, 이는 VWAP가 아니다.
  // isVwapApproximate=true로 표시해, VWAP 핵심 봇이 이를 진짜 VWAP로 착각하지 않게 한다.
  const hasExplicitVwap = safeStock.vwap !== undefined && safeStock.vwap !== null && Number.isFinite(Number(safeStock.vwap)) && Number(safeStock.vwap) > 0;
  const vwap = hasExplicitVwap ? safeFinite(safeStock.vwap, todayTypicalPrice || effectivePrice) : (todayTypicalPrice || effectivePrice);
  const isVwapApproximate = !hasExplicitVwap;

  // 전일 변동폭(변동성 돌파 기준), SuperTrend 상단 기준선, 20일 수익률 및 ATR% 산출
  const prevCandle = candleList[candleList.length - 2] || candleList[candleList.length - 1] || {};
  const prevRange = Math.max(1, safeFinite(prevCandle.high, effectivePrice) - safeFinite(prevCandle.low, effectivePrice));
  const supertrendUpper = calcSuperTrendUpper(
    safeFinite(prevCandle.high, effectivePrice),
    safeFinite(prevCandle.low, effectivePrice),
    atr,
    3.0
  );
  const baseClose20 = (!usedSyntheticCandles && validInputCandles.length < 20)
    ? 0
    : (closes.length >= 20 ? closes[closes.length - 20] : 0);
  const ret20d = (effectivePrice > 0 && baseClose20 > 0)
    ? safeFinite(((effectivePrice - baseClose20) / baseClose20) * 100, null)
    : null;
  if (ret20d === null) missingIndicators.push('ret20d');
  const atrPct = effectivePrice > 0 ? safeFinite((atr / effectivePrice) * 100, 1.5) : 1.5;

  // 외부에서 이미 주입된 유효한 volume_ratio / prev_range가 있으면 덮어쓰지 않고 보존
  const existingVolRatio = Number(safeStock.volume_ratio);
  const existingPrevRange = Number(safeStock.prev_range);

  return {
    ...safeStock,
    // 합성 캔들을 썼으면 upstream이 false를 넘겨도 합성으로 강제한다.
    isSyntheticCandles: Boolean(usedSyntheticCandles || safeStock.isSyntheticCandles),
    isVwapApproximate,
    candleCount: validInputCandles.length,
    missingIndicators,
    hasInsufficientData: Boolean(usedSyntheticCandles || missingIndicators.length > 0),
    candles: Array.isArray(safeStock.candles) && safeStock.candles.length >= 20 ? safeStock.candles : candleList,
    current_price: effectivePrice,
    price: effectivePrice,
    change_pct: changePct,
    volume: currentVol,
    volumeKrw: safeFinite(
      safeStock.volumeKrw ?? safeStock.trading_value_krw ?? safeStock.tradingValueKrw,
      Math.round(effectivePrice * currentVol)
    ),
    ma5: ma5 !== null && Number.isFinite(ma5) ? ma5 : null,
    ma20: ma20 !== null && Number.isFinite(ma20) ? ma20 : null,
    ma60: ma60 !== null && Number.isFinite(ma60) ? ma60 : null,
    ema20: Number.isFinite(ema20) ? ema20 : null,
    std20: Number.isFinite(std20) ? std20 : null,
    bbUpper: bbUpper !== null && Number.isFinite(bbUpper) ? bbUpper : null,
    bbLower: bbLower !== null && Number.isFinite(bbLower) ? bbLower : null,
    kcUpper: Number.isFinite(kcUpper) ? kcUpper : null,
    kcLower: Number.isFinite(kcLower) ? kcLower : null,
    wasSqueezed,
    rsi14: Number.isFinite(rsi14) ? rsi14 : null,
    prevRsi14: Number.isFinite(prevRsi14) ? prevRsi14 : null,
    macdLine: Number.isFinite(macd.macdLine) ? macd.macdLine : null,
    signalLine: Number.isFinite(macd.signalLine) ? macd.signalLine : null,
    macdHistogram: Number.isFinite(macd.histogram) ? macd.histogram : null,
    prevMacdHistogram: Number.isFinite(macd.prevHistogram) ? macd.prevHistogram : null,
    atr: Number.isFinite(atr) ? atr : null,
    atr_pct: Number.isFinite(atrPct) ? atrPct : null,
    atrPct: Number.isFinite(atrPct) ? atrPct : null,
    adx: Number.isFinite(adx) ? adx : null,
    plusDI: Number.isFinite(plusDI) ? plusDI : null,
    minusDI: Number.isFinite(minusDI) ? minusDI : null,
    supertrendUpper: supertrendUpper !== null && Number.isFinite(supertrendUpper) ? supertrendUpper : null,
    tenkan: Number.isFinite(tenkan) ? tenkan : null,
    kijun: Number.isFinite(kijun) ? kijun : null,
    cloudTop: Number.isFinite(cloudTop) ? cloudTop : null,
    cloudBottom: Number.isFinite(cloudBottom) ? cloudBottom : null,
    senkouSpanA: Number.isFinite(senkouSpanA) ? senkouSpanA : null,
    senkouSpanB: Number.isFinite(senkouSpanB) ? senkouSpanB : null,
    stochK: Number.isFinite(stochRsi.stochK) ? stochRsi.stochK : null,
    stochD: Number.isFinite(stochRsi.stochD) ? stochRsi.stochD : null,
    prevStochK: Number.isFinite(stochRsi.prevStochK) ? stochRsi.prevStochK : null,
    prevStochD: Number.isFinite(stochRsi.prevStochD) ? stochRsi.prevStochD : null,
    volume_ratio: Number.isFinite(existingVolRatio) && existingVolRatio > 0 ? existingVolRatio : volumeRatio,
    vwap: hasExplicitVwap ? Number(safeStock.vwap) : (todayTypicalPrice > 0 ? todayTypicalPrice : null),
    prev_range: Number.isFinite(existingPrevRange) && existingPrevRange > 0 ? existingPrevRange : prevRange,
    ret20d
  };
}
