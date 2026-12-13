import assert from 'node:assert/strict';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase } = await import('../backend/db/index.mjs');
const {
  enrichStockWithIndicators,
  generateSyntheticCandles,
  calcSMA,
  calcEMA,
  calcStdDev,
  calcWilderRSI,
  calcMACD,
  calcATRAndADX,
  calcStochRSI,
} = await import('../backend/common/indicator_calculator.mjs');
const {
  evaluatePureQuantAlgorithm,
  evaluatePureQuantExit,
  calculateDynamicPositionSize,
  getBotStrategyFamily,
  parseBotConfig,
} = await import('../backend/common/quant_algorithms.mjs');
const { DEFAULT_BOT_PRESETS, virtualEngine } = await import('../backend/services/bot_service.mjs');
const { MarketService } = await import('../backend/services/market_service.mjs');
const { isUsSymbol } = await import('../backend/common/trade_ledger.mjs');

const db = await initDatabase();
const bots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
assert.equal(bots.length, 11, '11대 봇이 모두 시드되어 있어야 합니다.');
const botMap = new Map(bots.map((b) => [b.bot_id, b]));

const NUMERIC_INDICATOR_KEYS = [
  'current_price', 'price', 'change_pct', 'volume', 'volumeKrw',
  'ma5', 'ma20', 'ma60', 'ema20', 'std20', 'bbUpper', 'bbLower',
  'kcUpper', 'kcLower', 'rsi14', 'prevRsi14', 'macdLine', 'signalLine',
  'macdHistogram', 'prevMacdHistogram', 'atr', 'atr_pct', 'adx',
  'plusDI', 'minusDI', 'supertrendUpper', 'tenkan', 'kijun', 'cloudTop',
  'cloudBottom', 'stochK', 'stochD', 'prevStochK', 'prevStochD',
  'volume_ratio', 'vwap', 'prev_range', 'ret20d',
];

function buildCustomCandles(count, builderFn) {
  const list = [];
  for (let i = 0; i < count; i++) {
    list.push(builderFn(i, count));
  }
  return list;
}

// ============================================================================
// 1. 지표 계산기 경계값 및 수식 무결성 테스트
// ============================================================================
console.log('================================================================================');
console.log('[1/4] 시계열 보조지표 계산기 경계값 테스트 (NaN / Infinity / 0-Division 방어)');
console.log('================================================================================');

const boundaryCases = [
  {
    name: '정상 80봉 상승 추세 캔들',
    stock: { code: '005930', current_price: 78000, change_pct: 2.1, volume: 500000 },
    candles: generateSyntheticCandles(78000, 2.1, 80),
  },
  {
    name: '캔들 0개 (빈 배열)',
    stock: { code: '005930', current_price: 75000, change_pct: 0 },
    candles: [],
  },
  {
    name: '캔들 1개 + 가격 0원 + 거래량 0',
    stock: { code: '005930', current_price: 0, price: 0, change_pct: 0, volume: 0 },
    candles: [{ open: 0, high: 0, low: 0, close: 0, volume: 0 }],
  },
  {
    name: '캔들 5개 (20봉 미만 부족 시계열)',
    stock: { code: '005930', current_price: 50000, change_pct: -1.5 },
    candles: generateSyntheticCandles(50000, -1.5, 5),
  },
  {
    name: '캔들 19개 (경계 직전 19봉)',
    stock: { code: '005930', current_price: 50000, change_pct: 1.2 },
    candles: generateSyntheticCandles(50000, 1.2, 19),
  },
  {
    name: '급등장 (+30% 상한가 60봉)',
    stock: { code: '005930', current_price: 130000, change_pct: 30.0, volume: 5000000 },
    candles: buildCustomCandles(60, (i) => {
      const p = Math.round(50000 * Math.pow(1.016, i));
      return { open: Math.round(p * 0.98), high: Math.round(p * 1.02), low: Math.round(p * 0.97), close: p, volume: 500000 + i * 20000 };
    }),
  },
  {
    name: '급락장 (-30% 하한가 60봉)',
    stock: { code: '005930', current_price: 35000, change_pct: -30.0, volume: 5000000 },
    candles: buildCustomCandles(60, (i) => {
      const p = Math.round(100000 * Math.pow(0.983, i));
      return { open: Math.round(p * 1.02), high: Math.round(p * 1.025), low: Math.round(p * 0.98), close: p, volume: 500000 + i * 20000 };
    }),
  },
  {
    name: '완전 보합장 (80봉 전 구간 종가·고가·저가 50,000원 동일, 표준편차 0 / 분모 0)',
    stock: { code: '005930', current_price: 50000, open: 50000, high: 50000, low: 50000, change_pct: 0, volume: 0 },
    candles: buildCustomCandles(80, () => ({ open: 50000, high: 50000, low: 50000, close: 50000, volume: 0 })),
  },
];

let nanCount = 0;
for (const tc of boundaryCases) {
  const enriched = enrichStockWithIndicators(tc.stock, tc.candles);
  const validInputCount = Array.isArray(tc.candles)
    ? tc.candles.filter((c) => c && Number.isFinite(Number(c.close)) && Number(c.close) > 0).length
    : 0;
  if (validInputCount < 20) {
    assert.equal(enriched.hasInsufficientData, true, `${tc.name}: 20봉 미만은 hasInsufficientData=true여야 합니다.`);
    assert.equal(enriched.ma20, null, `${tc.name}: 20봉 미만은 ma20=null이어야 합니다.`);
    assert.equal(enriched.rsi14, null, `${tc.name}: 20봉 미만은 rsi14=null이어야 합니다.`);
  } else {
    assert.ok(Array.isArray(enriched.candles) && enriched.candles.length >= 20, `${tc.name}: enriched.candles 20봉 이상 보장 실패`);
    for (const key of NUMERIC_INDICATOR_KEYS) {
      const val = Number(enriched[key]);
      if (!Number.isFinite(val)) {
        nanCount++;
        assert.fail(`${tc.name}: 지표 ${key}에서 비유한 값 발생 (${enriched[key]})`);
      }
    }
  }
  assert.equal(typeof enriched.wasSqueezed, 'boolean');
  const fmt = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v).toFixed(1) : 'null');
  console.log(`  ✔ [${tc.name}] 지표 무결성 검증 완료 (insufficient=${Boolean(enriched.hasInsufficientData)}, RSI=${fmt(enriched.rsi14)}, Std20=${fmt(enriched.std20)}, ATR=${fmt(enriched.atr)}, Squeeze=${enriched.wasSqueezed})`);
}
assert.equal(nanCount, 0);

// wasSqueezed Look-ahead 격리 검증: 마지막 봉의 고가-저가 진폭만 10배로 폭발해도 직전 봉(prevKcUpper) 판정이 오염되지 않아야 함
const calmCandles = buildCustomCandles(40, (i) => {
  const base = 100000 + (i % 2 === 0 ? 1200 : -1200);
  return { open: base, high: base + 200, low: base - 200, close: base, volume: 200000 };
});
const calmEnriched = enrichStockWithIndicators({ code: '005930', current_price: 100000 }, calmCandles);
const spikeLastCandles = [
  ...calmCandles.slice(0, -1),
  { open: 100000, high: 145000, low: 60000, close: 105000, volume: 2000000 },
];
const spikeEnriched = enrichStockWithIndicators({ code: '005930', current_price: 105000 }, spikeLastCandles);
assert.equal(calmEnriched.wasSqueezed, spikeEnriched.wasSqueezed, '마지막 봉 TR 폭발이 직전 봉 wasSqueezed(prevKc) 판정을 왜곡해서는 안 됨');
console.log('  ✔ [wasSqueezed Look-Ahead 방어] 당일 급등 봉 ATR이 직전 봉 켈트너 채널(prevKc)을 오염시키지 않음 검증 완료\n');

