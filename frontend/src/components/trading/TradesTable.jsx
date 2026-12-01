/**
 * [Antigravity-Comment]
 * 파일명: TradesTable.jsx
 * 역할: 봇별(또는 전체 모드) 체결 및 청산 완료된 실현 손익 내역을 20건 단위 페이지네이션 테이블로 제공한다.
 *       상단에서 다른 봇을 즉시 전환해 개별 거래 내역을 조회할 수 있으며, 매수/매도 단가·제세공과금·실현손익을 표시한다.
 * 아키텍처 위치: frontend/src/components/trading/TradesTable.jsx
 *   - 트레이딩 대시보드 하단의 체결/손익 이력 뷰를 담당하며, 필터 및 봇 변경 시 페이지 상태 자동 보정을 수행한다.
 * 주요 의존성:
 *   - react (useState, useEffect, useRef): 현재 페이지 상태, 필터 변경 시 초기화, 페이지 이동 시 스크롤 앵커 제어
 *   - ../../utils/strategyFamilies: 봇 선택 드롭다운 및 타이틀 영역의 전략군 메타/배지 표시
 */
import React, { useState, useEffect, useRef } from 'react';
import { getStrategyFamilyMeta, StrategyFamilyBadge } from '../../utils/strategyFamilies';

/**
 * [Antigravity-Comment]
 * 한 페이지에 표시할 거래 내역 건수(20건).
 * 변경 시 슬라이싱 범위, 총 페이지 수 계산 및 헤더/푸터 안내 문구의 실제 표시 건수가 함께 변경된다.
 */
const ITEMS_PER_PAGE = 20;

/**
 * [Antigravity-Comment]
 * 체결 및 실현 손익 내역 테이블 컴포넌트 (20건 단위 페이지네이션 지원).
 * @param {Object} props
 * @param {Array<Object>} [props.trades=[]] - 체결/보유 거래 이력 배열
 * @param {string} [props.activeTradeMode='REAL'] - 활성화된 거래 모드 필터 ('REAL' | 'VIRTUAL' | 'ALL')
 * @param {Object|null} [props.selectedBot=null] - 현재 선택된 봇 객체 (전달 시 헤더에 개별 봇 배지 및 봇명 표기)
 * @param {Array<Object>} [props.bots=[]] - 헤더의 '봇 변경' 드롭다운에 나열할 전체 봇 배열
 * @param {Function|null} [props.onSelectBot=null] - 드롭다운에서 다른 봇 선택 시 호출할 콜백(botId)
 * @returns {JSX.Element} 체결 내역 테이블 카드 및 하단 페이지네이션 바
 */
