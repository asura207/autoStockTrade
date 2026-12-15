import { getUsMarketSessionStatus } from '../common/market_session.mjs';
import { marketDate, needsUsBarRefresh } from '../common/quote_safety.mjs';
/**
 * [Antigravity-Comment]
 * market_service.mjs - 국내(키움)·미국(토스) 통합 시세, 캔들 캐시, 장중 VWAP 및 기술적 지표 조립 서비스
 *
 * [아키텍처 위치 및 역할]
 * - 백엔드 서비스 레이어에서 외부 증권사 API 클라이언트(`KiwoomClient`, `TossClient`)를 단일 파사드로 묶어 제공합니다.
 * - 일봉(OHLCV) 3계층 캐시(메모리 -> SQLite `ohlcv_candles` -> 키움/토스 API -> 합성 캔들 폴백),
 *   장중 틱 체결량 기반 누적 VWAP 추적, 보조지표(`enrichStockWithIndicators`) 결합을 담당합니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../config/env.mjs` (`PROJECT_ROOT`): 증권사 클라이언트 인증/설정 루트 경로
 * - `../db/index.mjs` (`getDb`): SQLite `ohlcv_candles` 영속 캐시 읽기/쓰기
 * - `../common/kiwoom_client.mjs`: 국내 주식 시세, 일봉, 장 상태, 시장 국면(Regime) 및 후보 종목 목록
 * - `../common/toss_client.mjs`: 미국 주식 실시간 시세, 실계좌 잔고, 미국 장 상태 조회
 * - `../common/indicator_calculator.mjs`: RSI/MACD/볼린저밴드/VWAP 등 퀀트 보조지표 계산 및 합성 캔들 생성
 */

import { PROJECT_ROOT } from '../config/env.mjs';
import { getDb } from '../db/index.mjs';
import { KiwoomClient, TOP_KR_STOCKS, TOP_US_STOCKS, ALL_CANDIDATE_STOCKS } from '../common/kiwoom_client.mjs';
import { TossClient } from '../common/toss_client.mjs';
import { enrichStockWithIndicators, generateSyntheticCandles } from '../common/indicator_calculator.mjs';
import { getEffectiveInvestorStreak } from './investor_flow_service.mjs';

// [Antigravity-Comment] 프로세스 전역에서 공유되는 키움·토스 싱글턴 클라이언트 인스턴스
export const kiwoomClient = new KiwoomClient(PROJECT_ROOT);
export const tossClient = new TossClient(PROJECT_ROOT);

// 1안 채택: 미국주식 실시간 시세 조회를 위해 키움 클라이언트에 토스 클라이언트 연결
kiwoomClient.setTossClient(tossClient);

export { TOP_KR_STOCKS, TOP_US_STOCKS, ALL_CANDIDATE_STOCKS };

// 종목별 최근 65개 캔들(OHLCV) 롤링 버퍼 캐시 ({ candles, fetchedAt, isSynthetic })
const candleHistoryCache = new Map();
// 종목별 현지 거래일 장중 실시간 누적 VWAP 트래커 ({ tradeDate, cumPriceVolume, cumVolume, lastVolume, sampleCount })
const intradayVwapTracker = new Map();
// [Antigravity-Comment] SQLite/PG 영속 캔들 캐시(`ohlcv_candles`)의 유효기간(TTL): 국내 일봉 6시간(ms), 미국 장중 메타 동기화 5분(ms)
const DB_CANDLE_FRESH_TTL_MS = 6 * 60 * 60 * 1000;
const US_META_FRESH_TTL_MS = 5 * 60 * 1000;

/**
 * [Antigravity-Comment]
 * 한·미 정규장 경과 시간 비율(`0.25 ~ 1.0`)을 산출하여 장중 누적 거래량과 20일 마감 평균 거래량 간 시간 왜곡(RVOL)을 보정합니다.
 * - 국내(`KR`): 평일 09:00 ~ 15:30 KST (390분)
 * - 미국(`US`): 평일 09:30 ~ 16:00 America/New_York (390분, 서머타임 EDT/EST 자동 반영)
 * - 장 초반 과도한 배수 폭증을 막기 위해 최소 하한을 `0.25`로 클램핑하며, 정규장 외 시간·주말에는 `1.0`을 반환합니다.
 *
 * @param {'KR'|'US'} market 시장 구분
 * @param {number} [nowMs=Date.now()] 기준 Unix Epoch 밀리초
 * @returns {number} 정규장 경과 비율 (`0.25` ~ `1.0`)
 */
