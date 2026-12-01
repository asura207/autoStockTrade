/**
 * [Antigravity-Comment]
 * @file AllTradesHistoryTable.jsx
 * @description 실전 매매(mode: 'REAL') 체결 내역 및 실현 손익 원장을 조회·필터링·페이징하여 표시하는 테이블 컴포넌트.
 *
 * 아키텍처 내 위치:
 * - `StatsPanel.jsx` 최하단 섹션에 포함되어, 요약 지표/차트 아래에서 개별 거래 단위 원장을 상세 조회하는 역할을 담당한다.
 *
 * 주요 의존 모듈 및 외부 연동:
 * - `react` (`useState`, `useEffect`, `useCallback`, `useRef`): 상태 관리, 필터 변경 감지, API 조회 메모이제이션, 스크롤 제어.
 * - `../../services/api` (`api.getTrades`): 백엔드 거래 내역 조회 API(`/api/trades`)와 연동하여 서버사이드 페이지네이션 데이터 수신.
 */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';

/**
 * [Antigravity-Comment] 실전 매매 체결 및 실현 손익 내역 테이블 컴포넌트
 *
 * 역할:
 * - 모의투자를 제외한 실제 거래(`mode: 'REAL'`)만 서버에서 20건 단위로 조회해 테이블로 렌더링한다.
 * - 담당 봇, 체결 상태, 손익 구분, 종목명/코드 검색 필터 및 페이지네이션 UI를 제공한다.
 *
 * @param {Object} props
 * @param {Array<Object>} [props.bots=[]] - 대시보드에서 전달받은 전체 봇 목록 (실전 봇 필터 드롭다운 구성에 사용)
 * @returns {JSX.Element} 실전 거래 원장 카드 UI
 */
