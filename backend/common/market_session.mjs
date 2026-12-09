/**
 * [Antigravity-Comment]
 * 파일명: backend/common/market_session.mjs
 *
 * [전체 역할]
 * - 미국 동부시간(`America/New_York`) 기반으로 미국 23시간 거래 세션(정규장·프리·애프터·통합 데이마켓·ATS 단독·점검/전환·주말 휴장)을
 *   서머타임(EDT/EST) 자동 반영하여 정확하게 판별합니다.
 * - 평일 주간 우대 환전 시간(09:00~15:30 KST, 95% 우대) 판별 및
 *   정규장 외 지정가(`LIMIT`) 호가 계산(기준가 ±20% 가격제한 방어 + $0.01/$0.0001 틱 보정)을 제공합니다.
 */

function getZonedTimeParts(timeZone, date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const minute = Number(map.minute);
  return {
    dayOfWeek: dayMap[map.weekday],
    hour,
    minute,
    totalMin: hour * 60 + minute,
  };
}

/**
 * 미국 23시간 거래 세션 상태 판별 (America/New_York 기준, 서머타임 자동 반영)
 *
 * @param {Date} [date=new Date()] - 판별 기준 시각
 * @param {object} [options={}] - 추가 옵션 (`allowAtsOnlyBuy`, `extendedSizeMultiplier`)
 * @returns {{
 *   session: string,
 *   label: string,
 *   canBuyUnit: boolean,
 *   canSellUnit: boolean,
 *   canTradeFractional: boolean,
 *   orderType: 'LIMIT' | 'MARKET',
 *   isExtended: boolean,
 *   sizeMultiplier: number
 * }}
 */
export function getUsMarketSessionStatus(date = new Date(), options = {}) {
  const allowAtsOnlyBuy = Boolean(options.allowAtsOnlyBuy ?? false);
  const et = getZonedTimeParts('America/New_York', date);
  const { dayOfWeek, totalMin } = et;

  // 주말 휴장: 토요일 전체, 금요일 19:50 ET 이후, 일요일 20:00 ET 이전
  const isWeekendClosed =
    dayOfWeek === 6 ||
    (dayOfWeek === 5 && totalMin >= 19 * 60 + 50) ||
    (dayOfWeek === 0 && totalMin < 20 * 60);

  if (isWeekendClosed) {
    return {
      session: 'US_WEEKEND_CLOSED',
      label: '미국장 주말 휴장',
      canBuyUnit: false,
      canSellUnit: false,
      canTradeFractional: false,
      orderType: 'LIMIT',
      isExtended: true,
      sizeMultiplier: 0,
    };
  }

  // 주문 제한·점검 구간: 매일 19:50 ~ 20:00 ET (겨울철 KST 09:50 ~ 10:00)
  if (totalMin >= 19 * 60 + 50 && totalMin < 20 * 60) {
    return {
      session: 'US_BLOCKED_MAINTENANCE',
      label: '미국장 주문 제한(점검)',
      canBuyUnit: false,
      canSellUnit: false,
      canTradeFractional: false,
      orderType: 'LIMIT',
      isExtended: true,
      sizeMultiplier: 0,
    };
  }

  // 프리마켓 전환 구간: 03:50 ~ 04:00 ET (겨울철 KST 17:50 ~ 18:00)
  if (totalMin >= 3 * 60 + 50 && totalMin < 4 * 60) {
    return {
      session: 'US_BLOCKED_TRANSITION',
      label: '프리마켓 전환 대기',
      canBuyUnit: false,
      canSellUnit: false,
      canTradeFractional: false,
      orderType: 'LIMIT',
      isExtended: true,
      sizeMultiplier: 0,
    };
  }

  // 대체거래소 단독 구간: 20:00 ~ 21:00 ET (겨울철 KST 10:00 ~ 11:00, 정규거래소 점검 1시간)
  if (totalMin >= 20 * 60 && totalMin < 21 * 60) {
    return {
      session: 'US_ATS_ONLY',
      label: 'ATS 단독 구간(저유동성)',
      canBuyUnit: allowAtsOnlyBuy,
      canSellUnit: true,
      canTradeFractional: false,
      orderType: 'LIMIT',
      isExtended: true,
      sizeMultiplier: allowAtsOnlyBuy ? 0.5 : 0,
    };
  }

  // 정규거래소 통합 데이마켓: 21:00 ~ 24:00 ET 및 00:00 ~ 03:50 ET (겨울철 KST 11:00 ~ 17:50)
  if (totalMin >= 21 * 60 || totalMin < 3 * 60 + 50) {
    return {
      session: 'US_DAY_MARKET',
      label: '미국 데이마켓(통합)',
      canBuyUnit: true,
      canSellUnit: true,
      canTradeFractional: false,
      orderType: 'LIMIT',
      isExtended: true,
      sizeMultiplier: Number(options.extendedSizeMultiplier ?? 0.65),
    };
  }

  // 프리마켓: 04:00 ~ 09:30 ET (겨울철 KST 18:00 ~ 23:30)
  if (totalMin >= 4 * 60 && totalMin < 9 * 60 + 30) {
    return {
      session: 'US_PRE_MARKET',
      label: '미국 프리마켓',
      canBuyUnit: true,
      canSellUnit: true,
      canTradeFractional: false,
      orderType: 'LIMIT',
      isExtended: true,
      sizeMultiplier: Number(options.extendedSizeMultiplier ?? 0.75),
    };
  }

  // 정규장: 09:30 ~ 16:00 ET (겨울철 KST 23:30 ~ 06:00)
  // 단, 소수점($10 금액 매수) 실시간 체결은 09:30 ~ 15:00 ET (종료 1시간 전)까지만 허용
  // 개장 직후 10분(09:30 ~ 09:39 ET)은 시가 갭/호가 스프레드 노이즈 방어를 위해 신규 매수 유예 플래그(isOpeningNoiseWindow) 활성화 (매도는 항상 허용)
  if (totalMin >= 9 * 60 + 30 && totalMin < 16 * 60) {
    const canFractional = totalMin < 15 * 60;
    const isOpeningNoiseWindow = !options.skipOpeningNoiseFilter && totalMin < 9 * 60 + 40;
    return {
      session: 'US_REGULAR',
      label: isOpeningNoiseWindow
        ? '미국 정규장 개장 직후(10분 매수 유예)'
        : canFractional
        ? '미국 정규장(온주·소수점)'
        : '미국 정규장(마감 1시간 전·온주전용)',
      canBuyUnit: true,
      canSellUnit: true,
      canTradeFractional: canFractional,
      isOpeningNoiseWindow,
      orderType: 'LIMIT',
      isExtended: false,
      sizeMultiplier: 1.0,
    };
  }

  // 애프터마켓: 16:00 ~ 19:50 ET (겨울철 KST 06:00 ~ 09:50)
  return {
    session: 'US_AFTER_MARKET',
    label: '미국 애프터마켓',
    canBuyUnit: true,
    canSellUnit: true,
    canTradeFractional: false,
    orderType: 'LIMIT',
    isExtended: true,
    sizeMultiplier: Number(options.extendedSizeMultiplier ?? 0.7),
  };
}

