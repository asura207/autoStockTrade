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
import { syncOverseasDividendsDualDb, syncOverseasPurchasesDualDb } from '../db/pg_sync.mjs';
import { fetchOverseasDividendHistory, fetchOverseasPurchaseBasis } from '../common/kiwoom_client.mjs';

const DEFAULT_FALLBACK_FX_RATE = 1340;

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
  purchaseFetcherOverride = null,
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
          fx_rate, gross_amount_krw, tax_amount_krw, net_amount_krw, raw_json, synced_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          gross_amount_krw = EXCLUDED.gross_amount_krw,
          tax_amount_krw = EXCLUDED.tax_amount_krw,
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
        let fxRate = safeNum(item.fx_rate, 0);
        if (currency === 'KRW') {
          fxRate = 1;
        } else if (fxRate <= 0) {
          fxRate = netAmount > 0 && safeNum(item.net_amount_krw, 0) > 0
            ? Number((safeNum(item.net_amount_krw, 0) / netAmount).toFixed(2))
            : DEFAULT_FALLBACK_FX_RATE;
        }
        const netAmountKrw = Math.round(
          safeNum(item.net_amount_krw, 0) > 0
            ? safeNum(item.net_amount_krw, 0)
            : currency === 'KRW'
            ? netAmount
            : netAmount * fxRate
        );
        const grossAmountKrw = Math.round(
          safeNum(item.gross_amount_krw, 0) > 0
            ? safeNum(item.gross_amount_krw, 0)
            : currency === 'KRW'
            ? grossAmount
            : grossAmount * fxRate
        );
        const taxAmountKrw = Math.round(
          safeNum(item.tax_amount_krw, 0) > 0
            ? safeNum(item.tax_amount_krw, 0)
            : currency === 'KRW'
            ? taxAmount
            : taxAmount * fxRate
        );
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
          grossAmountKrw,
          taxAmountKrw,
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
          gross_amount_krw: grossAmountKrw,
          tax_amount_krw: taxAmountKrw,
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

    // 매수 원가(체결 이력 / 보유 평균단가) 보조 수집 — 실패해도 배당 동기화 자체는 성공 유지
    let purchaseSyncedCount = 0;
    const warnings = [];
    const shouldFetchPurchases = typeof purchaseFetcherOverride === 'function' || typeof fetcherOverride !== 'function';
    if (shouldFetchPurchases) {
      try {
        const purchaseFetcher = typeof purchaseFetcherOverride === 'function'
          ? purchaseFetcherOverride
          : fetchOverseasPurchaseBasis;
        const purchaseRes = await purchaseFetcher({ startDate: '2020-01-01', endDate });
        const purchaseRows = Array.isArray(purchaseRes?.purchases) ? purchaseRes.purchases : [];
        if (Array.isArray(purchaseRes?.warnings) && purchaseRes.warnings.length > 0) {
          warnings.push(...purchaseRes.warnings);
        }
        if (purchaseRows.length > 0) {
          const persistedPurchases = runTransaction((maybeTxDb) => {
            const txDb = maybeTxDb || db;
            // 기존 자동수집분(KIWOOM_API / KIWOOM_HOLDING)을 최신 분할·병합 보정 결과로 깨끗이 교체 (MANUAL 수동 입력분은 보존)
            txDb.prepare("DELETE FROM overseas_stock_purchases WHERE source IN ('KIWOOM_API', 'KIWOOM_HOLDING')").run();
            const upsertPurchaseStmt = txDb.prepare(`
              INSERT INTO overseas_stock_purchases (
                unique_key, ticker, stock_name, buy_date, qty,
                buy_price_usd, buy_amount_usd, fx_rate, buy_price_krw, buy_amount_krw,
                source, memo, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (unique_key) DO UPDATE SET
                ticker = EXCLUDED.ticker,
                stock_name = EXCLUDED.stock_name,
                buy_date = EXCLUDED.buy_date,
                qty = EXCLUDED.qty,
                buy_price_usd = EXCLUDED.buy_price_usd,
                buy_amount_usd = EXCLUDED.buy_amount_usd,
                fx_rate = EXCLUDED.fx_rate,
                buy_price_krw = EXCLUDED.buy_price_krw,
                buy_amount_krw = EXCLUDED.buy_amount_krw,
                source = EXCLUDED.source,
                memo = EXCLUDED.memo,
                updated_at = EXCLUDED.updated_at
            `);
            const saved = [];
            for (const p of purchaseRows) {
              const uk = String(p.unique_key || '').trim();
              const tk = String(p.ticker || '').trim().toUpperCase();
              const bd = String(p.buy_date || '').trim();
              if (!uk || !tk || !bd) continue;
              const qtyVal = safeNum(p.qty, 0);
              const priceUsd = safeNum(p.buy_price_usd, 0);
              const amtUsd = safeNum(p.buy_amount_usd, qtyVal * priceUsd);
              const fx = safeNum(p.fx_rate, DEFAULT_FALLBACK_FX_RATE) || DEFAULT_FALLBACK_FX_RATE;
              const priceKrw = Math.round(safeNum(p.buy_price_krw, priceUsd * fx));
              const amtKrw = Math.round(safeNum(p.buy_amount_krw, amtUsd * fx));
              const src = String(p.source || 'KIWOOM_API');
              const memoStr = String(p.memo || '');
              const stkName = String(p.stock_name || tk).trim();
              upsertPurchaseStmt.run(
                uk, tk, stkName, bd, qtyVal,
                priceUsd, amtUsd, fx, priceKrw, amtKrw,
                src, memoStr, lastSyncAt, lastSyncAt
              );
              saved.push({
                unique_key: uk,
                ticker: tk,
                stock_name: stkName,
                buy_date: bd,
                qty: qtyVal,
                buy_price_usd: priceUsd,
                buy_amount_usd: amtUsd,
                fx_rate: fx,
                buy_price_krw: priceKrw,
                buy_amount_krw: amtKrw,
                source: src,
                memo: memoStr,
                created_at: lastSyncAt,
                updated_at: lastSyncAt,
              });
            }
            return saved;
          });
          purchaseSyncedCount = persistedPurchases.length;
          if (persistedPurchases.length > 0) {
            await syncOverseasPurchasesDualDb({ rows: persistedPurchases });
          }
        }
      } catch (pErr) {
        warnings.push(`매수 이력 자동 동기화 경고 (수동 입력 가능): ${pErr.message}`);
      }
    }

    return {
      syncType,
      startDate,
      endDate,
      fetchedCount: safeRows.length,
      insertedCount,
      updatedCount,
      purchaseSyncedCount,
      warnings,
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
        COALESCE(SUM(CASE
          WHEN COALESCE(gross_amount_krw, 0) > 0 THEN gross_amount_krw
          ELSE CAST(ROUND(gross_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS total_gross_krw,
        COALESCE(SUM(CASE
          WHEN COALESCE(tax_amount_krw, 0) > 0 THEN tax_amount_krw
          ELSE CAST(ROUND(tax_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS total_tax_krw,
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
        fx_rate, gross_amount_krw, tax_amount_krw, net_amount_krw, synced_at, created_at
      FROM overseas_dividends
      WHERE ${whereClause}
      ORDER BY pay_date DESC, id DESC
      LIMIT ? OFFSET ?
    `)
    .all(...filterParams, safePageSize, offset);

  const items = rows.map((r, idx) => {
    const fx = safeNum(r.fx_rate, 0) || DEFAULT_FALLBACK_FX_RATE;
    const isKrw = String(r.currency || 'USD').toUpperCase() === 'KRW';
    const grossAmt = safeNum(r.gross_amount, 0);
    const taxAmt = safeNum(r.tax_amount, 0);
    const netAmt = safeNum(r.net_amount, 0);
    const grossKrw = Math.round(safeNum(r.gross_amount_krw, 0) || (isKrw ? grossAmt : grossAmt * fx));
    const taxKrw = Math.round(safeNum(r.tax_amount_krw, 0) || (isKrw ? taxAmt : taxAmt * fx));
    const netKrw = Math.round(safeNum(r.net_amount_krw, 0) || (isKrw ? netAmt : netAmt * fx));
    return {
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
      gross_amount: grossAmt,
      tax_amount: taxAmt,
      net_amount: netAmt,
      fx_rate: safeNum(r.fx_rate, 0),
      gross_amount_krw: grossKrw,
      tax_amount_krw: taxKrw,
      net_amount_krw: netKrw,
      synced_at: r.synced_at || '',
      created_at: r.created_at || '',
    };
  });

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
  const totalGrossKrw = Math.round(safeNum(aggRow?.total_gross_krw, 0));
  const totalTaxKrw = Math.round(safeNum(aggRow?.total_tax_krw, 0));
  const totalNetKrw = Math.round(safeNum(aggRow?.total_net_krw, 0));

  const avgDivisor = totalCount > 0 ? elapsedMonths : 0;
  const avgMonthlyGrossUsd = avgDivisor > 0 ? Number((totalGrossUsd / avgDivisor).toFixed(2)) : 0;
  const avgMonthlyGrossKrw = avgDivisor > 0 ? Math.round(totalGrossKrw / avgDivisor) : 0;
  const avgMonthlyNetUsd = avgDivisor > 0 ? Number((totalNetUsd / avgDivisor).toFixed(2)) : 0;
  const avgMonthlyNetKrw = avgDivisor > 0 ? Math.round(totalNetKrw / avgDivisor) : 0;

  // 매수 원금 집계 (선택된 티커가 있으면 해당 티커만, 아니면 전체)
  let purchaseWhere = '1=1';
  const purchaseParams = [];
  if (normalizedTicker) {
    purchaseWhere = 'UPPER(TRIM(ticker)) = ?';
    purchaseParams.push(normalizedTicker);
  }
  const purchaseAgg = db
    .prepare(`
      SELECT
        COALESCE(SUM(buy_amount_usd), 0) AS total_cost_usd,
        COALESCE(SUM(buy_amount_krw), 0) AS total_cost_krw
      FROM overseas_stock_purchases
      WHERE ${purchaseWhere}
    `)
    .get(...purchaseParams);
  const totalCostUsd = Number(safeNum(purchaseAgg?.total_cost_usd, 0).toFixed(4));
  const totalCostKrw = Math.round(safeNum(purchaseAgg?.total_cost_krw, 0));

  const overallGrossRecoveryRateUsd = totalCostUsd > 0 ? Number(((totalGrossUsd / totalCostUsd) * 100).toFixed(2)) : null;
  const overallNetRecoveryRateUsd = totalCostUsd > 0 ? Number(((totalNetUsd / totalCostUsd) * 100).toFixed(2)) : null;
  const overallGrossRecoveryRateKrw = totalCostKrw > 0 ? Number(((totalGrossKrw / totalCostKrw) * 100).toFixed(2)) : null;
  const overallNetRecoveryRateKrw = totalCostKrw > 0 ? Number(((totalNetKrw / totalCostKrw) * 100).toFixed(2)) : null;
  const currentFxRate = resolveReferenceFxRate(db);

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
      totalCostUsd,
      totalCostKrw,
      totalGrossUsd,
      totalGrossKrw,
      totalTaxUsd,
      totalTaxKrw,
      totalNetUsd,
      totalNetKrw,
      overallGrossRecoveryRateUsd,
      overallNetRecoveryRateUsd,
      overallGrossRecoveryRateKrw,
      overallNetRecoveryRateKrw,
      avgMonthlyGrossUsd,
      avgMonthlyGrossKrw,
      avgMonthlyNetUsd,
      avgMonthlyNetKrw,
      currentFxRate,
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
        COALESCE(SUM(CASE
          WHEN COALESCE(gross_amount_krw, 0) > 0 THEN gross_amount_krw
          ELSE CAST(ROUND(gross_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS gross_krw,
        COALESCE(SUM(CASE
          WHEN COALESCE(tax_amount_krw, 0) > 0 THEN tax_amount_krw
          ELSE CAST(ROUND(tax_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS tax_krw,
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
      grossKrw: Math.round(safeNum(row?.gross_krw, 0)),
      taxKrw: Math.round(safeNum(row?.tax_krw, 0)),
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

/**
 * [Antigravity-Comment]
 * DB에 저장된 최근 배당/매수 환율 또는 AI 시황 환율을 기준으로 참고용 USD/KRW 환율을 조회합니다.
 */
function resolveReferenceFxRate(db) {
  try {
    const divFx = db
      .prepare("SELECT fx_rate FROM overseas_dividends WHERE fx_rate > 100 ORDER BY pay_date DESC, id DESC LIMIT 1")
      .get();
    if (divFx && safeNum(divFx.fx_rate, 0) > 100) {
      return Number(safeNum(divFx.fx_rate, DEFAULT_FALLBACK_FX_RATE).toFixed(2));
    }
    const purFx = db
      .prepare("SELECT fx_rate FROM overseas_stock_purchases WHERE fx_rate > 100 ORDER BY buy_date DESC, id DESC LIMIT 1")
      .get();
    if (purFx && safeNum(purFx.fx_rate, 0) > 100) {
      return Number(safeNum(purFx.fx_rate, DEFAULT_FALLBACK_FX_RATE).toFixed(2));
    }
  } catch (_) {}
  return DEFAULT_FALLBACK_FX_RATE;
}

/**
 * [Antigravity-Comment]
 * 티커별 구매가(1회 최초 매수 / 2회 이상 가중평균 매수), 세전·세후 누적 배당금(USD/KRW),
 * 세전·세후 원금 회수율(%)을 결합 집계하여 게시판 데이터 및 상단 KPI 요약을 반환합니다.
 * 오직 DB만 조회하며 외부 브로커 API를 절대 자동 호출하지 않습니다.
 */
export function getTickerDividendBoard({
  year = 'ALL',
  search = '',
  sortBy = 'netDividendUsd',
  sortDir = 'desc',
  page = 1,
  pageSize = 50,
  includePurchaseOnly = true,
  database = null,
} = {}) {
  const db = database || getDb();
  const todayKst = getKstTodayDate();
  const currentYear = todayKst.slice(0, 4);
  const rawYear = String(year || 'ALL').trim().toUpperCase();
  const isAllYears = !rawYear || rawYear === 'ALL';
  const safeYear = isAllYears ? 'ALL' : (/^\d{4}$/.test(rawYear) ? rawYear : currentYear);

  const rawPage = parseInt(String(page || '1'), 10);
  const rawPageSize = parseInt(String(pageSize || '50'), 10);
  const safePage = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
  const safePageSize = Math.max(1, Math.min(200, Number.isFinite(rawPageSize) ? rawPageSize : 50));
  const trimmedSearch = String(search || '').trim();

  // 1) 배당 집계 (티커별)
  const divWhere = isAllYears ? '1=1' : 'pay_date LIKE ?';
  const divParams = isAllYears ? [] : [`${safeYear}-%`];
  const divRows = db
    .prepare(`
      SELECT
        UPPER(TRIM(ticker)) AS ticker,
        MAX(stock_name) AS stock_name,
        COUNT(*) AS dividend_count,
        MAX(pay_date) AS last_pay_date,
        COUNT(DISTINCT pay_month) AS active_months,
        COALESCE(SUM(gross_amount), 0) AS gross_usd,
        COALESCE(SUM(tax_amount), 0) AS tax_usd,
        COALESCE(SUM(net_amount), 0) AS net_usd,
        COALESCE(SUM(CASE
          WHEN COALESCE(gross_amount_krw, 0) > 0 THEN gross_amount_krw
          ELSE CAST(ROUND(gross_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS gross_krw,
        COALESCE(SUM(CASE
          WHEN COALESCE(tax_amount_krw, 0) > 0 THEN tax_amount_krw
          ELSE CAST(ROUND(tax_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS tax_krw,
        COALESCE(SUM(net_amount_krw), 0) AS net_krw
      FROM overseas_dividends
      WHERE ${divWhere}
      GROUP BY UPPER(TRIM(ticker))
    `)
    .all(...divParams);

  // 2) 매수 이력 집계 (티커별 전체 누적 매수 원가)
  const purRows = db
    .prepare(`
      SELECT
        UPPER(TRIM(ticker)) AS ticker,
        MAX(stock_name) AS stock_name,
        COUNT(*) AS purchase_count,
        COALESCE(SUM(qty), 0) AS total_shares,
        COALESCE(SUM(buy_amount_usd), 0) AS total_cost_usd,
        COALESCE(SUM(buy_amount_krw), 0) AS total_cost_krw,
        MIN(buy_date) AS first_buy_date,
        MAX(buy_date) AS last_buy_date,
        MAX(buy_price_usd) AS single_price_usd,
        MAX(buy_price_krw) AS single_price_krw,
        MAX(source) AS sample_source
      FROM overseas_stock_purchases
      GROUP BY UPPER(TRIM(ticker))
    `)
    .all();

  const divMap = new Map();
  for (const r of divRows) {
    if (!r.ticker) continue;
    divMap.set(String(r.ticker).trim().toUpperCase(), r);
  }

  const purMap = new Map();
  for (const p of purRows) {
    if (!p.ticker) continue;
    purMap.set(String(p.ticker).trim().toUpperCase(), p);
  }

  const allTickers = new Set(divMap.keys());
  if (includePurchaseOnly) {
    for (const tk of purMap.keys()) {
      allTickers.add(tk);
    }
  }

  let combined = [];
  for (const ticker of allTickers) {
    const d = divMap.get(ticker) || null;
    const p = purMap.get(ticker) || null;

    const stockName = String(d?.stock_name || p?.stock_name || ticker).trim() || ticker;
    const purchaseCount = Number(p?.purchase_count || 0);
    const totalShares = Number(safeNum(p?.total_shares, 0).toFixed(6));
    const totalCostUsd = Number(safeNum(p?.total_cost_usd, 0).toFixed(4));
    const totalCostKrw = Math.round(safeNum(p?.total_cost_krw, 0));

    let priceBasisType = 'NONE';
    let avgBuyPriceUsd = 0;
    let avgBuyPriceKrw = 0;
    let isHoldingBasis = false;

    if (purchaseCount === 1) {
      const sampleSource = String(p?.sample_source || '').toUpperCase();
      if (sampleSource === 'KIWOOM_HOLDING') {
        priceBasisType = 'AVERAGE';
        isHoldingBasis = true;
        avgBuyPriceUsd = totalShares > 0
          ? Number((totalCostUsd / totalShares).toFixed(4))
          : Number(safeNum(p?.single_price_usd, 0).toFixed(4));
        avgBuyPriceKrw = totalShares > 0
          ? Math.round(totalCostKrw / totalShares)
          : Math.round(safeNum(p?.single_price_krw, 0));
      } else {
        priceBasisType = 'INITIAL';
        avgBuyPriceUsd = Number(safeNum(p?.single_price_usd, totalShares > 0 ? totalCostUsd / totalShares : 0).toFixed(4));
        avgBuyPriceKrw = Math.round(safeNum(p?.single_price_krw, totalShares > 0 ? totalCostKrw / totalShares : 0));
      }
    } else if (purchaseCount >= 2) {
      priceBasisType = 'AVERAGE';
      avgBuyPriceUsd = totalShares > 0 ? Number((totalCostUsd / totalShares).toFixed(4)) : 0;
      avgBuyPriceKrw = totalShares > 0 ? Math.round(totalCostKrw / totalShares) : 0;
    }

    const grossDividendUsd = Number(safeNum(d?.gross_usd, 0).toFixed(4));
    const grossDividendKrw = Math.round(safeNum(d?.gross_krw, 0));
    const taxUsd = Number(safeNum(d?.tax_usd, 0).toFixed(4));
    const taxKrw = Math.round(safeNum(d?.tax_krw, 0));
    const netDividendUsd = Number(safeNum(d?.net_usd, 0).toFixed(4));
    const netDividendKrw = Math.round(safeNum(d?.net_krw, 0));
    const dividendCount = Number(d?.dividend_count || 0);
    const lastPayDate = String(d?.last_pay_date || '');

    const grossRecoveryRateUsd = totalCostUsd > 0
      ? Number(((grossDividendUsd / totalCostUsd) * 100).toFixed(2))
      : null;
    const netRecoveryRateUsd = totalCostUsd > 0
      ? Number(((netDividendUsd / totalCostUsd) * 100).toFixed(2))
      : null;
    const grossRecoveryRateKrw = totalCostKrw > 0
      ? Number(((grossDividendKrw / totalCostKrw) * 100).toFixed(2))
      : null;
    const netRecoveryRateKrw = totalCostKrw > 0
      ? Number(((netDividendKrw / totalCostKrw) * 100).toFixed(2))
      : null;

    combined.push({
      ticker,
      stockName,
      purchaseCount,
      priceBasisType,
      isHoldingBasis,
      totalShares,
      avgBuyPriceUsd,
      avgBuyPriceKrw,
      totalCostUsd,
      totalCostKrw,
      firstBuyDate: String(p?.first_buy_date || ''),
      lastBuyDate: String(p?.last_buy_date || ''),
      grossDividendUsd,
      grossDividendKrw,
      taxUsd,
      taxKrw,
      netDividendUsd,
      netDividendKrw,
      dividendCount,
      lastPayDate,
      grossRecoveryRateUsd,
      netRecoveryRateUsd,
      grossRecoveryRateKrw,
      netRecoveryRateKrw,
    });
  }

  // 검색 필터 적용
  if (trimmedSearch) {
    const q = trimmedSearch.toUpperCase();
    combined = combined.filter(
      (item) =>
        item.ticker.toUpperCase().includes(q) ||
        item.stockName.toUpperCase().includes(q)
    );
  }

  // 전체 합계(summary / tfoot) 산출 (검색 필터가 반영된 전체 티커 기준)
  const totalTickerCount = combined.length;
  let totalCostUsd = 0;
  let totalCostKrw = 0;
  let totalGrossUsd = 0;
  let totalGrossKrw = 0;
  let totalTaxUsd = 0;
  let totalTaxKrw = 0;
  let totalNetUsd = 0;
  let totalNetKrw = 0;
  let totalDividendCount = 0;

  for (const row of combined) {
    totalCostUsd += row.totalCostUsd;
    totalCostKrw += row.totalCostKrw;
    totalGrossUsd += row.grossDividendUsd;
    totalGrossKrw += row.grossDividendKrw;
    totalTaxUsd += row.taxUsd;
    totalTaxKrw += row.taxKrw;
    totalNetUsd += row.netDividendUsd;
    totalNetKrw += row.netDividendKrw;
    totalDividendCount += row.dividendCount;
  }

  totalCostUsd = Number(totalCostUsd.toFixed(4));
  totalCostKrw = Math.round(totalCostKrw);
  totalGrossUsd = Number(totalGrossUsd.toFixed(4));
  totalGrossKrw = Math.round(totalGrossKrw);
  totalTaxUsd = Number(totalTaxUsd.toFixed(4));
  totalTaxKrw = Math.round(totalTaxKrw);
  totalNetUsd = Number(totalNetUsd.toFixed(4));
  totalNetKrw = Math.round(totalNetKrw);

  const overallGrossRecoveryRateUsd = totalCostUsd > 0
    ? Number(((totalGrossUsd / totalCostUsd) * 100).toFixed(2))
    : null;
  const overallNetRecoveryRateUsd = totalCostUsd > 0
    ? Number(((totalNetUsd / totalCostUsd) * 100).toFixed(2))
    : null;
  const overallGrossRecoveryRateKrw = totalCostKrw > 0
    ? Number(((totalGrossKrw / totalCostKrw) * 100).toFixed(2))
    : null;
  const overallNetRecoveryRateKrw = totalCostKrw > 0
    ? Number(((totalNetKrw / totalCostKrw) * 100).toFixed(2))
    : null;

  // 월평균 배당금 계산용 경과/활성 월수
  const activeMonthRow = db
    .prepare(`SELECT COUNT(DISTINCT pay_month) AS cnt FROM overseas_dividends WHERE ${divWhere}`)
    .get(...divParams);
  const activeMonthCount = Number(activeMonthRow?.cnt || 0);
  const currentMonthNum = Math.max(1, Math.min(12, parseInt(todayKst.slice(5, 7), 10) || 1));
  const elapsedMonths = isAllYears
    ? Math.max(1, activeMonthCount || currentMonthNum)
    : safeYear === currentYear
    ? currentMonthNum
    : safeYear < currentYear
    ? 12
    : 1;
  const avgDivisor = totalDividendCount > 0 ? elapsedMonths : 0;
  const avgMonthlyGrossUsd = avgDivisor > 0 ? Number((totalGrossUsd / avgDivisor).toFixed(2)) : 0;
  const avgMonthlyGrossKrw = avgDivisor > 0 ? Math.round(totalGrossKrw / avgDivisor) : 0;
  const avgMonthlyNetUsd = avgDivisor > 0 ? Number((totalNetUsd / avgDivisor).toFixed(2)) : 0;
  const avgMonthlyNetKrw = avgDivisor > 0 ? Math.round(totalNetKrw / avgDivisor) : 0;

  // 올해(KST 기준 currentYear) 누적 배당금 집계 (검색어 적용 시 검색 조건 반영)
  const currentYearDivRows = db
    .prepare(`
      SELECT
        UPPER(TRIM(ticker)) AS ticker,
        MAX(stock_name) AS stock_name,
        COUNT(*) AS dividend_count,
        COALESCE(SUM(gross_amount), 0) AS gross_usd,
        COALESCE(SUM(tax_amount), 0) AS tax_usd,
        COALESCE(SUM(net_amount), 0) AS net_usd,
        COALESCE(SUM(CASE
          WHEN COALESCE(gross_amount_krw, 0) > 0 THEN gross_amount_krw
          ELSE CAST(ROUND(gross_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS gross_krw,
        COALESCE(SUM(CASE
          WHEN COALESCE(tax_amount_krw, 0) > 0 THEN tax_amount_krw
          ELSE CAST(ROUND(tax_amount * CASE WHEN UPPER(COALESCE(currency, 'USD')) = 'KRW' THEN 1 WHEN fx_rate > 0 THEN fx_rate ELSE ${DEFAULT_FALLBACK_FX_RATE} END) AS INTEGER)
        END), 0) AS tax_krw,
        COALESCE(SUM(net_amount_krw), 0) AS net_krw
      FROM overseas_dividends
      WHERE pay_date LIKE ?
      GROUP BY UPPER(TRIM(ticker))
    `)
    .all(`${currentYear}-%`);

  const searchUpper = trimmedSearch.toUpperCase();
  let currentYearGrossUsd = 0;
  let currentYearGrossKrw = 0;
  let currentYearTaxUsd = 0;
  let currentYearTaxKrw = 0;
  let currentYearNetUsd = 0;
  let currentYearNetKrw = 0;
  let currentYearDividendCount = 0;

  for (const r of currentYearDivRows) {
    const tk = String(r.ticker || '').trim().toUpperCase();
    const nm = String(r.stock_name || tk).trim().toUpperCase();
    if (searchUpper && !tk.includes(searchUpper) && !nm.includes(searchUpper)) {
      continue;
    }
    currentYearGrossUsd += safeNum(r.gross_usd, 0);
    currentYearGrossKrw += safeNum(r.gross_krw, 0);
    currentYearTaxUsd += safeNum(r.tax_usd, 0);
    currentYearTaxKrw += safeNum(r.tax_krw, 0);
    currentYearNetUsd += safeNum(r.net_usd, 0);
    currentYearNetKrw += safeNum(r.net_krw, 0);
    currentYearDividendCount += Number(r.dividend_count || 0);
  }

  currentYearGrossUsd = Number(currentYearGrossUsd.toFixed(4));
  currentYearGrossKrw = Math.round(currentYearGrossKrw);
  currentYearTaxUsd = Number(currentYearTaxUsd.toFixed(4));
  currentYearTaxKrw = Math.round(currentYearTaxKrw);
  currentYearNetUsd = Number(currentYearNetUsd.toFixed(4));
  currentYearNetKrw = Math.round(currentYearNetKrw);

  const currentFxRate = resolveReferenceFxRate(db);

  // 정렬 적용
  const dir = String(sortDir || 'desc').toLowerCase() === 'asc' ? 1 : -1;
  const allowedSortFields = new Set([
    'ticker',
    'stockName',
    'totalShares',
    'totalCostUsd',
    'totalCostKrw',
    'avgBuyPriceUsd',
    'grossDividendUsd',
    'grossDividendKrw',
    'netDividendUsd',
    'netDividendKrw',
    'grossRecoveryRateUsd',
    'netRecoveryRateUsd',
    'grossRecoveryRateKrw',
    'netRecoveryRateKrw',
    'dividendCount',
    'lastPayDate',
  ]);
  const safeSortBy = allowedSortFields.has(sortBy) ? sortBy : 'netDividendUsd';

  combined.sort((a, b) => {
    const va = a[safeSortBy];
    const vb = b[safeSortBy];
    if (safeSortBy === 'ticker' || safeSortBy === 'stockName' || safeSortBy === 'lastPayDate') {
      return String(va || '').localeCompare(String(vb || '')) * dir;
    }
    const na = va === null || va === undefined ? -Infinity : Number(va);
    const nb = vb === null || vb === undefined ? -Infinity : Number(vb);
    if (na !== nb) return (na - nb) * dir;
    return a.ticker.localeCompare(b.ticker);
  });

  // 페이징
  const totalCount = combined.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / safePageSize));
  const clampedPage = Math.min(safePage, totalPages);
  const offset = (clampedPage - 1) * safePageSize;
  const pagedItems = combined.slice(offset, offset + safePageSize).map((item, idx) => ({
    rowNo: offset + idx + 1,
    ...item,
  }));

  return {
    year: safeYear,
    currentYear,
    availableYears: getAvailableDividendYears(db, currentYear),
    items: pagedItems,
    pagination: {
      page: clampedPage,
      pageSize: safePageSize,
      totalCount,
      totalPages,
    },
    summary: {
      totalTickerCount,
      totalDividendCount,
      activeMonthCount,
      elapsedMonths,
      totalCostUsd,
      totalCostKrw,
      totalGrossUsd,
      totalGrossKrw,
      totalTaxUsd,
      totalTaxKrw,
      totalNetUsd,
      totalNetKrw,
      overallGrossRecoveryRateUsd,
      overallNetRecoveryRateUsd,
      overallGrossRecoveryRateKrw,
      overallNetRecoveryRateKrw,
      avgMonthlyGrossUsd,
      avgMonthlyGrossKrw,
      avgMonthlyNetUsd,
      avgMonthlyNetKrw,
      currentYear,
      currentYearDividendCount,
      currentYearGrossUsd,
      currentYearGrossKrw,
      currentYearTaxUsd,
      currentYearTaxKrw,
      currentYearNetUsd,
      currentYearNetKrw,
      currentFxRate,
    },
  };
}

/**
 * [Antigravity-Comment]
 * 특정 티커의 개별 매수 이력 목록 및 집계 요약(최초/가중평균 매수가)을 반환합니다.
 */
export function getTickerPurchases(ticker, database = null) {
  const db = database || getDb();
  const normalizedTicker = String(ticker || '').trim().toUpperCase();
  if (!normalizedTicker) {
    const err = new Error('유효한 티커를 입력해주세요.');
    err.statusCode = 400;
    throw err;
  }

  const rows = db
    .prepare(`
      SELECT
        id, unique_key, ticker, stock_name, buy_date, qty,
        buy_price_usd, buy_amount_usd, fx_rate, buy_price_krw, buy_amount_krw,
        source, memo, created_at, updated_at
      FROM overseas_stock_purchases
      WHERE UPPER(TRIM(ticker)) = ?
      ORDER BY buy_date DESC, id DESC
    `)
    .all(normalizedTicker);

  const items = rows.map((r) => ({
    id: Number(r.id),
    unique_key: r.unique_key,
    ticker: String(r.ticker).trim().toUpperCase(),
    stock_name: String(r.stock_name || r.ticker).trim(),
    buy_date: r.buy_date,
    qty: safeNum(r.qty, 0),
    buy_price_usd: safeNum(r.buy_price_usd, 0),
    buy_amount_usd: safeNum(r.buy_amount_usd, 0),
    fx_rate: safeNum(r.fx_rate, 0),
    buy_price_krw: Math.round(safeNum(r.buy_price_krw, 0)),
    buy_amount_krw: Math.round(safeNum(r.buy_amount_krw, 0)),
    source: r.source || 'MANUAL',
    memo: r.memo || '',
    created_at: r.created_at || '',
    updated_at: r.updated_at || '',
  }));

  const purchaseCount = items.length;
  const totalShares = Number(items.reduce((acc, it) => acc + it.qty, 0).toFixed(6));
  const totalCostUsd = Number(items.reduce((acc, it) => acc + it.buy_amount_usd, 0).toFixed(4));
  const totalCostKrw = Math.round(items.reduce((acc, it) => acc + it.buy_amount_krw, 0));
  const priceBasisType = purchaseCount === 0
    ? 'NONE'
    : purchaseCount === 1 && items[0].source !== 'KIWOOM_HOLDING'
    ? 'INITIAL'
    : 'AVERAGE';
  const avgBuyPriceUsd = purchaseCount === 1 && items[0].source !== 'KIWOOM_HOLDING'
    ? items[0].buy_price_usd
    : totalShares > 0
    ? Number((totalCostUsd / totalShares).toFixed(4))
    : 0;
  const avgBuyPriceKrw = purchaseCount === 1 && items[0].source !== 'KIWOOM_HOLDING'
    ? items[0].buy_price_krw
    : totalShares > 0
    ? Math.round(totalCostKrw / totalShares)
    : 0;

  return {
    ticker: normalizedTicker,
    defaultFxRate: resolveReferenceFxRate(db),
    summary: {
      purchaseCount,
      priceBasisType,
      totalShares,
      avgBuyPriceUsd,
      avgBuyPriceKrw,
      totalCostUsd,
      totalCostKrw,
    },
    items,
  };
}

/**
 * [Antigravity-Comment]
 * 특정 티커의 수동 매수 이력을 추가합니다.
 * - 달러 단가 + 환율 입력 시 원화 단가·총액 자동 계산
 * - 반대로 원화 단가 + 환율 입력 시 달러 단가·총액 자동 역산
 * - 저장 후 듀얼 DB 동기화 및 갱신된 티커 집계를 반환합니다.
 */
export async function addManualTickerPurchase({
  ticker,
  stockName = '',
  buyDate = '',
  qty,
  buyPriceUsd = 0,
  fxRate = 0,
  buyPriceKrw = 0,
  memo = '',
  database = null,
} = {}) {
  const db = database || getDb();
  const normalizedTicker = String(ticker || '').trim().toUpperCase();
  if (!normalizedTicker) {
    const err = new Error('티커를 입력해주세요.');
    err.statusCode = 400;
    throw err;
  }

  const parsedQty = safeNum(qty, 0);
  if (parsedQty <= 0) {
    const err = new Error('매수 수량은 0보다 커야 합니다.');
    err.statusCode = 400;
    throw err;
  }

  const resolvedBuyDate = /^\d{4}-\d{2}-\d{2}$/.test(String(buyDate || '').trim())
    ? String(buyDate).trim()
    : getKstTodayDate();

  let resolvedFxRate = safeNum(fxRate, 0);
  if (resolvedFxRate <= 0) {
    resolvedFxRate = resolveReferenceFxRate(db);
  }
  resolvedFxRate = Number(resolvedFxRate.toFixed(2));

  let resolvedPriceUsd = safeNum(buyPriceUsd, 0);
  let resolvedPriceKrw = safeNum(buyPriceKrw, 0);

  if (resolvedPriceUsd <= 0 && resolvedPriceKrw <= 0) {
    const err = new Error('매수 단가(USD 또는 KRW)를 0보다 크게 입력해주세요.');
    err.statusCode = 400;
    throw err;
  }

  if (resolvedPriceUsd > 0 && resolvedPriceKrw <= 0) {
    resolvedPriceKrw = Math.round(resolvedPriceUsd * resolvedFxRate);
  } else if (resolvedPriceKrw > 0 && resolvedPriceUsd <= 0) {
    resolvedPriceUsd = Number((resolvedPriceKrw / resolvedFxRate).toFixed(4));
  } else {
    resolvedPriceUsd = Number(resolvedPriceUsd.toFixed(4));
    resolvedPriceKrw = Math.round(resolvedPriceKrw);
  }

  const buyAmountUsd = Number((parsedQty * resolvedPriceUsd).toFixed(4));
  const buyAmountKrw = Math.round(parsedQty * resolvedPriceKrw);

  let resolvedStockName = String(stockName || '').trim();
  if (!resolvedStockName) {
    try {
      const existingNameRow = db
        .prepare('SELECT stock_name FROM overseas_dividends WHERE UPPER(TRIM(ticker)) = ? LIMIT 1')
        .get(normalizedTicker);
      resolvedStockName = String(existingNameRow?.stock_name || normalizedTicker).trim();
    } catch (_) {
      resolvedStockName = normalizedTicker;
    }
  }

  const nowStr = getKstDateTimeString();
  const txSeq = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const uniqueKey = `MANUAL|${resolvedBuyDate}|${normalizedTicker}|${parsedQty.toFixed(4)}|${resolvedPriceUsd.toFixed(4)}|${txSeq}`;

  const info = db
    .prepare(`
      INSERT INTO overseas_stock_purchases (
        unique_key, ticker, stock_name, buy_date, qty,
        buy_price_usd, buy_amount_usd, fx_rate, buy_price_krw, buy_amount_krw,
        source, memo, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MANUAL', ?, ?, ?)
    `)
    .run(
      uniqueKey,
      normalizedTicker,
      resolvedStockName,
      resolvedBuyDate,
      Number(parsedQty.toFixed(6)),
      resolvedPriceUsd,
      buyAmountUsd,
      resolvedFxRate,
      resolvedPriceKrw,
      buyAmountKrw,
      String(memo || '').trim(),
      nowStr,
      nowStr
    );

  const insertedRecord = {
    id: Number(info?.lastInsertRowid || 0),
    unique_key: uniqueKey,
    ticker: normalizedTicker,
    stock_name: resolvedStockName,
    buy_date: resolvedBuyDate,
    qty: Number(parsedQty.toFixed(6)),
    buy_price_usd: resolvedPriceUsd,
    buy_amount_usd: buyAmountUsd,
    fx_rate: resolvedFxRate,
    buy_price_krw: resolvedPriceKrw,
    buy_amount_krw: buyAmountKrw,
    source: 'MANUAL',
    memo: String(memo || '').trim(),
    created_at: nowStr,
    updated_at: nowStr,
  };

  if (!database) {
    await syncOverseasPurchasesDualDb({ rows: [insertedRecord] });
  }

  const tickerPurchases = getTickerPurchases(normalizedTicker, db);
  return {
    record: insertedRecord,
    tickerPurchases,
  };
}

/**
 * [Antigravity-Comment]
 * 특정 매수 이력 레코드(`id`)를 삭제하고 듀얼 DB 동기화 및 재집계 결과를 반환합니다.
 */
export async function deleteTickerPurchase(id, database = null) {
  const db = database || getDb();
  const numId = parseInt(String(id || ''), 10);
  if (!Number.isFinite(numId) || numId <= 0) {
    const err = new Error('유효한 매수 이력 ID가 아닙니다.');
    err.statusCode = 400;
    throw err;
  }

  const existing = db
    .prepare('SELECT id, unique_key, ticker FROM overseas_stock_purchases WHERE id = ?')
    .get(numId);
  if (!existing) {
    const err = new Error('삭제할 매수 이력을 찾을 수 없습니다.');
    err.statusCode = 404;
    throw err;
  }

  db.prepare('DELETE FROM overseas_stock_purchases WHERE id = ?').run(numId);

  if (!database && existing.unique_key) {
    await syncOverseasPurchasesDualDb({ deletedUniqueKeys: [existing.unique_key] });
  }

  const normalizedTicker = String(existing.ticker || '').trim().toUpperCase();
  return {
    deletedId: numId,
    ticker: normalizedTicker,
    tickerPurchases: getTickerPurchases(normalizedTicker, db),
  };
}
