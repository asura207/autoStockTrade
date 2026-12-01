/**
 * [Antigravity-Comment]
 * @file dividend_service.mjs
 * @description
 * 해외주식 배당 이력의 최초(`2026-01-01 ~ 오늘`) 및 증분(`lastSyncDate ~ 오늘`) 수동 동기화,
 * 50건 단위 서버 사이드 페이징 게시판 조회, 1월~12월 월별 배당금 시계열 집계를 담당하는 비즈니스 서비스입니다.
 *
 * [핵심 정책]
 * - `getOverseasDividendsBoard` 및 `getMonthlyDividendSeries`는 오직 DB만 조회하며 키움 REST API를 절대 자동 호출하지 않습니다.
 * - `syncOverseasDividends`는 사용자가 수동 동기화 버튼을 클릭했을 때만 실행되며 인메모리 뮤텍스(`isDividendSyncing`)로 중복 요청(409)을 차단합니다.
 */
import { getDb, runTransaction, safeNum } from '../db/index.mjs';
import { syncOverseasDividendsDualDb } from '../db/pg_sync.mjs';
import { fetchOverseasDividendHistory } from '../common/kiwoom_client.mjs';

/** [Antigravity-Comment] 수동 동기화 중복 실행 방지 인메모리 락 */
let isDividendSyncing = false;

/**
 * [Antigravity-Comment]
 * 한국 표준시(KST, `Asia/Seoul`) 기준 오늘 날짜(`YYYY-MM-DD`)를 반환합니다.
 */
export function getKstTodayDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * [Antigravity-Comment]
 * 한국 표준시(KST, `Asia/Seoul`) 기준 현재 일시(`YYYY-MM-DD HH:mm:ss`) 문자열을 반환합니다.
 */
export function getKstDateTimeString(now = new Date()) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now)) {
    parts[p.type] = p.value;
  }
  const hh = String(parseInt(parts.hour || '0', 10) % 24).padStart(2, '0');
  return `${parts.year}-${parts.month}-${parts.day} ${hh}:${parts.minute}:${parts.second}`;
}

/**
 * [Antigravity-Comment]
 * 현재 진행 중인 배당 동기화 락 상태를 조회합니다.
 */
export function isDividendSyncInProgress() {
  return isDividendSyncing;
}

/**
 * [Antigravity-Comment]
 * DB에 저장된 배당 지급 연도 목록과 현재(조회일 KST 기준) 연도를 합쳐 내림차순 배열로 반환합니다.
 */
export function getAvailableDividendYears(database = null, currentYear = getKstTodayDate().slice(0, 4)) {
  const db = database || getDb();
  const yearSet = new Set([String(currentYear)]);
  try {
    const rows = db
      .prepare(`
        SELECT DISTINCT SUBSTR(pay_date, 1, 4) AS pay_year
        FROM overseas_dividends
        WHERE pay_date IS NOT NULL AND LENGTH(pay_date) >= 4
        ORDER BY pay_year DESC
      `)
      .all();
    for (const r of rows) {
      const yr = String(r.pay_year || '').trim();
      if (/^\d{4}$/.test(yr)) {
        yearSet.add(yr);
      }
    }
  } catch (_) {}
  return Array.from(yearSet).sort((a, b) => b.localeCompare(a));
}

/**
 * [Antigravity-Comment]
 * 지정 연도(`safeYear`)에 배당 입금 이력이 존재하는 종목(티커) 목록을 오름차순으로 반환합니다.
 */
export function getAvailableTickersByYear(database = null, safeYear = getKstTodayDate().slice(0, 4)) {
  const db = database || getDb();
  try {
    const rows = db
      .prepare(`
        SELECT
          ticker,
          MAX(stock_name) AS stock_name,
          COUNT(*) AS pay_count
        FROM overseas_dividends
        WHERE pay_date LIKE ?
        GROUP BY ticker
        ORDER BY ticker ASC
      `)
      .all(`${safeYear}-%`);
    return rows
      .filter((r) => r && r.ticker)
      .map((r) => ({
        ticker: String(r.ticker).trim().toUpperCase(),
        stockName: String(r.stock_name || r.ticker).trim(),
        count: Number(r.pay_count || 0),
      }));
  } catch (_) {
    return [];
  }
}