/**
 * 평일 주간 우대 환전 구간(09:00 ~ 15:30 KST, 95% 우대) 여부
 *
 * @param {Date} [date=new Date()]
 * @returns {boolean}
 */
export function isKoreanFxPrimeHours(date = new Date()) {
  const kst = getZonedTimeParts('Asia/Seoul', date);
  const isWeekday = kst.dayOfWeek >= 1 && kst.dayOfWeek <= 5;
  return isWeekday && kst.totalMin >= 9 * 60 && kst.totalMin <= 15 * 60 + 30;
}

/**
 * 미국 시간외 지정가 호가 계산 (기준가 ±20% 가격제한 방어 및 $0.01/$0.0001 틱 보정)
 * - 주의: quote에 달러 단가(`currentPriceUsd`, `ask_price`, `bid_price`)가 전달되면 USD 기준으로 계산합니다.
 *
 * @param {'BUY'|'SELL'} side - 매매 방향
 * @param {object} quote - 시세 객체
 * @param {number} [bufferPct=0.35] - 슬리피지 허용 버퍼(%)
 * @returns {number} 보정된 지정가
 */
export function calculateUsLimitPrice(side, quote = {}, bufferPct = 0.35) {
  const current = Number(quote.currentPriceUsd || quote.current_price_usd || quote.current_price || quote.price || 0);
  if (!Number.isFinite(current) || current <= 0) return 0;

  const refCandidate = Number(quote.prev_close_usd || quote.prevCloseUsd || quote.prev_close || quote.base_price || current);
  const refPrice = Number.isFinite(refCandidate) && refCandidate > 0 ? refCandidate : current;
  const askCandidate = Number(quote.ask_price_usd || quote.ask_price || quote.ask || current);
  const bidCandidate = Number(quote.bid_price_usd || quote.bid_price || quote.bid || current);
  const ask = Number.isFinite(askCandidate) && askCandidate > 0 ? askCandidate : current;
  const bid = Number.isFinite(bidCandidate) && bidCandidate > 0 ? bidCandidate : current;

  const upperBound = refPrice * 1.195; // ±20% 상한선 안전 마진
  const lowerBound = refPrice * 0.805; // ±20% 하한선 안전 마진
  const safeBuffer = Number.isFinite(Number(bufferPct)) ? Math.max(0, Number(bufferPct)) : 0.35;

  let rawPrice = current;
  if (String(side || 'BUY').toUpperCase() === 'BUY') {
    rawPrice = Math.min(upperBound, ask * (1 + safeBuffer / 100));
  } else {
    rawPrice = Math.max(lowerBound, bid * (1 - safeBuffer / 100));
  }

  // $1 이상 종목은 $0.01 단위, $1 미만은 $0.0001 단위 반올림
  const tick = rawPrice >= 1 ? 100 : 10000;
  return Math.round(rawPrice * tick) / tick;
}