// ============================================================================
// 2. 11대 봇 개별 양성(Positive) / 음성(Negative) / 청산(Exit) 테스트
// ============================================================================
console.log('================================================================================');
console.log('[2/4] 11대 봇 개별 양성(Entry O) / 음성(Entry X) / 기술적 청산(Exit O) 검증');
console.log('================================================================================');

// 공통 기준 캔들 (60봉, ~100,000원, 충분한 거래대금)
const base60 = buildCustomCandles(60, (i) => {
  const p = 95000 + i * 80;
  return { open: p - 100, high: p + 350, low: p - 350, close: p, volume: 300000 };
});
const baseEnriched = enrichStockWithIndicators(
  {
    code: '005930',
    symbol: '005930',
    name: '삼성전자',
    market: 'KR',
    isDomestic: true,
    isMock: false,
    current_price: 100000,
    price: 100000,
    open: 99000,
    high: 100500,
    low: 98800,
    change_pct: 1.5,
    volume: 600000,
    volumeKrw: 60000000000,
    volume_ratio: 2.5,
    hhmm: 1030,
  },
  base60
);

const maturePos = {
  id: 101,
  stock_code: '005930',
  symbol: '005930',
  avg_buy_price: 100000,
  highest_price: 101500,
  trailing_active: 0,
  buy_amount: 1000000,
  created_at: new Date(Date.now() - 180000).toISOString(),
};

const flatBars = buildCustomCandles(60, () => ({ open: 100000, high: 101000, low: 99000, close: 100000, volume: 300000 }));
const emaBars = flatBars.map((bar, i) => i < 35 ? { ...bar, open: 105000, close: 105000, high: 106000, low: 104000 } : bar);
const aboveCloudBars = flatBars.map((bar, i) => i === 58 ? { ...bar, close: 101000 } : bar);
const expandingBars = buildCustomCandles(60, i => {
  const price = 41000 + i * 1000;
  return { open: price, high: price + 500, low: price - 500, close: price, volume: 300000 };
});
const botTestSpecs = [
  {
    botId: 'bot_01_volatility_breakout',
    posStock: { ...baseEnriched, open: 99000, prev_range: 1200, current_price: 100000, price: 100000, volume_ratio: 2.2, rsi14: 64, hhmm: 1030 },
    negStock: { ...baseEnriched, open: 99000, prev_range: 1200, current_price: 99400, price: 99400, volume_ratio: 2.2, rsi14: 64, hhmm: 1030 }, // 목표가(99600) 미달
    exitQuote: { ...baseEnriched, current_price: 101000, price: 101000, hhmm: 1520 }, // 15:15~15:30 시간청산
  },
  {
    botId: 'bot_02_inst_dual_momentum',
    posStock: { ...baseEnriched, current_price: 103000, price: 103000, ma20: 100000, ma60: 97000, ret20d: 4.5, inst_net_buy_streak: 4, rsi14: 62 },
    negStock: { ...baseEnriched, current_price: 103000, price: 103000, ma20: 100000, ma60: 97000, ret20d: 4.5, inst_net_buy_streak: 1, rsi14: 62 }, // 수급 일수 미달
    exitQuote: { ...baseEnriched, current_price: 101200, price: 101200, ma5: 102500 }, // 5일선 하향 이탈
  },
  {
    botId: 'bot_03_bb_rsi_reversion',
    posStock: { ...baseEnriched, ma20: 100000, std20: 1500, bbLower: 97000, low: 96800, open: 96900, current_price: 97200, price: 97200, rsi14: 27, prevRsi14: 26 },
    negStock: { ...baseEnriched, ma20: 100000, std20: 1500, bbLower: 97000, low: 96800, open: 97500, current_price: 97200, price: 97200, rsi14: 27, prevRsi14: 26 }, // 음봉(양봉 복귀 실패)
    exitQuote: { ...baseEnriched, current_price: 101200, price: 101200, ma20: 100800 }, // 20일 중심선 회복
  },
  {
    botId: 'bot_04_macd_volume_surge',
    posStock: { ...baseEnriched, current_price: 102000, price: 102000, ma20: 100000, macdLine: 220, signalLine: 140, macdHistogram: 80, prevMacdHistogram: -15, volume_ratio: 3.2, rsi14: 65 },
    negStock: { ...baseEnriched, current_price: 102000, price: 102000, ma20: 100000, macdLine: 220, signalLine: 140, macdHistogram: 80, prevMacdHistogram: -15, volume_ratio: 1.5, rsi14: 65 }, // 거래량 배수 미달
    exitQuote: { ...baseEnriched, current_price: 101100, price: 101100, macdHistogram: -10, prevMacdHistogram: 12 }, // MACD 데드크로스
  },
  {
    botId: 'bot_05_supertrend_atr',
    posStock: { ...baseEnriched, current_price: 103000, price: 103000, open: 101000, ma20: 99500, supertrendUpper: 102000, atr: 1200, adx: 31, volume_ratio: 1.8, rsi14: 66 },
    negStock: { ...baseEnriched, current_price: 103000, price: 103000, open: 101000, ma20: 99500, supertrendUpper: 102000, atr: 1200, adx: 18, volume_ratio: 1.8, rsi14: 66 }, // ADX < 25 미달
    exitQuote: { ...baseEnriched, current_price: 101200, price: 101200, supertrendUpper: 102500, ma20: 101800 }, // SuperTrend & MA20 하향 이탈
  },
  {
    botId: 'bot_06_envelope_sniper',
    posStock: { ...baseEnriched, ma20: 100000, low: 92200, open: 92500, current_price: 93000, price: 93000, rsi14: 29 },
    negStock: { ...baseEnriched, ma20: 100000, low: 92200, open: 92500, current_price: 93000, price: 93000, rsi14: 49 }, // RSI <= 38 미달
    exitQuote: { ...baseEnriched, current_price: 101200, price: 101200, ma20: 100900 }, // 20일 중심선 회복
  },
  {
    botId: 'bot_07_ichimoku_cloud',
    posStock: { ...baseEnriched, candles: flatBars, open: 100200, current_price: 102000, price: 102000, volume_ratio: 1.8, rsi14: 63 },
    negStock: { ...baseEnriched, candles: aboveCloudBars, open: 100200, current_price: 102000, price: 102000, volume_ratio: 1.8, rsi14: 63 }, // 직전 봉에서 이미 돌파
    exitQuote: { ...baseEnriched, current_price: 101000, price: 101000, tenkan: 100500, kijun: 101500 }, // 기준선 하향 이탈
  },
  {
    botId: 'bot_08_stoch_vwap_scalp',
    posStock: { ...baseEnriched, vwap: 100000, isVwapApproximate: false, current_price: 100500, price: 100500, stochK: 24, stochD: 19, prevStochK: 17, prevStochD: 18, volume_ratio: 1.6, rsi14: 54 },
    negStock: { ...baseEnriched, vwap: 100000, isVwapApproximate: false, current_price: 99800, price: 99800, stochK: 24, stochD: 19, prevStochK: 17, prevStochD: 18, volume_ratio: 1.6, rsi14: 54 }, // VWAP 하회
    exitQuote: { ...baseEnriched, current_price: 101000, price: 101000, stochK: 83, stochD: 87 }, // Stoch-RSI 과매수 데드크로스
  },
  {
    botId: 'bot_09_keltner_squeeze',
    posStock: { ...baseEnriched, candles: flatBars, ema20: 100000, atr: 1000, kcUpper: 101500, bbUpper: 101400, current_price: 102200, price: 102200, macdHistogram: 25, volume_ratio: 2.0, rsi14: 66 },
    negStock: { ...baseEnriched, candles: expandingBars, ema20: 100000, atr: 1000, kcUpper: 101500, bbUpper: 101400, current_price: 102200, price: 102200, macdHistogram: 25, volume_ratio: 2.0, rsi14: 66 }, // 직전 봉 Squeeze 미성립
    exitQuote: { ...baseEnriched, current_price: 101200, price: 101200, ema20: 101800, macdHistogram: -12 }, // EMA20 이탈 + MACD 음전환
  },
  {
    botId: 'bot_10_ma_pullback_swing',
    posStock: { ...baseEnriched, ma5: 100500, ma20: 100000, ma60: 96000, open: 99800, current_price: 100200, price: 100200, rsi14: 52 },
    negStock: { ...baseEnriched, ma5: 99500, ma20: 95000, ma60: 96000, open: 99800, current_price: 100200, price: 100200, rsi14: 52 }, // 역배열(MA20 < MA60)
    exitQuote: { ...baseEnriched, current_price: 101200, price: 101200, ma5: 101500, ma20: 102500 }, // 5·20일선 데드크로스 및 MA20 이탈
  },
  {
    botId: 'bot_11_jack_kellogg_vwap',
    posStock: { ...baseEnriched, vwap: 100000, isVwapApproximate: false, open: 99500, high: 102000, current_price: 101500, price: 101500, change_pct: 2.3, volume_ratio: 2.5, rsi14: 68 },
    negStock: { ...baseEnriched, vwap: 100000, isVwapApproximate: false, open: 99500, high: 108000, current_price: 101500, price: 101500, change_pct: 2.3, volume_ratio: 2.5, rsi14: 68 }, // 당일 고가 대비 이격(6.0% > 3.5%) 과다
    exitQuote: { ...baseEnriched, current_price: 98800, price: 98800, isVwapApproximate: false, vwap: 100000, open: 99500 }, // VWAP*0.995 & 시가 동시 이탈 칼손절
  },
];

