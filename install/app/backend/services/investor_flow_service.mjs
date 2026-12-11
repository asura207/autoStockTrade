/**
 * [Antigravity-Comment]
 * investor_flow_service.mjs - 외인·기관 수급(투자자별 순매수) 동기화 및 streak 계산 서비스
 *
 * [아키텍처 위치 및 역할]
 * - bot_02(외인·기관 듀얼 모멘텀)의 `inst_net_buy_streak` 실데이터 공급원.
 * - 키움 REST ka10060(종목별투자자기관별차트)으로 국내 종목의 일별 외국인/기관 순매수를 받아
 *   SQLite/PG `investor_daily_flows` 테이블에 쌓고, streak를 계산해 `MarketService.buildEnrichedQuote`에 주입한다.
 * - 장중 잠정치는 ka10060의 오늘 행(당일 누적, 마감 전에는 바뀔 수 있음)과
 *   ka10063(장중투자자별매매, 동시순매수 랭킹)으로 확인한다.
 *
 * [streak 정의]
 * - 확정 streak: 확정된 거래일(오늘보다 과거인 날, 또는 16:00 이후 받아 확정된 오늘)을 거슬러 올라가며
 *   외국인 순매수 > 0 **그리고** 기관 순매수 > 0인 날을 센다. 둘 중 하나라도 0 이하이거나 데이터가 없으면 거기서 멈춘다.
 * - 유효 streak: 확정 streak + (오늘 장중 잠정치로 외인·기관이 둘 다 순매수 중이면 1).
 *   오늘 한쪽이라도 순매도면 유효 streak는 확정 streak 그대로다 (오늘은 아직 끝나지 않았으므로 확정 streak를 깎지 않는다).
 * - 미국 종목은 키움에 투자자 수급 TR이 없어 데이터가 없고, bot_02는 그 종목에서 차단된다.
 *
 * [호출량]
 * - 일일 동기화: 국내 17종목 × 1회(장 마감 후 16:10) + 백필 시 종목당 최대 10페이지.
 * - 장중 잠정치: 확정 streak가 `min_inst_streak - 1`(기본 2)인 종목만 15분마다 1회씩. 그 외 종목은 오늘 흐름이
 *   진입 여부를 바꿀 수 없으므로 호출하지 않는다. ka10063 랭킹은 갱신당 1회(외국인 기준).
 * - 7초 시세 루프에서는 API를 호출하지 않는다. `buildEnrichedQuote`는 DB/메모리 캐시만 읽는다.
 *
 * [주요 의존 모듈]
 * - `../db/index.mjs` (`getDb`): `investor_daily_flows` 영속 저장/조회
 * - `../common/kiwoom_client.mjs`: ka10060/ka10063 호출 (클라이언트는 호출부가 주입한다 — 싱글턴 rate limiter 공유 목적)
 */

import { getDb } from '../db/index.mjs';
import { TOP_KR_STOCKS } from '../common/kiwoom_client.mjs';

// [Antigravity-Comment] 장중 잠정치 메모리 캐시: code -> { date, bothBuy, source, fetchedAtMs }
// - ka10060 오늘 행이 없을 때 ka10063 동시순매수 랭킹으로만 확인된 경우를 담는다.
// - DB에는 금액이 없는 잠정치를 저장하지 않으므로 메모리로만 유지하고, 날짜가 바뀌면 무효다.
const provisionalCache = new Map();

// [Antigravity-Comment] 장중 잠정치 갱신 간격: 15분. 7초 루프에서 매번 호출하지 않는다.
export const INTRADAY_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
// [Antigravity-Comment] 백필 목표 거래일 수: 60일. ka10060 페이지당 행 수는 미정이므로 최대 10페이지까지 이어받는다.
export const BACKFILL_TARGET_TRADING_DAYS = 60;

/** 테스트 전용: 메모리 캐시 초기화 */
export function clearInvestorFlowMemoryCacheForTest() {
  provisionalCache.clear();
}

/**
 * KST 기준 YYYYMMDD 문자열을 반환한다.
 * @param {number} [nowMs=Date.now()] 기준 시각
 * @returns {string} `YYYYMMDD`
 */
