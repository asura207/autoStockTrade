/**
 * [Antigravity-Comment]
 * 파일명: PositionsTable.jsx
 * 역할: 현재 보유 중인 실전 계좌(토스증권 Open API 연동) 및 가상 아레나(Paper Trading) 포지션의
 *       수량, 매수평균가, 현재가, 평가금액, 평가손익 및 수익률을 실시간 시가평가(MTM) 기준으로 표시한다.
 * 아키텍처 위치: frontend/src/components/trading/PositionsTable.jsx
 *   - 상위 트레이딩 대시보드에서 조회한 포지션 목록(positions)을 현재 거래 모드 필터(activeTradeMode)로 걸러 테이블로 렌더링한다.
 * 주요 의존성:
 *   - react: UI 테이블 컴포넌트 렌더링
 */
import React from 'react';
import { summarizeExposure } from '../../utils/exposure.mjs';

/**
 * [Antigravity-Comment]
 * 실시간 보유 종목 & 평가 손익 테이블 컴포넌트.
 * @param {Object} props
 * @param {Array<Object>} props.positions - 보유 포지션 목록 (id, stock_name, stock_code, trade_mode, qty, avg_buy_price, currentPrice, evalAmount, unrealizedProfitKrw, unrealizedProfitPct, created_at)
 * @param {Function} [props.onSellPosition] - 수동 매도 콜백(과거 수동 청산 UI 잔여 prop; 현재는 100% 자동 익절/손절 감시 배지로 운영)
 * @param {string} props.activeTradeMode - 현재 화면의 거래 모드 필터 ('REAL' | 'VIRTUAL' | 'ALL')
 * @returns {JSX.Element} 보유 포지션 현황 카드 및 데이터 테이블
 */