for (const spec of botTestSpecs) {
  const bot = botMap.get(spec.botId);
  assert.ok(bot, `봇 ${spec.botId} 누락`);

  const posEval = evaluatePureQuantAlgorithm(bot, spec.posStock);
  assert.equal(posEval.shouldBuy, true, `[${spec.botId}] 양성 시나리오 진입 실패: ${posEval.reason}`);

  const negEval = evaluatePureQuantAlgorithm(bot, spec.negStock);
  assert.equal(negEval.shouldBuy, false, `[${spec.botId}] 음성 시나리오 차단 실패: ${negEval.reason}`);

  const techExit = evaluatePureQuantExit(bot, maturePos, spec.exitQuote, { fastCycleEnabled: false });
  assert.equal(techExit.shouldExit, true, `[${spec.botId}] 고유 기술적 청산 미발동: ${techExit.reason}`);

  // 트레일링 스탑 공통 발동 검증 (+8% 고점 달성 후 -3.5% 조정)
  const trailExit = evaluatePureQuantExit(
    bot,
    { ...maturePos, avg_buy_price: 100000, highest_price: 109000, trailing_active: 1 },
    { ...baseEnriched, current_price: 104500, price: 104500 },
    { fastCycleEnabled: false }
  );
  assert.equal(trailExit.shouldExit, true, `[${spec.botId}] 트레일링 스탑 미발동`);

  console.log(`  ✔ [${spec.botId}] Entry(O)=${posEval.score}점 | Entry(X)=차단 | TechExit(O)="${techExit.reason}"`);
}

// 티커 정규식 판별 검증 (KR 우선주 00088K vs 미국 하이픈/점 티커 BRK-B, BRK.B)
assert.equal(isUsSymbol('005930'), false);
assert.equal(isUsSymbol('00088K'), false, '국내 우선주/ETN(00088K)은 국내 종목으로 판별되어야 함');
assert.equal(isUsSymbol('AAPL'), true);
assert.equal(isUsSymbol('BRK.B'), true);
assert.equal(isUsSymbol('BRK-B'), true, '미국 하이픈 포함 티커(BRK-B)는 미국 종목으로 판별되어야 함');

const bot01 = botMap.get('bot_01_volatility_breakout');
const brkTimeExit = evaluatePureQuantExit(
  bot01,
  { ...maturePos, stock_code: 'BRK-B', symbol: 'BRK-B' },
  { ...baseEnriched, code: 'BRK-B', symbol: 'BRK-B', market: undefined, isDomestic: undefined, current_price: 100800, hhmm: 1520 },
  { fastCycleEnabled: false }
);
assert.equal(brkTimeExit.shouldExit, false, '미국 주식(BRK-B)은 한국 시간 15:20에 시간청산되면 안 됨');
console.log('  ✔ [티커/타임존 방어] KRX 우선주(00088K)=KR, 미국 하이픈 티커(BRK-B)=US 15:20 시간청산 격리 검증 완료\n');

// ============================================================================
// 3. 전략 동조화(Overlap) 5대 시장 국면 매트릭스 테스트
// ============================================================================
console.log('================================================================================');
console.log('[3/4] 5대 합성 시장 국면별 11대 봇 진입(O/X) 및 점수(Score) 동조화 매트릭스');
console.log('================================================================================');