/**
 * [Antigravity-Comment]
 * 키움 REST API로부터 해외주식 배당 이력을 수동 동기화하여 DB에 UPSERT합니다.
 * - 최초 동기화(`lastSyncDate` 미존재 또는 `overseas_dividends` 행 수 0): `'2025-01-01' ~ 오늘(KST)`
 * - 이후 증분 동기화: `lastSyncDate ~ 오늘(KST)` (`unique_key` 충돌 시 안전 갱신하여 중복 원천 차단)
 * - 선택적 구간 동기화(`customStartDate` / `customEndDate`): 과거 연도 보강 조회 시 기존 최신 `lastSyncDate`를 후퇴시키지 않고 보존
 *
 * @param {Object} [options={}]
 * @param {Function|null} [options.fetcherOverride=null] - 단위 테스트용 커스텀 배당 조회 함수
 * @param {string|null} [options.todayOverride=null] - 단위 테스트용 KST 기준일(`YYYY-MM-DD`) 오버라이드
 * @param {string|null} [options.customStartDate=null] - 수동 지정 시작일 (`YYYY-MM-DD`)
 * @param {string|null} [options.customEndDate=null] - 수동 지정 종료일 (`YYYY-MM-DD`)
 * @returns {Promise<Object>}
 */
export async function syncOverseasDividends({
  fetcherOverride = null,
  todayOverride = null,
  customStartDate = null,
  customEndDate = null,
} = {}) {
  if (isDividendSyncing) {
    const err = new Error('이미 해외 주식 배당 이력 동기화가 진행 중입니다. 잠시만 기다려주세요.');
    err.statusCode = 409;
    throw err;
  }

  isDividendSyncing = true;
  try {
    const db = getDb();
    const settingRow = db
      .prepare("SELECT value FROM system_settings WHERE key = 'overseas_dividend_last_sync_date'")
      .get();
    const prevLastSyncDate = String(settingRow?.value || '').trim();

    const countRow = db
      .prepare('SELECT COUNT(*) AS total_count FROM overseas_dividends')
      .get();
    const existingRowCount = Number(countRow?.total_count || 0);

    const hasCustomRange = Boolean(customStartDate && customEndDate);
    const isInitial = !prevLastSyncDate || existingRowCount === 0;
    const syncType = hasCustomRange ? 'BACKFILL' : isInitial ? 'INITIAL' : 'INCREMENTAL';
    const endDate = hasCustomRange ? String(customEndDate).trim() : (todayOverride || getKstTodayDate());
    let startDate = hasCustomRange
      ? String(customStartDate).trim()
      : isInitial
      ? '2025-01-01'
      : prevLastSyncDate;
    if (startDate > endDate) {
      startDate = endDate;
    }
    const nextLastSyncDate = prevLastSyncDate && prevLastSyncDate > endDate
      ? prevLastSyncDate
      : endDate;

    const fetcher = typeof fetcherOverride === 'function' ? fetcherOverride : fetchOverseasDividendHistory;
    const fetchedRows = await fetcher({ startDate, endDate });
    const safeRows = Array.isArray(fetchedRows) ? fetchedRows : [];

    const lastSyncAt = getKstDateTimeString();
    const nowIso = new Date().toISOString();

    const { insertedCount, updatedCount, persistedRows } = runTransaction((maybeTxDb) => {
      const txDb = maybeTxDb || db;
      const findExistingStmt = txDb.prepare(
        'SELECT id FROM overseas_dividends WHERE unique_key = ?'
      );
      const upsertStmt = txDb.prepare(`
        INSERT INTO overseas_dividends (
          unique_key, pay_date, pay_month, ticker, stock_name, currency,
          shares, dividend_per_share, gross_amount, tax_amount, net_amount,
          fx_rate, net_amount_krw, raw_json, synced_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (unique_key) DO UPDATE SET
          pay_date = EXCLUDED.pay_date,
          pay_month = EXCLUDED.pay_month,
          ticker = EXCLUDED.ticker,
          stock_name = EXCLUDED.stock_name,
          currency = EXCLUDED.currency,
          shares = EXCLUDED.shares,
          dividend_per_share = EXCLUDED.dividend_per_share,
          gross_amount = EXCLUDED.gross_amount,
          tax_amount = EXCLUDED.tax_amount,
          net_amount = EXCLUDED.net_amount,
          fx_rate = EXCLUDED.fx_rate,
          net_amount_krw = EXCLUDED.net_amount_krw,
          raw_json = EXCLUDED.raw_json,
          synced_at = EXCLUDED.synced_at
      `);

      let inserted = 0;
      let updated = 0;
      const preparedForDualSync = [];

      for (const item of safeRows) {
        const uniqueKey = String(item.unique_key || '').trim();
        const payDate = String(item.pay_date || '').trim();
        if (!uniqueKey || !payDate) continue;

        const payMonth = String(item.pay_month || payDate.slice(0, 7));
        const ticker = String(item.ticker || 'UNKNOWN').trim().toUpperCase();
        const stockName = String(item.stock_name || ticker).trim();
        const currency = String(item.currency || 'USD').trim().toUpperCase();
        const shares = safeNum(item.shares, 0);
        const dividendPerShare = safeNum(item.dividend_per_share, 0);
        const grossAmount = safeNum(item.gross_amount, 0);
        const taxAmount = safeNum(item.tax_amount, 0);
        const netAmount = safeNum(item.net_amount, 0);
        const fxRate = safeNum(item.fx_rate, 0);
        const netAmountKrw = Math.round(safeNum(item.net_amount_krw, 0));
        const rawJson = typeof item.raw_json === 'string'
          ? item.raw_json
          : JSON.stringify(item.raw_json || {});

        const existing = findExistingStmt.get(uniqueKey);
        upsertStmt.run(
          uniqueKey,
          payDate,
          payMonth,
          ticker,
          stockName,
          currency,
          shares,
          dividendPerShare,
          grossAmount,
          taxAmount,
          netAmount,
          fxRate,
          netAmountKrw,
          rawJson,
          lastSyncAt,
          lastSyncAt
        );

        if (existing) {
          updated += 1;
        } else {
          inserted += 1;
        }

        preparedForDualSync.push({
          unique_key: uniqueKey,
          pay_date: payDate,
          pay_month: payMonth,
          ticker,
          stock_name: stockName,
          currency,
          shares,
          dividend_per_share: dividendPerShare,
          gross_amount: grossAmount,
          tax_amount: taxAmount,
          net_amount: netAmount,
          fx_rate: fxRate,
          net_amount_krw: netAmountKrw,
          raw_json: rawJson,
          synced_at: lastSyncAt,
          created_at: lastSyncAt,
        });
      }

      const upsertSettingStmt = txDb.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET
          value = EXCLUDED.value,
          updated_at = EXCLUDED.updated_at
      `);
      upsertSettingStmt.run('overseas_dividend_last_sync_date', nextLastSyncDate, nowIso);
      upsertSettingStmt.run('overseas_dividend_last_sync_at', lastSyncAt, nowIso);

      return {
        insertedCount: inserted,
        updatedCount: updated,
        persistedRows: preparedForDualSync,
      };
    });

    // USE_POSTGRES=true 환경일 때만 PostgreSQL <-> SQLite 페일오버 동기화 수행 (USE_POSTGRES=false 시 0회 연결 즉시 스킵)
    await syncOverseasDividendsDualDb({
      rows: persistedRows,
      lastSyncDate: nextLastSyncDate,
      lastSyncAt,
    });

    return {
      syncType,
      startDate,
      endDate,
      fetchedCount: safeRows.length,
      insertedCount,
      updatedCount,
      lastSyncDate: nextLastSyncDate,
      lastSyncAt,
    };
  } finally {
    isDividendSyncing = false;
  }
}

/**
 * [Antigravity-Comment]
 * DB에 저장된 해외주식 배당 이력을 50건 단위 서버 사이드 페이징 및 요약 지표와 함께 반환합니다.
 * 외부 브로커 API를 절대 호출하지 않고 오직 DB만 조회합니다.
 *
 * @param {Object} [params={}]
 * @param {string} [params.year='2026']
 * @param {number|string} [params.page=1]
 * @param {number|string} [params.pageSize=50]
 * @param {string} [params.search='']
 * @returns {Object}
 */
export function getOverseasDividendsBoard({
  year = '',
  page = 1,
  pageSize = 50,
  search = '',
  ticker = '',
} = {}) {
  const db = getDb();
  const todayKst = getKstTodayDate();
  const currentYear = todayKst.slice(0, 4);
  const safeYear = /^\d{4}$/.test(String(year || '').trim()) ? String(year).trim() : currentYear;
  const rawPage = parseInt(String(page || '1'), 10);
  const rawPageSize = parseInt(String(pageSize || '50'), 10);
  const safePage = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
  const safePageSize = Math.max(1, Math.min(100, Number.isFinite(rawPageSize) ? rawPageSize : 50));
  const offset = (safePage - 1) * safePageSize;
  const trimmedSearch = String(search || '').trim();
  const normalizedTicker = String(ticker || '').trim().toUpperCase();

  let whereClause = 'pay_date LIKE ?';
  const filterParams = [`${safeYear}-%`];

  if (normalizedTicker) {
    whereClause += ' AND UPPER(ticker) = ?';
    filterParams.push(normalizedTicker);
  }

  if (trimmedSearch) {
    whereClause += ' AND (UPPER(ticker) LIKE ? OR LOWER(stock_name) LIKE LOWER(?))';
    filterParams.push(`%${trimmedSearch.toUpperCase()}%`, `%${trimmedSearch}%`);
  }

  const aggRow = db
    .prepare(`
      SELECT
        COUNT(*) AS total_count,
        COALESCE(SUM(gross_amount), 0) AS total_gross_usd,
        COALESCE(SUM(tax_amount), 0) AS total_tax_usd,
        COALESCE(SUM(net_amount), 0) AS total_net_usd,
        COALESCE(SUM(net_amount_krw), 0) AS total_net_krw,
        COUNT(DISTINCT pay_month) AS active_month_count
      FROM overseas_dividends
      WHERE ${whereClause}
    `)
    .get(...filterParams);

  const totalCount = Number(aggRow?.total_count || 0);
  const totalPages = Math.max(1, Math.ceil(totalCount / safePageSize));

  const rows = db
    .prepare(`
      SELECT
        id, unique_key, pay_date, pay_month, ticker, stock_name, currency,
        shares, dividend_per_share, gross_amount, tax_amount, net_amount,
        fx_rate, net_amount_krw, synced_at, created_at
      FROM overseas_dividends
      WHERE ${whereClause}
      ORDER BY pay_date DESC, id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...filterParams, safePageSize, offset);

  const items = rows.map((r, idx) => ({
    id: Number(r.id),
    row_no: Math.max(1, totalCount - (offset + idx)),
    unique_key: r.unique_key,
    pay_date: r.pay_date,
    pay_month: r.pay_month,
    ticker: r.ticker,
    stock_name: r.stock_name,
    currency: r.currency || 'USD',
    shares: safeNum(r.shares, 0),
    dividend_per_share: safeNum(r.dividend_per_share, 0),
    gross_amount: safeNum(r.gross_amount, 0),
    tax_amount: safeNum(r.tax_amount, 0),
    net_amount: safeNum(r.net_amount, 0),
    fx_rate: safeNum(r.fx_rate, 0),
    net_amount_krw: Math.round(safeNum(r.net_amount_krw, 0)),
    synced_at: r.synced_at || '',
    created_at: r.created_at || '',
  }));

  // 연도별 경과 월수 산출 (당해 연도면 현재 KST 월 1~12, 과거 연도면 12)
  const currentMonthNum = Math.max(1, Math.min(12, parseInt(todayKst.slice(5, 7), 10) || 1));
  const elapsedMonths = safeYear === currentYear
    ? currentMonthNum
    : safeYear < currentYear
    ? 12
    : 1;
  const activeMonthCount = Number(aggRow?.active_month_count || 0);

  const totalGrossUsd = Number(safeNum(aggRow?.total_gross_usd, 0).toFixed(4));
  const totalTaxUsd = Number(safeNum(aggRow?.total_tax_usd, 0).toFixed(4));
  const totalNetUsd = Number(safeNum(aggRow?.total_net_usd, 0).toFixed(4));
  const totalNetKrw = Math.round(safeNum(aggRow?.total_net_krw, 0));

  const avgDivisor = totalCount > 0 ? elapsedMonths : 0;
  const avgMonthlyNetUsd = avgDivisor > 0 ? Number((totalNetUsd / avgDivisor).toFixed(2)) : 0;
  const avgMonthlyNetKrw = avgDivisor > 0 ? Math.round(totalNetKrw / avgDivisor) : 0;

  // 동기화 상태 메타 조회 (전체 테이블 기준)
  const lastSyncDateRow = db
    .prepare("SELECT value FROM system_settings WHERE key = 'overseas_dividend_last_sync_date'")
    .get();
  const lastSyncAtRow = db
    .prepare("SELECT value FROM system_settings WHERE key = 'overseas_dividend_last_sync_at'")
    .get();
  const overallCountRow = db
    .prepare('SELECT COUNT(*) AS overall_count FROM overseas_dividends')
    .get();

  const lastSyncDate = String(lastSyncDateRow?.value || '').trim();
  const lastSyncAt = String(lastSyncAtRow?.value || '').trim();
  const overallCount = Number(overallCountRow?.overall_count || 0);
  const isInitialized = Boolean(lastSyncDate) && overallCount > 0;
  const availableYears = getAvailableDividendYears(db, currentYear);
  const availableTickers = getAvailableTickersByYear(db, safeYear);

  return {
    year: safeYear,
    currentYear,
    ticker: normalizedTicker,
    availableYears,
    availableTickers,
    items,
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      totalCount,
      totalPages,
    },
    summary: {
      totalCount,
      activeMonthCount,
      elapsedMonths,
      totalGrossUsd,
      totalTaxUsd,
      totalNetUsd,
      totalNetKrw,
      avgMonthlyNetUsd,
      avgMonthlyNetKrw,
    },
    syncMeta: {
      isInitialized,
      hasSyncHistory: Boolean(lastSyncDate),
      lastSyncDate,
      lastSyncAt,
      nextSyncFrom: isInitialized ? lastSyncDate : '2025-01-01',
    },
  };
}

/**
 * [Antigravity-Comment]
 * 지정 연도(기본값: 조회일 KST 기준 현재 연도)의 1월~12월 월별 배당금 집계 시계열 배열을 반환합니다.
 * 배당 지급이 없는 달도 누락 없이 `0`으로 채워 12개월 전체 축을 보장합니다.
 *
 * @param {Object} [params={}]
 * @param {string} [params.year='']
 * @returns {{ year: string, currentYear: string, availableYears: Array<string>, months: Array<Object> }}
 */
export function getMonthlyDividendSeries({ year = '', ticker = '' } = {}) {
  const db = getDb();
  const currentYear = getKstTodayDate().slice(0, 4);
  const safeYear = /^\d{4}$/.test(String(year || '').trim()) ? String(year).trim() : currentYear;
  const normalizedTicker = String(ticker || '').trim().toUpperCase();

  let whereClause = 'pay_month LIKE ?';
  const queryParams = [`${safeYear}-%`];
  if (normalizedTicker) {
    whereClause += ' AND UPPER(ticker) = ?';
    queryParams.push(normalizedTicker);
  }

  const rows = db
    .prepare(`
      SELECT
        pay_month,
        COUNT(*) AS pay_count,
        COALESCE(SUM(gross_amount), 0) AS gross_usd,
        COALESCE(SUM(tax_amount), 0) AS tax_usd,
        COALESCE(SUM(net_amount), 0) AS net_usd,
        COALESCE(SUM(net_amount_krw), 0) AS net_krw
      FROM overseas_dividends
      WHERE ${whereClause}
      GROUP BY pay_month
      ORDER BY pay_month ASC
    `)
    .all(...queryParams);

  const monthMap = new Map();
  for (const r of rows) {
    if (r.pay_month) {
      monthMap.set(String(r.pay_month), r);
    }
  }

  const months = [];
  for (let m = 1; m <= 12; m += 1) {
    const ym = `${safeYear}-${String(m).padStart(2, '0')}`;
    const row = monthMap.get(ym);
    months.push({
      month: ym,
      label: `${m}월`,
      count: Number(row?.pay_count || 0),
      grossUsd: Number(safeNum(row?.gross_usd, 0).toFixed(4)),
      taxUsd: Number(safeNum(row?.tax_usd, 0).toFixed(4)),
      netUsd: Number(safeNum(row?.net_usd, 0).toFixed(4)),
      netKrw: Math.round(safeNum(row?.net_krw, 0)),
    });
  }

  return {
    year: safeYear,
    currentYear,
    ticker: normalizedTicker,
    availableYears: getAvailableDividendYears(db, currentYear),
    months,
  };
}
