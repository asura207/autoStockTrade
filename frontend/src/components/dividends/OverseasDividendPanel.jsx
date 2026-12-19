/**
 * [Antigravity-Comment]
 * @file OverseasDividendPanel.jsx
 * @description
 * 키움증권 REST API 기반 '해외 주식 배당' 메인 패널 컴포넌트입니다.
 * - 상단 원/달러 통화 전환 토글(`[🇺🇸 달러 (USD $)]` / `[🇰🇷 원화 (KRW ₩)]`)로 상단 5대 KPI 카드,
 *   중단 월별 배당금 선그래프, 하단 티커별 배당·회수율 게시판 및 합계 행을 100% 동기화하여 동적 전환합니다.
 * - 하단은 `[📊 티커별 배당·회수율 현황]`(기본 활성)과 `[📋 배당 지급 상세 이력 (50건 페이징)]` 탭으로 전환합니다.
 * - 화면 진입·새로고침·필터/탭 전환 시에는 오직 DB 데이터만 조회하며, 외부 API는 수동 동기화 클릭 시에만 호출합니다.
 */
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api } from '../../services/api';
import { captureAndDownloadDividendScreenshot } from '../../utils/dividendScreenshot';
import MonthlyDividendChart from './MonthlyDividendChart';
import TickerDividendBoard from './TickerDividendBoard';
import TickerPurchaseModal from './TickerPurchaseModal';

const FIXED_PAGE_SIZE = 50;

function getCurrentKstYear() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
  }).format(new Date());
}