const scenarios = [
  {
    key: 'S1_BREAKOUT',
    label: '시나리오1: 거래량폭발 강세돌파',
    quote: {
      ...baseEnriched,
      open: 99000,
      high: 103200,
      low: 98800,
      current_price: 103000,
      price: 103000,
      change_pct: 4.0,
      prev_range: 1500,
      volume_ratio: 3.4,
      ma5: 100500,
      ma20: 99000,
      ma60: 96000,
      ema20: 99200,
      std20: 1200,
      bbUpper: 101400,
      bbLower: 96600,
      kcUpper: 101000,
      kcLower: 97400,
      wasSqueezed: false,
      rsi14: 68,
      prevRsi14: 61,
      macdLine: 350,
      signalLine: 180,
      macdHistogram: 170,
      prevMacdHistogram: -20,
      atr: 1200,
      adx: 32,
      supertrendUpper: 101500,
      tenkan: 101000,
      kijun: 99500,
      cloudTop: 100200,
      stochK: 76,
      stochD: 68,
      prevStochK: 65,
      prevStochD: 64,
      vwap: 101200,
      isVwapApproximate: false,
      ret20d: 6.2,
      inst_net_buy_streak: 4,
      hhmm: 1030,
    },
  },
  {
    key: 'S2_PULLBACK',
    label: '시나리오2: 정배열 20일선 눌림목',
    quote: {
      ...baseEnriched,
      open: 99700,
      high: 100400,
      low: 99600,
      current_price: 100200,
      price: 100200,
      change_pct: 0.5,
      prev_range: 1800,
      volume_ratio: 1.05,
      ma5: 100400,
      ma20: 100000,
      ma60: 95500,
      ema20: 100000,
      std20: 1400,
      bbUpper: 102800,
      bbLower: 97200,
      kcUpper: 102100,
      kcLower: 97900,
      wasSqueezed: false,
      rsi14: 51,
      prevRsi14: 48,
      macdLine: 80,
      signalLine: 110,
      macdHistogram: -30,
      prevMacdHistogram: -35,
      atr: 1100,
      adx: 21,
      supertrendUpper: 101800,
      tenkan: 100300,
      kijun: 100500,
      cloudTop: 100800,
      stochK: 42,
      stochD: 45,
      prevStochK: 40,
      prevStochD: 46,
      vwap: 100000,
      isVwapApproximate: false,
      ret20d: 3.1,
      inst_net_buy_streak: 1,
      hhmm: 1100,
    },
  },
  {
    key: 'S3_REVERSION',
    label: '시나리오3: -7% 급락 과매도 반등',
    quote: {
      ...baseEnriched,
      open: 92200,
      high: 93200,
      low: 91800,
      current_price: 92800,
      price: 92800,
      change_pct: -3.5,
      prev_range: 2200,
      volume_ratio: 1.5,
      ma5: 95500,
      ma20: 100000,
      ma60: 101500,
      ema20: 99600,
      std20: 3600,
      bbUpper: 107200,
      bbLower: 92600,
      kcUpper: 102500,
      kcLower: 96700,
      wasSqueezed: false,
      rsi14: 26,
      prevRsi14: 24,
      macdLine: -620,
      signalLine: -480,
      macdHistogram: -140,
      prevMacdHistogram: -180,
      atr: 1800,
      adx: 29,
      supertrendUpper: 97000,
      tenkan: 94800,
      kijun: 97500,
      cloudTop: 99800,
      stochK: 22,
      stochD: 18,
      prevStochK: 15,
      prevStochD: 17,
      vwap: 92400,
      isVwapApproximate: false,
      ret20d: -8.5,
      inst_net_buy_streak: 0,
      hhmm: 1330,
    },
  },
  {
    key: 'S4_SQUEEZE',
    label: '시나리오4: 횡보 스퀴즈 상단돌파',
    quote: {
      ...baseEnriched,
      open: 100100,
      high: 102900,
      low: 100000,
      current_price: 101300,
      price: 101300,
      change_pct: 1.2,
      prev_range: 900,
      volume_ratio: 1.65,
      ma5: 100200,
      ma20: 100000,
      ma60: 99500,
      ema20: 100000,
      std20: 550,
      bbUpper: 101100,
      bbLower: 98900,
      kcUpper: 101150,
      kcLower: 98850,
      wasSqueezed: true,
      rsi14: 61,
      prevRsi14: 55,
      macdLine: 95,
      signalLine: 60,
      macdHistogram: 35,
      prevMacdHistogram: 10,
      atr: 750,
      adx: 22,
      supertrendUpper: 101800,
      tenkan: 100400,
      kijun: 100500,
      cloudTop: 101500,
      stochK: 58,
      stochD: 52,
      prevStochK: 50,
      prevStochD: 51,
      vwap: 100700,
      isVwapApproximate: false,
      ret20d: 1.5,
      inst_net_buy_streak: 1,
      hhmm: 1400,
    },
  },
  {
    key: 'S5_OVERHEATED',
    label: '시나리오5: 거래량없는 RSI85 과열꼭지',
    quote: {
      ...baseEnriched,
      open: 114000,
      high: 116500,
      low: 113800,
      current_price: 116000,
      price: 116000,
      change_pct: 5.5,
      prev_range: 2000,
      volume_ratio: 0.55,
      ma5: 111000,
      ma20: 103000,
      ma60: 97000,
      ema20: 104000,
      std20: 4200,
      bbUpper: 111400,
      bbLower: 94600,
      kcUpper: 108500,
      kcLower: 99500,
      wasSqueezed: true,
      rsi14: 85,
      prevRsi14: 83,
      macdLine: 850,
      signalLine: 600,
      macdHistogram: 250,
      prevMacdHistogram: 200,
      atr: 2500,
      adx: 42,
      supertrendUpper: 112000,
      tenkan: 112000,
      kijun: 106000,
      cloudTop: 109000,
      stochK: 95,
      stochD: 92,
      prevStochK: 91,
      prevStochD: 92,
      vwap: 114800,
      isVwapApproximate: false,
      ret20d: 18.0,
      inst_net_buy_streak: 5,
      hhmm: 1430,
    },
  },
];

const matrixHeader = ['Bot ID', 'Family', ...scenarios.map((s) => s.key)].join(' | ');
console.log(matrixHeader);
console.log('-'.repeat(matrixHeader.length));

const scenarioResults = {};
for (const s of scenarios) scenarioResults[s.key] = { BREAKOUT: 0, TREND: 0, REVERSION: 0, total: 0 };

for (const bot of bots) {
  const family = getBotStrategyFamily(bot);
  const cells = [];
  for (const s of scenarios) {
    const res = evaluatePureQuantAlgorithm(bot, s.quote);
    if (res.shouldBuy) {
      scenarioResults[s.key][family]++;
      scenarioResults[s.key].total++;
    }
    cells.push(`${res.shouldBuy ? 'O' : 'X'}(${res.score})`);
  }
  console.log(`${bot.bot_id.padEnd(28)} | ${family.padEnd(9)} | ${cells.join(' | ')}`);
}

// 전략군 차별화 및 과열장 전면 차단 검증
assert.ok(scenarioResults.S1_BREAKOUT.BREAKOUT >= 3, 'S1 강세돌파장에서 BREAKOUT 전략군이 진입해야 함');
assert.equal(scenarioResults.S1_BREAKOUT.REVERSION, 0, 'S1 강세돌파장에서 REVERSION(역추세) 전략군이 동조화 진입하면 안 됨');
assert.ok(scenarioResults.S2_PULLBACK.TREND >= 1, 'S2 눌림목장에서 TREND(bot_10)가 진입해야 함');
assert.equal(scenarioResults.S2_PULLBACK.BREAKOUT, 0, 'S2 저거래량 눌림목장에서 BREAKOUT이 진입하면 안 됨');
assert.ok(scenarioResults.S3_REVERSION.REVERSION >= 2, 'S3 급락 과매도 반등장에서 REVERSION이 진입해야 함');
assert.equal(scenarioResults.S3_REVERSION.BREAKOUT, 0, 'S3 급락장에서 BREAKOUT이 진입하면 안 됨');
assert.equal(scenarioResults.S3_REVERSION.TREND, 0, 'S3 역배열 급락장에서 TREND가 진입하면 안 됨');
assert.ok(scenarioResults.S4_SQUEEZE.BREAKOUT >= 1, 'S4 스퀴즈 돌파장에서 KELTNER_SQUEEZE가 진입해야 함');
assert.equal(scenarioResults.S5_OVERHEATED.total, 0, 'S5 거래량 없는 RSI 85 과열 꼭지장에서는 11대 봇 전원 진입이 차단되어야 함');
console.log('  ✔ [동조화 없음 확인] 강세돌파(BREAKOUT/TREND) vs 눌림목(TREND) vs 급락반등(REVERSION) 분리 및 S5 과열장 11대 봇 전원 차단(0/11) 검증 완료\n');

