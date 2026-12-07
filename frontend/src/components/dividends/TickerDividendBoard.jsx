/**
 * [Antigravity-Comment]
 * @file TickerDividendBoard.jsx
 * @description
 * 티커별 구매가(1회 최초 매수 / 복수 분할 가중평균 매수), 세전·세후 누적 배당금(USD/KRW 병기),
 * 세전·세후 원금 회수율(%) 및 합계 행(`<tfoot>`)을 제공하는 게시판 컴포넌트입니다.
 * 상단 원/달러 통화 전환 토글(`currency`)에 따라 주 표기/보조 표기 및 회수율 기준이 즉시 동적 전환됩니다.
 */
import React from 'react';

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

function formatShares(val) {
  const num = Number(val || 0);
  if (num <= 0) return '-';
  return `${num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  })}주`;
}

function renderDualMoney(usdVal, krwVal, currency, accentClass = '') {
  const usdText = formatUsd(usdVal, 2);
  const krwText = formatKrw(krwVal);
  const isUsd = currency === 'USD';
  return (
    <div className="dividend-dual-cell">
      <span className={`primary ${accentClass}`}>
        {isUsd ? usdText : krwText}
      </span>
      <span className="secondary">
        {isUsd ? krwText : usdText}
      </span>
    </div>
  );
}

