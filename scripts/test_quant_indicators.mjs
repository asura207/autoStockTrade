import assert from 'node:assert/strict';
import { enrichStockWithIndicators, generateSyntheticCandles } from '../backend/common/indicator_calculator.mjs';
import { evaluatePureQuantAlgorithm, evaluatePureQuantExit, calculateDynamicPositionSize, parseBotConfig } from '../backend/common/quant_algorithms.mjs';
import { getDb } from '../backend/db/index.mjs';

console.log('=== 1. 시계열 지표 및 11대 봇 알고리즘 검증 테스트 시작 ===');

// DB 초기화 및 봇 로드
const db = getDb();
const bots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
assert.equal(bots.length, 11, '11대 봇이 모두 시드되어야 합니다.');
console.log(`등록된 총 봇 수: ${bots.length}개`);

// 샘플 주식 데이터 및 60개 캔들 배열 생성
const sampleStock = {
  code: '005930',
  name: '삼성전자',
  market: 'KR',
  current_price: 75000,
  price: 75000,
  open: 74200,
  high: 75500,
  low: 73900,
  change_pct: 1.08,
  volume: 12500000,
  currentPriceUsd: 55.5,
  exchangeRate: 1350,
};
const candles60 = generateSyntheticCandles(75000, 1.08, 60);
assert.equal(candles60.length, 60, '60개 캔들 시계열이 생성되어야 합니다.');

// 1. 지표 주입 및 NaN 무결성 검증
const enrichedStock = enrichStockWithIndicators(sampleStock, candles60);
const requiredNumericFields = [
  'ma5', 'ma20', 'ma60', 'ema20', 'std20', 'bbUpper', 'bbLower',
  'kcUpper', 'kcLower', 'rsi14', 'prevRsi14', 'macdLine', 'signalLine',
  'macdHistogram', 'prevMacdHistogram', 'atr', 'atr_pct', 'adx',
  'plusDI', 'minusDI', 'tenkan', 'kijun', 'cloudTop', 'cloudBottom',
  'stochK', 'stochD', 'prevStochK', 'prevStochD', 'volume_ratio', 'vwap',
  'prev_range', 'ret20d'
];
for (const key of requiredNumericFields) {
  assert.equal(Number.isFinite(Number(enrichedStock[key])), true, `필드 ${key}가 유한한 숫자가 아닙니다: ${enrichedStock[key]}`);
}
assert.equal(typeof enrichedStock.wasSqueezed, 'boolean', 'wasSqueezed는 boolean이어야 합니다.');

console.log('✅ 60봉 캔들 지표 주입 및 NaN 0건 검증 완료:');
console.log(`- MA5: ${enrichedStock.ma5.toFixed(1)}, MA20: ${enrichedStock.ma20.toFixed(1)}, MA60: ${enrichedStock.ma60.toFixed(1)}`);
console.log(`- RSI14: ${enrichedStock.rsi14.toFixed(2)}`);
console.log(`- 볼린저 밴드: 상단 ${enrichedStock.bbUpper.toFixed(0)}, 하단 ${enrichedStock.bbLower.toFixed(0)}`);
console.log(`- MACD: ${enrichedStock.macdLine.toFixed(1)}, Signal: ${enrichedStock.signalLine.toFixed(1)}, Hist: ${enrichedStock.macdHistogram.toFixed(1)}`);
console.log(`- ATR: ${enrichedStock.atr.toFixed(0)} (${enrichedStock.atr_pct.toFixed(2)}%), ADX: ${enrichedStock.adx.toFixed(1)}`);
console.log(`- 일목균형표: 전환선 ${enrichedStock.tenkan.toFixed(0)}, 기준선 ${enrichedStock.kijun.toFixed(0)}, 구름상단 ${enrichedStock.cloudTop.toFixed(0)}`);
console.log(`- Stoch-RSI K: ${enrichedStock.stochK.toFixed(1)}, D: ${enrichedStock.stochD.toFixed(1)}, Squeeze: ${enrichedStock.wasSqueezed}`);

// 2. 11대 봇 진입 평가 및 config_json 동적 바인딩 검증
console.log('\n=== 2. 11대 봇 진입 평가 & config_json 동적 바인딩 테스트 ===');
for (const bot of bots) {
  const parsedCfg = parseBotConfig(bot);
  assert.equal(typeof parsedCfg, 'object');
  const entryResult = evaluatePureQuantAlgorithm(bot, enrichedStock);
  const posSize = calculateDynamicPositionSize(bot, entryResult.score, enrichedStock, 10000000);
  console.log(`[${bot.bot_id}] ${bot.name}: shouldBuy=${entryResult.shouldBuy}, score=${entryResult.score}, size=${posSize.toLocaleString()}원, reason=${entryResult.reason}`);
}

// config_json 변경 시 진입 판정이 동적으로 달라지는지 검증 (VOL-BREAK k_factor 0.2 vs 5.0)
const bot01 = bots.find((b) => b.bot_id === 'bot_01_volatility_breakout');
const sigLoose = evaluatePureQuantAlgorithm(
  { ...bot01, config_json: JSON.stringify({ k_factor: 0.1, vol_surge_ratio: 0.5 }) },
  { ...enrichedStock, hhmm: 1030, current_price: 75500, open: 74000, prev_range: 1000, volume_ratio: 2.5, rsi14: 60 }
);
const sigStrict = evaluatePureQuantAlgorithm(
  { ...bot01, config_json: JSON.stringify({ k_factor: 5.0, vol_surge_ratio: 10.0 }) },
  { ...enrichedStock, hhmm: 1030, current_price: 75500, open: 74000, prev_range: 1000, volume_ratio: 2.5, rsi14: 60 }
);
assert.equal(sigLoose.shouldBuy, true, '완화된 config_json에서는 진입 시그널이 발생해야 합니다.');
assert.equal(sigStrict.shouldBuy, false, '강화된 config_json에서는 진입 시그널이 차단되어야 합니다.');
console.log('✅ config_json 동적 파라미터 바인딩 변별력 검증 통과');