// ============================================================================
// 4. Dead Config 민감도 전수 테스트 (31개 config_json 키 + 공통 파라미터 전수 검사)
// ============================================================================
console.log('================================================================================');
console.log('[4/4] config_json 31개 키 & 공통 리스크 파라미터 Dead Config 민감도 전수 테스트');
console.log('================================================================================');

// 추세 전환·단기 급변 캔들 시계열 (파라미터 기간 변경 시 지표값이 민감하게 변하도록 구성)
const trendShiftCandles = buildCustomCandles(60, (i) => {
  // 초반 0..34봉: 112,000원 고원 -> 중반 35..52봉: 92,000원 조정 -> 후반 53..59봉: 100,000원 반등
  let c;
  if (i < 35) c = 112000 - (i % 3) * 300;
  else if (i < 53) c = 92000 + ((i - 35) % 4) * 250;
  else c = 95000 + (i - 52) * 850;
  const range = i >= 53 ? 2600 : 600;
  return { open: c - 200, high: c + range, low: c - range, close: c, volume: 300000 };
});
const shiftQuote = enrichStockWithIndicators(
  {
    code: '005930',
    symbol: '005930',
    name: '삼성전자',
    market: 'KR',
    isDomestic: true,
    isMock: false,
    current_price: 101000,
    price: 101000,
    open: 99800,
    high: 101800,
    low: 99500,
    change_pct: 1.8,
    volume: 600000,
    volumeKrw: 60600000000,
    volume_ratio: 2.5,
    rsi14: 60,
    hhmm: 1030,
  },
  trendShiftCandles
);