export default function TickerDividendBoard({
  currency = 'USD',
  tickerBoardYear = 'ALL',
  availableYears = ['2026', '2025'],
  onTickerBoardYearChange,
  items = [],
  summary = {},
  pagination = { page: 1, pageSize: 50, totalCount: 0, totalPages: 1 },
  isLoading = false,
  searchInput = '',
  appliedSearch = '',
  onSearchInputChange,
  onSearchSubmit,
  onSearchReset,
  sortBy = 'netDividendUsd',
  sortDir = 'desc',
  onSortChange,
  onPageChange,
  selectedTicker = '',
  onSelectTicker,
  onOpenPurchaseModal,
}) {
  const isUsd = currency === 'USD';
  const totalCount = Number(pagination.totalCount || 0);

  const overallGrossRec = isUsd ? summary.overallGrossRecoveryRateUsd : summary.overallGrossRecoveryRateKrw;
  const overallNetRec = isUsd ? summary.overallNetRecoveryRateUsd : summary.overallNetRecoveryRateKrw;

  const sortOptions = [
    { value: isUsd ? 'netDividendUsd:desc' : 'netDividendKrw:desc', label: '세후 배당금 높은순' },
    { value: isUsd ? 'netRecoveryRateUsd:desc' : 'netRecoveryRateKrw:desc', label: '세후 회수율 높은순' },
    { value: isUsd ? 'totalCostUsd:desc' : 'totalCostKrw:desc', label: '총 매수원금 높은순' },
    { value: 'ticker:asc', label: '티커명 오름차순' },
    { value: 'dividendCount:desc', label: '지급횟수 많은순' },
  ];

  const currentSortKey = `${sortBy}:${sortDir}`;

  return (
    <div>
      {/* 게시판 필터·검색·정렬 툴바 */}
      <div className="dividend-ticker-toolbar">
        <div className="dividend-period-pills" role="group" aria-label="집계 기간 필터">
          <button
            type="button"
            className={`dividend-period-btn ${tickerBoardYear === 'ALL' ? 'active' : ''}`}
            onClick={() => onTickerBoardYearChange && onTickerBoardYearChange('ALL')}
          >
            전체 누적
          </button>
          {availableYears.map((yr) => (
            <button
              key={yr}
              type="button"
              className={`dividend-period-btn ${tickerBoardYear === yr ? 'active' : ''}`}
              onClick={() => onTickerBoardYearChange && onTickerBoardYearChange(yr)}
            >
              {yr}년
            </button>
          ))}
        </div>

        <form onSubmit={onSearchSubmit} className="dividend-search-form">
          <select
            className="dividend-year-select"
            value={sortOptions.some((o) => o.value === currentSortKey) ? currentSortKey : sortOptions[0].value}
            onChange={(e) => {
              const [nextField, nextDir] = e.target.value.split(':');
              if (onSortChange) onSortChange(nextField, nextDir);
            }}
            aria-label="정렬 기준"
          >
            {sortOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                정렬: {opt.label}
              </option>
            ))}
          </select>

          <input
            type="text"
            className="input-field dividend-search-input"
            placeholder="티커 또는 종목명 검색..."
            value={searchInput}
            onChange={(e) => onSearchInputChange && onSearchInputChange(e.target.value)}
          />
          <button type="submit" className="btn-action" style={{ padding: '8px 14px' }}>
            🔍 검색
          </button>
          {(searchInput || appliedSearch) && (
            <button
              type="button"
              className="btn-action"
              style={{ padding: '8px 12px', color: '#94a3b8' }}
              onClick={onSearchReset}
            >
              초기화
            </button>
          )}
        </form>
      </div>

      {/* 티커별 배당·회수율 테이블 */}
      <div className="table-wrapper">
        <table className="custom-table dividend-ticker-table">
          <thead>
            <tr>
              <th style={{ width: '54px', textAlign: 'center' }}>번호</th>
              <th style={{ minWidth: '185px' }}>티커 / 종목명</th>
              <th style={{ textAlign: 'right', minWidth: '88px' }}>보유(매수) 수량</th>
              <th style={{ textAlign: 'right', minWidth: '165px' }}>구매가 (단가 / 총 매수원금)</th>
              <th style={{ textAlign: 'right', minWidth: '132px' }}>누적 배당금 (세전)</th>
              <th style={{ textAlign: 'right', minWidth: '132px' }}>누적 배당금 (세후)</th>
              <th style={{ minWidth: '175px' }}>원금 회수율 (세전 / 세후)</th>
              <th style={{ textAlign: 'center', minWidth: '108px' }}>지급횟수 / 최근일</th>
              <th style={{ textAlign: 'center', width: '96px' }}>매수가 관리</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr>
                <td colSpan={9} style={{ textAlign: 'center', padding: '44px 16px', color: '#94a3b8' }}>
                  티커별 배당·회수율 현황을 집계하는 중입니다...
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={9} style={{ textAlign: 'center', padding: '48px 20px', whiteSpace: 'normal' }}>
                  <div style={{ fontSize: '28px', marginBottom: '10px' }}>📊</div>
                  <div style={{ color: '#cbd5e1', fontSize: '13.5px', lineHeight: 1.6 }}>
                    {appliedSearch
                      ? `"${appliedSearch}"에 일치하는 티커가 없습니다.`
                      : '집계할 해외 주식 배당 또는 매수 이력이 없습니다. 우측 상단의 [배당 이력 동기화] 버튼을 눌러 데이터를 가져오세요.'}
                  </div>
                </td>
              </tr>
            ) : (
              items.map((row) => {
                const grossRec = isUsd ? row.grossRecoveryRateUsd : row.grossRecoveryRateKrw;
                const netRec = isUsd ? row.netRecoveryRateUsd : row.netRecoveryRateKrw;
                const hasCost = (isUsd ? row.totalCostUsd : row.totalCostKrw) > 0;
                const progressWidth = netRec !== null && Number.isFinite(netRec)
                  ? Math.max(0, Math.min(100, netRec))
                  : 0;

                return (
                  <tr key={row.ticker}>
                    <td style={{ textAlign: 'center', color: '#94a3b8', fontFeatureSettings: '"tnum"' }}>
                      {row.rowNo}
                    </td>
                    <td>
                      <div className="dividend-ticker-info-cell">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
                          <span
                            className={`dividend-ticker-badge clickable ${selectedTicker === row.ticker ? 'selected' : ''}`}
                            onClick={() => onSelectTicker && onSelectTicker(selectedTicker === row.ticker ? '' : row.ticker)}
                            title={selectedTicker === row.ticker ? '전체 종목 차트로 복귀' : `${row.ticker} 월별 배당 차트 보기`}
                          >
                            {row.ticker}
                          </span>
                          <span style={{ fontWeight: 600, color: '#f8fafc' }}>{row.stockName}</span>
                        </div>
                        <div style={{ marginTop: '4px' }}>
                          {row.priceBasisType === 'INITIAL' ? (
                            <span className="dividend-basis-badge initial">최초 매수</span>
                          ) : row.priceBasisType === 'AVERAGE' ? (
                            <span className="dividend-basis-badge average">
                              {row.isHoldingBasis ? '보유 평균' : `평균 · ${row.purchaseCount}회 매수`}
                            </span>
                          ) : (
                            <span className="dividend-basis-badge none">원금 미등록</span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"', color: '#e2e8f0' }}>
                      {formatShares(row.totalShares)}
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                      {hasCost ? (
                        <div className="dividend-cost-cell">
                          <div className="dividend-cost-line">
                            <span className="cost-tag">단가</span>
                            {renderDualMoney(row.avgBuyPriceUsd, row.avgBuyPriceKrw, currency)}
                          </div>
                          <div className="dividend-cost-line total">
                            <span className="cost-tag">원금</span>
                            {renderDualMoney(row.totalCostUsd, row.totalCostKrw, currency, 'cost-accent')}
                          </div>
                        </div>
                      ) : (
                        <span style={{ color: '#64748b', fontSize: '12px' }}>원금 미등록</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                      {renderDualMoney(row.grossDividendUsd, row.grossDividendKrw, currency)}
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                      {renderDualMoney(row.netDividendUsd, row.netDividendKrw, currency, isUsd ? 'net-usd' : 'net-krw')}
                    </td>
                    <td>
                      {hasCost && netRec !== null ? (
                        <div className="dividend-recovery-cell">
                          <div className="dividend-recovery-rates">
                            <span className="rec-gross">
                              세전 <strong>{formatPct(grossRec)}</strong>
                            </span>
                            <span className="rec-net">
                              세후 <strong>{formatPct(netRec)}</strong>
                            </span>
                          </div>
                          <div className="dividend-recovery-bar-track" title={`세후 원금 회수율 ${formatPct(netRec)} (${currency} 기준)`}>
                            <div
                              className={`dividend-recovery-bar-fill ${isUsd ? 'usd' : 'krw'}`}
                              style={{ width: `${progressWidth}%` }}
                            />
                          </div>
                        </div>
                      ) : (
                        <span className="dividend-basis-badge none">원금 미등록</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'center', fontFeatureSettings: '"tnum"' }}>
                      <div style={{ fontWeight: 600, color: '#e2e8f0' }}>{row.dividendCount}회</div>
                      <div style={{ fontSize: '11.5px', color: '#94a3b8' }}>{row.lastPayDate || '-'}</div>
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <button
                        type="button"
                        className="btn-action dividend-manage-btn"
                        onClick={() => onOpenPurchaseModal && onOpenPurchaseModal(row)}
                      >
                        ✏️ 매수내역
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>

          {/* 전체 티커 합계 행 (tfoot) */}
          {items.length > 0 && (
            <tfoot>
              <tr className="dividend-tfoot-row">
                <td colSpan={3} style={{ textAlign: 'left', fontWeight: 700, color: '#f8fafc' }}>
                  전체 합계 ({Number(summary.totalTickerCount || items.length)}개 종목 · {currency} 기준)
                </td>
                <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                  {renderDualMoney(summary.totalCostUsd, summary.totalCostKrw, currency, 'cost-accent')}
                </td>
                <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                  {renderDualMoney(summary.totalGrossUsd, summary.totalGrossKrw, currency)}
                </td>
                <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                  {renderDualMoney(summary.totalNetUsd, summary.totalNetKrw, currency, isUsd ? 'net-usd' : 'net-krw')}
                </td>
                <td>
                  {overallNetRec !== null && overallNetRec !== undefined ? (
                    <div className="dividend-recovery-cell">
                      <div className="dividend-recovery-rates">
                        <span className="rec-gross">
                          세전 <strong>{formatPct(overallGrossRec)}</strong>
                        </span>
                        <span className="rec-net">
                          세후 <strong>{formatPct(overallNetRec)}</strong>
                        </span>
                      </div>
                      <div className="dividend-recovery-bar-track">
                        <div
                          className={`dividend-recovery-bar-fill ${isUsd ? 'usd' : 'krw'}`}
                          style={{ width: `${Math.max(0, Math.min(100, overallNetRec))}%` }}
                        />
                      </div>
                    </div>
                  ) : (
                    <span className="dividend-basis-badge none">원금 미등록</span>
                  )}
                </td>
                <td style={{ textAlign: 'center', fontWeight: 700, color: '#cbd5e1' }}>
                  {Number(summary.totalDividendCount || 0).toLocaleString('ko-KR')}회
                </td>
                <td />
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* 페이징 바 */}
      {totalCount > pagination.pageSize && (
        <div className="dividend-pagination-bar">
          <div className="dividend-pagination-info">
            총 <strong>{totalCount.toLocaleString('ko-KR')}</strong>개 티커 (페이지 {pagination.page} / {pagination.totalPages})
          </div>
          <div className="pagination-container" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="page-btn"
              disabled={pagination.page <= 1 || isLoading}
              onClick={() => onPageChange && onPageChange(pagination.page - 1)}
            >
              &lt;
            </button>
            <button
              type="button"
              className="page-btn active"
              disabled
            >
              {pagination.page}
            </button>
            <button
              type="button"
              className="page-btn"
              disabled={pagination.page >= pagination.totalPages || isLoading}
              onClick={() => onPageChange && onPageChange(pagination.page + 1)}
            >
              &gt;
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
