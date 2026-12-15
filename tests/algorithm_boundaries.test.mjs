import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketBreadthLookup, evaluatePureQuantAlgorithm as entry, evaluatePureQuantExit as exit } from '../backend/common/quant_algorithms.mjs';
import { enrichStockWithIndicators as enrich } from '../backend/common/indicator_calculator.mjs';

const base = { price: 102, open: 100, low: 99, high: 103, volume_ratio: 2, prev_range: 2,
  rsi14: 50, ma5: 101, ma20: 100, ma60: 90, hhmm: 1000, macdHistogram: 1,
  prevMacdHistogram: -1, macdLine: 2, signalLine: 1 };
function signal(strategy_type, data = {}, config = {}) {
  return entry({ strategy_type, config_json: JSON.stringify(config) }, { ...base, ...data });
}
const bars = n => Array.from({ length: n }, () => ({ open: 100, high: 101, low: 99, close: 100, volume: 500 }));
for (const type of ['VOLATILITY_BREAKOUT', 'MACD_VOLUME']) {
  test(type + ' 거래량 기준 경계', () => {
    const cfg = { vol_mult: 2, vol_surge_ratio: 2 };
    assert.equal(signal(type, {}, cfg).shouldBuy, true);
    assert.equal(signal(type, { volume_ratio: 1.99 }, cfg).shouldBuy, false);
  });
}
test('엔벨로프 저가 터치와 반등', () => {
  const check = low => signal('ENVELOPE_REVERSAL', { low, price: 95, rsi14: 35 });
  assert.equal(check(94).shouldBuy, false);
  assert.equal(check(93).shouldBuy, true);
  assert.match(check(93).reason, /저가.*-7/);
});
test('일목균형표 52봉 미만의 불완전 구름대 제외', () => {
  assert.equal(enrich(base, bars(51)).cloudTop, null);
  assert.equal(enrich(base, bars(52)).cloudTop, 100);
});
test('직전 구름대 이하에서 신규 돌파한 경우만 인정', () => {
  const check = (candles, senkou = 52) => signal('ICHIMOKU_BREAKOUT',
    { candles, tenkan: 100, kijun: 100, cloudTop: 100 }, { senkou }).shouldBuy;
  const candles = bars(53);
  assert.equal(check(candles), true);
  assert.equal(check(candles, 53), false);
  candles.at(-2).close = 101;
  assert.equal(check(candles), false);
});
test('켈트너 직전 수축을 설정 배수로 재계산', () => {
  const stock = { candles: bars(53), ema20: 100, atr: 2, bbUpper: 101, wasSqueezed: false, price: 105 };
  assert.equal(signal('KELTNER_SQUEEZE', stock, { atr_mult: 1.2 }).shouldBuy, true);
});
test('5일선이 20일선 아래면 정배열 제외', () => {
  const check = ma5 => signal('MA_PULLBACK', { price: 101, ma5 }).shouldBuy;
  assert.equal(check(102), true);
  assert.equal(check(99), false);
});
test('근사 VWAP 청산 차단 및 실제 VWAP 청산 유지', () => {
  const check = isVwapApproximate => exit({ strategy_type: 'JACK_KELLOGG_VWAP', stop_loss_pct: -5 },
    { avg_buy_price: 100 }, { price: 98.6, open: 100, vwap: 100, isVwapApproximate }).shouldExit;
  assert.equal(check(false), true);
  assert.equal(check(true), false);
});
test('진입 실패를 성공으로 설명하지 않는다', () => {
  assert.match(signal('MACD_VOLUME', { volume_ratio: 1 }).reason, /미충족/);
});

test('직전 켈트너 채널도 ATR 1.2배와 1.5배를 구분한다', () => {
  const candles = bars(61).map((bar, i) => {
    const close = 100 + i;
    return { ...bar, close, open: close, high: close + 4, low: close - 4 };
  });
  const check = atr_mult => signal('KELTNER_SQUEEZE', {
    candles, ema20: 150, atr: 8, bbUpper: 162, price: 165, wasSqueezed: true,
  }, { atr_mult }).shouldBuy;
  assert.equal(check(1.2), false);
  assert.equal(check(1.5), true);
});

test('RSI 단독 청산 시 중심선 회복으로 기록하지 않는다', () => {
  const result = exit({ strategy_type: 'MEAN_REVERSION' }, { avg_buy_price: 100 },
    { price: 102, ma20: 105, rsi14: 69 });
  assert.equal(result.shouldExit, true);
  assert.match(result.reason, /RSI/);
  assert.doesNotMatch(result.reason, /중심선 회복/);
});

test('국내·미국 반대 장세에서 매수 방어는 해당 시장의 20일선 비율만 사용한다', () => {
  const group = (market, above) => Array.from({ length: 5 }, (_, i) => ({
    market, code: market === 'KR' ? String(100000 + i) : 'US' + i, ma20: 100, price: i < above ? 100 : 90,
  }));
  for (const [weak, strong] of [['KR', 'US'], ['US', 'KR']]) {
    const breadthFor = createMarketBreadthLookup([...group(weak, 1), ...group(strong, 5)]);
    const check = market => entry({ strategy_type: 'VOLATILITY_BREAKOUT' }, { ...base, market },
      { marketBreadth: breadthFor({ market }) });
    assert.equal(breadthFor({ market: weak }), 0.2);
    assert.equal(breadthFor({ market: strong }), 1);
    assert.match(check(weak).reason, /시장브레드스방어/);
    assert.equal(check(strong).shouldBuy, true);
  }
});

test('시장별 최소 5개 표본을 따로 확인하고 시장 표시가 없으면 종목 코드로 분류한다', () => {
  const quotes = ['00088K', '005930', '035420', '000660', '005380', 'BRK.B', 'MSFT', 'AAPL', 'NVDA']
    .map(code => ({ code, price: 90, ma20: 100 }));
  const breadthFor = createMarketBreadthLookup([...quotes, null,
    { code: 'META', isMock: true, price: 101, ma20: 100 }, { code: 'TSLA', price: 102 }]);
  assert.equal(breadthFor({ code: '00088K' }), 0);
  assert.equal(breadthFor({ code: 'BRK.B' }), null);
  assert.equal(breadthFor({ market: 'US', code: '005930' }), null);
});