const paramSensitivityCases = [
  // bot_01
  { botId: 'bot_01_volatility_breakout', key: 'k_factor', loose: { k_factor: 0.2, vol_surge_ratio: 2.0 }, strict: { k_factor: 3.0, vol_surge_ratio: 2.0 }, quote: { ...shiftQuote, open: 100000, prev_range: 1000, current_price: 100800, price: 100800, volume_ratio: 2.2 } },
  { botId: 'bot_01_volatility_breakout', key: 'vol_surge_ratio', loose: { k_factor: 0.5, vol_surge_ratio: 1.5 }, strict: { k_factor: 0.5, vol_surge_ratio: 5.0 }, quote: { ...shiftQuote, open: 100000, prev_range: 1000, current_price: 100800, price: 100800, volume_ratio: 2.2 } },
  // bot_02
  { botId: 'bot_02_inst_dual_momentum', key: 'lookback_days', loose: { lookback_days: 10, min_inst_streak: 3 }, strict: { lookback_days: 45, min_inst_streak: 3 }, quote: { ...shiftQuote, current_price: 101000, price: 101000, ma20: 96000, ma60: 95000, ret20d: 5.0, inst_net_buy_streak: 4, change_pct: 1.8, volume_ratio: 2.0, rsi14: 60 } },
  { botId: 'bot_02_inst_dual_momentum', key: 'min_inst_streak', loose: { lookback_days: 20, min_inst_streak: 2 }, strict: { lookback_days: 20, min_inst_streak: 9 }, quote: { ...shiftQuote, current_price: 101000, price: 101000, ma20: 96000, ma60: 95000, ret20d: 5.0, inst_net_buy_streak: 4, change_pct: 1.8, volume_ratio: 2.0, rsi14: 60 } },
  // bot_03
  { botId: 'bot_03_bb_rsi_reversion', key: 'bb_period', loose: { bb_period: 50, bb_std: 1.0, rsi_low: 32 }, strict: { bb_period: 10, bb_std: 1.0, rsi_low: 32 }, quote: { ...shiftQuote, low: 94200, open: 94300, current_price: 94800, price: 94800, rsi14: 28, prevRsi14: 27 } },
  { botId: 'bot_03_bb_rsi_reversion', key: 'bb_std', loose: { bb_period: 20, bb_std: 0.5, rsi_low: 32 }, strict: { bb_period: 20, bb_std: 4.0, rsi_low: 32 }, quote: { ...shiftQuote, ma20: 100000, std20: 1000, low: 99300, open: 99400, current_price: 99700, price: 99700, rsi14: 28 } },
  { botId: 'bot_03_bb_rsi_reversion', key: 'rsi_low', loose: { bb_period: 20, bb_std: 2.0, rsi_low: 38 }, strict: { bb_period: 20, bb_std: 2.0, rsi_low: 20 }, quote: { ...shiftQuote, ma20: 100000, std20: 1500, bbLower: 97000, low: 96800, open: 96900, current_price: 97300, price: 97300, rsi14: 32, prevRsi14: 33 } },
  // bot_04
  { botId: 'bot_04_macd_volume_surge', key: 'fast', loose: { fast: 3, slow: 26, signal: 9, vol_mult: 2.0 }, strict: { fast: 20, slow: 26, signal: 9, vol_mult: 2.0 }, quote: (() => {
    const c = buildCustomCandles(60, (i) => {
      // 0..55: 100,000 횡보 -> 56..58: 96,000 단기 3봉 눌림 -> 59: 102,500 V자 반등 (fast=3은 즉시 양전환 돌파, fast=20은 음수 잔류)
      const p = i < 56 ? 100000 : (i < 59 ? 96000 : 102500);
      return { open: p - 200, high: p + 300, low: p - 300, close: p, volume: 300000 };
    });
    return { ...enrichStockWithIndicators({ code: '005930', current_price: 102500, volume_ratio: 2.5, rsi14: 60 }, c), current_price: 102500, price: 102500, ma20: 99000, volume_ratio: 2.5, rsi14: 60 };
  })() },
  { botId: 'bot_04_macd_volume_surge', key: 'slow', loose: { fast: 12, slow: 16, signal: 9, vol_mult: 2.0 }, strict: { fast: 12, slow: 55, signal: 9, vol_mult: 2.0 }, quote: (() => {
    const c = buildCustomCandles(60, (i) => {
      // 0..19: 118,000 고원 -> 20..58: 95,000 바닥 다지기 -> 59: 108,000 돌파
      // 단기 slow=16은 이미 95,000 부근으로 내려와 EMA(12)>EMA(16) macdLine>0 골든크로스(O), 장기 slow=55는 118,000 고원 영향으로 여전히 macdLine<0(X)
      const p = i < 20 ? 118000 : (i < 59 ? 95000 : 108000);
      return { open: p - 200, high: p + 300, low: p - 300, close: p, volume: 300000 };
    });
    return { ...enrichStockWithIndicators({ code: '005930', current_price: 108000, volume_ratio: 2.5, rsi14: 60 }, c), current_price: 108000, price: 108000, ma20: 96000, volume_ratio: 2.5, rsi14: 60 };
  })() },
  { botId: 'bot_04_macd_volume_surge', key: 'signal', loose: { fast: 12, slow: 26, signal: 2, vol_mult: 2.0 }, strict: { fast: 12, slow: 26, signal: 28, vol_mult: 2.0 }, quote: (() => {
    const c = buildCustomCandles(60, (i) => {
      // 0..25: 70,000 -> 26..53: 110,000 급등(매우 높은 장기 MACD 형성) -> 54..58: 109,000->105,000 연속 조정(prevHist<0) -> 59: 113,500 급반등
      // 단기 signal=2는 연속 조정 구간에서 빠르게 낮아져 59봉에 양전환 돌파(O), 장기 signal=28은 과거 급등기 평균이 높아 macdLine < signalLine(X)
      let p = 110000;
      if (i < 26) p = 70000;
      else if (i >= 54 && i <= 58) p = 110000 - (i - 53) * 1000;
      else if (i === 59) p = 113500;
      return { open: p - 200, high: p + 300, low: p - 300, close: p, volume: 300000 };
    });
    return { ...enrichStockWithIndicators({ code: '005930', current_price: 113500, volume_ratio: 2.5, rsi14: 60 }, c), current_price: 113500, price: 113500, ma20: 100000, volume_ratio: 2.5, rsi14: 60 };
  })() },
  { botId: 'bot_04_macd_volume_surge', key: 'vol_mult', loose: { fast: 12, slow: 26, signal: 9, vol_mult: 2.0 }, strict: { fast: 12, slow: 26, signal: 9, vol_mult: 5.0 }, quote: { ...shiftQuote, current_price: 101000, price: 101000, ma20: 96000, macdLine: 150, signalLine: 50, macdHistogram: 100, prevMacdHistogram: -10, volume_ratio: 2.5, rsi14: 60 } },
  // bot_05
  { botId: 'bot_05_supertrend_atr', key: 'atr_period', loose: { atr_period: 40, multiplier: 3.0, min_adx: 15 }, strict: { atr_period: 3, multiplier: 3.0, min_adx: 15 }, quote: { ...shiftQuote, current_price: 102000, price: 102000, open: 100000, ma20: 96000, volume_ratio: 1.5, rsi14: 60 } },
  { botId: 'bot_05_supertrend_atr', key: 'multiplier', loose: { atr_period: 10, multiplier: 1.5, min_adx: 20 }, strict: { atr_period: 10, multiplier: 6.0, min_adx: 20 }, quote: { ...shiftQuote, current_price: 102000, price: 102000, open: 100000, ma20: 96000, atr: 2000, adx: 28, volume_ratio: 1.5, rsi14: 60 } },
  { botId: 'bot_05_supertrend_atr', key: 'min_adx', loose: { atr_period: 10, multiplier: 2.0, min_adx: 20 }, strict: { atr_period: 10, multiplier: 2.0, min_adx: 38 }, quote: { ...shiftQuote, current_price: 103000, price: 103000, open: 100000, ma20: 96000, supertrendUpper: 101500, atr: 1500, adx: 28, volume_ratio: 1.5, rsi14: 60 } },
  // bot_06
  { botId: 'bot_06_envelope_sniper', key: 'ma_period', loose: { ma_period: 50, envelope_pct: -7.0 }, strict: { ma_period: 8, envelope_pct: -7.0 }, quote: { ...shiftQuote, low: 93000, open: 93200, current_price: 94000, price: 94000, rsi14: 30 } },
  { botId: 'bot_06_envelope_sniper', key: 'envelope_pct', loose: { ma_period: 20, envelope_pct: -4.0 }, strict: { ma_period: 20, envelope_pct: -15.0 }, quote: { ...shiftQuote, ma20: 100000, low: 94000, open: 94200, current_price: 95000, price: 95000, rsi14: 30 } },
  // rsi_max는 이번 수정에서 프리셋·시드에 명시한 키다. 기본값 40에 숨지 않게 민감도를 검사한다.
  { botId: 'bot_06_envelope_sniper', key: 'rsi_max', loose: { ma_period: 20, envelope_pct: -7.0, rsi_max: 50 }, strict: { ma_period: 20, envelope_pct: -7.0, rsi_max: 20 }, quote: { ...shiftQuote, ma20: 100000, low: 93000, open: 94200, current_price: 95000, price: 95000, rsi14: 30 } },
  // bot_07
  { botId: 'bot_07_ichimoku_cloud', key: 'tenkan', loose: { tenkan: 7, kijun: 20, senkou: 20 }, strict: { tenkan: 45, kijun: 20, senkou: 20 }, quote: { ...shiftQuote, candles: flatBars.map((bar, i) => i === 30 ? { ...bar, low: 90000 } : bar), open: 100000, current_price: 101000, price: 101000, volume_ratio: 1.8, rsi14: 62 } },
  { botId: 'bot_07_ichimoku_cloud', key: 'kijun', loose: { tenkan: 9, kijun: 20, senkou: 20 }, strict: { tenkan: 9, kijun: 50, senkou: 20 }, quote: { ...shiftQuote, candles: flatBars.map((bar, i) => i === 30 ? { ...bar, high: 110000 } : bar), open: 100000, current_price: 101000, price: 101000, volume_ratio: 1.8, rsi14: 62 } },
  { botId: 'bot_07_ichimoku_cloud', key: 'senkou', loose: { tenkan: 9, kijun: 20, senkou: 20 }, strict: { tenkan: 9, kijun: 20, senkou: 55 }, quote: { ...shiftQuote, candles: flatBars.map((bar, i) => i === 30 ? { ...bar, high: 110000 } : bar), open: 100000, current_price: 101000, price: 101000, volume_ratio: 1.8, rsi14: 62 } },
  // bot_08
  { botId: 'bot_08_stoch_vwap_scalp', key: 'stoch_k', loose: { stoch_k: 5, stoch_d: 3, vwap_margin: 0.002 }, strict: { stoch_k: 30, stoch_d: 3, vwap_margin: 0.002 }, quote: (() => {
    const c = buildCustomCandles(60, (i) => {
      // 0..25: 105,000 -> 26..40: 75,000 급락(장기 RSI 극저점 형성) -> 41..53: 98,000 회복 -> 54..58: 94,000 소폭 조정 -> 59: 94,800 소폭 반등
      // 단기 stoch_k=5에서는 최근 5봉 내 저점 대비 반등으로 %K<=30 골든크로스 성립, 장기 stoch_k=30에서는 과거 75,000 극저점 대비 높은 RSI여서 %K > 30
      let p = 105000;
      if (i >= 26 && i <= 40) p = 105000 - (i - 25) * 2000;
      else if (i >= 41 && i <= 53) p = 75000 + (i - 40) * 1800;
      else if (i >= 54 && i <= 58) p = 98400 - (i - 53) * 900;
      else if (i === 59) p = 94300;
      return { open: p - 100, high: p + 200, low: p - 200, close: p, volume: 300000 };
    });
    return { ...enrichStockWithIndicators({ code: '005930', current_price: 94300, vwap: 93800, volume_ratio: 1.6, rsi14: 48 }, c), current_price: 94300, price: 94300, vwap: 93800, volume_ratio: 1.6, rsi14: 48 };
  })() },
  { botId: 'bot_08_stoch_vwap_scalp', key: 'stoch_d', loose: { stoch_k: 5, stoch_d: 2, vwap_margin: 0.002 }, strict: { stoch_k: 5, stoch_d: 10, vwap_margin: 0.002 }, quote: (() => {
    const c = buildCustomCandles(60, (i) => {
      // 최근 %K가 낮은 구간에서 진동하며 상승: 단기 D(2)는 직전 낮아 이번 봉에 골든크로스(prevK<=prevD && K>D), 장기 D(10)는 이전 고점 평균이 높아 K < D 유지
      let p = 100000 + (i % 4) * 500;
      if (i >= 48 && i <= 54) p = 104000 + (i - 48) * 600;
      if (i === 55) p = 103000;
      if (i === 56) p = 100000;
      if (i === 57) p = 98000;
      if (i === 58) p = 97500;
      if (i === 59) p = 98400;
      return { open: p - 100, high: p + 200, low: p - 200, close: p, volume: 300000 };
    });
    return { ...enrichStockWithIndicators({ code: '005930', current_price: 98400, vwap: 97800, volume_ratio: 1.6, rsi14: 46 }, c), current_price: 98400, price: 98400, vwap: 97800, volume_ratio: 1.6, rsi14: 46 };
  })() },
  { botId: 'bot_08_stoch_vwap_scalp', key: 'vwap_margin', loose: { stoch_k: 14, stoch_d: 3, vwap_margin: 0.002 }, strict: { stoch_k: 14, stoch_d: 3, vwap_margin: 0.03 }, quote: { ...shiftQuote, vwap: 100000, isVwapApproximate: false, current_price: 100500, price: 100500, stochK: 22, stochD: 18, prevStochK: 16, prevStochD: 17, volume_ratio: 1.5, rsi14: 50 } },
  // bot_09
  { botId: 'bot_09_keltner_squeeze', key: 'ema_period', loose: { ema_period: 12, atr_mult: 1.2 }, strict: { ema_period: 45, atr_mult: 1.2 }, quote: { ...shiftQuote, candles: emaBars, atr: 1000, bbUpper: 99000, macdHistogram: 20, volume_ratio: 1.8, current_price: 101800, price: 101800, rsi14: 60 } },
  { botId: 'bot_09_keltner_squeeze', key: 'atr_mult', loose: { ema_period: 20, atr_mult: 1.0 }, strict: { ema_period: 20, atr_mult: 3.5 }, quote: { ...shiftQuote, candles: flatBars, ema20: 100000, atr: 1000, bbUpper: 101200, macdHistogram: 20, volume_ratio: 1.8, current_price: 101800, price: 101800, rsi14: 60 } },
  // min_vol_ratio는 이번 수정에서 프리셋·시드에 명시한 키다. 기본값 1.15에 숨지 않게 민감도를 검사한다.
  { botId: 'bot_09_keltner_squeeze', key: 'min_vol_ratio', loose: { ema_period: 20, atr_mult: 1.5, min_vol_ratio: 1.0 }, strict: { ema_period: 20, atr_mult: 1.5, min_vol_ratio: 3.0 }, quote: { ...shiftQuote, candles: flatBars, ema20: 100000, atr: 1000, kcUpper: 101500, bbUpper: 101200, macdHistogram: 20, volume_ratio: 1.8, current_price: 101800, price: 101800, rsi14: 60 } },
  // bot_10
  { botId: 'bot_10_ma_pullback_swing', key: 'fast_ma', loose: { fast_ma: 10, slow_ma: 25, pullback_tolerance: 1.0 }, strict: { fast_ma: 45, slow_ma: 25, pullback_tolerance: 1.0 }, quote: { ...shiftQuote, ma5: 99000, open: 97000, current_price: 97500, price: 97500, rsi14: 52 } },
  { botId: 'bot_10_ma_pullback_swing', key: 'slow_ma', loose: { fast_ma: 10, slow_ma: 22, pullback_tolerance: 1.0 }, strict: { fast_ma: 10, slow_ma: 55, pullback_tolerance: 1.0 }, quote: { ...shiftQuote, ma5: 99000, open: 97000, current_price: 97500, price: 97500, rsi14: 52 } },
  { botId: 'bot_10_ma_pullback_swing', key: 'pullback_tolerance', loose: { fast_ma: 20, slow_ma: 60, pullback_tolerance: 1.5 }, strict: { fast_ma: 20, slow_ma: 60, pullback_tolerance: 0.2 }, quote: { ...shiftQuote, ma5: 101000, ma20: 100000, ma60: 95000, open: 100500, current_price: 100900, price: 100900, rsi14: 52 } },
  // bot_11
  { botId: 'bot_11_jack_kellogg_vwap', key: 'min_vol_ratio', loose: { min_vol_ratio: 1.8, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 0.995, max_rsi: 78 }, strict: { min_vol_ratio: 4.0, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 0.995, max_rsi: 78 }, quote: { ...shiftQuote, vwap: 100000, isVwapApproximate: false, open: 99500, high: 101500, current_price: 101000, price: 101000, change_pct: 2.0, volume_ratio: 2.4, rsi14: 65 } },
  { botId: 'bot_11_jack_kellogg_vwap', key: 'max_dist_from_high_pct', loose: { min_vol_ratio: 2.0, max_dist_from_high_pct: 4.0, vwap_stop_buffer: 0.995, max_rsi: 78 }, strict: { min_vol_ratio: 2.0, max_dist_from_high_pct: 0.5, vwap_stop_buffer: 0.995, max_rsi: 78 }, quote: { ...shiftQuote, vwap: 100000, isVwapApproximate: false, open: 99500, high: 103000, current_price: 101000, price: 101000, change_pct: 2.0, volume_ratio: 2.4, rsi14: 65 } },
  { botId: 'bot_11_jack_kellogg_vwap', key: 'vwap_stop_buffer', loose: { min_vol_ratio: 2.0, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 0.995, max_rsi: 78 }, strict: { min_vol_ratio: 2.0, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 1.02, max_rsi: 78 }, quote: { ...shiftQuote, vwap: 100000, isVwapApproximate: false, open: 99500, high: 101500, current_price: 101000, price: 101000, change_pct: 2.0, volume_ratio: 2.4, rsi14: 65 } },
  { botId: 'bot_11_jack_kellogg_vwap', key: 'max_rsi', loose: { min_vol_ratio: 2.0, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 0.995, max_rsi: 78 }, strict: { min_vol_ratio: 2.0, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 0.995, max_rsi: 60 }, quote: { ...shiftQuote, vwap: 100000, isVwapApproximate: false, open: 99500, high: 101500, current_price: 101000, price: 101000, change_pct: 2.0, volume_ratio: 2.4, rsi14: 68 } },
];