export default function PositionsTable({ positions, portfolio = positions, onSellPosition, activeTradeMode }) {
  // [Antigravity-Comment] 'ALL' 모드가 아니면 선택된 거래 모드(REAL 또는 VIRTUAL)와 일치하는 포지션만 필터링
  const filteredPositions = positions.filter(
    (p) => activeTradeMode === 'ALL' || p.trade_mode === activeTradeMode
  );

  // [Antigravity-Comment] 가상 아레나 전용 뷰 여부 (헤더 타이틀 및 시세 소스 배지 분기용)
  const exposure = summarizeExposure(portfolio, activeTradeMode);
  const isVirtualView = activeTradeMode === 'VIRTUAL';
  return (
    <div className="board-card">
      {/* [Antigravity-Comment] 테이블 상단 타이틀 바: 실전/가상 뷰에 맞는 설명과 총 보유 종목 건수 표시 */}
      <div className="card-title-row">
        <div className="card-title">
          {isVirtualView
            ? '🧪 가상 아레나 실시간 보유 종목 & 평가 손익 현황 (Paper Trading)'
            : '📌 실시간 보유 종목 & 평가 손익 현황 (토스증권 실전 계좌 연동)'}
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <span className={`badge-mode ${isVirtualView ? 'virtual' : 'real'}`} style={{ fontSize: '11px' }}>
            {isVirtualView ? '가상 아레나 시가평가 (MTM)' : '토스증권 공식 Open API 실시간'}
          </span>
          <span style={{ fontSize: '12px', color: '#94a3b8' }}>
            총 {filteredPositions.length}개 보유 중
          </span>
        </div>
      </div>

      {/* [Antigravity-Comment] 가로 스크롤 지원 보유 포지션 테이블 */}
      {exposure.total > 0 && <details style={{ marginBottom: 16, padding: 12, background: 'var(--bg-input)', borderRadius: 8 }}>
        <summary style={{ cursor: 'pointer' }}>
          {isVirtualView ? '가상' : '실전'} 전체 보유 원금 {Math.round(exposure.total).toLocaleString()}원
          {' · '}최대 비중 {exposure.rows[0].code} {(100 * exposure.rows[0].amount / exposure.total).toFixed(1)}%
          {' · '}<span style={{color: exposure.duplicates ? '#fbbf24' : undefined}}>여러 봇 보유 {exposure.duplicates}종목</span>
        </summary>
        <p style={{fontSize:12}}>현금과 평가손익을 제외하고 모든 봇의 매수 원금을 합산합니다.</p>
        {exposure.rows.map(r => <div key={r.code} style={{padding:'7px 0', borderTop:'1px solid var(--border-color)'}}>
          <div style={{display:'flex', justifyContent:'space-between', flexWrap:'wrap', gap:8}}>
            <strong>{r.name || r.code} {r.name && r.name !== r.code ? '(' + r.code + ')' : ''}</strong>
            <span>{Math.round(r.amount).toLocaleString()}원 · {(100 * r.amount / exposure.total).toFixed(1)}%</span>
          </div>
          <small style={{color:r.owners.size > 1 ? '#fbbf24' : 'var(--text-muted)', overflowWrap:'anywhere'}}>
            {[...r.owners].join(' · ')}
          </small>
        </div>)}
      </details>}
      <div className="table-wrapper">
        <table className="custom-table">
          <thead>
            <tr>
              <th>종목명 (코드)</th>
              <th>구분</th>
              <th>보유수량</th>
              <th>매수평균가</th>
              <th>현재가</th>
              <th>평가금액</th>
              <th>평가손익</th>
              <th>수익률</th>
              <th>진입일시</th>
              <th>자동 청산 관리</th>
            </tr>
          </thead>
          <tbody>
            {filteredPositions.length === 0 ? (
              <tr>
                <td colSpan="10" style={{ textAlign: 'center', padding: '28px', color: '#64748b', fontSize: '13px' }}>
                  {activeTradeMode === 'REAL'
                    ? '💰 현재 실전 보유 중인 종목이 없습니다. (토스증권 실전 계좌 자동 감시 진행 중)'
                    : '🧪 현재 가상 보유 중인 종목이 없습니다. (키움 시세 자동 감시 진행 중)'}
                </td>
              </tr>
            ) : (
              filteredPositions.map((pos) => {
                // [Antigravity-Comment] 한국 증시 색상 규칙(수익=빨강 num-up, 손실=파랑 num-down, 0=회색 num-zero) 적용을 위한 부호 판별
                const isUp = pos.unrealizedProfitKrw > 0;
                const isDown = pos.unrealizedProfitKrw < 0;
                // [Antigravity-Comment] 국내 온주(정수 수량)는 천단위 정수 표기, 미국 소수점 주식은 소수점 6자리 고정 표기
                const formattedQty = Number(pos.qty) % 1 === 0
                  ? `${pos.qty.toLocaleString()}주`
                  : `${Number(pos.qty).toFixed(6)}주`;

                return (
                  <tr key={pos.id}>
                    <td style={{ fontWeight: 600 }}>
                      {pos.stock_name} ({pos.stock_code})
                    </td>
                    <td>
                      <span className={`badge-mode ${pos.trade_mode === 'REAL' ? 'real' : 'virtual'}`}>
                        {pos.trade_mode === 'REAL' ? '💰 실전' : '🧪 가상'}
                      </span>
                    </td>
                    <td>{formattedQty}</td>
                    <td>{pos.avg_buy_price?.toLocaleString()}원</td>
                    <td style={{ fontWeight: 600 }}>{pos.currentPrice?.toLocaleString()}원</td>
                    <td>{Math.round(pos.evalAmount || 0).toLocaleString()}원</td>
                    <td className={isUp ? 'num-up' : isDown ? 'num-down' : 'num-zero'}>
                      {isUp ? '+' : ''}{Math.round(pos.unrealizedProfitKrw || 0).toLocaleString()}원
                    </td>
                    <td className={isUp ? 'num-up' : isDown ? 'num-down' : 'num-zero'}>
                      {isUp ? '+' : ''}{pos.unrealizedProfitPct}%
                    </td>
                    <td style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {new Date(pos.created_at).toLocaleString()}
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span className="status-pill green" style={{ fontSize: '11px', padding: '3px 8px' }}>
                          ● 자동 감시중
                        </span>
                        {typeof onSellPosition === 'function' && (
                          <button
                            type="button"
                            className="btn-danger"
                            style={{ fontSize: '11px', padding: '4px 9px', borderRadius: '6px' }}
                            onClick={() => onSellPosition(pos.id, pos.bot_id)}
                            title={pos.trade_mode === 'REAL' ? '실전 시장가 즉시 청산(2차 확인)' : '가상 포지션 즉시 청산'}
                          >
                            📉 즉시 청산
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
