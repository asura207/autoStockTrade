/**
 * [Antigravity-Comment]
 * @file BudgetBar.jsx
 * @description
 * 실전 매매 화면 상단에서 토스증권 실전 계좌의 예수금(원화/달러), 운영원금(90% 배분),
 * 주식 평가금액, 총 평가자산, 수익률 및 선택된 봇의 할당 자본 현황을 표시하는 레이아웃 컴포넌트입니다.
 *
 * [아키텍처 내 위치]
 * - `frontend/src/components/layout/`에 위치하며, 실전 투자 뷰 상단에 배치되어
 *   `accountBalance` 및 `selectedBot` 스냅샷을 직관적인 메트릭 카드 형태로 시각화합니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - 외부 API를 직접 호출하지 않고, 상위 컴포넌트에서 내려주는 `accountBalance` 객체와
 *   `onRefreshBalance` / `setTradingModeFilter` 콜백을 통해 상태를 반영합니다.
 */
import React from 'react';

/**
 * [Antigravity-Comment]
 * 토스증권 실전 계좌 자산 및 예산 배분 요약 바 컴포넌트입니다.
 *
 * @param {Object} props
 * @param {string} props.tradingModeFilter - 현재 선택된 거래 모드 필터 값
 * @param {Function} props.setTradingModeFilter - 거래 모드 필터 변경 콜백
 * @param {string} props.activeTradeMode - 현재 활성 운용 모드 ('REAL' | 'VIRTUAL')
 * @param {Object|null} props.selectedBot - 대시보드에서 현재 선택된 봇 객체 (할당 자본 및 배분 비율 표시용)
 * @param {Object|null} props.accountBalance - 백엔드에서 조회한 계좌 잔고 및 환전 안내 정보
 * @param {Function} props.onRefreshBalance - [🔄 잔고 갱신] 버튼 클릭 시 계좌 잔고 재조회를 트리거하는 콜백
 */