// DEFAULT_BOT_PRESETS의 모든 config_json 키가 테스트 목록에 100% 포함되어 있는지 확인
const allPresetKeys = [];
for (const [botId, preset] of Object.entries(DEFAULT_BOT_PRESETS)) {
  for (const k of Object.keys(preset.config_json)) {
    allPresetKeys.push(`${botId}.${k}`);
  }
}
assert.equal(paramSensitivityCases.length, allPresetKeys.length, `DEFAULT_BOT_PRESETS의 ${allPresetKeys.length}개 모든 config_json 키가 누락 없이 검사되어야 함`);

const deadConfigs = [];
for (const tc of paramSensitivityCases) {
  const bot = botMap.get(tc.botId);
  const resLoose = evaluatePureQuantAlgorithm({ ...bot, config_json: JSON.stringify(tc.loose) }, tc.quote);
  const resStrict = evaluatePureQuantAlgorithm({ ...bot, config_json: JSON.stringify(tc.strict) }, tc.quote);
  if (resLoose.shouldBuy !== true || resStrict.shouldBuy !== false) {
    deadConfigs.push(`${tc.botId}.${tc.key} (loose=${resLoose.shouldBuy}, strict=${resStrict.shouldBuy})`);
  } else {
    console.log(`  ✔ [Active Config] ${tc.botId}.${tc.key.padEnd(22)}: Loose -> BUY(O, ${resLoose.score}점) / Strict -> BLOCK(X)`);
  }
}