/**
 * DB `system_settings`에서 미국 23시간 운영 및 시장별 슬롯 설정을 로드합니다.
 *
 * @param {object|null} db - DB 인스턴스
 * @returns {object}
 */
export function loadUs23hSettings(db) {
  const defaults = {
    us_23h_trading_enabled: true,
    us_allow_ats_only_buy: false,
    us_extended_max_spread_pct: 0.45,
    us_extended_limit_buffer_pct: 0.35,
    us_extended_size_multiplier: 0.65,
    us_limit_order_timeout_sec: 20,
    max_total_positions_per_bot: 3,
    max_kr_positions_per_bot: 2,
    max_us_positions_per_bot: 2,
  };
  if (!db) return defaults;

  try {
    const rows = db.prepare(`
      SELECT key, value FROM system_settings
      WHERE key IN (
        'us_23h_trading_enabled',
        'us_allow_ats_only_buy',
        'us_extended_max_spread_pct',
        'us_extended_limit_buffer_pct',
        'us_extended_size_multiplier',
        'us_limit_order_timeout_sec',
        'max_total_positions_per_bot',
        'max_kr_positions_per_bot',
        'max_us_positions_per_bot'
      )
    `).all();
    const map = Object.fromEntries((rows || []).map((r) => [r.key, r.value]));
    return {
      us_23h_trading_enabled: map.us_23h_trading_enabled !== undefined ? String(map.us_23h_trading_enabled).toLowerCase() !== 'false' : defaults.us_23h_trading_enabled,
      us_allow_ats_only_buy: map.us_allow_ats_only_buy !== undefined ? String(map.us_allow_ats_only_buy).toLowerCase() === 'true' : defaults.us_allow_ats_only_buy,
      us_extended_max_spread_pct: Number.isFinite(Number(map.us_extended_max_spread_pct)) && Number(map.us_extended_max_spread_pct) > 0 ? Number(map.us_extended_max_spread_pct) : defaults.us_extended_max_spread_pct,
      us_extended_limit_buffer_pct: Number.isFinite(Number(map.us_extended_limit_buffer_pct)) && Number(map.us_extended_limit_buffer_pct) >= 0 ? Number(map.us_extended_limit_buffer_pct) : defaults.us_extended_limit_buffer_pct,
      us_extended_size_multiplier: Number.isFinite(Number(map.us_extended_size_multiplier)) && Number(map.us_extended_size_multiplier) > 0 ? Number(map.us_extended_size_multiplier) : defaults.us_extended_size_multiplier,
      us_limit_order_timeout_sec: Number.isFinite(Number(map.us_limit_order_timeout_sec)) && Number(map.us_limit_order_timeout_sec) > 0 ? Math.floor(Number(map.us_limit_order_timeout_sec)) : defaults.us_limit_order_timeout_sec,
      max_total_positions_per_bot: Number.isFinite(Number(map.max_total_positions_per_bot)) && Number(map.max_total_positions_per_bot) > 0 ? Math.floor(Number(map.max_total_positions_per_bot)) : defaults.max_total_positions_per_bot,
      max_kr_positions_per_bot: Number.isFinite(Number(map.max_kr_positions_per_bot)) && Number(map.max_kr_positions_per_bot) > 0 ? Math.floor(Number(map.max_kr_positions_per_bot)) : defaults.max_kr_positions_per_bot,
      max_us_positions_per_bot: Number.isFinite(Number(map.max_us_positions_per_bot)) && Number(map.max_us_positions_per_bot) > 0 ? Math.floor(Number(map.max_us_positions_per_bot)) : defaults.max_us_positions_per_bot,
    };
  } catch (_) {
    return defaults;
  }
}