function formatUsd(val, digits = 2) {
  const num = Number(val || 0);
  return `$${num.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function formatKrw(val) {
  return `${Math.round(Number(val || 0)).toLocaleString('ko-KR')}원`;
}

function formatPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return null;
  return `${Number(val).toFixed(2)}%`;
}

function formatForeignAmount(amount, currency = 'USD', digits = 2) {
  const num = Number(amount || 0);
  const cur = String(currency || 'USD').toUpperCase();
  const formatted = num.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: Math.max(digits, 4),
  });
  if (cur === 'USD') return `$${formatted}`;
  if (cur === 'JPY' || cur === 'CNY') return `¥${formatted}`;
  if (cur === 'EUR') return `€${formatted}`;
  if (cur === 'HKD') return `HK$${formatted}`;
  return `${formatted} ${cur}`;
}

function formatShares(shares) {
  const num = Number(shares || 0);
  if (num <= 0) return '-';
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 6,
  });
}

export default function OverseasDividendPanel() {
  // 전역 통화 상태 (Lifting State Up + localStorage 영속화)
  const [currency, setCurrency] = useState(() => {
    try {
      const saved = localStorage.getItem('dividend_currency');
      return saved === 'KRW' ? 'KRW' : 'USD';
    } catch (_) {
      return 'USD';
    }
  });

  // 하단 게시판 뷰 탭 ('history': 배당 지급 상세 이력[기본] | 'tickers': 티커별 배당·회수율 현황)
  const [activeTab, setActiveTab] = useState('history');

  const [selectedYear, setSelectedYear] = useState(() => getCurrentKstYear());
  const [availableYears, setAvailableYears] = useState(() => {
    const curYr = getCurrentKstYear();
    return curYr === '2025' ? ['2025'] : [curYr, '2025'];
  });

  const [selectedTicker, setSelectedTicker] = useState('');
  const [availableTickers, setAvailableTickers] = useState([]);

  // 상세 배당 지급 이력 상태 (50건 페이징)
  const [items, setItems] = useState([]);
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: FIXED_PAGE_SIZE,
    totalCount: 0,
    totalPages: 1,
  });
  const [detailSummary, setDetailSummary] = useState({
    totalCount: 0,
    activeMonthCount: 0,
    elapsedMonths: 12,
    totalCostUsd: 0,
    totalCostKrw: 0,
    totalGrossUsd: 0,
    totalGrossKrw: 0,
    totalTaxUsd: 0,
    totalTaxKrw: 0,
    totalNetUsd: 0,
    totalNetKrw: 0,
    overallGrossRecoveryRateUsd: null,
    overallNetRecoveryRateUsd: null,
    overallGrossRecoveryRateKrw: null,
    overallNetRecoveryRateKrw: null,
    avgMonthlyGrossUsd: 0,
    avgMonthlyGrossKrw: 0,
    avgMonthlyNetUsd: 0,
    avgMonthlyNetKrw: 0,
    currentYear: getCurrentKstYear(),
    currentYearDividendCount: 0,
    currentYearGrossUsd: 0,
    currentYearGrossKrw: 0,
    currentYearTaxUsd: 0,
    currentYearTaxKrw: 0,
    currentYearNetUsd: 0,
    currentYearNetKrw: 0,
    currentFxRate: 1340,
  });
  const [syncMeta, setSyncMeta] = useState({
    isInitialized: false,
    hasSyncHistory: false,
    lastSyncDate: '',
    lastSyncAt: '',
    nextSyncFrom: '2025-01-01',
  });
  const [monthlyData, setMonthlyData] = useState([]);

  // 티커별 배당·회수율 게시판 상태
  const [tickerBoardYear, setTickerBoardYear] = useState('ALL');
  const [tickerItems, setTickerItems] = useState([]);
  const [tickerPagination, setTickerPagination] = useState({
    page: 1,
    pageSize: FIXED_PAGE_SIZE,
    totalCount: 0,
    totalPages: 1,
  });
  const [tickerSummary, setTickerSummary] = useState({
    totalTickerCount: 0,
    totalDividendCount: 0,
    activeMonthCount: 0,
    elapsedMonths: 12,
    totalCostUsd: 0,
    totalCostKrw: 0,
    totalGrossUsd: 0,
    totalGrossKrw: 0,
    totalTaxUsd: 0,
    totalTaxKrw: 0,
    totalNetUsd: 0,
    totalNetKrw: 0,
    overallGrossRecoveryRateUsd: null,
    overallNetRecoveryRateUsd: null,
    overallGrossRecoveryRateKrw: null,
    overallNetRecoveryRateKrw: null,
    avgMonthlyGrossUsd: 0,
    avgMonthlyGrossKrw: 0,
    avgMonthlyNetUsd: 0,
    avgMonthlyNetKrw: 0,
    currentYear: getCurrentKstYear(),
    currentYearDividendCount: 0,
    currentYearGrossUsd: 0,
    currentYearGrossKrw: 0,
    currentYearTaxUsd: 0,
    currentYearTaxKrw: 0,
    currentYearNetUsd: 0,
    currentYearNetKrw: 0,
    currentFxRate: 1340,
  });
  const [tickerSearchInput, setTickerSearchInput] = useState('');
  const [tickerAppliedSearch, setTickerAppliedSearch] = useState('');
  const [tickerSortBy, setTickerSortBy] = useState('netDividendUsd');
  const [tickerSortDir, setTickerSortDir] = useState('desc');
  const [isLoadingTickerBoard, setIsLoadingTickerBoard] = useState(false);

  // 상세 이력 검색 상태
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [isLoadingBoard, setIsLoadingBoard] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [bannerInfo, setBannerInfo] = useState(null);
  const panelCaptureRef = useRef(null);

  // 매수 이력 관리 모달 상태
  const [purchaseModalTarget, setPurchaseModalTarget] = useState(null);

  const handleCurrencyChange = (nextCurrency) => {
    const safe = nextCurrency === 'KRW' ? 'KRW' : 'USD';
    setCurrency(safe);
    try {
      localStorage.setItem('dividend_currency', safe);
    } catch (_) {}
  };

  const selectedTickerObj = useMemo(
    () => availableTickers.find((t) => t.ticker === selectedTicker) || null,
    [availableTickers, selectedTicker]
  );

  /**
   * [Antigravity-Comment]
   * DB 전용 월별 배당금 추이 시계열 조회
   */
  const loadMonthlyChart = useCallback(async (targetYear = selectedYear, targetTicker = selectedTicker) => {
    try {
      const res = await api.fetchMonthlyDividends(targetYear, targetTicker);
      setMonthlyData(Array.isArray(res?.months) ? res.months : []);
      if (Array.isArray(res?.availableYears) && res.availableYears.length > 0) {
        setAvailableYears(res.availableYears);
      }
    } catch (_) {}
  }, [selectedYear, selectedTicker]);

  /**
   * [Antigravity-Comment]
   * DB 전용 티커별 배당·회수율 현황 게시판 조회
   */
  const loadTickerBoard = useCallback(async ({
    year = tickerBoardYear,
    search = tickerAppliedSearch,
    sortBy = tickerSortBy,
    sortDir = tickerSortDir,
    page = 1,
  } = {}) => {
    setIsLoadingTickerBoard(true);
    try {
      const res = await api.fetchTickerDividendBoard({
        year,
        search,
        sortBy,
        sortDir,
        page,
        pageSize: FIXED_PAGE_SIZE,
      });
      setTickerItems(Array.isArray(res?.items) ? res.items : []);
      if (Array.isArray(res?.availableYears) && res.availableYears.length > 0) {
        setAvailableYears(res.availableYears);
      }
      if (res?.pagination) {
        setTickerPagination({
          page: Number(res.pagination.page || page),
          pageSize: FIXED_PAGE_SIZE,
          totalCount: Number(res.pagination.totalCount || 0),
          totalPages: Math.max(1, Number(res.pagination.totalPages || 1)),
        });
      }
      if (res?.summary) {
        setTickerSummary((prev) => ({ ...prev, ...res.summary }));
      }
    } catch (err) {
      setBannerInfo({
        type: 'error',
        text: err.message || '티커별 배당·회수율 현황을 불러오는 중 오류가 발생했습니다.',
      });
    } finally {
      setIsLoadingTickerBoard(false);
    }
  }, [tickerBoardYear, tickerAppliedSearch, tickerSortBy, tickerSortDir]);

  /**
   * [Antigravity-Comment]
   * DB 전용 배당 지급 상세 이력 게시판 조회 (50건 페이징)
   */
  const loadDividendBoard = useCallback(async (
    targetPage = 1,
    searchKeyword = appliedSearch,
    targetYear = selectedYear,
    targetTicker = selectedTicker
  ) => {
    setIsLoadingBoard(true);
    try {
      const res = await api.fetchOverseasDividends({
        year: targetYear,
        page: targetPage,
        pageSize: FIXED_PAGE_SIZE,
        search: searchKeyword,
        ticker: targetTicker,
      });

      const nextTickerList = Array.isArray(res?.availableTickers) ? res.availableTickers : [];
      setAvailableTickers(nextTickerList);

      if (targetTicker && nextTickerList.length > 0 && !nextTickerList.some((t) => t.ticker === targetTicker)) {
        setSelectedTicker('');
        const [fallbackBoard, fallbackMonthly] = await Promise.all([
          api.fetchOverseasDividends({
            year: targetYear,
            page: 1,
            pageSize: FIXED_PAGE_SIZE,
            search: searchKeyword,
            ticker: '',
          }),
          api.fetchMonthlyDividends(targetYear, ''),
        ]);
        setItems(Array.isArray(fallbackBoard?.items) ? fallbackBoard.items : []);
        setMonthlyData(Array.isArray(fallbackMonthly?.months) ? fallbackMonthly.months : []);
        if (fallbackBoard?.pagination) {
          setPagination({
            page: 1,
            pageSize: FIXED_PAGE_SIZE,
            totalCount: Number(fallbackBoard.pagination.totalCount || 0),
            totalPages: Math.max(1, Number(fallbackBoard.pagination.totalPages || 1)),
          });
        }
        if (fallbackBoard?.summary) {
          setDetailSummary((prev) => ({ ...prev, ...fallbackBoard.summary }));
        }
        if (fallbackBoard?.syncMeta) {
          setSyncMeta((prev) => ({ ...prev, ...fallbackBoard.syncMeta }));
        }
        if (Array.isArray(fallbackBoard?.availableYears) && fallbackBoard.availableYears.length > 0) {
          setAvailableYears(fallbackBoard.availableYears);
        }
        return;
      }

      setItems(Array.isArray(res?.items) ? res.items : []);
      if (Array.isArray(res?.availableYears) && res.availableYears.length > 0) {
        setAvailableYears(res.availableYears);
      }
      if (res?.pagination) {
        setPagination({
          page: Number(res.pagination.page || targetPage),
          pageSize: FIXED_PAGE_SIZE,
          totalCount: Number(res.pagination.totalCount || 0),
          totalPages: Math.max(1, Number(res.pagination.totalPages || 1)),
        });
      }
      if (res?.summary) {
        setDetailSummary((prev) => ({ ...prev, ...res.summary }));
      }
      if (res?.syncMeta) {
        setSyncMeta((prev) => ({ ...prev, ...res.syncMeta }));
      }
    } catch (err) {
      setBannerInfo({
        type: 'error',
        text: err.message || '배당 이력을 불러오는 중 오류가 발생했습니다.',
      });
    } finally {
      setIsLoadingBoard(false);
    }
  }, [appliedSearch, selectedYear, selectedTicker]);

  // 마운트 시 DB 데이터만 초기 로드 (자동 외부 API 호출 없음)
  useEffect(() => {
    const initialYear = getCurrentKstYear();
    loadTickerBoard({ year: 'ALL', search: '', sortBy: 'netDividendUsd', sortDir: 'desc', page: 1 });
    loadDividendBoard(1, '', initialYear, '');
    loadMonthlyChart(initialYear, '');
  }, []);

  const handleYearChange = (nextYear) => {
    const yr = String(nextYear || getCurrentKstYear());
    setSelectedYear(yr);
    loadMonthlyChart(yr, selectedTicker);
    loadDividendBoard(1, appliedSearch, yr, selectedTicker);
  };

  const handleTickerChange = (nextTickerValue) => {
    const nextTicker = String(nextTickerValue || '').trim().toUpperCase();
    setSelectedTicker(nextTicker);
    loadMonthlyChart(selectedYear, nextTicker);
    loadDividendBoard(1, appliedSearch, selectedYear, nextTicker);
  };

  const handleManualSync = async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    setBannerInfo(null);
    try {
      const res = await api.syncOverseasDividends();
      const modeLabel = res.syncType === 'INITIAL' ? '최초 전체 수집' : '증분 동기화';
      const purchaseNote = ` · 티커별 매수원가·회수율 ${Number(res.purchaseSyncedCount || 0)}건 동시 갱신`;
      const warnNote = Array.isArray(res.warnings) && res.warnings.length > 0 ? ` (참고: ${res.warnings[0]})` : '';
      setBannerInfo({
        type: 'success',
        text: `동기화 완료 (${modeLabel}) [${res.startDate} ~ ${res.endDate}]: 배당 상세 이력 신규 ${res.insertedCount}건, 갱신 ${res.updatedCount}건${purchaseNote}${warnNote}`,
      });
      await Promise.all([
        loadDividendBoard(1, appliedSearch, selectedYear, selectedTicker),
        loadTickerBoard({ year: tickerBoardYear, search: tickerAppliedSearch, sortBy: tickerSortBy, sortDir: tickerSortDir, page: 1 }),
        loadMonthlyChart(selectedYear, selectedTicker),
      ]);
    } catch (err) {
      setBannerInfo({
        type: 'error',
        text: `동기화 실패: ${err.message || '키움 REST API 연동 상태를 확인해주세요.'}`,
      });
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    const nextSearch = searchInput.trim();
    setAppliedSearch(nextSearch);
    loadDividendBoard(1, nextSearch, selectedYear, selectedTicker);
  };

  const handleSearchReset = () => {
    setSearchInput('');
    setAppliedSearch('');
    setSelectedTicker('');
    loadMonthlyChart(selectedYear, '');
    loadDividendBoard(1, '', selectedYear, '');
  };

  const handlePageChange = (nextPage) => {
    const safeNext = Math.max(1, Math.min(pagination.totalPages, nextPage));
    if (safeNext === pagination.page || isLoadingBoard) return;
    loadDividendBoard(safeNext, appliedSearch, selectedYear, selectedTicker);
  };

  const handleTickerBoardYearChange = (nextYr) => {
    setTickerBoardYear(nextYr);
    loadTickerBoard({ year: nextYr, search: tickerAppliedSearch, sortBy: tickerSortBy, sortDir: tickerSortDir, page: 1 });
  };

  const handleTickerSearchSubmit = (e) => {
    e.preventDefault();
    const q = tickerSearchInput.trim();
    setTickerAppliedSearch(q);
    loadTickerBoard({ year: tickerBoardYear, search: q, sortBy: tickerSortBy, sortDir: tickerSortDir, page: 1 });
  };

  const handleTickerSearchReset = () => {
    setTickerSearchInput('');
    setTickerAppliedSearch('');
    loadTickerBoard({ year: tickerBoardYear, search: '', sortBy: tickerSortBy, sortDir: tickerSortDir, page: 1 });
  };

  const handleTickerSortChange = (nextSortBy, nextSortDir) => {
    setTickerSortBy(nextSortBy);
    setTickerSortDir(nextSortDir);
    loadTickerBoard({ year: tickerBoardYear, search: tickerAppliedSearch, sortBy: nextSortBy, sortDir: nextSortDir, page: 1 });
  };

  const handlePurchaseUpdated = () => {
    loadTickerBoard({ year: tickerBoardYear, search: tickerAppliedSearch, sortBy: tickerSortBy, sortDir: tickerSortDir, page: tickerPagination.page });
    loadDividendBoard(pagination.page, appliedSearch, selectedYear, selectedTicker);
  };

  const handleCaptureScreenshot = async () => {
    if (isCapturing || !panelCaptureRef.current) return;
    setIsCapturing(true);
    setBannerInfo(null);
    try {
      const { filename, width, height } = await captureAndDownloadDividendScreenshot(
        panelCaptureRef.current,
        {
          activeTab,
          selectedYear,
          selectedTicker,
          tickerBoardYear,
          currency,
        }
      );
      setBannerInfo({
        type: 'success',
        text: `전체화면 스크린샷을 저장했습니다: ${filename} (${width}×${height}px)`,
      });
    } catch (err) {
      setBannerInfo({
        type: 'error',
        text: `스크린샷 촬영 실패: ${err?.message || '브라우저 환경에서 이미지를 생성하지 못했습니다.'}`,
      });
    } finally {
      setIsCapturing(false);
    }
  };

  const pageNumbers = (() => {
    const total = Math.max(1, pagination.totalPages);
    const cur = pagination.page;
    const windowSize = 7;
    let start = Math.max(1, cur - Math.floor(windowSize / 2));
    let end = Math.min(total, start + windowSize - 1);
    if (end - start + 1 < windowSize) {
      start = Math.max(1, end - windowSize + 1);
    }
    const nums = [];
    for (let p = start; p <= end; p += 1) {
      nums.push(p);
    }
    return nums;
  })();

  const isUsd = currency === 'USD';
  // 활성 탭에 맞춘 상단 KPI 요약 소스 선택
  const activeSummary = activeTab === 'tickers' ? tickerSummary : detailSummary;
  const kpiScopeLabel = activeTab === 'tickers'
    ? (tickerBoardYear === 'ALL' ? '전체 누적' : `${tickerBoardYear}년`)
    : (selectedTicker ? `${selectedYear} [${selectedTicker}]` : `${selectedYear}년`);

  const grossRecoveryPct = isUsd ? activeSummary.overallGrossRecoveryRateUsd : activeSummary.overallGrossRecoveryRateKrw;
  const netRecoveryPct = isUsd ? activeSummary.overallNetRecoveryRateUsd : activeSummary.overallNetRecoveryRateKrw;

  const totalCount = Number(pagination.totalCount || 0);
  const startNo = totalCount === 0 ? 0 : (pagination.page - 1) * FIXED_PAGE_SIZE + 1;
  const endNo = totalCount === 0 ? 0 : Math.min(totalCount, (pagination.page - 1) * FIXED_PAGE_SIZE + items.length);

  return (
    <>
      <div className="dividend-panel-wrapper" ref={panelCaptureRef}>
      {/* 1. 상단 컨트롤 바: 제목/동기화 상태 + 전역 원/달러 통화 전환 토글 + 전체 스크린샷 + 수동 동기화 버튼 */}
      <div className="board-card dividend-header-card">
        <div className="dividend-header-top">
          <div>
            <h2 className="section-title" style={{ marginBottom: '6px' }}>
              <span>💵 해외 주식 배당 · 티커별 원금 회수율{selectedTicker ? ` · ${selectedTicker}` : ''}</span>
            </h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {syncMeta.lastSyncDate ? (
                <span className="status-pill green" style={{ fontSize: '11.5px', padding: '4px 10px' }}>
                  ● 마지막 동기화: {syncMeta.lastSyncDate} ({syncMeta.lastSyncAt || '-'})
                </span>
              ) : (
                <span className="status-pill yellow" style={{ fontSize: '11.5px', padding: '4px 10px' }}>
                  ● 최초 동기화 대기 (조회 예정: 2025-01-01 ~ 오늘)
                </span>
              )}
              <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                다음 동기화 구간: <strong style={{ color: '#cbd5e1' }}>{syncMeta.nextSyncFrom || '2025-01-01'} ~ 오늘(KST)</strong>
              </span>
            </div>
          </div>

          <div className="dividend-header-actions">
            {/* 전역 원/달러 세그먼트 통화 토글 스위치 */}
            <div className="dividend-global-currency-toggle" role="group" aria-label="전역 통화 전환">
              <button
                type="button"
                className={`dividend-global-currency-btn ${isUsd ? 'active usd' : ''}`}
                onClick={() => handleCurrencyChange('USD')}
              >
                🇺🇸 달러 (USD $)
              </button>
              <button
                type="button"
                className={`dividend-global-currency-btn ${!isUsd ? 'active krw' : ''}`}
                onClick={() => handleCurrencyChange('KRW')}
              >
                🇰🇷 원화 (KRW ₩)
              </button>
            </div>

            <button
              type="button"
              className="btn-action dividend-screenshot-btn"
              onClick={handleCaptureScreenshot}
              disabled={isCapturing || isSyncing || isLoadingBoard || isLoadingTickerBoard}
              data-screenshot-ignore="true"
              title="현재 해외 주식 배당 화면 전체(차트·테이블 포함)를 고해상도 PNG 이미지로 저장합니다"
            >
              {isCapturing ? (
                <>
                  <span className="ai-spin-icon" style={{ display: 'inline-block' }}>⏳</span>
                  <span>스크린샷 저장 중...</span>
                </>
              ) : (
                <>
                  <span>📸</span>
                  <span>전체 스크린샷</span>
                </>
              )}
            </button>

            <button
              type="button"
              className="btn-primary dividend-sync-btn"
              onClick={handleManualSync}
              disabled={isSyncing || isCapturing}
            >
              {isSyncing ? (
                <>
                  <span className="ai-spin-icon" style={{ display: 'inline-block' }}>🔄</span>
                  <span>키움 배당·매수원가 동시 동기화 중...</span>
                </>
              ) : (
                <>
                  <span>🔄</span>
                  <span>배당·회수율 동기화</span>
                </>
              )}
            </button>
          </div>
        </div>

        {bannerInfo && (
          <div
            className={`dividend-banner ${bannerInfo.type === 'error' ? 'error' : 'success'}`}
            data-screenshot-ignore="true"
          >
            <span>{bannerInfo.type === 'error' ? '⚠️' : '✅'} {bannerInfo.text}</span>
            <button
              type="button"
              className="dividend-banner-close"
              onClick={() => setBannerInfo(null)}
              aria-label="배너 닫기"
            >
              ✕
            </button>
          </div>
        )}
      </div>

      {/* 2. 상단 요약 KPI 카드 — 탭에 따라 분기 (상세 이력 탭: 기존 연도별 4카드 / 티커별 회수율 탭: 원금·회수율 5카드) */}
      {activeTab === 'history' ? (
        <div className="metrics-grid">
          <div className="metric-card">
            <div className="metric-title">① {selectedTicker ? `${selectedYear} [${selectedTicker}]` : selectedYear} 누적 세후 배당금</div>
            <div className="metric-value" style={{ color: isUsd ? '#38bdf8' : '#34d399' }}>
              {isUsd ? formatUsd(detailSummary.totalNetUsd, 2) : formatKrw(detailSummary.totalNetKrw)}
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              {isUsd ? `약 ${formatKrw(detailSummary.totalNetKrw)}` : formatUsd(detailSummary.totalNetUsd, 2)}{' '}
              <span style={{ color: '#64748b' }}>
                (세전 {isUsd ? formatUsd(detailSummary.totalGrossUsd, 2) : formatKrw(detailSummary.totalGrossKrw)})
              </span>
            </div>
          </div>

          <div className="metric-card">
            <div className="metric-title">② {selectedTicker ? `${selectedYear} [${selectedTicker}]` : selectedYear} 총 배당 지급 건수</div>
            <div className="metric-value">
              {Number(detailSummary.totalCount || 0).toLocaleString('ko-KR')}건
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              배당 입금 발생 월: <strong style={{ color: '#cbd5e1' }}>{Number(detailSummary.activeMonthCount || 0)}개월</strong>
            </div>
          </div>

          <div className="metric-card">
            <div className="metric-title">③ {selectedTicker ? `${selectedYear} [${selectedTicker}]` : selectedYear} 월평균 배당금</div>
            <div className="metric-value" style={{ color: '#34d399' }}>
              {isUsd ? formatUsd(detailSummary.avgMonthlyNetUsd, 2) : formatKrw(detailSummary.avgMonthlyNetKrw)}
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              {isUsd ? `약 ${formatKrw(detailSummary.avgMonthlyNetKrw)} / 월` : `${formatUsd(detailSummary.avgMonthlyNetUsd, 2)} / 월`}{' '}
              <span style={{ color: '#64748b' }}>(경과 {detailSummary.elapsedMonths || 12}개월 기준)</span>
            </div>
          </div>

          <div className="metric-card">
            <div className="metric-title">④ {selectedTicker ? `${selectedYear} [${selectedTicker}]` : selectedYear} 누적 원천징수세 ({currency})</div>
            <div className="metric-value" style={{ color: '#f87171' }}>
              {isUsd ? formatUsd(detailSummary.totalTaxUsd, 2) : formatKrw(detailSummary.totalTaxKrw)}
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              {isUsd ? `약 ${formatKrw(detailSummary.totalTaxKrw)}` : formatUsd(detailSummary.totalTaxUsd, 2)} · 해외 현지 배당소득세 차감 합계
            </div>
          </div>
        </div>
      ) : (
        <div className="dividend-kpi-grid">
          {/* ① 총 매수 원금 (투자금) */}
          <div className="metric-card">
            <div className="metric-title">① 총 매수 원금 (투자금)</div>
            <div className="metric-value" style={{ color: '#e2e8f0' }}>
              {isUsd ? formatUsd(tickerSummary.totalCostUsd, 2) : formatKrw(tickerSummary.totalCostKrw)}
            </div>
            <div className="dividend-kpi-sub">
              {isUsd ? formatKrw(tickerSummary.totalCostKrw) : formatUsd(tickerSummary.totalCostUsd, 2)}
              <span style={{ color: '#64748b' }}> · {Number(tickerSummary.totalTickerCount || 0)}종목</span>
            </div>
          </div>

          {/* ② 누적 배당금 (세전) */}
          <div className="metric-card">
            <div className="metric-title">② {kpiScopeLabel} 누적 배당금 (세전)</div>
            <div className="metric-value" style={{ color: '#f8fafc' }}>
              {isUsd ? formatUsd(tickerSummary.totalGrossUsd, 2) : formatKrw(tickerSummary.totalGrossKrw)}
            </div>
            <div className="dividend-kpi-sub">
              {isUsd ? formatKrw(tickerSummary.totalGrossKrw) : formatUsd(tickerSummary.totalGrossUsd, 2)}
            </div>
          </div>

          {/* ③ 누적 배당금 (세후 · 실수령) */}
          <div className="metric-card">
            <div className="metric-title">③ {kpiScopeLabel} 누적 배당금 (세후 · 실수령)</div>
            <div className="metric-value" style={{ color: isUsd ? '#38bdf8' : '#34d399' }}>
              {isUsd ? formatUsd(tickerSummary.totalNetUsd, 2) : formatKrw(tickerSummary.totalNetKrw)}
            </div>
            <div className="dividend-kpi-sub">
              <span>{isUsd ? formatKrw(tickerSummary.totalNetKrw) : formatUsd(tickerSummary.totalNetUsd, 2)}</span>
              <span style={{ color: '#f87171', marginLeft: '6px' }}>
                (세금 -{isUsd ? formatUsd(tickerSummary.totalTaxUsd, 2) : formatKrw(tickerSummary.totalTaxKrw)})
              </span>
            </div>
          </div>

          {/* ④ 전체 원금 회수율 (세전 / 세후) */}
          <div className="metric-card">
            <div className="metric-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
              <span>④ 전체 원금 회수율</span>
              <span className={`dividend-kpi-cur-badge ${isUsd ? 'usd' : 'krw'}`}>
                {currency} 기준
              </span>
            </div>
            {netRecoveryPct !== null && netRecoveryPct !== undefined ? (
              <>
                <div className="metric-value dividend-kpi-recovery-val" style={{ color: isUsd ? '#38bdf8' : '#34d399' }}>
                  세후 {formatPct(netRecoveryPct)}
                </div>
                <div className="dividend-kpi-sub">
                  세전 <strong style={{ color: '#e2e8f0' }}>{formatPct(grossRecoveryPct)}</strong>
                </div>
              </>
            ) : (
              <>
                <div className="metric-value" style={{ color: '#64748b', fontSize: '18px' }}>
                  원금 미등록
                </div>
                <div className="dividend-kpi-sub">매수내역을 등록하면 회수율이 자동 산출됩니다</div>
              </>
            )}
          </div>

          {/* ⑤ 올해 누적 배당금 (세후 실수령 / 세전 병기) */}
          <div className="metric-card">
            <div className="metric-title">
              ⑤ 올해 누적 배당금 ({tickerSummary.currentYear || getCurrentKstYear()}년)
            </div>
            <div className="metric-value" style={{ color: '#34d399' }}>
              {isUsd ? formatUsd(tickerSummary.currentYearNetUsd, 2) : formatKrw(tickerSummary.currentYearNetKrw)}
            </div>
            <div className="dividend-kpi-sub">
              <span>
                {isUsd
                  ? formatKrw(tickerSummary.currentYearNetKrw)
                  : formatUsd(tickerSummary.currentYearNetUsd, 2)}
              </span>
              <span style={{ color: '#64748b', marginLeft: '6px' }}>
                (세전 {isUsd
                  ? formatUsd(tickerSummary.currentYearGrossUsd, 2)
                  : formatKrw(tickerSummary.currentYearGrossKrw)})
              </span>
            </div>
          </div>
        </div>
      )}

      {/* 3. 중단 — 상단 통화 토글과 100% 동기화된 월별 배당금 선그래프 */}
      <MonthlyDividendChart
        data={monthlyData}
        year={selectedYear}
        currency={currency}
        availableYears={availableYears}
        onYearChange={handleYearChange}
        selectedTicker={selectedTicker}
        selectedTickerName={selectedTickerObj?.stockName || ''}
        onClearTicker={() => handleTickerChange('')}
      />

      {/* 4. 하단 — 탭 전환 게시판 ([티커별 배당·회수율 현황] / [배당 지급 상세 이력]) */}
      <div className="board-card">
        <div className="dividend-board-tabs" role="tablist" aria-label="해외 배당 게시판 전환">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            className={`dividend-board-tab-btn ${activeTab === 'history' ? 'active' : ''}`}
            onClick={() => setActiveTab('history')}
          >
            📋 배당 지급 상세 이력 (50건 페이징)
            <span className="dividend-tab-count">{totalCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tickers'}
            className={`dividend-board-tab-btn ${activeTab === 'tickers' ? 'active' : ''}`}
            onClick={() => setActiveTab('tickers')}
          >
            📊 티커별 배당·회수율 현황
            <span className="dividend-tab-count">{Number(tickerSummary.totalTickerCount || 0)}</span>
          </button>
        </div>

        {activeTab === 'tickers' ? (
          <TickerDividendBoard
            currency={currency}
            tickerBoardYear={tickerBoardYear}
            availableYears={availableYears}
            onTickerBoardYearChange={handleTickerBoardYearChange}
            items={tickerItems}
            summary={tickerSummary}
            pagination={tickerPagination}
            isLoading={isLoadingTickerBoard}
            searchInput={tickerSearchInput}
            appliedSearch={tickerAppliedSearch}
            onSearchInputChange={setTickerSearchInput}
            onSearchSubmit={handleTickerSearchSubmit}
            onSearchReset={handleTickerSearchReset}
            sortBy={tickerSortBy}
            sortDir={tickerSortDir}
            onSortChange={handleTickerSortChange}
            onPageChange={(nextPg) =>
              loadTickerBoard({
                year: tickerBoardYear,
                search: tickerAppliedSearch,
                sortBy: tickerSortBy,
                sortDir: tickerSortDir,
                page: nextPg,
              })
            }
            selectedTicker={selectedTicker}
            onSelectTicker={handleTickerChange}
            onOpenPurchaseModal={(row) =>
              setPurchaseModalTarget({ ticker: row.ticker, stockName: row.stockName })
            }
          />
        ) : (
          <div>
            <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '12px', marginTop: '12px' }}>
              <div className="card-title">
                <span>📋 {selectedYear}년 해외 배당 지급 상세 이력</span>
                {selectedTicker && (
                  <span className="dividend-ticker-badge" style={{ fontSize: '12px' }}>
                    {selectedTicker}
                  </span>
                )}
                <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 500 }}>
                  (1페이지 {FIXED_PAGE_SIZE}건 · 지급일 최신순)
                </span>
              </div>

              <form onSubmit={handleSearchSubmit} className="dividend-search-form">
                <label className="dividend-board-ticker-select-wrap" htmlFor="dividend-board-ticker-select">
                  <span className="dividend-year-select-label">티커 선택</span>
                  <select
                    id="dividend-board-ticker-select"
                    className="dividend-year-select dividend-board-ticker-select"
                    value={selectedTicker}
                    onChange={(e) => handleTickerChange(e.target.value)}
                  >
                    <option value="">
                      전체 종목 ({availableTickers.length}개)
                    </option>
                    {availableTickers.map((t) => (
                      <option key={t.ticker} value={t.ticker}>
                        {t.ticker} · {t.stockName} ({t.count}건)
                      </option>
                    ))}
                  </select>
                </label>

                <input
                  type="text"
                  className="input-field dividend-search-input"
                  placeholder="티커 또는 종목명 검색..."
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                />
                <button type="submit" className="btn-action" style={{ padding: '8px 14px' }}>
                  🔍 검색
                </button>
                {(selectedTicker || searchInput || appliedSearch) && (
                  <button
                    type="button"
                    className="btn-action"
                    style={{ padding: '8px 12px', color: '#94a3b8' }}
                    onClick={handleSearchReset}
                  >
                    초기화
                  </button>
                )}
              </form>
            </div>

            <div className="table-wrapper">
              <table className="custom-table dividend-board-table">
                <thead>
                  <tr>
                    <th style={{ width: '68px', textAlign: 'center' }}>번호</th>
                    <th style={{ width: '108px' }}>지급일</th>
                    <th>종목명 / 티커</th>
                    <th style={{ textAlign: 'right' }}>보유수량</th>
                    <th style={{ textAlign: 'right' }}>주당배당금</th>
                    <th style={{ textAlign: 'right' }}>세전배당금</th>
                    <th style={{ textAlign: 'right' }}>세금(원천징수)</th>
                    <th style={{ textAlign: 'right' }}>실수령 배당금</th>
                    <th style={{ textAlign: 'right' }}>원화환산액</th>
                    <th style={{ width: '72px', textAlign: 'center' }}>통화</th>
                  </tr>
                </thead>
                <tbody>
                  {isLoadingBoard ? (
                    <tr>
                      <td colSpan={10} style={{ textAlign: 'center', padding: '44px 16px', color: '#94a3b8' }}>
                        {selectedYear}년 배당 이력을 불러오는 중입니다...
                      </td>
                    </tr>
                  ) : items.length === 0 ? (
                    <tr>
                      <td colSpan={10} style={{ textAlign: 'center', padding: '48px 20px', whiteSpace: 'normal' }}>
                        <div style={{ fontSize: '28px', marginBottom: '10px' }}>💵</div>
                        {selectedTicker || appliedSearch ? (
                          <div style={{ color: '#cbd5e1', fontSize: '13.5px', lineHeight: 1.6 }}>
                            선택한 조회 조건에 일치하는 {selectedYear}년 해외 배당 이력이 없습니다.
                          </div>
                        ) : (
                          <div style={{ color: '#cbd5e1', fontSize: '13.5px', lineHeight: 1.6 }}>
                            저장된 {selectedYear}년 해외 배당 이력이 없습니다. 우측 상단의{' '}
                            <strong style={{ color: '#38bdf8' }}>[배당 이력 동기화]</strong> 버튼을 눌러 데이터를 가져오세요.
                          </div>
                        )}
                      </td>
                    </tr>
                  ) : (
                    items.map((row, idx) => {
                      const rowNo = totalCount - ((pagination.page - 1) * FIXED_PAGE_SIZE + idx);
                      const cur = row.currency || 'USD';
                      return (
                        <tr key={row.unique_key || row.id}>
                          <td style={{ textAlign: 'center', color: '#94a3b8', fontFeatureSettings: '"tnum"' }}>
                            {rowNo}
                          </td>
                          <td style={{ fontFeatureSettings: '"tnum"', color: '#cbd5e1' }}>
                            {row.pay_date}
                          </td>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span
                                className={`dividend-ticker-badge clickable ${selectedTicker === row.ticker ? 'selected' : ''}`}
                                onClick={() => handleTickerChange(selectedTicker === row.ticker ? '' : row.ticker)}
                                title={selectedTicker === row.ticker ? '클릭하여 전체 종목으로 해제' : `${row.ticker} 종목만 보기`}
                              >
                                {row.ticker}
                              </span>
                              <span style={{ fontWeight: 600, color: '#f8fafc' }}>{row.stock_name}</span>
                            </div>
                          </td>
                          <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                            {formatShares(row.shares)}
                          </td>
                          <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"', color: '#cbd5e1' }}>
                            {Number(row.dividend_per_share || 0) > 0
                              ? formatForeignAmount(row.dividend_per_share, cur, 4)
                              : '-'}
                          </td>
                          <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                            {formatForeignAmount(row.gross_amount, cur, 2)}
                          </td>
                          <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"', color: '#f87171' }}>
                            -{formatForeignAmount(row.tax_amount, cur, 2)}
                          </td>
                          <td
                            style={{
                              textAlign: 'right',
                              fontFeatureSettings: '"tnum"',
                              fontWeight: 700,
                              color: '#38bdf8',
                            }}
                          >
                            +{formatForeignAmount(row.net_amount, cur, 2)}
                          </td>
                          <td
                            style={{
                              textAlign: 'right',
                              fontFeatureSettings: '"tnum"',
                              fontWeight: 600,
                              color: '#34d399',
                            }}
                          >
                            {Math.round(Number(row.net_amount_krw || 0)).toLocaleString('ko-KR')}원
                          </td>
                          <td style={{ textAlign: 'center' }}>
                            <span className="dividend-currency-badge">{cur}</span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* 50건 고정 서버 사이드 페이징 바 */}
            <div className="dividend-pagination-bar">
              <div className="dividend-pagination-info">
                {totalCount > 0 ? (
                  <>
                    총 <strong>{totalCount.toLocaleString('ko-KR')}</strong>건 중{' '}
                    <strong>{startNo.toLocaleString('ko-KR')}~{endNo.toLocaleString('ko-KR')}</strong>건 표시 (1페이지 {FIXED_PAGE_SIZE}건)
                  </>
                ) : (
                  <>총 0건 표시 (1페이지 {FIXED_PAGE_SIZE}건)</>
                )}
              </div>

              <div className="pagination-container" style={{ marginTop: 0 }}>
                <button
                  type="button"
                  className="page-btn"
                  disabled={pagination.page <= 1 || isLoadingBoard}
                  onClick={() => handlePageChange(1)}
                  title="첫 페이지"
                >
                  &lt;&lt;
                </button>
                <button
                  type="button"
                  className="page-btn"
                  disabled={pagination.page <= 1 || isLoadingBoard}
                  onClick={() => handlePageChange(pagination.page - 1)}
                  title="이전 페이지"
                >
                  &lt;
                </button>

                {pageNumbers.map((num) => (
                  <button
                    key={num}
                    type="button"
                    className={`page-btn ${pagination.page === num ? 'active' : ''}`}
                    disabled={isLoadingBoard}
                    onClick={() => handlePageChange(num)}
                  >
                    {num}
                  </button>
                ))}

                <button
                  type="button"
                  className="page-btn"
                  disabled={pagination.page >= pagination.totalPages || isLoadingBoard}
                  onClick={() => handlePageChange(pagination.page + 1)}
                  title="다음 페이지"
                >
                  &gt;
                </button>
                <button
                  type="button"
                  className="page-btn"
                  disabled={pagination.page >= pagination.totalPages || isLoadingBoard}
                  onClick={() => handlePageChange(pagination.totalPages)}
                  title="마지막 페이지"
                >
                  &gt;&gt;
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      </div>

      {/* 티커 매수 이력 관리 모달 (스크린샷 캡처 영역 바깥) */}
      <TickerPurchaseModal
        isOpen={Boolean(purchaseModalTarget)}
        ticker={purchaseModalTarget?.ticker || ''}
        stockName={purchaseModalTarget?.stockName || ''}
        onClose={() => setPurchaseModalTarget(null)}
        onUpdated={handlePurchaseUpdated}
      />
    </>
  );
}