export function getTodayKstDateStr(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(nowMs)).replace(/-/g, '');
}

/**
 * KST 기준 요일/시각을 반환한다.
 * @param {number} [nowMs=Date.now()] 기준 시각
 * @returns {{ weekday: string, hour: number, minute: number, dateStr: string }}
 */
export function getKstParts(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(new Date(nowMs));
  const partMap = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const rawHour = Number(partMap.hour);
  return {
    weekday: partMap.weekday,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(partMap.minute),
    dateStr: `${partMap.year}-${partMap.month}-${partMap.day}`,
  };
}

/** 국내 정규장(평일 09:00~15:30 KST) 여부 */
export function isKrRegularSession(nowMs = Date.now()) {
  const { weekday, hour, minute } = getKstParts(nowMs);
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const mins = hour * 60 + minute;
  return mins >= 9 * 60 && mins < 15 * 60 + 30;
}

/** 장 마감 후 수급 확정 시각(16:00 KST) 이후 여부. 마감 15:30 + 30분 집계 여유를 둔다. */
export function isAfterKrCloseFinalization(nowMs = Date.now()) {
  const { hour, minute } = getKstParts(nowMs);
  return hour * 60 + minute >= 16 * 60;
}

/**
 * 확정 streak 계산용 기준일(exclusive)을 반환한다.
 * - 16:00 이전이면 오늘은 아직 확정 전이므로 기준일은 오늘 (오늘 행 제외).
 * - 16:00 이후이면 오늘도 확정됐으므로 기준일은 내일 (오늘 행 포함).
 */
export function getFinalizedUpToDateExclusive(nowMs = Date.now()) {
  if (!isAfterKrCloseFinalization(nowMs)) return getTodayKstDateStr(nowMs);
  return getTodayKstDateStr(nowMs + 24 * 60 * 60 * 1000);
}

/** 날짜 입력을 YYYYMMDD 8자리로 정규화한다. 실패하면 ''를 반환한다. */
export function normalizeTradeDate(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '').slice(0, 8);
  return /^\d{8}$/.test(digits) ? digits : '';
}

/**
 * 수급 행을 DB에 저장한다.
 * - `trade_date < 오늘`인 행은 확정(`is_finalized=1`), 오늘 행은 16:00 이후에만 확정, 그 전에는 잠정(`0`)이다.
 * - 확정 행을 잠정치로 덮어쓰지 않는다 (`ON CONFLICT ... WHERE excluded.is_finalized >= 기존값`).
 * @param {string} symbol 종목코드
 * @param {Array<object>} rows 정규화 행 (`normalizeInvestorFlowRows` 결과)
 * @param {object} [options={}] `{ nowMs, dbOverride }`
 * @returns {number} 저장/갱신된 행 수
 */
export function saveInvestorFlows(symbol, rows = [], options = {}) {
  const code = String(symbol || '').trim();
  if (!code || !Array.isArray(rows) || rows.length === 0) return 0;
  const db = options.dbOverride || getDb();
  if (!db) return 0;
  const todayKst = getTodayKstDateStr(options.nowMs ?? Date.now());
  const finalizedToday = isAfterKrCloseFinalization(options.nowMs ?? Date.now());
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  let saved = 0;
  const stmt = db.prepare(`
    INSERT INTO investor_daily_flows
      (symbol, trade_date, foreign_net_amt, institution_net_amt, individual_net_amt, etc_corp_net_amt, is_finalized, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'ka10060', ?)
    ON CONFLICT (symbol, trade_date) DO UPDATE SET
      foreign_net_amt = excluded.foreign_net_amt,
      institution_net_amt = excluded.institution_net_amt,
      individual_net_amt = excluded.individual_net_amt,
      etc_corp_net_amt = excluded.etc_corp_net_amt,
      is_finalized = excluded.is_finalized,
      source = excluded.source,
      updated_at = excluded.updated_at
    WHERE excluded.is_finalized >= investor_daily_flows.is_finalized
  `);
  for (const row of rows) {
    const tradeDate = normalizeTradeDate(row?.trade_date);
    if (!tradeDate) continue;
    const isFinalized = tradeDate < todayKst || (tradeDate === todayKst && finalizedToday) ? 1 : 0;
    const info = stmt.run(
      code,
      tradeDate,
      Number.isFinite(row.foreign_net_amt) ? row.foreign_net_amt : null,
      Number.isFinite(row.institution_net_amt) ? row.institution_net_amt : null,
      Number.isFinite(row.individual_net_amt) ? row.individual_net_amt : null,
      Number.isFinite(row.etc_corp_net_amt) ? row.etc_corp_net_amt : null,
      isFinalized,
      nowIso,
    );
    if (info?.changes > 0) saved += 1;
  }
  return saved;
}