// 공통 min_volume_krw (국내 KRW & 미국 USD 환산) 민감도 검증
const lowVolKr = evaluatePureQuantAlgorithm(
  { ...bot01, min_volume_krw: 5000000000 },
  { ...botTestSpecs[0].posStock, volume: 10000, volumeKrw: 1000000000 } // 10억 < 50억
);
assert.equal(lowVolKr.shouldBuy, false, '국내 종목 거래대금 10억 원 < min_volume_krw 50억 원 차단 실패');
const lowVolUs = evaluatePureQuantAlgorithm(
  { ...bot01, min_volume_krw: 5000000000 },
  { ...botTestSpecs[0].posStock, code: 'AAPL', market: 'US', isDomestic: false, currency: 'USD', current_price: 200, price: 200, currentPriceUsd: 200, exchangeRate: 1350, volume: 5000, volumeKrw: undefined } // $200 * 1350 * 5000 = 13.5억 < 50억
);
assert.equal(lowVolUs.shouldBuy, false, '미국 종목 달러 환산 거래대금 13.5억 원 < min_volume_krw 50억 원 차단 실패');
console.log('  ✔ [Active Config] common.min_volume_krw          : KR(10억 < 50억) & US($1M=13.5억 < 50억) 진입 차단 정상 작동');

assert.deepEqual(deadConfigs, [], `Dead Config 발견: ${deadConfigs.join(', ')}`);

// ============================================================================
// 5. 알고리즘 고도화 4대 항목 (Intraday VWAP · Net EV Gate · ATR 변동성 타겟팅 · Walk-Forward 과최적화 진단) 검증
// ============================================================================
console.log('\n================================================================================');
console.log('[5/5] 알고리즘 고도화 4대 항목 (Intraday VWAP · Net EV Gate · ATR 사이징 · WFE 과최적화) 검증');
console.log('================================================================================');

// 5-1) 장중 틱 누적 Intraday VWAP 트래커 검증
MarketService.clearIntradayVwapForTest();
const vwapTick1 = await MarketService.buildEnrichedQuote(
  { code: '005930', name: '삼성전자', market: 'KR' },
  { stockCode: '005930', currentPrice: 70000, openPrice: 69000, highPrice: 72000, lowPrice: 69000, volume: 100000, isMock: false, candles: base60 }
);
// 1회차 샘플에서는 미누적이므로 당일 Typical Price (72000+69000+70000)/3 = 70,333.33 폴백
assert.equal(Math.round(vwapTick1.vwap), 70333, '1회차 틱에서는 Typical Price (H+L+C)/3 폴백이 적용되어야 함');

const vwapTick2 = await MarketService.buildEnrichedQuote(
  { code: '005930', name: '삼성전자', market: 'KR' },
  { stockCode: '005930', currentPrice: 73000, openPrice: 69000, highPrice: 73500, lowPrice: 69000, volume: 200000, isMock: false, candles: base60 }
);
// 2회차 샘플(Δvol = +100,000 @ 73,000원): (70000*100000 + 73000*100000) / 200000 = 71,500원
assert.equal(vwapTick2.vwap, 71500, '2회차 이상 누적 틱에서는 거래량 가중 Intraday VWAP(71,500원)이 우선 주입되어야 함');
console.log(`  ✔ [Intraday VWAP] 1회차 Typical(${Math.round(vwapTick1.vwap).toLocaleString()}원) -> 2회차 증분 체결 가중 VWAP(${vwapTick2.vwap.toLocaleString()}원) 주입 검증 완료`);

// 5-2) 호가 스프레드 + 왕복 거래비용 기반 Net EV 진입 게이트 검증
const wideSpreadRes = evaluatePureQuantAlgorithm(bot01, {
  ...botTestSpecs[0].posStock,
  bidPrice1: 100000,
  askPrice1: 101800, // 1.80% 스프레드 (> 1.5% 한도 초과)
});
assert.equal(wideSpreadRes.shouldBuy, false, '호가 스프레드 1.8% 종목은 Net EV 게이트에 의해 진입 차단되어야 함');
assert.ok(wideSpreadRes.reason.includes('슬리피지/비용초과'));

const lowEvRes = evaluatePureQuantAlgorithm(
  { ...bot01, take_profit_pct: 1.5 }, // 목표익절 1.5% * 0.55 = 0.825% 한도
  {
    ...botTestSpecs[0].posStock,
    bidPrice1: 100000,
    askPrice1: 100700, // 스프레드 0.70% + KR 왕복비용 0.21% = 0.91% >= 0.825%
  }
);
assert.equal(lowEvRes.shouldBuy, false, '스프레드+왕복비용이 목표익절의 55% 이상이면 Net EV 게이트가 차단해야 함');
console.log(`  ✔ [Net EV 진입 게이트] 호가 스프레드 과다(1.80%) 및 기대수익 대비 마찰비용 과다(0.91% >= 0.83%) 차단 검증 완료`);

// 5-3) 연속형 ATR 변동성 타겟팅 포지션 사이징 검증 (atrPct=1.5% vs 2.0% vs 5.0%)
const sizeLowAtr = calculateDynamicPositionSize(bot01, 90, { atr_pct: 1.5 }, 10000000, 1.0);
const sizeBaseAtr = calculateDynamicPositionSize(bot01, 90, { atr_pct: 2.0 }, 10000000, 1.0);
const sizeHighAtr = calculateDynamicPositionSize(bot01, 90, { atr_pct: 5.0 }, 10000000, 1.0);
assert.ok(sizeLowAtr > sizeBaseAtr && sizeBaseAtr > sizeHighAtr, `연속형 ATR 변동성 타겟팅 역비례 사이징 실패: ${sizeLowAtr} / ${sizeBaseAtr} / ${sizeHighAtr}`);
console.log(`  ✔ [연속형 ATR 변동성 타겟팅] 저변동(ATR 1.5%)=${sizeLowAtr.toLocaleString()}원 > 기준(ATR 2.0%)=${sizeBaseAtr.toLocaleString()}원 > 고변동(ATR 5.0%)=${sizeHighAtr.toLocaleString()}원`);

// 5-4) Walk-Forward 과최적화(Overfitting) 진단 지표 검증
// 테스트 전용 DB에 일봉을 명시적으로 준비한다. 엔진에서는 임의 캔들을 만들지 않는다.
const insertBar = db.prepare(`INSERT INTO ohlcv_candles
  (symbol,timeframe,candle_date,open,high,low,close,volume,updated_at)
  VALUES ('009999','1d',?,50000,51000,49000,50000,1000000,?)`);
for (let i = 0; i < 65; i++) {
  const date = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
  insertBar.run(date.slice(0, 10), date);
}
const wfRes = await virtualEngine.runWalkForwardBacktest({
  botId: 'bot_01_volatility_breakout',
  trainDays: 30,
  testDays: 15,
  seedCapital: 1000000,
});
assert.equal(typeof wfRes.wfePct, 'number');
assert.equal(typeof wfRes.stabilityScore, 'number');
assert.equal(typeof wfRes.overfitWarning, 'boolean');
assert.equal(typeof wfRes.overfitReason, 'string');
assert.ok(wfRes.stabilityScore >= 0 && wfRes.stabilityScore <= 100);
console.log(`  ✔ [Walk-Forward 과최적화 진단] stabilityScore=${wfRes.stabilityScore}점, wfePct=${wfRes.wfePct}%, overfitWarning=${wfRes.overfitWarning}`);

console.log('\n================================================================================');
console.log('🎉 11대 퀀트 봇 알고리즘 QA 및 고도화 5대 자동 검증 스위트 100% PASS (Dead Config 0건)');
console.log('================================================================================');