// 3. 청산 로직 및 트레일링 스탑 + 전략별 고유 기술적 청산 검증
console.log('\n=== 3. 트레일링 스탑 및 7대 전략별 고유 기술적 청산(Technical Exit) 검증 ===');
const samplePos = {
  id: 1,
  bot_id: 'bot_01_volatility_breakout',
  stock_code: '005930',
  stock_name: '삼성전자',
  qty: 10,
  avg_buy_price: 70000,
  highest_price: 74000,
  trailing_active: 1,
  buy_amount: 700000,
  created_at: new Date(Date.now() - 3600000).toISOString(),
};

// 3-1) 트레일링 스탑 테스트 (고점 74,000원 -> 현재가 72,000원)
const quoteForTrailing = { ...enrichedStock, current_price: 72000, price: 72000 };
const trailingEval = evaluatePureQuantExit(bot01, samplePos, quoteForTrailing, { fastCycleEnabled: false });
assert.equal(trailingEval.shouldExit, true);
console.log(`- [트레일링 스탑] shouldExit=${trailingEval.shouldExit}, reason=${trailingEval.reason}`);

// 3-2) 변동성 돌파 15:15 장마감 시간청산
const vbExit = evaluatePureQuantExit(
  bot01,
  { ...samplePos, highest_price: 70500 },
  { ...enrichedStock, current_price: 70500, hhmm: 1520 },
  { fastCycleEnabled: false }
);
assert.equal(vbExit.shouldExit, true);
console.log(`- [VOLATILITY_BREAKOUT] ${vbExit.reason}`);

// 3-3) 듀얼 모멘텀 5일선 하향 이탈 청산
const bot02 = bots.find((b) => b.bot_id === 'bot_02_inst_dual_momentum');
const dmExit = evaluatePureQuantExit(
  bot02,
  { ...samplePos, avg_buy_price: 70000, highest_price: 71000 },
  { ...enrichedStock, current_price: 71000, ma5: 72000 },
  { fastCycleEnabled: false }
);
assert.equal(dmExit.shouldExit, true);
console.log(`- [DUAL_MOMENTUM] ${dmExit.reason}`);

// 3-4) 평균회귀 20일 중심선 회복 청산
const bot03 = bots.find((b) => b.bot_id === 'bot_03_bb_rsi_reversion');
const mrExit = evaluatePureQuantExit(
  bot03,
  { ...samplePos, avg_buy_price: 70000, highest_price: 71000 },
  { ...enrichedStock, current_price: 71000, ma20: 70800 },
  { fastCycleEnabled: false }
);
assert.equal(mrExit.shouldExit, true);
console.log(`- [MEAN_REVERSION] ${mrExit.reason}`);

// 3-5) MACD 데드크로스 청산
const bot04 = bots.find((b) => b.bot_id === 'bot_04_macd_volume_surge');
const macdExit = evaluatePureQuantExit(
  bot04,
  { ...samplePos, avg_buy_price: 70000, highest_price: 71000 },
  { ...enrichedStock, current_price: 71000, macdHistogram: -5, prevMacdHistogram: 3 },
  { fastCycleEnabled: false }
);
assert.equal(macdExit.shouldExit, true);
console.log(`- [MACD_VOLUME] ${macdExit.reason}`);

// 3-6) 일목균형표 기준선 하향 이탈 청산
const bot07 = bots.find((b) => b.bot_id === 'bot_07_ichimoku_cloud');
const ichiExit = evaluatePureQuantExit(
  bot07,
  { ...samplePos, avg_buy_price: 70000, highest_price: 71000 },
  { ...enrichedStock, current_price: 71000, tenkan: 70800, kijun: 71500 },
  { fastCycleEnabled: false }
);
assert.equal(ichiExit.shouldExit, true);
console.log(`- [ICHIMOKU_BREAKOUT] ${ichiExit.reason}`);

// 3-7) VWAP-Stoch 스캘핑 과매수 데드크로스 청산
const bot08 = bots.find((b) => b.bot_id === 'bot_08_stoch_vwap_scalp');
const scalpExit = evaluatePureQuantExit(
  bot08,
  { ...samplePos, avg_buy_price: 70000, highest_price: 70800 },
  { ...enrichedStock, current_price: 70800, stochK: 82, stochD: 86 },
  { fastCycleEnabled: false }
);
assert.equal(scalpExit.shouldExit, true);
console.log(`- [VWAP_STOCH_SCALP] ${scalpExit.reason}`);

// 3-8) 잭 켈로그 VWAP + 시가 동시 이탈 칼손절
const bot11 = bots.find((b) => b.bot_id === 'bot_11_jack_kellogg_vwap');
const jkExit = evaluatePureQuantExit(
  bot11,
  { ...samplePos, avg_buy_price: 70000, highest_price: 70200 },
  { ...enrichedStock, current_price: 69300, isVwapApproximate: false, vwap: 70000, open: 69800 },
  { fastCycleEnabled: false }
);
assert.equal(jkExit.shouldExit, true);
console.log(`- [JACK_KELLOGG_VWAP] ${jkExit.reason}`);

console.log('\n=== 모든 단위 검증 테스트 통과 ===');
process.exit(0);