export default function AllTradesHistoryTable({ bots = [] }) {
  // [Antigravity-Comment] 현재 페이지에 표시할 실전 거래 목록 배열
  const [trades, setTrades] = useState([]);
  // [Antigravity-Comment] 서버사이드 페이지네이션 메타 정보 (기본 한 페이지 20건 고정)
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 20,
    totalCount: 0,
    totalPages: 1,
  });
  // [Antigravity-Comment] API 요청 진행 중 여부 (중복 클릭 방지 및 로딩 상태 표시용)
  const [loading, setLoading] = useState(false);

  // Filters (오직 실제 거래 'REAL'만 조회)
  // [Antigravity-Comment] 담당 봇 필터 상태 ('ALL' 또는 특정 bot_id 문자열)
  const [botFilter, setBotFilter] = useState('ALL');
  // [Antigravity-Comment] 체결 상태 필터 ('ALL': 전체 | 'CLOSED': 청산완료 | 'HOLDING': 보유중)
  const [statusFilter, setStatusFilter] = useState('ALL'); // 'ALL' | 'CLOSED' | 'HOLDING'
  // [Antigravity-Comment] 손익 구분 필터 ('ALL': 전체 | 'PROFIT': 수익(+) | 'LOSS': 손실(-))
  const [profitFilter, setProfitFilter] = useState('ALL'); // 'ALL' | 'PROFIT' | 'LOSS'
  // [Antigravity-Comment] 검색 입력창 제어 상태(타이핑 중인 임시 문자열)와 실제 API 요청에 반영되는 확정 검색어 분리
  // 입력 중 매 글자마다 API를 호출하지 않고, 폼 제출 시점에만 searchTerm을 갱신해 조회하기 위함
  const [searchInput, setSearchInput] = useState('');
  const [searchTerm, setSearchTerm] = useState('');

  // [Antigravity-Comment] 페이지 이동 시 테이블 카드 상단으로 부드럽게 스크롤하기 위한 DOM 참조
  const tableTopRef = useRef(null);

  // Fetch real trades only from API with server-side pagination
  /**
   * [Antigravity-Comment] 실전 거래 내역 API 조회 함수
   *
   * 동작 흐름:
   * 1. `mode: 'REAL'`, `limit: 20` 및 현재 활성화된 필터만 쿼리 파라미터로 조립한다.
   * 2. `api.getTrades(params)` 호출 후 응답의 `trades`와 `pagination` 상태를 갱신한다.
   * 3. 오류 발생 시 콘솔 에러를 기록하고 로딩 상태를 안전하게 해제한다.
   *
   * @param {number} [pageToFetch=pagination.page] - 조회할 목표 페이지 번호 (1부터 시작)
   */
  const fetchTrades = useCallback(async (pageToFetch = pagination.page) => {
    setLoading(true);
    try {
      const params = {
        mode: 'REAL', // 가상 매매 제외, 실제 거래만 조회
        page: pageToFetch,
        limit: 20,
      };
      // [Antigravity-Comment] 전체('ALL')가 아닌 선택된 필터만 서버 쿼리에 포함
      if (botFilter !== 'ALL') params.botId = botFilter;
      if (statusFilter !== 'ALL') params.status = statusFilter;
      if (profitFilter !== 'ALL') params.profitType = profitFilter;
      if (searchTerm.trim()) params.search = searchTerm.trim();

      const res = await api.getTrades(params);
      setTrades(res.trades || []);
      if (res.pagination) {
        setPagination(res.pagination);
      }
    } catch (err) {
      console.error('[AllTradesHistoryTable] 실전 거래 내역 로드 실패:', err);
    } finally {
      setLoading(false);
    }
  }, [botFilter, statusFilter, profitFilter, searchTerm, pagination.page]);

  // Initial and filter change effect
  // [Antigravity-Comment] 초기 마운트 및 필터(봇/상태/손익/검색어) 변경 시 항상 1페이지부터 새로 조회
  useEffect(() => {
    fetchTrades(1);
  }, [botFilter, statusFilter, profitFilter, searchTerm]);

  // Page change handler
  /**
   * [Antigravity-Comment] 페이지 번호 변경 이벤트 핸들러
   *
   * - 유효 범위를 벗어나거나 현재 페이지와 같으면 API 재호출을 건너뛴다.
   * - 페이지 변경 시 새 데이터를 조회하고 테이블 상단으로 부드럽게 스크롤한다.
   *
   * @param {number} newPage - 이동할 대상 페이지 번호
   */
  const handlePageChange = (newPage) => {
    if (newPage < 1 || newPage > pagination.totalPages || newPage === pagination.page) return;
    fetchTrades(newPage);
    if (tableTopRef.current) {
      tableTopRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  /**
   * [Antigravity-Comment] 종목 검색 폼 제출 핸들러 (기본 submit 새로고침 차단 후 검색어 확정)
   * @param {React.FormEvent} e
   */
  const handleSearchSubmit = (e) => {
    e.preventDefault();
    setSearchTerm(searchInput);
  };

  /**
   * [Antigravity-Comment] 검색 입력값 및 확정 검색어를 모두 초기화하여 전체 목록을 재조회하는 핸들러
   */
  const handleSearchReset = () => {
    setSearchInput('');
    setSearchTerm('');
  };

  // Generate pagination buttons window
  /**
   * [Antigravity-Comment] 하단 페이지 번호 버튼 슬라이딩 윈도우 계산 함수
   *
   * - 최대 7개의 페이지 번호 버튼을 현재 페이지 중심으로 배치한다.
   * - 마지막 페이지 부근에서 표시 개수가 7개 미만으로 줄지 않도록 start를 역보정한다.
   *
   * @returns {Array<number>} 렌더링할 페이지 번호 배열
   */
  const getPaginationWindow = () => {
    const { page, totalPages } = pagination;
    const maxButtons = 7;
    let start = Math.max(1, page - Math.floor(maxButtons / 2));
    let end = start + maxButtons - 1;
    if (end > totalPages) {
      end = totalPages;
      start = Math.max(1, end - maxButtons + 1);
    }
    const pages = [];
    for (let p = start; p <= end; p++) {
      pages.push(p);
    }
    return pages;
  };

  // [Antigravity-Comment] 현재 페이지에 표시 중인 레코드 순번 범위 계산 (건수 요약 문구 표시용)
  const startRecord = pagination.totalCount > 0 ? (pagination.page - 1) * pagination.limit + 1 : 0;
  const endRecord = Math.min(pagination.page * pagination.limit, pagination.totalCount);

  // 실전 봇 필터링 (is_real_selected / is_real_running 또는 실전 할당된 봇)
  // [Antigravity-Comment] 실전 매매에 관여한 봇이 하나도 잡히지 않을 경우 전체 bots 배열을 폴백으로 표시
  const realBots = bots.filter((b) => Number(b.is_real_selected) === 1 || Number(b.is_real_running) === 1 || b.trade_mode === 'REAL');
  const displayBots = realBots.length > 0 ? realBots : bots;

  return (
    <div className="board-card" ref={tableTopRef} style={{ marginTop: '24px' }}>
      {/* Title & Stats Summary */}
      {/* [Antigravity-Comment] 상단 카드 헤더: 타이틀, 실계좌/페이징 배지, 전체 건수 및 수동 새로고침 버튼 */}
      <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <div className="card-title" style={{ fontSize: '16px' }}>
            📜 실전 매매 체결 및 실현 손익 내역
          </div>
          <span
            className="badge-mode real"
            style={{
              fontSize: '11px',
              padding: '3px 10px',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <span className="mode-pulse-dot" style={{ width: '6px', height: '6px', background: '#ef4444' }}></span>
            토스증권 실계좌 실제 거래
          </span>
          <span
            style={{
              fontSize: '11px',
              padding: '2px 8px',
              borderRadius: '12px',
              backgroundColor: 'rgba(59, 130, 246, 0.15)',
              color: '#60a5fa',
              border: '1px solid rgba(59, 130, 246, 0.3)',
              fontWeight: 700,
            }}
          >
            한 페이지 20건 페이징
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ fontSize: '12.5px', color: '#94a3b8' }}>
            실전 거래 <strong style={{ color: '#f1f5f9' }}>{pagination.totalCount.toLocaleString()}</strong>건
            {pagination.totalCount > 0 && ` 중 ${startRecord.toLocaleString()}~${endRecord.toLocaleString()}건`}
            {' '}(페이지 {pagination.page} / {pagination.totalPages || 1})
          </span>
          <button
            className="btn-action"
            style={{ padding: '4px 10px', fontSize: '11.5px', height: '28px' }}
            onClick={() => fetchTrades(pagination.page)}
            disabled={loading}
          >
            {loading ? '조회중...' : '🔄 새로고침'}
          </button>
        </div>
      </div>

      {/* Filter Toolbar */}
      {/* [Antigravity-Comment] 필터 툴바: 담당 봇 / 체결상태 / 손익 구분 드롭다운 및 종목명·코드 검색 폼 */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '12px',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 14px',
          backgroundColor: 'rgba(15, 23, 42, 0.6)',
          borderRadius: '8px',
          marginBottom: '16px',
          border: '1px solid rgba(255, 255, 255, 0.05)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          {/* Bot Filter */}
          {/* [Antigravity-Comment] 담당 봇 필터: 닉네임이 있는 봇은 [닉네임] 이름 형식으로 가독성 제공 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>담당 봇:</span>
            <select
              className="custom-select"
              style={{
                fontSize: '12px',
                padding: '4px 8px',
                backgroundColor: '#0b0f19',
                color: '#e2e8f0',
                border: '1px solid #1e293b',
                borderRadius: '6px',
                maxWidth: '220px',
              }}
              value={botFilter}
              onChange={(e) => setBotFilter(e.target.value)}
            >
              <option value="ALL">전체 실전 봇</option>
              {displayBots.map((b) => (
                <option key={b.bot_id} value={b.bot_id}>
                  {b.nickname ? `[${b.nickname}] ${b.name}` : b.name}
                </option>
              ))}
            </select>
          </div>

          {/* Status Filter */}
          {/* [Antigravity-Comment] 체결 상태 필터: 청산완료(CLOSED)와 보유중(HOLDING) 구분 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>체결상태:</span>
            <select
              className="custom-select"
              style={{
                fontSize: '12px',
                padding: '4px 8px',
                backgroundColor: '#0b0f19',
                color: '#e2e8f0',
                border: '1px solid #1e293b',
                borderRadius: '6px',
              }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="ALL">전체 상태</option>
              <option value="CLOSED">청산완료 (실현손익 확정)</option>
              <option value="HOLDING">보유중 (미청산)</option>
            </select>
          </div>

          {/* Profit / Loss Filter */}
          {/* [Antigravity-Comment] 손익 구분 필터: 선택 상태에 따라 텍스트 및 테두리 강조 색상 동적 변경 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>손익 구분:</span>
            <select
              className="custom-select"
              style={{
                fontSize: '12px',
                padding: '4px 8px',
                backgroundColor: '#0b0f19',
                color: profitFilter === 'PROFIT' ? '#34d399' : profitFilter === 'LOSS' ? '#f87171' : '#e2e8f0',
                border: profitFilter === 'PROFIT' ? '1px solid rgba(16, 185, 129, 0.45)' : profitFilter === 'LOSS' ? '1px solid rgba(239, 68, 68, 0.45)' : '1px solid #1e293b',
                borderRadius: '6px',
                fontWeight: profitFilter !== 'ALL' ? 700 : 500,
              }}
              value={profitFilter}
              onChange={(e) => setProfitFilter(e.target.value)}
            >
              <option value="ALL">전체 손익 (수익+손해)</option>
              <option value="PROFIT">📈 수익 거래만 (+)</option>
              <option value="LOSS">📉 손해 거래만 (-)</option>
            </select>
          </div>
        </div>

        {/* Search Input */}
        {/* [Antigravity-Comment] 종목명/종목코드 검색 폼 (확정 검색어가 있을 때만 초기화 버튼 노출) */}
        <form onSubmit={handleSearchSubmit} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <input
            type="text"
            placeholder="종목명 또는 종목코드 검색"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            style={{
              padding: '5px 10px',
              fontSize: '12px',
              backgroundColor: '#0b0f19',
              color: '#f8fafc',
              border: '1px solid #334155',
              borderRadius: '6px',
              width: '190px',
            }}
          />
          <button
            type="submit"
            className="btn-action"
            style={{ padding: '4px 10px', fontSize: '11.5px', height: '28px' }}
          >
            검색
          </button>
          {searchTerm && (
            <button
              type="button"
              className="btn-action"
              style={{ padding: '4px 8px', fontSize: '11px', height: '28px', color: '#94a3b8' }}
              onClick={handleSearchReset}
            >
              ✕ 초기화
            </button>
          )}
        </form>
      </div>

      {/* Table Content */}
      {/* [Antigravity-Comment] 실전 매매 원장 테이블: 로딩 중 / 결과 없음 / 거래 행 목록 3가지 상태로 분기 렌더링 */}
      <div className="table-wrapper" style={{ overflowX: 'auto', minHeight: '240px' }}>
        <table className="custom-table">
          <thead>
            <tr>
              <th style={{ width: '60px' }}>ID</th>
              <th>담당 봇</th>
              <th>종목명 (종목코드)</th>
              <th>매수단가 / 체결수량 (총매수금)</th>
              <th>매도단가 / 체결수량</th>
              <th>제세공과금</th>
              <th>매수체결시각</th>
              <th>매도체결시각</th>
              <th>실현손익금 (수익률)</th>
              <th style={{ width: '85px' }}>상태</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan="10" style={{ textAlign: 'center', padding: '40px 20px', color: '#94a3b8' }}>
                  <div style={{ fontSize: '20px', marginBottom: '8px' }}>⏳</div>
                  실전 매매 데이터를 로딩 중입니다...
                </td>
              </tr>
            ) : trades.length === 0 ? (
              <tr>
                <td colSpan="10" style={{ textAlign: 'center', padding: '40px 20px', color: '#94a3b8' }}>
                  <div style={{ fontSize: '24px', marginBottom: '8px' }}>📭</div>
                  조회 조건에 해당하는 실제 거래(실전 체결) 내역이 없습니다.
                </td>
              </tr>
            ) : (
              trades.map((t) => {
                // [Antigravity-Comment] 국내 증시 색상 규칙(num-up/num-down/num-zero) 및 봇 표시 라벨(닉네임 우선) 결정
                const isUp = Number(t.profit_krw || 0) > 0;
                const isDown = Number(t.profit_krw || 0) < 0;
                const botLabel = t.bot_nickname || t.bot_name || t.bot_id;

                return (
                  <tr key={t.id}>
                    <td style={{ fontSize: '11.5px', color: '#64748b' }}>#{t.id}</td>
                    <td>
                      <div style={{ fontWeight: 600, color: '#e2e8f0', fontSize: '12px' }}>
                        {botLabel}
                      </div>
                      {t.bot_nickname && t.bot_name && t.bot_nickname !== t.bot_name && (
                        <div style={{ fontSize: '10.5px', color: '#64748b' }}>{t.bot_name}</div>
                      )}
                    </td>
                    <td style={{ fontWeight: 600 }}>
                      {t.stock_name} <span style={{ color: '#94a3b8', fontSize: '11.5px' }}>({t.stock_code})</span>
                    </td>
                    <td>
                      <div>{Number(t.buy_price || 0).toLocaleString()}원 / {t.buy_qty}주</div>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>({Number(t.buy_amount || 0).toLocaleString()}원)</div>
                    </td>
                    <td>
                      {t.sell_price ? (
                        <div>{Number(t.sell_price || 0).toLocaleString()}원 / {t.sell_qty}주</div>
                      ) : (
                        <span style={{ color: '#64748b' }}>-</span>
                      )}
                    </td>
                    <td style={{ fontSize: '11.5px' }}>
                      {Number(t.fee_and_tax || 0).toLocaleString()}원
                    </td>
                    <td style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {t.buy_date ? t.buy_date.slice(0, 16).replace('T', ' ') : '-'}
                    </td>
                    <td style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {t.sell_date ? t.sell_date.slice(0, 16).replace('T', ' ') : '-'}
                    </td>
                    <td className={isUp ? 'num-up' : isDown ? 'num-down' : 'num-zero'} style={{ fontWeight: 600 }}>
                      {t.profit_krw !== null && t.profit_krw !== undefined ? (
                        <>
                          {isUp ? '+' : ''}{Number(t.profit_krw || 0).toLocaleString()}원
                          <div style={{ fontSize: '11px' }}>
                            ({isUp ? '+' : ''}{Number(t.profit_pct || 0).toFixed(2)}%)
                          </div>
                        </>
                      ) : (
                        <span style={{ color: '#64748b' }}>-</span>
                      )}
                    </td>
                    <td>
                      <span
                        style={{
                          fontSize: '11px',
                          padding: '2px 8px',
                          borderRadius: '4px',
                          backgroundColor: t.status === 'CLOSED' ? 'rgba(59, 130, 246, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                          color: t.status === 'CLOSED' ? '#60a5fa' : '#fbbf24',
                          fontWeight: 700,
                        }}
                      >
                        {t.status === 'CLOSED' ? '청산완료' : '보유중'}
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer (20 Items Per Page) */}
      {/* [Antigravity-Comment] 하단 페이지네이션 푸터: 처음/이전/번호 윈도우(최대 7개)/다음/끝 버튼 제공 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
          padding: '16px 8px 6px 8px',
          borderTop: '1px solid rgba(255, 255, 255, 0.05)',
        }}
      >
        <div style={{ fontSize: '12px', color: '#94a3b8' }}>
          한 페이지에 <strong>20건</strong>씩 표시 | 전체 실전 거래 {pagination.totalCount.toLocaleString()}건
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          {/* First Page Button */}
          <button
            className="btn-action"
            style={{
              padding: '4px 8px',
              fontSize: '11px',
              height: '30px',
              opacity: pagination.page === 1 ? 0.4 : 1,
              cursor: pagination.page === 1 ? 'not-allowed' : 'pointer',
            }}
            disabled={pagination.page === 1}
            onClick={() => handlePageChange(1)}
            title="첫 페이지"
          >
            « 처음
          </button>

          {/* Prev Page Button */}
          <button
            className="btn-action"
            style={{
              padding: '4px 10px',
              fontSize: '11.5px',
              height: '30px',
              opacity: pagination.page === 1 ? 0.4 : 1,
              cursor: pagination.page === 1 ? 'not-allowed' : 'pointer',
            }}
            disabled={pagination.page === 1}
            onClick={() => handlePageChange(pagination.page - 1)}
            title="이전 페이지"
          >
            ‹ 이전
          </button>

          {/* Page Number Buttons */}
          {getPaginationWindow().map((p) => {
            const isCurrent = p === pagination.page;
            return (
              <button
                key={p}
                style={{
                  minWidth: '32px',
                  height: '30px',
                  padding: '0 8px',
                  fontSize: '12px',
                  fontWeight: isCurrent ? 800 : 500,
                  borderRadius: '6px',
                  border: isCurrent ? '1px solid #ef4444' : '1px solid #1e293b',
                  backgroundColor: isCurrent ? '#dc2626' : '#0f172a',
                  color: isCurrent ? '#ffffff' : '#cbd5e1',
                  cursor: isCurrent ? 'default' : 'pointer',
                  transition: 'all 0.15s ease',
                }}
                onClick={() => handlePageChange(p)}
              >
                {p}
              </button>
            );
          })}

          {/* Next Page Button */}
          <button
            className="btn-action"
            style={{
              padding: '4px 10px',
              fontSize: '11.5px',
              height: '30px',
              opacity: pagination.page >= pagination.totalPages ? 0.4 : 1,
              cursor: pagination.page >= pagination.totalPages ? 'not-allowed' : 'pointer',
            }}
            disabled={pagination.page >= pagination.totalPages}
            onClick={() => handlePageChange(pagination.page + 1)}
            title="다음 페이지"
          >
            다음 ›
          </button>

          {/* Last Page Button */}
          <button
            className="btn-action"
            style={{
              padding: '4px 8px',
              fontSize: '11px',
              height: '30px',
              opacity: pagination.page >= pagination.totalPages ? 0.4 : 1,
              cursor: pagination.page >= pagination.totalPages ? 'not-allowed' : 'pointer',
            }}
            disabled={pagination.page >= pagination.totalPages}
            onClick={() => handlePageChange(pagination.totalPages)}
            title="마지막 페이지"
          >
            끝 »
          </button>
        </div>
      </div>
    </div>
  );
}