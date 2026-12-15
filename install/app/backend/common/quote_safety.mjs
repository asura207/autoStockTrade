import { getUsMarketSessionStatus } from './market_session.mjs';

const clocks = Object.fromEntries(['KR', 'US'].map(market => [market,
  new Intl.DateTimeFormat('en-CA', {
    timeZone: market === 'KR' ? 'Asia/Seoul' : 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }),
]));

export function marketDate(market, ms) {
  return clocks[market].format(ms).replaceAll('-', '');
}

// 정규장 개장 전 받은 전일 봉은 즉시 갱신하고, 당일 봉이 늦으면 분당 한 번 재시도한다.
export function needsUsBarRefresh(candles, fetchedAt, now) {
  if (String(candles?.at(-1)?.date || '').replaceAll('-', '') === marketDate('US', now)) return false;
  if (getUsMarketSessionStatus(new Date(now)).session !== 'US_REGULAR') return false;
  return !Number.isFinite(fetchedAt) || now - fetchedAt >= 60000 ||
    getUsMarketSessionStatus(new Date(fetchedAt)).session !== 'US_REGULAR';
}

export function quoteTime(value) {
  if (value == null || value === '') return NaN;
  if (typeof value === 'number' || /^\d+$/.test(value)) {
    const n = Number(value);
    return n < 1e11 ? n * 1000 : n;
  }
  return Date.parse(value);
}

// 원천 시세 시각과 수신 시각을 별도로 검증한다. 캐시 재조회는 유효기간을 늘리지 않는다.
export function freshQuote(quote, market, nowMs = Date.now()) {
  if (!quote || quote.isMock) return false;
  const times = [quote.quoteTimestampMs, quote.quoteTimestamp, quote.timestamp, quote.fetchedAt]
    .filter(value => value != null);
  if (!times.length) return false;
  const today = marketDate(market, nowMs);
  const day = quote.tradeDate ?? quote.tradingDate;
  if (day != null && String(day).replaceAll('-', '') !== today) return false;
  return times.every(value => {
    const ms = quoteTime(value);
    return Number.isFinite(ms) && ms <= nowMs && nowMs - ms <= 60000 && marketDate(market, ms) === today;
  });
}

export function virtualSessionOpen(market, side, ms, fractional = false) {
  if (market === 'US') {
    const session = getUsMarketSessionStatus(new Date(ms));
    return session.session === 'US_REGULAR' && (!fractional || session.canTradeFractional)
      && (side !== 'BUY' || !session.isOpeningNoiseWindow);
  }
  const kst = new Date(ms + 9 * 3600000);
  const minute = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  return market === 'KR' && kst.getUTCDay() >= 1 && kst.getUTCDay() <= 5
    && minute >= 540 && minute < 930;
}

// 시간표만으로 공휴일을 판정하지 않는다. 미국은 브로커 캘린더, 국내는 당일 거래가 있는 일봉을 확인한다.
export async function verifyVirtualFill(client, code, market, side, quote, fractional, clock) {
  const start = clock();
  if (!virtualSessionOpen(market, side, start, fractional)) throw new Error('정규장 거래 가능 시간 외');
  const today = marketDate(market, start);
  if (market === 'US') {
    const status = await client.tossClient?.getUsMarketStatus();
    if (!status?.calendarVerified || status.phase !== 'REGULAR' || !status.isOpen ||
        (fractional && !status.isFractionalOrderable)) throw new Error('미국 거래일 또는 거래시간 미확인');
  } else {
    const bar = (await client.getDailyCandles(code, 65))?.at(-1);
    if (String(bar?.date).replaceAll('-', '') !== today || !(bar.volume > 0)) {
      throw new Error('국내 거래일 미확인');
    }
  }
  const now = clock();
  if (!virtualSessionOpen(market, side, now, fractional) || marketDate(market, now) !== today) {
    throw new Error('정규장 종료');
  }
  if (!freshQuote(quote, market, now) || !(Number(quote.currentPrice) > 0)) {
    throw new Error('가상 체결 시세 지연 또는 거래일 불일치');
  }
  return now;
}