export default function BudgetBar({
  tradingModeFilter,
  setTradingModeFilter,
  activeTradeMode,
  selectedBot,
  accountBalance,
  onRefreshBalance,
}) {
  // [Antigravity-Comment] 현재 활성 운용 모드가 실전('REAL')인지 판별
  const isReal = activeTradeMode === 'REAL';
  // [Antigravity-Comment] 활성 모드에 맞는 계좌 수익률(%) 추출 (데이터 미존재 시 0% 폴백)
  const profitRate = isReal
    ? (accountBalance?.real?.profitRate || 0)
    : (accountBalance?.virtual?.profitRate || 0);
  // [Antigravity-Comment] 주간 95% 환율 우대 사전 환전 권장 배너 데이터 (루트 또는 real 하위 경로 모두 지원)
  const daytimeExchange = accountBalance?.daytimeExchange || accountBalance?.real?.daytimeExchange;

  return (
    <>
      {/* 1.3 평일 주간(09:00~15:30) 95% 환율 우대 사전 달러 환전 권장 배너 */}
      {/* [Antigravity-Comment] 백엔드가 주간 우대 시간대 환전 권장을 플래그(isRecommended)로 내려준 경우에만 노출 */}
      {daytimeExchange?.isRecommended && (
        <div style={{
          background: 'linear-gradient(90deg, rgba(245, 158, 11, 0.15), rgba(217, 119, 6, 0.15))',
          border: '1px solid #f59e0b',
          borderRadius: '8px',
          padding: '12px 16px',
          marginBottom: '14px',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          color: '#fbbf24',
          fontSize: '13px',
          lineHeight: '1.5'
        }}>
          <span style={{ fontSize: '22px' }}>💡</span>
          <div>
            <strong>[주간 95% 환율 우대 사전 환전 권장]</strong> {daytimeExchange.message}
            <div style={{ fontSize: '11.5px', color: '#fcd34d', marginTop: '2px' }}>
              야간 미국 정규장 시간대 원화 자동 환전 시 50% 우대(수수료 0.50%) 및 ±3% 여유금 환전이 적용되므로, 평일 정규장(09:00~15:30, 95% 우대) 내 토스증권 앱에서 미리 달러(USD)로 환전해두시면 수수료를 크게 절감할 수 있습니다.
            </div>
          </div>
        </div>
      )}

      {/* Mode Filter Bar & Prominent Status Notice */}
      {/* [Antigravity-Comment] 실전/가상 데이터 혼선 방지를 위한 표시 모드 필터 바 및 실전 계좌 직결 상태 표기 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', marginBottom: '14px', gap: '10px' }}>
        <div className="mode-filter-bar">
          <span style={{ fontSize: '11px', color: '#94a3b8', marginRight: '4px', fontWeight: 600 }}>표시 모드:</span>
          <button
            className="mode-filter-btn active real"
            onClick={() => setTradingModeFilter && setTradingModeFilter('REAL')}
          >
            💰 실전 투자 (REAL)
          </button>
        </div>
        <div style={{ fontSize: '12px', fontWeight: 700, color: '#fca5a5' }}>
          운용 모드: 🚨 [실전 매매] 토스증권 계좌 직접 연동
        </div>
      </div>

      {/* Mode Banner: Real Trading Notice */}
      {/* [Antigravity-Comment] 실전 자금 집행 주의 배너: 실제 예수금 주문 및 실전 데이터 엄격 분리 안내 */}
      <div className="mode-banner real">
        <span className="mode-pulse-dot real"></span>
        <div>
          <strong>🚨 [실전 투자 운용 모드 - REAL TRADING]</strong> 토스증권 실전 계좌와 직접 연동되어 실제 예수금으로 주문이 집행됩니다. 아래 보유 종목 및 체결 내역은 <strong>토스증권 실전 거래 데이터</strong>만 엄격하게 분리되어 표시됩니다.
        </div>
      </div>

      {/* Account Assets Summary Card for Active Mode */}
      {/* [Antigravity-Comment] 실전 계좌 자산 요약 카드: 5개 핵심 메트릭 및 수동 잔고 갱신 버튼 제공 */}
      <div className="board-card" style={{ marginBottom: '20px', borderColor: 'rgba(239, 68, 68, 0.45)' }}>
        <div className="card-title-row">
          <div className="card-title">
            💼 토스증권 실전 계좌 자산 & 예산 배분 현황
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button className="btn-action" style={{ padding: '3px 8px', fontSize: '11px' }} onClick={onRefreshBalance}>
              🔄 잔고 갱신
            </button>
            <span className="badge-mode real">
              토스증권 실전 계좌
            </span>
          </div>
        </div>
        <div className="metrics-grid">
          {/* [Antigravity-Comment] 1) 주문 가능 예수금: 원화(KRW) + 달러(USD) 및 통합 원화 환산액 (totalCashKrw 미제공 시 1345원/USD 기준 폴백 계산) */}
          <div className="metric-card">
            <div className="metric-title">주문 가능 예수금 (원화 / 달러)</div>
            <div className="metric-value">
              {(accountBalance?.real?.availableCash ?? accountBalance?.availableCash ?? 0).toLocaleString()}원
              <span style={{ fontSize: '12px', color: '#10b981', marginLeft: '6px', fontWeight: 700 }}>
                · ${(Number(accountBalance?.real?.availableUsd ?? accountBalance?.availableUsd ?? 0)).toFixed(2)}
              </span>
            </div>
            <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
              통합 환산: 약 {(accountBalance?.real?.totalCashKrw ?? accountBalance?.totalCashKrw ?? ((accountBalance?.real?.availableCash ?? 0) + Math.floor((accountBalance?.real?.availableUsd ?? 0) * 1345))).toLocaleString()}원
            </div>
          </div>
          {/* [Antigravity-Comment] 2) 총 실전 운영원금: 통합 예수금의 90%를 실시간 자동 배분한 실전 가용 원금 */}
          <div className="metric-card" style={{ border: '1px solid rgba(56, 189, 248, 0.45)', background: 'rgba(56, 189, 248, 0.08)' }}>
            <div className="metric-title" style={{ color: '#38bdf8' }}>총 실전 운영원금 (90% 자동)</div>
            <div className="metric-value" style={{ color: '#38bdf8' }}>
              {(accountBalance?.real?.operatingBudget ?? accountBalance?.operatingBudget ?? 0).toLocaleString()}원
            </div>
            <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
              ⚡ 원화 + 달러 통합 예수금의 90% 실시간 배분
            </div>
          </div>
          {/* [Antigravity-Comment] 3) 토스증권 계좌 내 현재 보유 주식 평가 금액 */}
          <div className="metric-card">
            <div className="metric-title">주식 매입/평가 금액 (토스)</div>
            <div className="metric-value">
              {(accountBalance?.real?.stockEvalAmount ?? accountBalance?.stockEvalAmount ?? 0).toLocaleString()}원
            </div>
          </div>
          {/* [Antigravity-Comment] 4) 예수금 + 주식 평가금을 합산한 총 평가 자산 */}
          <div className="metric-card">
            <div className="metric-title">총 평가 자산 (토스)</div>
            <div className="metric-value">
              {(accountBalance?.real?.totalAssetAmount ?? accountBalance?.totalAssetAmount ?? 0).toLocaleString()}원
            </div>
          </div>
          {/* [Antigravity-Comment] 5) 운용 수익률(양수/음수 색상 분기) 및 현재 선택된 봇의 할당 자본·비중(기본 33.3% 폴백) */}
          <div className="metric-card">
            <div className="metric-title">운용 수익률 / 선택 봇 배분</div>
            <div className="metric-value">
              <span className={profitRate >= 0 ? 'num-up' : 'num-down'}>
                {profitRate >= 0 ? '+' : ''}{profitRate}%
              </span>
              <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: '6px' }}>
                (할당: {Math.round(Number(selectedBot?.real_allocated_capital || selectedBot?.allocated_capital || 0)).toLocaleString()}원, {selectedBot?.real_allocation_ratio || 33.3}%)
              </span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
