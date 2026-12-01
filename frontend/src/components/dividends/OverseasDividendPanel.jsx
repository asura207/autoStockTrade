/**
 * [Antigravity-Comment]
 * @file OverseasDividendPanel.jsx
 * @description
 * 키움증권 REST API 기반 '해외 주식 배당' 메인 패널 컴포넌트입니다.
 * - 기본 조회 연도는 항상 조회 시점(KST 기준) 해당 연도로 설정되며, 그래프 상단 연도 선택 SELECT BOX로 연도별 전환이 가능합니다.
 * - 하단 게시판 조회 영역에 종목(티커) 선택 SELECT BOX를 제공하며, 티커 선택 시 게시판·요약 KPI·상단 월별 배당금 선그래프가 동시에 해당 종목 기준으로 연동 전환됩니다.
 * - 화면 진입·새로고침·연도/티커/페이지 이동·검색 시에는 오직 DB 데이터만 조회합니다.
 */
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '../../services/api';
import MonthlyDividendChart from './MonthlyDividendChart';

const FIXED_PAGE_SIZE = 50;

function getCurrentKstYear() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
  }).format(new Date());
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
  const [selectedYear, setSelectedYear] = useState(() => getCurrentKstYear());
  const [availableYears, setAvailableYears] = useState(() => {
    const curYr = getCurrentKstYear();
    return curYr === '2025' ? ['2025'] : [curYr, '2025'];
  });

  const [selectedTicker, setSelectedTicker] = useState('');
  const [availableTickers, setAvailableTickers] = useState([]);

  const [items, setItems] = useState([]);
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: FIXED_PAGE_SIZE,
    totalCount: 0,
    totalPages: 1,
  });
  const [summary, setSummary] = useState({
    totalCount: 0,
    activeMonthCount: 0,
    elapsedMonths: 12,
    totalGrossUsd: 0,
    totalTaxUsd: 0,
    totalNetUsd: 0,
    totalNetKrw: 0,
    avgMonthlyNetUsd: 0,
    avgMonthlyNetKrw: 0,
  });
  const [syncMeta, setSyncMeta] = useState({
    isInitialized: false,
    hasSyncHistory: false,
    lastSyncDate: '',
    lastSyncAt: '',
    nextSyncFrom: '2025-01-01',
  });
  const [monthlyData, setMonthlyData] = useState([]);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [isLoadingBoard, setIsLoadingBoard] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [bannerInfo, setBannerInfo] = useState(null);

  const selectedTickerObj = useMemo(
    () => availableTickers.find((t) => t.ticker === selectedTicker) || null,
    [availableTickers, selectedTicker]
  );

  /**
   * [Antigravity-Comment]
   * DB 전용 월별 배당금 추이 시계열 조회 (티커 선택 시 해당 종목의 월별 지급액만 조회)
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
   * DB 전용 배당 게시판 목록 조회 (연도 변경 시 해당 연도에 없는 티커가 선택되어 있으면 자동으로 전체 종목으로 폴백)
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

      // 연도 전환 시 이전 연도에서 선택한 티커가 새 연도에 존재하지 않으면 전체 종목('')으로 자동 복귀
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
          setSummary((prev) => ({ ...prev, ...fallbackBoard.summary }));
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
        setSummary((prev) => ({ ...prev, ...res.summary }));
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

  // 마운트 시 조회일 기준 해당 연도 DB 데이터만 초기 로드 (자동 외부 API 호출 없음)
  useEffect(() => {
    const initialYear = getCurrentKstYear();
    loadDividendBoard(1, '', initialYear, '');
    loadMonthlyChart(initialYear, '');
  }, []);

  /**
   * [Antigravity-Comment]
   * 그래프 상단 연도 SELECT BOX 변경 핸들러
   */
  const handleYearChange = (nextYear) => {
    const yr = String(nextYear || getCurrentKstYear());
    setSelectedYear(yr);
    loadMonthlyChart(yr, selectedTicker);
    loadDividendBoard(1, appliedSearch, yr, selectedTicker);
  };

  /**
   * [Antigravity-Comment]
   * 게시판 조회 영역 티커 SELECT BOX 변경 핸들러: 게시판·KPI 및 상단 월별 선그래프를 해당 종목으로 즉시 동기화
   */
  const handleTickerChange = (nextTickerValue) => {
    const nextTicker = String(nextTickerValue || '').trim().toUpperCase();
    setSelectedTicker(nextTicker);
    loadMonthlyChart(selectedYear, nextTicker);
    loadDividendBoard(1, appliedSearch, selectedYear, nextTicker);
  };

  /**
   * [Antigravity-Comment]
   * 사용자가 `[🔄 배당 이력 동기화]` 버튼을 클릭했을 때만 실행되는 수동 동기화 핸들러
   */
  const handleManualSync = async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    setBannerInfo(null);
    try {
      const res = await api.syncOverseasDividends();
      const modeLabel = res.syncType === 'INITIAL' ? '최초 전체 수집' : '증분 동기화';
      setBannerInfo({
        type: 'success',
        text: `동기화 완료 (${modeLabel}) [${res.startDate} ~ ${res.endDate}]: 신규 ${res.insertedCount}건, 갱신 ${res.updatedCount}건 (API 조회 ${res.fetchedCount}건)`,
      });
      await Promise.all([
        loadMonthlyChart(selectedYear, selectedTicker),
        loadDividendBoard(1, appliedSearch, selectedYear, selectedTicker),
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

  const totalCount = Number(pagination.totalCount || 0);
  const startNo = totalCount === 0 ? 0 : (pagination.page - 1) * FIXED_PAGE_SIZE + 1;
  const endNo = totalCount === 0 ? 0 : Math.min(totalCount, (pagination.page - 1) * FIXED_PAGE_SIZE + items.length);
  const scopePrefix = selectedTicker ? `${selectedYear} [${selectedTicker}]` : `${selectedYear}`;

  return (
    <div className="dividend-panel-wrapper">
      {/* 1. 상단 컨트롤 바 */}
      <div className="board-card dividend-header-card">
        <div className="dividend-header-top">
          <div>
            <h2 className="section-title" style={{ marginBottom: '6px' }}>
              <span>💵 {selectedYear} 해외 주식 배당 이력{selectedTicker ? ` · ${selectedTicker}` : ''}</span>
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

          <button
            type="button"
            className="btn-primary dividend-sync-btn"
            onClick={handleManualSync}
            disabled={isSyncing}
          >
            {isSyncing ? (
              <>
                <span className="ai-spin-icon" style={{ display: 'inline-block' }}>🔄</span>
                <span>키움 REST API 동기화 중...</span>
              </>
            ) : (
              <>
                <span>🔄</span>
                <span>배당 이력 동기화</span>
              </>
            )}
          </button>
        </div>

        {bannerInfo && (
          <div className={`dividend-banner ${bannerInfo.type === 'error' ? 'error' : 'success'}`}>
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

      {/* 2. 요약 KPI 카드 (4개 가로 배치 — 연도 및 선택 티커 기준 실시간 반영) */}
      <div className="metrics-grid">
        <div className="metric-card">
          <div className="metric-title">① {scopePrefix} 누적 세후 배당금</div>
          <div className="metric-value" style={{ color: '#38bdf8' }}>
            ${Number(summary.totalNetUsd || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div style={{ fontSize: '12px', color: '#94a3b8' }}>
            약 {Math.round(Number(summary.totalNetKrw || 0)).toLocaleString('ko-KR')}원{' '}
            <span style={{ color: '#64748b' }}>
              (세전 ${Number(summary.totalGrossUsd || 0).toFixed(2)})
            </span>
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-title">② {scopePrefix} 총 배당 지급 건수</div>
          <div className="metric-value">
            {Number(summary.totalCount || 0).toLocaleString('ko-KR')}건
          </div>
          <div style={{ fontSize: '12px', color: '#94a3b8' }}>
            배당 입금 발생 월: <strong style={{ color: '#cbd5e1' }}>{Number(summary.activeMonthCount || 0)}개월</strong>
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-title">③ {scopePrefix} 월평균 배당금</div>
          <div className="metric-value" style={{ color: '#34d399' }}>
            ${Number(summary.avgMonthlyNetUsd || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div style={{ fontSize: '12px', color: '#94a3b8' }}>
            약 {Math.round(Number(summary.avgMonthlyNetKrw || 0)).toLocaleString('ko-KR')}원 / 월{' '}
            <span style={{ color: '#64748b' }}>(경과 {summary.elapsedMonths || 12}개월 기준)</span>
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-title">④ {scopePrefix} 누적 원천징수세 (USD)</div>
          <div className="metric-value" style={{ color: '#f87171' }}>
            ${Number(summary.totalTaxUsd || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div style={{ fontSize: '12px', color: '#94a3b8' }}>
            해외 현지 배당소득세 차감 합계
          </div>
        </div>
      </div>

      {/* 3. 중단 — 그래프 상단 연도 SELECT BOX + 티커 연동 월별 배당금 선그래프 */}
      <MonthlyDividendChart
        data={monthlyData}
        year={selectedYear}
        availableYears={availableYears}
        onYearChange={handleYearChange}
        selectedTicker={selectedTicker}
        selectedTickerName={selectedTickerObj?.stockName || ''}
        onClearTicker={() => handleTickerChange('')}
      />

      {/* 4. 하단 — 게시물 형식 배당 이력 게시판 + 티커 SELECT BOX + 50건 페이징 */}
      <div className="board-card">
        <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '12px' }}>
          <div className="card-title">
            <span>📋 {selectedYear}년 해외 배당 지급 내역 게시판</span>
            {selectedTicker && (
              <span className="dividend-ticker-badge" style={{ fontSize: '12px' }}>
                {selectedTicker}
              </span>
            )}
            <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 500 }}>
              (1페이지 {FIXED_PAGE_SIZE}건 · 지급일 최신순)
            </span>
          </div>

          {/* 게시판 조회 영역: 티커 SELECT BOX + 키워드 검색창 + 검색/초기화 버튼 */}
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
                        선택한 조회 조건({selectedTicker ? `티커: ${selectedTicker}` : ''}{selectedTicker && appliedSearch ? ', ' : ''}{appliedSearch ? `검색어: "${appliedSearch}"` : ''})에 일치하는 {selectedYear}년 해외 배당 이력이 없습니다.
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
    </div>
  );
}