/** null/undefined/빈 문자열을 0으로 오인하지 않는 엄격한 숫자 파서 */
function parseStrictFinite(val) {
  if (val === null || val === undefined || val === '') return NaN;
  const num = Number(val);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * 종목의 수급 행을 거래일 내림차순으로 조회한다.
 * @param {string} symbol 종목코드
 * @param {object} [options={}] `{ limit: 90, beforeDate, dbOverride }`
 * @returns {Array<object>} `{ trade_date, foreign_net_amt, institution_net_amt, individual_net_amt, etc_corp_net_amt, is_finalized }`
 */
export function loadInvestorFlows(symbol, options = {}) {
  const code = String(symbol || '').trim();
  if (!code) return [];
  const db = options.dbOverride || getDb();
  if (!db) return [];
  const limit = Math.max(1, Math.min(365, Number(options.limit) || 90));
  const beforeDate = options.beforeDate ? normalizeTradeDate(options.beforeDate) : '';
  try {
    if (beforeDate) {
      return db.prepare(`
        SELECT trade_date, foreign_net_amt, institution_net_amt, individual_net_amt, etc_corp_net_amt, is_finalized
        FROM investor_daily_flows
        WHERE symbol = ? AND trade_date < ?
        ORDER BY trade_date DESC
        LIMIT ?
      `).all(code, beforeDate, limit);
    }
    return db.prepare(`
      SELECT trade_date, foreign_net_amt, institution_net_amt, individual_net_amt, etc_corp_net_amt, is_finalized
      FROM investor_daily_flows
      WHERE symbol = ?
      ORDER BY trade_date DESC
      LIMIT ?
    `).all(code, limit);
  } catch (e) {
    console.warn(`[InvestorFlow] 수급 조회 실패 (${code}):`, e.message);
    return [];
  }
}

/**
 * 거래일 내림차순 행에서 확정 streak를 계산한다.
 * - 기준일(`upToDate`, exclusive)보다 과거인 행만 본다. 가장 최근 행부터 거슬러 올라가며
 *   외국인 > 0 **그리고** 기관 > 0인 날을 세고, 한쪽이라도 0 이하이거나 값이 없으면 멈춘다.
 * - 행이 아예 없으면 `null`(데이터 없음)을 반환한다. 0과 null을 구분해야 bot_02가 차단되기 때문이다.
 * @param {Array<object>} rowsDesc 거래일 내림차순 행
 * @param {string} upToDateExclusive 기준일 YYYYMMDD (이 날짜보다 과거만 본다)
 * @returns {number|null} 확정 streak 일수, 행이 없으면 null
 */
export function computeStreakFromRows(rowsDesc, upToDateExclusive) {
  if (!Array.isArray(rowsDesc) || rowsDesc.length === 0) return null;
  const upTo = normalizeTradeDate(upToDateExclusive);
  if (!upTo) return null;
  let streak = 0;
  let seen = false;
  for (const row of rowsDesc) {
    const tradeDate = normalizeTradeDate(row?.trade_date);
    if (!tradeDate || tradeDate >= upTo) continue;
    seen = true;
    const foreign = parseStrictFinite(row?.foreign_net_amt);
    const institution = parseStrictFinite(row?.institution_net_amt);
    if (!Number.isFinite(foreign) || !Number.isFinite(institution)) break;
    if (foreign > 0 && institution > 0) {
      streak += 1;
    } else {
      break;
    }
  }
  return seen ? streak : null;
}

/** 확정 streak: 확정 행(`is_finalized=1`)만으로, 기준일(exclusive)보다 과거인 날을 세어 계산한다. */
export function computeFinalizedStreak(rowsDesc, upToDateExclusive) {
  const finalized = (Array.isArray(rowsDesc) ? rowsDesc : []).filter((r) => Number(r?.is_finalized) === 1);
  return computeStreakFromRows(finalized, upToDateExclusive);
}

/**
 * 백테스트용: 특정 날짜 기준 streak를 계산한다.
 * - 리플레이 날짜(`asOfDate`)보다 과거인 행만 본다. 그 시점에는 이미 확정된 과거 데이터이므로
 *   `is_finalized` 플래그는 보지 않는다.
 * @param {string} symbol 종목코드
 * @param {string} asOfDate 기준일 (YYYYMMDD 또는 YYYY-MM-DD)
 * @param {object} [options={}] `{ dbOverride }`
 * @returns {number|null} streak 일수, 데이터 없으면 null
 */
export function getInvestorStreakAsOf(symbol, asOfDate, options = {}) {
  const asOf = normalizeTradeDate(asOfDate);
  if (!asOf) return null;
  const rows = loadInvestorFlows(symbol, { limit: 90, beforeDate: asOf, dbOverride: options.dbOverride });
  return computeStreakFromRows(rows, asOf);
}

/**
 * 종목의 현재 유효 streak를 계산한다 (DB + 장중 잠정치).
 * - 확정 streak는 DB의 확정 행으로, 장중 잠정치는 오늘 행(ka10060 잠정) 또는 메모리 캐시(ka10063 확인)로 본다.
 * - 데이터가 전혀 없으면 `null`을 반환해 호출부가 필드를 채우지 않게 한다 (bot_02는 차단된다).
 * @param {string} symbol 종목코드
 * @param {object} [options={}] `{ nowMs, dbOverride }`
 * @returns {object|null} `{ finalizedStreak, effectiveStreak, provisional, foreignTodayAmt, institutionTodayAmt, lastFinalizedDate, lastFlowDate }`
 */
export function getEffectiveInvestorStreak(symbol, options = {}) {
  const code = String(symbol || '').trim();
  if (!code) return null;
  const nowMs = options.nowMs ?? Date.now();
  const todayKst = getTodayKstDateStr(nowMs);
  const rows = loadInvestorFlows(code, { limit: 90, dbOverride: options.dbOverride });
  if (rows.length === 0) return null;
  // 16:00 이후면 오늘 확정 행도 확정 streak에 포함된다.
  const finalizedStreak = computeFinalizedStreak(rows, getFinalizedUpToDateExclusive(nowMs));
  if (finalizedStreak === null) return null;
  const todayRow = rows.find((r) => normalizeTradeDate(r?.trade_date) === todayKst);
  const todayFinalized = Number(todayRow?.is_finalized) === 1;
  const cached = provisionalCache.get(code);
  const cacheValid = cached && cached.date === todayKst;
  const foreignToday = parseStrictFinite(todayRow?.foreign_net_amt);
  const institutionToday = parseStrictFinite(todayRow?.institution_net_amt);
  const hasTodayAmounts = Number.isFinite(foreignToday) && Number.isFinite(institutionToday);
  const todayBothBuyFromRow = hasTodayAmounts && foreignToday > 0 && institutionToday > 0;
  // 오늘이 이미 확정됐으면 잠정치 +1을 하지 않는다 (확정 streak에 이미 포함됨).
  // ka10060 오늘 행에 실제 금액이 존재하면(순매도 전환 포함) 이를 우선하며, 이전 ka10063 캐시로 덮어쓰지 않는다.
  const todayBothBuy = !todayFinalized && (hasTodayAmounts ? todayBothBuyFromRow : Boolean(cacheValid && cached.bothBuy));
  const provisional = todayBothBuy;
  const lastFinalizedRow = rows.find((r) => Number(r?.is_finalized) === 1);
  return {
    symbol: code,
    finalizedStreak,
    effectiveStreak: finalizedStreak + (todayBothBuy ? 1 : 0),
    provisional,
    provisionalSource: provisional ? (todayBothBuyFromRow ? 'ka10060' : (cacheValid && cached.bothBuy ? cached.source : null)) : null,
    foreignTodayAmt: Number.isFinite(foreignToday) ? foreignToday : null,
    institutionTodayAmt: Number.isFinite(institutionToday) ? institutionToday : null,
    lastFinalizedDate: lastFinalizedRow ? normalizeTradeDate(lastFinalizedRow.trade_date) : null,
    lastFlowDate: normalizeTradeDate(rows[0]?.trade_date),
  };
}

/**
 * 국내 종목들의 수급을 ka10060으로 동기화한다.
 * - 종목당 1회 호출로 과거 여러 거래일이 오므로, 백필이 아니면 3페이지만 받아도 충분하다.
 * - 백필(`backfillDays > 0`)이면 목표 거래일 수에 도달하거나 10페이지까지 이어받는다.
 * - 토큰이 없으면 API를 호출하지 않고 `{ synced: 0, reason: 'NO_TOKEN' }`을 반환한다.
 * @param {object} [options={}] `{ codes, kiwoomClient, nowMs, backfillDays, dbOverride }`
 * @returns {Promise<object>} `{ synced, failed, rowsSaved, codesWithData, reason? }`
 */
export async function syncInvestorFlows(options = {}) {
  const codes = Array.isArray(options.codes) && options.codes.length > 0
    ? options.codes
    : TOP_KR_STOCKS.map((s) => s.code);
  const client = options.kiwoomClient || null;
  if (!client || typeof client.fetchInvestorFlowChart !== 'function') {
    return { synced: 0, failed: codes.length, rowsSaved: 0, codesWithData: 0, reason: 'NO_CLIENT' };
  }
  const nowMs = options.nowMs ?? Date.now();
  const backfillDays = Math.max(0, Number(options.backfillDays) || 0);
  const maxPages = backfillDays > 0 ? 10 : 3;
  const todayKst = getTodayKstDateStr(nowMs);
  let synced = 0;
  let failed = 0;
  const failedSymbols = [];
  let rowsSaved = 0;
  let codesWithData = 0;
  for (const code of codes) {
    try {
      const rows = await client.fetchInvestorFlowChart(code, { asOfDate: todayKst, maxPages });
      if (!rows || rows.length === 0) {
        failed += 1;
        failedSymbols.push(code);
        continue;
      }
      const saved = saveInvestorFlows(code, rows, { nowMs, dbOverride: options.dbOverride });
      rowsSaved += saved;
      synced += 1;
      if (backfillDays > 0) {
        const distinctDates = new Set(rows.map((r) => normalizeTradeDate(r?.trade_date)).filter(Boolean)).size;
        if (distinctDates < backfillDays) {
          console.warn(`[InvestorFlow] 백필 목표 미달 (${code}): ${distinctDates}거래일 / 목표 ${backfillDays}일 (ka10060 페이지 한도 도달 가능)`);
        }
      }
      codesWithData += 1;
    } catch (e) {
      failed += 1;
      failedSymbols.push(code);
      console.warn(`[InvestorFlow] 수급 동기화 실패 (${code}):`, e?.message || e);
    }
  }
  if (failedSymbols.length > 0) {
    console.warn(`[InvestorFlow] 수급 동기화 부분 실패 종목 (${failedSymbols.length}건): ${failedSymbols.join(', ')}`);
  }
  return { synced, failed, failedSymbols, rowsSaved, codesWithData };
}

/**
 * 장중 잠정치를 갱신한다.
 * - 국내 정규장(09:00~15:30 KST)에만 동작하고, 그 외 시간에는 아무것도 하지 않는다.
 * - 확정 streak가 `minStreak - 1`(기본 2)인 종목만 대상으로 한다. 그 외 종목은 오늘 흐름이
 *   진입 여부를 바꿀 수 없으므로 API를 호출하지 않는다.
 * - 대상 종목마다 ka10060 1페이지를 받아 오늘 행을 잠정치로 저장한다.
 * - ka10063 동시순매수 랭킹을 1회 받아, ka10060 오늘 행이 없는 대상 종목이 랭킹에 있으면
 *   메모리 캐시에 잠정치 양매수를 기록한다 (금액이 없어 DB에는 저장하지 않는다).
 * @param {object} [options={}] `{ codes, kiwoomClient, nowMs, minStreak, dbOverride }`
 * @returns {Promise<object>} `{ refreshed, skipped, reason? }`
 */
export async function refreshIntradayProvisional(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  if (!isKrRegularSession(nowMs)) return { refreshed: 0, skipped: 0, reason: 'OUTSIDE_SESSION' };
  const client = options.kiwoomClient || null;
  if (!client || typeof client.fetchInvestorFlowChart !== 'function') {
    return { refreshed: 0, skipped: 0, reason: 'NO_CLIENT' };
  }
  const codes = Array.isArray(options.codes) && options.codes.length > 0
    ? options.codes
    : TOP_KR_STOCKS.map((s) => s.code);
  const minStreak = Math.max(1, Number(options.minStreak) || 3);
  const todayKst = getTodayKstDateStr(nowMs);
  const candidates = [];
  for (const code of codes) {
    const rows = loadInvestorFlows(code, { limit: 90, dbOverride: options.dbOverride });
    const finalized = computeFinalizedStreak(rows, getFinalizedUpToDateExclusive(nowMs));
    if (finalized === minStreak - 1) candidates.push(code);
  }
  if (candidates.length === 0) return { refreshed: 0, skipped: codes.length, reason: 'NO_CANDIDATES' };

  let refreshed = 0;
  for (const code of candidates) {
    try {
      const rows = await client.fetchInvestorFlowChart(code, { asOfDate: todayKst, maxPages: 1 });
      if (rows && rows.length > 0) {
        saveInvestorFlows(code, rows, { nowMs, dbOverride: options.dbOverride });
        // ka10060 오늘 행에 실제 수급 금액이 들어왔으면 stale ka10063 메모리 캐시를 제거한다.
        const todayInResp = rows.find((r) => normalizeTradeDate(r?.trade_date) === todayKst);
        if (todayInResp
          && Number.isFinite(parseStrictFinite(todayInResp.foreign_net_amt))
          && Number.isFinite(parseStrictFinite(todayInResp.institution_net_amt))) {
          provisionalCache.delete(code);
        }
        refreshed += 1;
      }
    } catch (e) {
      console.warn(`[InvestorFlow] 장중 잠정치 갱신 실패 (${code}):`, e?.message || e);
    }
  }
  // ka10063 동시순매수 랭킹으로 교차 확인 (1회 호출, 외국인 기준 + 동시순매수 필터)
  try {
    if (typeof client.fetchIntradayInvestorRanking === 'function') {
      const ranking = await client.fetchIntradayInvestorRanking({ investor: '6', simultaneous: true });
      if (ranking) {
        for (const code of candidates) {
          const rankAmt = ranking.get(code);
          if (!Number.isFinite(rankAmt) || rankAmt <= 0) continue;
          const rows = loadInvestorFlows(code, { limit: 5, dbOverride: options.dbOverride });
          const todayRow = rows.find((r) => normalizeTradeDate(r?.trade_date) === todayKst);
          const hasTodayAmounts = todayRow
            && Number.isFinite(parseStrictFinite(todayRow.foreign_net_amt))
            && Number.isFinite(parseStrictFinite(todayRow.institution_net_amt));
          if (!hasTodayAmounts) {
            provisionalCache.set(code, { date: todayKst, bothBuy: true, source: 'ka10063', fetchedAtMs: nowMs });
          }
        }
      }
    }
  } catch (e) {
    console.warn('[InvestorFlow] 장중 랭킹 교차 확인 실패:', e?.message || e);
  }
  return { refreshed, skipped: codes.length - candidates.length };
}