export function computeRegularSessionProgress(market = 'KR', nowMs = Date.now()) {
  const isUs = String(market || '').toUpperCase() === 'US';
  const tz = isUs ? 'America/New_York' : 'Asia/Seoul';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  if (map.weekday === 'Sat' || map.weekday === 'Sun') return 1.0;

  const rawHour = Number(map.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.minute);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 1.0;

  const curMins = hour * 60 + minute;
  const openMins = isUs ? (9 * 60 + 30) : (9 * 60);
  const closeMins = isUs ? (16 * 60) : (15 * 60 + 30);
  const totalMins = closeMins - openMins; // 390분

  if (curMins >= openMins && curMins < closeMins) {
    const rawProgress = (curMins - openMins) / totalMins;
    return Number(Math.max(0.25, Math.min(1.0, rawProgress)).toFixed(4));
  }
  return 1.0;
}

// 날짜 없는 일봉에 오늘 날짜를 부여하면 전 거래일 시세가 당일 시세로 재사용된다.
function normalizeCandleDate(rawDate) {
  const day = String(rawDate || '').split('T')[0].replaceAll('-', '');
  if (!/^\d{8}$/.test(day)) return null;
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString().startsWith(iso) ? iso : null;
}

/**
 * [Antigravity-Comment]
 * 영속 DB(`ohlcv_candles`)에서 특정 종목의 최근 일봉 캔들을 조회하여 시간 오름차순으로 반환합니다.
 * - 최신순(`DESC LIMIT ?`)으로 먼저 잘라낸 뒤 `.reverse()`로 과거->최신 순서를 복원하며,
 *   가장 최근 `updated_at` 타임스탬프(`latestUpdatedAtMs`)를 함께 반환해 TTL 신선도 판단에 사용합니다.
 * - DB 오류 시 예외를 던지지 않고 빈 배열을 반환해 상위 호출자가 API/합성 폴백으로 진행할 수 있게 합니다.
 *
 * @param {string} symbol 종목 코드 또는 티커
 * @param {string} [timeframe='1d'] 캔들 봉 단위
 * @param {number} [limit=65] 최대 조회 봉 수
 * @param {Object|null} [dbOverride=null] 테스트/주입용 DB 인스턴스
 * @returns {{ candles: Array<Object>, latestUpdatedAtMs: number }} 조회된 캔들 목록과 최종 갱신 시각(ms)
 */
export function loadCandlesFromDb(symbol, timeframe = '1d', limit = 65, dbOverride = null) {
  try {
    const db = dbOverride || getDb();
    if (!db || !symbol) return { candles: [], latestUpdatedAtMs: 0 };
    const rows = db.prepare(`
      SELECT candle_date, open, high, low, close, volume, updated_at
      FROM ohlcv_candles
      WHERE symbol = ? AND timeframe = ?
      ORDER BY candle_date DESC
      LIMIT ?
    `).all(String(symbol), String(timeframe), Number(limit || 65));
    if (!Array.isArray(rows) || rows.length === 0) {
      return { candles: [], latestUpdatedAtMs: 0 };
    }
    let latestUpdatedAtMs = 0;
    const candles = rows.reverse().map((r) => {
      const ts = Date.parse(r.updated_at || '');
      if (Number.isFinite(ts) && ts > latestUpdatedAtMs) latestUpdatedAtMs = ts;
      return {
        date: String(r.candle_date),
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.volume || 0),
        currency: 'KRW',
      };
    });
    return { candles, latestUpdatedAtMs };
  } catch (_) {
    return { candles: [], latestUpdatedAtMs: 0 };
  }
}

/**
 * [Antigravity-Comment]
 * 조회한 캔들 배열을 검증·보정하여 SQLite `ohlcv_candles` 테이블에 업서트(UPSERT)합니다.
 * - 종가(`close`)가 0 이하이거나 비정상인 봉은 건너뛰며, 시가/고가/저가가 누락된 경우 종가·고가/저가 범위 정합성을 맞춥니다.
 *
 * @param {string} symbol 종목 코드 또는 티커
 * @param {Array<Object>} [candles=[]] 저장할 OHLCV 캔들 배열
 * @param {string} [timeframe='1d'] 캔들 봉 단위
 * @param {Object|null} [dbOverride=null] 테스트/주입용 DB 인스턴스
 * @returns {number} 실제 DB에 저장(UPSERT)된 캔들 수
 */