export default function TradesTable({
  trades = [],
  activeTradeMode = 'REAL',
  selectedBot = null,
  bots = [],
  onSelectBot = null,
}) {
  // [Antigravity-Comment] 1-based 현재 페이지 번호 상태
  const [currentPage, setCurrentPage] = useState(1);
  // [Antigravity-Comment] 페이지 번호 클릭 시 사용자가 테이블 첫 행부터 볼 수 있도록 카드 최상단 DOM을 참조
  const tableTopRef = useRef(null);

  // [Antigravity-Comment] 거래 모드('ALL'이 아니면 해당 모드만) 필터링
  const filteredTrades = trades.filter(
    (t) => activeTradeMode === 'ALL' || t.trade_mode === activeTradeMode
  );

  // [Antigravity-Comment] 필터링된 전체 건수 및 최소 1페이지를 보장하는 총 페이지 수 계산
  const totalCount = filteredTrades.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / ITEMS_PER_PAGE));

  // [Antigravity-Comment] 거래 모드나 선택된 봇이 바뀌면 이전 봇의 페이지 번호가 유지되지 않도록 1페이지로 초기화
  // 필터나 봇 변경 시 1페이지로 초기화, 총 페이지 수가 줄어들면 마지막 페이지로 보정
  useEffect(() => {
    setCurrentPage(1);
  }, [activeTradeMode, selectedBot?.bot_id]);

  // [Antigravity-Comment] 데이터 리셋/갱신으로 총 페이지 수가 줄어 현재 페이지가 범위를 초과한 경우 유효한 마지막 페이지로 보정
  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  // [Antigravity-Comment] 렌더 시점 기준 안전한 페이지 번호 및 슬라이싱 인덱스 계산
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const startIndex = (safePage - 1) * ITEMS_PER_PAGE;
  const pagedTrades = filteredTrades.slice(startIndex, startIndex + ITEMS_PER_PAGE);
  // [Antigravity-Comment] UI 표기용 1-based 시작/종료 레코드 번호 (건수가 0이면 0건 표기)
  const startRecord = totalCount > 0 ? startIndex + 1 : 0;
  const endRecord = Math.min(startIndex + ITEMS_PER_PAGE, totalCount);

  /**
   * [Antigravity-Comment]
   * 페이지 번호를 안전하게 전환하고 테이블 상단으로 부드럽게 스크롤한다.
   * @param {number} newPage - 이동할 목표 페이지 번호 (1..totalPages)
   * @returns {void}
   */
  const handlePageChange = (newPage) => {
    if (newPage < 1 || newPage > totalPages || newPage === safePage) return;
    setCurrentPage(newPage);
    if (tableTopRef.current) {
      tableTopRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  /**
   * [Antigravity-Comment]
   * 하단 페이지네이션 바에 노출할 최대 7개의 연속 페이지 번호 배열을 계산한다.
   * 현재 페이지(safePage)를 윈도우 중앙에 배치하되, 양 끝 경계에서는 시작/끝에 맞춰 7개(또는 totalPages개)를 유지한다.
   * @returns {Array<number>} 렌더링할 페이지 번호 리스트
   */
  const getPaginationWindow = () => {
    const maxButtons = 7;
    let start = Math.max(1, safePage - Math.floor(maxButtons / 2));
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

  // [Antigravity-Comment] 선택된 봇이 있을 때 헤더 타이틀 옆에 표시할 '봇이름 (닉네임 또는 ID)' 문자열
  const botTitle = selectedBot
    ? `${selectedBot.name} (${selectedBot.nickname || selectedBot.bot_id})`
    : null;

  return (
    <div className="board-card" ref={tableTopRef}>
      {/* [Antigravity-Comment] 카드 헤더: 봇 타이틀·전략군 배지(좌측) + 빠른 봇 변경 드롭다운·총 건수/페이지 요약(우측) */}
      <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <div className="card-title">
            📋 체결 및 실현 손익 내역
            {botTitle ? (
              <span style={{ color: '#818cf8', marginLeft: '8px', fontSize: '14px', fontWeight: 700 }}>
                — {botTitle}
              </span>
            ) : (
              <span style={{ fontSize: '13px', color: '#94a3b8', marginLeft: '6px' }}>
                ({activeTradeMode === 'REAL' ? '토스증권 실전 매매' : '가상 아레나'})
              </span>
            )}
          </div>
          {selectedBot && (
            <>
              <StrategyFamilyBadge bot={selectedBot} showCode />
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '12px',
                  background: 'rgba(99, 102, 241, 0.15)',
                  color: '#a5b4fc',
                  border: '1px solid rgba(99, 102, 241, 0.3)',
                  fontWeight: 600,
                }}
              >
                개별 봇 전용 내역
              </span>
            </>
          )}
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

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          {bots.length > 0 && onSelectBot && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '12px', color: '#94a3b8' }}>봇 변경:</span>
              <select
                className="custom-select"
                style={{
                  fontSize: '12px',
                  padding: '4px 8px',
                  backgroundColor: '#0f172a',
                  color: '#e2e8f0',
                  border: '1px solid #334155',
                  borderRadius: '6px',
                }}
                value={selectedBot?.bot_id || ''}
                onChange={(e) => onSelectBot(e.target.value)}
              >
                {bots.map((b) => {
                  const fm = getStrategyFamilyMeta(b);
                  return (
                    <option key={b.bot_id} value={b.bot_id}>
                      {`${fm.icon} [${fm.tinyLabel}] ${b.nickname ? `[${b.nickname}] ${b.name}` : b.name}`}
                    </option>
                  );
                })}
              </select>
            </div>
          )}

          <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 600 }}>
            총 <strong style={{ color: '#f1f5f9' }}>{totalCount.toLocaleString()}</strong>건
            {totalCount > 0 && ` 중 ${startRecord.toLocaleString()}~${endRecord.toLocaleString()}건`}
            {' '}(페이지 {safePage} / {totalPages})
          </span>
        </div>
      </div>

      {/* [Antigravity-Comment] 체결 내역 데이터 테이블 */}
      <div className="table-wrapper">
        <table className="custom-table">
          <thead>
            <tr>
              <th>매매구분</th>
              <th>종목명 (코드)</th>
              <th>매수단가/수량 (총매수금)</th>
              <th>매도단가/수량</th>
              <th>제세공과금</th>
              <th>매수체결시각</th>
              <th>매도체결시각</th>
              <th>실현손익금 (수익률)</th>
              <th>상태</th>
            </tr>
          </thead>
          <tbody>
            {pagedTrades.length === 0 ? (
              <tr>
                <td colSpan="9" style={{ textAlign: 'center', padding: '36px 20px', color: '#94a3b8', fontSize: '13px', lineHeight: 1.6 }}>
                  {activeTradeMode === 'REAL' ? (
                    <div>
                      <div style={{ fontSize: '26px', marginBottom: '8px' }}>💼</div>
                      <strong style={{ color: '#f1f5f9', fontSize: '14px' }}>
                        {selectedBot ? `[${selectedBot.nickname || selectedBot.name}] ` : ''}토스증권 실전 계좌에서 체결 및 청산 완료된 실현 손익 내역이 없습니다.
                      </strong>
                      <div style={{ fontSize: '12px', color: '#64748b', marginTop: '6px' }}>
                        선택된 봇이 알고리즘 전략 조건에 따라 매수 및 청산을 집행하며, 실제 거래 완료 시 정확한 실현 손익이 이곳에 개별 집계됩니다.
                      </div>
                    </div>
                  ) : (
                    <div>
                      <div style={{ fontSize: '24px', marginBottom: '6px' }}>🧪</div>
                      <strong style={{ color: '#f1f5f9' }}>
                        {selectedBot ? `[${selectedBot.nickname || selectedBot.name}] ` : ''}체결 완료된 가상 모의 거래 내역이 없습니다.
                      </strong>
                    </div>
                  )}
                </td>
              </tr>
            ) : (
              pagedTrades.map((t) => {
                // [Antigravity-Comment] 실현손익 부호 판별 (미청산/0원인 경우 || 0 폴백으로 num-zero 적용)
                const isUp = (t.profit_krw || 0) > 0;
                const isDown = (t.profit_krw || 0) < 0;
                return (
                  <tr key={t.id}>
                    <td>
                      <span className={`badge-mode ${t.trade_mode === 'REAL' ? 'real' : 'virtual'}`}>
                        {t.trade_mode === 'REAL' ? '💰 실전' : '🧪 가상'}
                      </span>
                    </td>
                    <td style={{ fontWeight: 600 }}>{t.stock_name} ({t.stock_code})</td>
                    <td>{Number(t.buy_price || 0).toLocaleString()}원 / {t.buy_qty}주 ({Number(t.buy_amount || 0).toLocaleString()}원)</td>
                    <td>
                      {t.sell_price ? `${Number(t.sell_price || 0).toLocaleString()}원 / ${t.sell_qty}주` : '-'}
                    </td>
                    <td>{Number(t.fee_and_tax || 0).toLocaleString()}원</td>
                    {/* [Antigravity-Comment] ISO 타임스탬프('YYYY-MM-DDTHH:mm:ss...')에서 분 단위('YYYY-MM-DD HH:mm')만 잘라 간결하게 표시 */}
                    <td style={{ fontSize: '11px', color: '#94a3b8' }}>{t.buy_date ? t.buy_date.slice(0, 16).replace('T', ' ') : '-'}</td>
                    <td style={{ fontSize: '11px', color: '#94a3b8' }}>{t.sell_date ? t.sell_date.slice(0, 16).replace('T', ' ') : '-'}</td>
                    <td className={isUp ? 'num-up' : isDown ? 'num-down' : 'num-zero'}>
                      {/* [Antigravity-Comment] profit_krw가 0일 때도 표시되어야 하므로 truthy 체크 대신 null/undefined 명시 비교 수행 */}
                      {t.profit_krw !== null && t.profit_krw !== undefined ? (
                        <>
                          {isUp ? '+' : ''}{Number(t.profit_krw || 0).toLocaleString()}원
                          <span style={{ fontSize: '11px', marginLeft: '4px' }}>
                            ({isUp ? '+' : ''}{t.profit_pct}%)
                          </span>
                        </>
                      ) : '-'}
                    </td>
                    <td>
                      <span
                        style={{
                          fontSize: '11px',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          backgroundColor: t.status === 'CLOSED' ? 'rgba(59, 130, 246, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                          color: t.status === 'CLOSED' ? '#60a5fa' : '#fbbf24',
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

      {/* [Antigravity-Comment] 하단 페이지네이션 푸터: 처음/이전, 동적 7개 페이지 윈도우, 다음/끝 이동 버튼 */}
      {/* Pagination Footer (20 Items Per Page) */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
          padding: '14px 8px 6px 8px',
          borderTop: '1px solid rgba(255, 255, 255, 0.05)',
        }}
      >
        <div style={{ fontSize: '12px', color: '#94a3b8' }}>
          한 페이지에 <strong>20건</strong>씩 표시 | 전체 {totalCount.toLocaleString()}건
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <button
            className="btn-action"
            style={{
              padding: '4px 8px',
              fontSize: '11px',
              height: '30px',
              opacity: safePage === 1 ? 0.4 : 1,
              cursor: safePage === 1 ? 'not-allowed' : 'pointer',
            }}
            disabled={safePage === 1}
            onClick={() => handlePageChange(1)}
            title="첫 페이지"
          >
            « 처음
          </button>

          <button
            className="btn-action"
            style={{
              padding: '4px 10px',
              fontSize: '11.5px',
              height: '30px',
              opacity: safePage === 1 ? 0.4 : 1,
              cursor: safePage === 1 ? 'not-allowed' : 'pointer',
            }}
            disabled={safePage === 1}
            onClick={() => handlePageChange(safePage - 1)}
            title="이전 페이지"
          >
            ‹ 이전
          </button>

          {getPaginationWindow().map((p) => {
            const isCurrent = p === safePage;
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

          <button
            className="btn-action"
            style={{
              padding: '4px 10px',
              fontSize: '11.5px',
              height: '30px',
              opacity: safePage >= totalPages ? 0.4 : 1,
              cursor: safePage >= totalPages ? 'not-allowed' : 'pointer',
            }}
            disabled={safePage >= totalPages}
            onClick={() => handlePageChange(safePage + 1)}
            title="다음 페이지"
          >
            다음 ›
          </button>

          <button
            className="btn-action"
            style={{
              padding: '4px 8px',
              fontSize: '11px',
              height: '30px',
              opacity: safePage >= totalPages ? 0.4 : 1,
              cursor: safePage >= totalPages ? 'not-allowed' : 'pointer',
            }}
            disabled={safePage >= totalPages}
            onClick={() => handlePageChange(totalPages)}
            title="마지막 페이지"
          >
            끝 »
          </button>
        </div>
      </div>
    </div>
  );
}