export function saveCandlesToDb(symbol, candles = [], timeframe = '1d', dbOverride = null) {
  try {
    const db = dbOverride || getDb();
    if (!db || !symbol || !Array.isArray(candles) || candles.length === 0) return 0;
    const nowIso = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO ohlcv_candles (symbol, timeframe, candle_date, open, high, low, close, volume, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (symbol, timeframe, candle_date) DO UPDATE SET
        open = EXCLUDED.open,
        high = EXCLUDED.high,
        low = EXCLUDED.low,
        close = EXCLUDED.close,
        volume = EXCLUDED.volume,
        updated_at = EXCLUDED.updated_at
    `);
    let saved = 0;
    const len = candles.length;
    for (let i = 0; i < len; i++) {
      const c = candles[i];
      const close = Number(c?.close);
      if (!Number.isFinite(close) || close <= 0) continue;
      const [open, high, low] = [c.open, c.high, c.low].map(Number);
      if (![open, high, low].every(v => Number.isFinite(v) && v > 0)) continue;
      const volume = Number.isFinite(Number(c?.volume)) && Number(c.volume) >= 0 ? Number(c.volume) : 0;
      const cDate = normalizeCandleDate(c.date || c.candle_date);
      if (!cDate) continue;
      stmt.run(String(symbol), String(timeframe), cDate, open, high, low, close, volume, nowIso);
      saved += 1;
    }
    return saved;
  } catch (_) {
    return 0;
  }
}

/**
 * [Antigravity-Comment]
 * USD 단위의 미국주식 캔들을 적용 환율(`usdRate`, 기본 1345원/USD)을 곱해 KRW 단위로 환산합니다.
 * - 국내·미국 종목 모두 동일한 원화 기준 매매 엔진 및 보조지표 파이프라인을 타도록 통화를 통일합니다.
 *
 * @param {Array<Object>} candles 원본 캔들 배열
 * @param {number} usdRate 적용 환율 (KRW/USD)
 * @returns {Array<Object>} 원화로 환산된 새 캔들 배열
 */
function scaleUsCandlesToKrw(candles, usdRate) {
  const rate = Number(usdRate || 1345);
  return candles.map((c) => {
    if (c.currency !== 'USD') return { ...c };
    return {
      ...c,
      currency: 'KRW',
      open: Math.round(Number(c.open) * rate),
      high: Math.round(Number(c.high) * rate),
      low: Math.round(Number(c.low) * rate),
      close: Math.round(Number(c.close) * rate),
    };
  });
}

/**
 * [Antigravity-Comment]
 * 실시간 시세 조회, 캔들 히스토리 관리, 장중 VWAP 추적 및 계좌 잔고 조회를 제공하는 정적 서비스 클래스입니다.
 */
export class MarketService {
  /**
   * [Antigravity-Comment]
   * 단위 테스트 간 상태 격리를 위해 캔들 메모리 캐시와 장중 VWAP 트래커를 모두 초기화합니다.
   * @returns {void}
   */
  static clearCandleMemoryCacheForTest() {
    candleHistoryCache.clear();
    intradayVwapTracker.clear();
  }

  /**
   * [Antigravity-Comment]
   * 단위 테스트 간 상태 격리를 위해 장중 VWAP 트래커만 초기화합니다.
   * @returns {void}
   */
  static clearIntradayVwapForTest() {
    intradayVwapTracker.clear();
  }

  /**
   * [Antigravity-Comment]
   * 7초 틱 체결량 증분(Δvol = volume - lastVolume > 0) 기반 당일 누적 Intraday VWAP 산출
   * - 외부에서 유효한 `explicitVwap`이 제공되면 즉시 우선 반환합니다.
   * - 날짜가 변경되었거나 거래량이 이전보다 감소(장 시작 리셋)한 경우 트래커를 새로 초기화합니다.
   * - 누적 샘플 2회 이상(sampleCount >= 2) 시 cumPriceVolume / cumVolume 반환
   * - 미누적(1회 이하) 또는 Mock 시세 시 undefined 반환하여 기존 당일 Typical Price (H+L+C)/3 폴백 유지
   *
   * @param {string} code 종목 코드
   * @param {number} currentPrice 현재 체결가 (원)
   * @param {number} volume 당일 누적 거래량
   * @param {Object} [options] 추가 옵션 (`isMock`, `explicitVwap`, `nowMs`)
   * @returns {number|undefined} 산출된 VWAP(소수점 2자리) 또는 폴백 유도를 위한 `undefined`
   */
  static updateAndResolveIntradayVwap(
    code,
    currentPrice,
    volume,
    { isMock = false, explicitVwap = undefined, nowMs = Date.now() } = {}
  ) {
    if (explicitVwap !== undefined && Number.isFinite(Number(explicitVwap)) && Number(explicitVwap) > 0) {
      return Number(explicitVwap);
    }
    const price = Number(currentPrice || 0);
    const vol = Number(volume || 0);
    if (!code || isMock || !Number.isFinite(price) || price <= 0 || !Number.isFinite(vol) || vol <= 0) {
      return undefined;
    }

    const today = marketDate(/^[0-9]/.test(code) ? 'KR' : 'US', nowMs);
    let entry = intradayVwapTracker.get(code);
    // [Antigravity-Comment] 최초 수신, 현지 거래일 변경, 또는 누적 거래량 역전(신규 장 개시) 시 누적 기준점 재설정
    if (!entry || entry.tradeDate !== today || vol < entry.lastVolume) {
      entry = {
        tradeDate: today,
        cumPriceVolume: price * vol,
        cumVolume: vol,
        lastVolume: vol,
        sampleCount: 1,
      };
      intradayVwapTracker.set(code, entry);
      return undefined;
    }

    // [Antigravity-Comment] 이전 틱 대비 증가한 신규 체결량(deltaVol)만큼만 현재가를 가중 누적
    const deltaVol = vol - entry.lastVolume;
    if (deltaVol > 0) {
      entry.cumPriceVolume += price * deltaVol;
      entry.cumVolume += deltaVol;
      entry.lastVolume = vol;
      entry.sampleCount += 1;
    }

    if (entry.sampleCount >= 2 && entry.cumVolume > 0) {
      return Number((entry.cumPriceVolume / entry.cumVolume).toFixed(2));
    }
    return undefined;
  }

  /**
   * [Antigravity-Comment]
   * 종목별 일봉 캔들 시계열(최대 65봉)을 조회·캐싱하고, 마지막 봉에 최신 실시간 체결 시세를 반영합니다.
   * - 조회 우선순위:
   *   1) `priceInfo.candles`에 20봉 이상 직접 주입된 경우 즉시 환산·캐시 저장
   *   2) 메모리 캐시(`candleHistoryCache`): 실캔들은 10분(600초), 합성 캔들은 빠른 복구를 위해 30초 TTL 적용
   *   3) SQLite 영속 DB 캐시(`ohlcv_candles`): 테스트 모드이거나 6시간(`DB_CANDLE_FRESH_TTL_MS`) 이내면 재사용
   *   4) 키움 API(`kiwoomClient.getDailyCandles`) 실조회 후 DB 저장
   *   5) API 실패 시 만료된 DB 캐시 -> 최후 수단 `generateSyntheticCandles` 순 폴백
   *
   * @param {string} code 종목 코드
   * @param {Object} priceInfo 현재 시세/환율/선택적 캔들 메타 객체
   * @param {Object} [options] `{ withMeta: boolean }` (true 시 `{ candles, isSynthetic }` 반환)
   * @returns {Promise<Array<Object>|{ candles: Array<Object>, isSynthetic: boolean }>} 캔들 배열 또는 메타 포함 객체
   */
  static async getOrUpdateCandles(code, priceInfo, options = {}) {
    const price = Number(priceInfo?.currentPrice || priceInfo?.current_price || priceInfo?.price || 0);
    const changePct = Number(priceInfo?.changeRate ?? priceInfo?.change_pct ?? 0);
    const usdRate = Number(priceInfo?.exchangeRate || 1345);
    const now = options.nowMs ?? Date.now();

    // [Antigravity-Comment] 호출자가 이미 충분한(20봉 이상) 캔들을 넘긴 경우 외부 조회를 생략하고 캐시/DB를 최신화
    if (Array.isArray(priceInfo?.candles) && priceInfo.candles.length >= 20) {
      const scaled = scaleUsCandlesToKrw(priceInfo.candles.slice(-65), usdRate);
      candleHistoryCache.set(code, { candles: scaled, fetchedAt: now, isSynthetic: false });
      saveCandlesToDb(code, scaled, '1d');
      return options.withMeta ? { candles: scaled, isSynthetic: false } : scaled;
    }

    const isUsCode = /^[A-Za-z.]+$/.test(String(code || ''));
    let entry = candleHistoryCache.get(code);
    // [Antigravity-Comment] 합성 캔들은 30초마다 재시도, 미국 종목은 장중 거래량·고저 메타 동기화를 위해 5분, 국내는 10분간 메모리 캐시 유지
    const ttlMs = entry?.isSynthetic
      ? 30000
      : (isUsCode && process.env.AUTOSTOCK_TEST_MODE !== '1' ? US_META_FRESH_TTL_MS : 600000);
    const retryUsBar = isUsCode && entry && needsUsBarRefresh(entry.candles, entry.fetchedAt, now);
    const isStale = !entry || !Array.isArray(entry.candles) || entry.candles.length < 20 || (now - entry.fetchedAt > ttlMs)
      || retryUsBar;

    if (isStale) {
      // 1) 영속 DB(ohlcv_candles) 캐시 우선 로드
      //    단, 미국 종목은 재기동 직후 usMetaCache가 비어 있거나 5분 이상 경과한 경우 Yahoo 일봉/장중 메타를 우선 갱신해 100,000 더미 거래량 동결을 방지
      const dbCached = loadCandlesFromDb(code, '1d', 65);
      const usMetaNow = isUsCode ? kiwoomClient.getUsMeta(code) : null;
      const isUsMetaFresh = !isUsCode || (
        Boolean(usMetaNow?.fetchedAt) && (now - Number(usMetaNow.fetchedAt)) < US_META_FRESH_TTL_MS
      );
      const effectiveDbTtlMs = isUsCode ? US_META_FRESH_TTL_MS : DB_CANDLE_FRESH_TTL_MS;
      const staleUsBar = isUsCode && needsUsBarRefresh(dbCached.candles, dbCached.latestUpdatedAtMs, now);
      const isDbFresh = !retryUsBar && !staleUsBar && dbCached.candles.length >= 20 && (
        process.env.AUTOSTOCK_TEST_MODE === '1' ||
        (isUsMetaFresh && dbCached.latestUpdatedAtMs > 0 && (now - dbCached.latestUpdatedAtMs) < effectiveDbTtlMs)
      );

      if (isDbFresh) {
        entry = {
          candles: dbCached.candles,
          fetchedAt: now,
          isSynthetic: false,
        };
      } else {
        const realCandles = await kiwoomClient.getDailyCandles(code, 65);
        // 공급자가 전일까지만 반환해도 이미 저장한 당일 실봉을 잃지 않는다.
        const today = isUsCode ? marketDate('US', now) : null;
        const keepToday = isUsCode && dbCached.candles.length >= 20 &&
          String(dbCached.candles.at(-1).date).replaceAll('-', '') === today &&
          String(realCandles?.at(-1)?.date).replaceAll('-', '') !== today;
        if (!keepToday && Array.isArray(realCandles) && realCandles.length >= 20) {
          const scaled = scaleUsCandlesToKrw(realCandles, usdRate);
          saveCandlesToDb(code, scaled, '1d');
          entry = {
            candles: scaled,
            fetchedAt: now,
            isSynthetic: false,
          };
        } else if (dbCached.candles.length >= 20) {
          // 외부 API 장애 시 기간 만료되었더라도 영속 DB 실제 캔들을 합성 캔들보다 우선 사용
          entry = {
            candles: dbCached.candles,
            fetchedAt: now,
            isSynthetic: false,
          };
        } else {
          entry = {
            candles: generateSyntheticCandles(price, changePct, 60),
            fetchedAt: now,
            isSynthetic: true,
          };
        }
      }
      candleHistoryCache.set(code, entry);
    }

    const history = entry.candles;
    // 최신 실시간 체결 시세를 마지막 캔들에 반영하되 캐시 원본 배열 변형을 막기 위해 얕은 복사로 반환
    const lastIdx = history.length - 1;
    const last = { ...history[lastIdx] };
    // 전 거래일의 종가와 고저를 오늘 시세로 덮어쓰지 않는다.
    if (String(last.date || '').replaceAll('-', '') !== marketDate(isUsCode ? 'US' : 'KR', now)) {
      return options.withMeta ? { candles: history, isSynthetic: entry.isSynthetic } : history;
    }
    last.close = price || last.close;
    if (priceInfo?.highPrice > 0) last.high = Number(priceInfo.highPrice);
    if (priceInfo?.lowPrice > 0) last.low = Number(priceInfo.lowPrice);
    if (Number(priceInfo?.volume || 0) > 0) {
      last.volume = Number(priceInfo.volume);
    }
    const updatedHistory = [...history.slice(0, lastIdx), last];
    return options.withMeta ? { candles: updatedHistory, isSynthetic: entry.isSynthetic } : updatedHistory;
  }

  /**
   * [Antigravity-Comment]
   * 종목 시세(국내 키움 / 미국 토스)에 실제 일봉·거래량·등락률 메타와 보조지표를 결합합니다.
   * - 미국 종목(`market === 'US'` 또는 영문자/점 티커)인 경우 `kiwoomClient.getUsMeta(code)`에서
   *   시가/고가/저가/거래량/전일종가 기반 등락률을 보충하고, 메타 미수신 시 영속 실캔들 마지막 봉으로 2차 복원합니다.
   * - 정규장 진행 중에는 경과 시간 비율(`sessionProgress`)을 함께 주입해 장중 거래량 왜곡을 보정합니다.
   *
   * @param {Object} stockMeta 종목 기본 메타 (`code`, `symbol`, `name`, `market`, `isFractional`)
   * @param {Object} pInfo 브로커 클라이언트로부터 받은 원시 시세 객체
   * @param {Object} [options] `{ nowMs?: number }` 테스트/시뮬레이션용 기준 시각
   * @returns {Promise<Object>} 보조지표(RSI, BB, MACD, ATR, VWAP 등)가 계산·부착된 통합 시세 객체
   */
  static async buildEnrichedQuote(stockMeta, pInfo, options = {}) {
    const code = stockMeta.code || stockMeta.symbol || pInfo?.stockCode;
    const isUs = stockMeta.market === 'US' || pInfo?.market === 'US' || /^[A-Za-z.]+$/.test(String(code || ''));
    const usdRate = Number(pInfo?.exchangeRate || 1345);
    const explicitNowMs = Number(options?.nowMs ?? pInfo?.nowMs);
    const nowMsForFlow = Number.isFinite(explicitNowMs) ? explicitNowMs : Date.now();

    const { candles, isSynthetic } = await MarketService.getOrUpdateCandles(code, pInfo, { withMeta: true, nowMs: nowMsForFlow });
    const today = marketDate(isUs ? 'US' : 'KR', nowMsForFlow);
    let openPrice = Number(pInfo?.openPrice || 0);
    let highPrice = Number(pInfo?.highPrice || 0);
    let lowPrice = Number(pInfo?.lowPrice || 0);
    let volume = Number(pInfo?.volume || 0);
    let changeRate = Number(pInfo?.changeRate ?? 0);

    // [Antigravity-Comment] 미국 주식은 토스 실시간가에 일봉 시/고/저·거래량이 빠질 수 있어 US 메타 캐시로 1차 보완
    if (isUs) {
      const usMeta = kiwoomClient.getUsMeta(code);
      if (usMeta && usMeta.tradeDate === today && nowMsForFlow >= usMeta.fetchedAt &&
          nowMsForFlow - usMeta.fetchedAt <= US_META_FRESH_TTL_MS) {
        if (!openPrice && usMeta.openUsd > 0) openPrice = Math.round(usMeta.openUsd * usdRate);
        if (!highPrice && usMeta.highUsd > 0) highPrice = Math.round(usMeta.highUsd * usdRate);
        if (!lowPrice && usMeta.lowUsd > 0) lowPrice = Math.round(usMeta.lowUsd * usdRate);
        if (!volume && usMeta.volume > 0) volume = usMeta.volume;
        const curUsd = Number(pInfo?.currentPriceUsd || (pInfo?.currentPrice ? pInfo.currentPrice / usdRate : 0));
        if (changeRate === 0 && usMeta.prevCloseUsd > 0 && curUsd > 0) {
          changeRate = parseFloat((((curUsd - usMeta.prevCloseUsd) / usMeta.prevCloseUsd) * 100).toFixed(2));
        }
      }
    }

    // [Antigravity-Comment] 미국 종목이 재기동 직후나 외부 메타 일시 타임아웃으로 시/고/저·거래량이 비어 있을 때 실캔들(ohlcv_candles)에서 2차 복원
    const currentPrice = Number(pInfo?.currentPrice || 0);
    if (isUs && !isSynthetic && candles?.length >= 2 &&
        String(candles.at(-1).date || '').replaceAll('-', '') === today) {
      const lastBar = candles[candles.length - 1];
      const prevBar = candles[candles.length - 2];
      if (!openPrice && Number(lastBar?.open) > 0) openPrice = Number(lastBar.open);
      if (!highPrice && Number(lastBar?.high) > 0) {
        highPrice = Number(lastBar.high);
      }
      if (!lowPrice && Number(lastBar?.low) > 0) {
        lowPrice = Number(lastBar.low);
      }
      if (!volume && Number(lastBar?.volume) > 0) {
        volume = Number(lastBar.volume);
      }
      if (changeRate === 0 && Number(prevBar?.close) > 0 && currentPrice > 0) {
        changeRate = parseFloat((((currentPrice - Number(prevBar.close)) / Number(prevBar.close)) * 100).toFixed(2));
      }
    }

    const [resolvedOpen, resolvedHigh, resolvedLow] = [openPrice, highPrice, lowPrice]
      .map(value => Number.isFinite(value) && value > 0 ? value : null);
    const resolvedVolume = Number.isFinite(Number(volume)) && Number(volume) > 0 ? Number(volume) : 0;
    const lastCandleObj = Array.isArray(candles) && candles.length > 0 ? candles[candles.length - 1] : null;
    const lastBarDate = lastCandleObj?.date || lastCandleObj?.candle_date || null;
    const trackedVwap = MarketService.updateAndResolveIntradayVwap(code, currentPrice, resolvedVolume, {
      isMock: Boolean(pInfo?.isMock),
      explicitVwap: pInfo?.vwap,
      nowMs: nowMsForFlow,
    });

    // [Antigravity-Comment] bot_02 수급 streak 주입 (국내 종목만, DB/메모리 캐시만 읽음 — API 호출 없음)
    // - 데이터가 없으면 필드를 채우지 않아 quant_algorithms가 진입을 차단한다 (추정 금지).
    // - 미국 종목은 키움에 투자자 수급 TR이 없어 필드가 비어 있고, bot_02는 미국에서 차단된다.
    let investorFlowFields = {};
    if (!isUs) {
      try {
        const flow = getEffectiveInvestorStreak(code, { nowMs: nowMsForFlow });
        if (flow) {
          investorFlowFields = {
            inst_net_buy_streak: flow.effectiveStreak,
            inst_net_buy_streak_finalized: flow.finalizedStreak,
            is_investor_flow_provisional: Boolean(flow.provisional),
            foreign_net_buy_amt: flow.foreignTodayAmt,
            institution_net_buy_amt: flow.institutionTodayAmt,
            investor_flow_date: flow.lastFlowDate,
          };
        }
      } catch (e) {
        console.warn(`[MarketService] 수급 streak 조회 실패 (${code}):`, e?.message || e);
      }
    }

    const useLiveSessionProgress = Number.isFinite(explicitNowMs)
      || (process.env.AUTOSTOCK_TEST_MODE !== '1' && !pInfo?.isMock && !Array.isArray(pInfo?.candles));
    const sessionProgress = pInfo?.sessionProgress !== undefined
      ? Number(pInfo.sessionProgress)
      : (useLiveSessionProgress
        ? computeRegularSessionProgress(isUs ? 'US' : 'KR', Number.isFinite(explicitNowMs) ? explicitNowMs : Date.now())
        : 1.0);

    return enrichStockWithIndicators(
      {
        ...pInfo,
        code,
        symbol: code,
        name: stockMeta.name || pInfo?.stockName || code,
        market: isUs ? 'US' : 'KR',
        isFractional: stockMeta.isFractional !== undefined ? !!stockMeta.isFractional : !!pInfo?.isFractional,
        isMock: Boolean(pInfo?.isMock),
        isSyntheticCandles: Boolean(isSynthetic),
        current_price: currentPrice,
        price: currentPrice,
        change_pct: changeRate,
        usSessionAtQuote: isUs ? getUsMarketSessionStatus(new Date(nowMsForFlow)).session : undefined,
        open: resolvedOpen,
        high: resolvedHigh,
        low: resolvedLow,
        askPrice1: pInfo?.askPrice1 ?? null,
        bidPrice1: pInfo?.bidPrice1 ?? null,
        fetchedAt: pInfo?.fetchedAt ?? null,
        lastBarDate,
        volume: resolvedVolume,
        sessionProgress,
        ...(trackedVwap !== undefined ? { vwap: trackedVwap } : {}),
        isVwapApproximate: pInfo?.isVwapApproximate === true,
        currentPriceUsd: pInfo?.currentPriceUsd,
        exchangeRate: usdRate,
        candles,
        ...investorFlowFields,
      },
      candles
    );
  }

  /**
   * [Antigravity-Comment]
   * 국내(KRX) 및 미국(NASDAQ/NYSE) 장 개장·휴장·정규장 상태를 통합 조회합니다.
   * @returns {Promise<Object>} KR 상태 필드와 `kr`, `us` 하위 상태 객체를 포함한 시장 상태 정보
   */
  static async getMarketStatus() {
    const krStatus = kiwoomClient.getMarketStatus();
    const usStatus = await tossClient.getUsMarketStatus();
    return {
      ...krStatus,
      kr: krStatus,
      us: usStatus,
    };
  }

  /**
   * [Antigravity-Comment]
   * 현재 시장 국면(예: BULL/BEAR/SIDEWAYS 및 변동성 정보)을 키움 클라이언트로부터 조회합니다.
   * @returns {Promise<Object>} 시장 국면 분석 결과
   */
  static async getMarketRegime() {
    return await kiwoomClient.getMarketRegime();
  }

  /**
   * [Antigravity-Comment]
   * 키움·토스 API 연결 상태, 국내/미국 장 상태, 시장 국면을 묶어 헬스체크 리포트를 반환합니다.
   * @returns {Promise<{kiwoomHealth: Object, tossHealth: Object, marketStatus: Object, regimeInfo: Object}>}
   */
  static async getHealth() {
    const kiwoomHealth = await kiwoomClient.getApiHealth();
    const tossHealth = await tossClient.getApiHealth();
    const marketStatus = await MarketService.getMarketStatus();
    const regimeInfo = await kiwoomClient.getMarketRegime();

    return {
      kiwoomHealth,
      tossHealth,
      marketStatus,
      regimeInfo,
    };
  }

  /**
   * [Antigravity-Comment]
   * 자동매매 스캔 대상이 되는 전체 국내/미국 후보 종목 목록을 반환합니다.
   * @returns {Array<Object>} 후보 종목 메타 배열 (`ALL_CANDIDATE_STOCKS`)
   */
  static getCandidates() {
    return ALL_CANDIDATE_STOCKS;
  }

  /**
   * [Antigravity-Comment]
   * 종목 코드/티커 패턴으로 국내·미국 시장을 판별해 실시간 현재가를 조회하고 지표까지 결합해 반환합니다.
   *
   * @param {string} code 국내 6자리 종목코드 또는 미국 영문 티커
   * @returns {Promise<Object>} 보조지표가 포함된 통합 시세 객체
   */
  static async getCurrentPrice(code) {
    const isUsStock = /^[A-Za-z.]+$/.test(code);
    const rawInfo = isUsStock
      ? await tossClient.getCurrentPrice(code)
      : await kiwoomClient.getCurrentPrice(code);
    return await MarketService.buildEnrichedQuote(
      { code, name: rawInfo?.stockName || code, market: isUsStock ? 'US' : 'KR' },
      rawInfo
    );
  }

  /**
   * [Antigravity-Comment]
   * 토스증권 실계좌의 주문가능 예수금·보유 종목·총 평가자산을 조회합니다.
   * @returns {Promise<Object>} 토스 계좌 잔고 객체
   */
  static async getAccountBalance() {
    return await tossClient.getAccountBalance();
  }
}
