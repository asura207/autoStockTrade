/**
 * [Antigravity-Comment]
 * @file EquityCurveChart.jsx
 * @description 누적 수익곡선(Equity Curve)과 고점 대비 최대 낙폭(Drawdown / MDD)을 상·하단 이중 SVG 차트로 시각화하는 컴포넌트.
 *
 * 아키텍처 내 위치:
 * - `StatsPanel.jsx` 최상단에 배치되어 기간별 누적 손익 추세와 자본금 기준 드로우다운 리스크를 함께 표시한다.
 *
 * 주요 의존 모듈 및 외부 연동:
 * - `react` (`useMemo`, `useState`, `useRef`, `useCallback`): 순수 프레젠테이션 컴포넌트로 외부 API 호출 없이 props 데이터만 가공·렌더링한다.
 */
import React, { useMemo, useState, useRef, useCallback } from 'react';

/**
 * [Antigravity-Comment] X축 기간 키를 차트 라벨 형식에 맞게 변환하는 헬퍼 함수
 *
 * - 일간 모드('daily')이고 'YYYY-MM-DD' 형식(길이 10)이면 연도를 생략한 'MM/DD' 형태로 축약해 X축 라벨 겹침을 줄인다.
 * - 주간/월간 모드이거나 빈 값이면 원문을 그대로 반환한다.
 *
 * @param {string} periodKey - 기간 식별 문자열 (예: '2026-11-25', '2026-W47', '2026-11')
 * @param {string} periodMode - 집계 주기 ('daily' | 'weekly' | 'monthly')
 * @returns {string} 화면 표시용 축 라벨
 */
function formatAxisLabel(periodKey, periodMode) {
  if (!periodKey) return '';
  if (periodMode === 'daily' && periodKey.length === 10) {
    return periodKey.slice(5).replace('-', '/');
  }
  return periodKey;
}

/**
 * [Antigravity-Comment] 누적 수익곡선(Equity Curve) 및 최대 낙폭(MDD) 이중 SVG 차트 컴포넌트
 *
 * 역할:
 * - 상단 패널: 0원 기준선을 정중앙에 둔 누적 실현손익 곡선 및 영역 차트 렌더링.
 * - 하단 패널: 각 시점의 고점(High-Water Mark) 대비 하락률(Drawdown %) 영역 차트 렌더링.
 * - 마우스 호버 시 크로스헤어와 상단 툴팁 바를 동기화해 상세 수치를 표시한다.
 *
 * @param {Object} props
 * @param {Array<Object>} [props.timeline=[]] - 기간 오름차순으로 정규화된 손익 타임라인 배열
 * @param {string} [props.periodMode='daily'] - 기간 단위 ('daily' | 'weekly' | 'monthly')
 * @param {number} [props.baseCapital=0] - MDD(%) 분모 계산에 사용할 기준 자본금 (원)
 * @returns {JSX.Element} SVG 기반 Equity Curve & MDD 차트 카드
 */
export default function EquityCurveChart({
  timeline = [],
  periodMode = 'daily',
  baseCapital = 0,
}) {
  // [Antigravity-Comment] 현재 마우스가 가리키고 있는 포인트의 배열 인덱스 (비활성 시 null)
  const [hoveredIdx, setHoveredIdx] = useState(null);
  // [Antigravity-Comment] 마우스 X좌표를 SVG viewBox 좌표계로 환산하기 위한 <svg> DOM 참조
  const svgRef = useRef(null);

  /**
   * [Antigravity-Comment] 타임라인 원본 데이터로부터 Drawdown, MDD 및 Y축 스케일 바운드를 산출하는 메모이제이션 연산
   *
   * 계산 수식:
   * - `peakCum`: 현재 시점까지 기록한 최고 누적 손익(High-Water Mark, 0 이상)
   * - `ddKrw = cumProfit - peakCum`: 고점 대비 손실액 (항상 <= 0)
   * - `equityPeak = refBase + peakCum`: 고점 당시의 추정 총 자본금 (baseCapital이 0 이하일 때 100,000원 폴백으로 0 나눗셈 방지)
   * - `ddPct = (ddKrw / equityPeak) * 100`: 고점 자본금 대비 하락률(%)
   * - Y축 여유 마진: 상단 수익곡선 1.25배(최소 100원), 하단 DD 1.25배(최소 1%)
   */
  const series = useMemo(() => {
    if (!Array.isArray(timeline) || timeline.length === 0) {
      return { rows: [], maxAbsProfit: 1000, maxDdPct: 1, maxDdKrw: 0, finalCumProfit: 0 };
    }
    const refBase = Number(baseCapital) > 0 ? Number(baseCapital) : 100000;
    let peakCum = 0;
    let maxDdPct = 0;
    let maxDdKrw = 0;
    let maxAbsProfit = 0;

    const rows = timeline.map((item) => {
      const cumProfit = Number(item.cumulativeProfitKrw || 0);
      if (cumProfit > peakCum) peakCum = cumProfit;
      const ddKrw = cumProfit - peakCum; // <= 0
      const equityPeak = refBase + peakCum;
      const ddPct = equityPeak > 0 ? (ddKrw / equityPeak) * 100 : 0; // <= 0
      if (Math.abs(cumProfit) > maxAbsProfit) maxAbsProfit = Math.abs(cumProfit);
      if (Math.abs(ddPct) > maxDdPct) maxDdPct = Math.abs(ddPct);
      if (Math.abs(ddKrw) > maxDdKrw) maxDdKrw = Math.abs(ddKrw);

      return {
        period: item.period,
        profitKrw: Number(item.profitKrw || 0),
        cumulativeProfitKrw: cumProfit,
        tradesCount: Number(item.tradesCount || 0),
        winRate: Number(item.winRate || 0),
        ddKrw: Math.round(ddKrw),
        ddPct: parseFloat(ddPct.toFixed(2)),
      };
    });

    return {
      rows,
      maxAbsProfit: Math.max(100, maxAbsProfit * 1.25),
      maxDdPct: Math.max(1, maxDdPct * 1.25),
      maxDdKrw,
      finalCumProfit: rows[rows.length - 1]?.cumulativeProfitKrw || 0,
    };
  }, [timeline, baseCapital]);

  // [Antigravity-Comment] 이중 SVG 차트의 논리 좌표계(viewBox) 제원 상수
  // 상단 165px(누적 수익곡선) + 간격 + 하단 82px(Drawdown) + 하단 X축 라벨 여백 28px 구성
  const width = 860;
  const eqHeight = 165;
  const ddHeight = 82;
  const totalHeight = eqHeight + ddHeight + 28;
  const pad = { left: 72, right: 24, top: 20, bottom: 26 };
  const plotW = width - pad.left - pad.right;
  const eqPlotH = eqHeight - pad.top - 10;
  // [Antigravity-Comment] 상단 수익곡선의 0원 수평 기준선 Y좌표 (상하 대칭 배치)
  const eqZeroY = pad.top + eqPlotH / 2;
  // [Antigravity-Comment] 하단 Drawdown 차트의 0% 상단 기준선 Y좌표 및 가용 높이
  const ddTopY = eqHeight + 12;
  const ddPlotH = ddHeight - 16;

  /**
   * [Antigravity-Comment] 각 데이터 행을 SVG 캔버스 픽셀 좌표(x, yEq, yDd)로 사상
   * - 데이터가 1건뿐이면 X축 정중앙(plotW / 2)에 배치하고, 2건 이상이면 좌우 끝까지 균등 분할한다.
   */
  const points = useMemo(() => {
    const len = series.rows.length;
    return series.rows.map((row, idx) => {
      const x = pad.left + (len > 1 ? (idx / (len - 1)) * plotW : plotW / 2);
      const yEq = eqZeroY - (row.cumulativeProfitKrw / series.maxAbsProfit) * (eqPlotH / 2);
      const yDd = ddTopY + (Math.abs(row.ddPct) / series.maxDdPct) * ddPlotH;
      return { ...row, x, yEq, yDd };
    });
  }, [series, pad.left, plotW, eqZeroY, eqPlotH, ddTopY, ddPlotH]);

  // [Antigravity-Comment] 상단 누적 수익곡선 SVG 직선 경로(M ... L ...)
  const eqLinePath = useMemo(() => {
    if (points.length === 0) return '';
    return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yEq.toFixed(1)}`).join(' ');
  }, [points]);

  // [Antigravity-Comment] 상단 수익곡선과 0원 기준선(eqZeroY) 사이를 닫아 그라디언트 채우기를 적용할 폐곡선 경로
  const eqAreaPath = useMemo(() => {
    if (points.length === 0) return '';
    return `${eqLinePath} L ${points[points.length - 1].x.toFixed(1)} ${eqZeroY.toFixed(1)} L ${points[0].x.toFixed(1)} ${eqZeroY.toFixed(1)} Z`;
  }, [eqLinePath, points, eqZeroY]);

  // [Antigravity-Comment] 하단 Drawdown 선과 0% 상단선(ddTopY) 사이를 채우는 폐곡선 경로
  const ddAreaPath = useMemo(() => {
    if (points.length === 0) return '';
    const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yDd.toFixed(1)}`).join(' ');
    return `${line} L ${points[points.length - 1].x.toFixed(1)} ${ddTopY.toFixed(1)} L ${points[0].x.toFixed(1)} ${ddTopY.toFixed(1)} Z`;
  }, [points, ddTopY]);

  /**
   * [Antigravity-Comment] SVG 영역 위 마우스 이동 시 가장 가까운 X축 데이터 포인트 탐색 핸들러
   * - 반응형으로 축소/확대된 DOM 폭(`rect.width`) 대비 마우스 상대 위치를 `width`(860) 스케일로 변환한다.
   */
  const handleMouseMove = useCallback((e) => {
    if (!svgRef.current || points.length === 0) return;
    const rect = svgRef.current.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * width;
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = Math.abs(points[i].x - mx);
      if (d < bestDiff) {
        bestDiff = d;
        best = i;
      }
    }
    setHoveredIdx(best);
  }, [points]);

  // [Antigravity-Comment] 현재 호버 중인 포인트 객체, 최종 누적 손익 색상, X축 라벨 솎아내기 간격(최대 약 8개 표시)
  const active = hoveredIdx !== null && points[hoveredIdx] ? points[hoveredIdx] : null;
  const isOverallUp = series.finalCumProfit >= 0;
  const strokeColor = isOverallUp ? '#ef4444' : '#3b82f6'; // 국내 증시 표준: 상승 빨강 / 하락 파랑
  const xStep = Math.max(1, Math.ceil(points.length / 8));

  return (
    <div className="board-card" style={{ marginBottom: '20px', borderColor: 'rgba(56, 189, 248, 0.3)' }}>
      {/* [Antigravity-Comment] 차트 카드 상단 헤더: 제목, 기간 기준 표기, 최종 누적 손익 및 MDD 요약 수치 */}
      <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div className="card-title">📉 누적 수익곡선 (Equity Curve) & 최대 낙폭 (MDD)</div>
          <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
            ({periodMode === 'daily' ? '일간' : periodMode === 'weekly' ? '주간' : '월간'} 기준)
          </span>
        </div>
        <div style={{ display: 'flex', gap: '14px', fontSize: '12.5px', alignItems: 'center', flexWrap: 'wrap' }}>
          <span>
            누적 손익:{' '}
            <strong style={{ color: isOverallUp ? '#ef4444' : '#3b82f6' }}>
              {series.finalCumProfit >= 0 ? `+${Math.round(series.finalCumProfit).toLocaleString()}원` : `${Math.round(series.finalCumProfit).toLocaleString()}원`}
            </strong>
          </span>
          <span>
            최대 낙폭(MDD):{' '}
            <strong style={{ color: '#3b82f6' }}>
              -{series.maxDdKrw.toLocaleString()}원 ({(-Math.abs(Math.min(100, series.rows.reduce((m, r) => Math.max(m, Math.abs(r.ddPct)), 0)))).toFixed(2)}%)
            </strong>
          </span>
        </div>
      </div>

      {/* 호버 상세 툴팁 바 */}
      {/* [Antigravity-Comment] 차트 상단 고정 정보 바: 호버 시 해당 기간의 누적/당기 손익, 드로우다운, 거래 건수·승률 노출 */}
      <div style={{
        minHeight: '28px',
        marginBottom: '8px',
        padding: '6px 12px',
        borderRadius: '6px',
        background: 'rgba(15, 23, 42, 0.75)',
        border: '1px solid rgba(255,255,255,0.06)',
        fontSize: '12px',
        color: '#cbd5e1',
        display: 'flex',
        gap: '16px',
        flexWrap: 'wrap',
        alignItems: 'center',
      }}>
        {active ? (
          <>
            <span>📅 <strong>{active.period}</strong></span>
            <span>
              누적손익:{' '}
              <strong style={{ color: active.cumulativeProfitKrw >= 0 ? '#ef4444' : '#3b82f6' }}>
                {active.cumulativeProfitKrw >= 0 ? `+${active.cumulativeProfitKrw.toLocaleString()}원` : `${active.cumulativeProfitKrw.toLocaleString()}원`}
              </strong>
            </span>
            <span>
              당기손익:{' '}
              <strong style={{ color: active.profitKrw >= 0 ? '#ef4444' : '#3b82f6' }}>
                {active.profitKrw >= 0 ? `+${active.profitKrw.toLocaleString()}원` : `${active.profitKrw.toLocaleString()}원`}
              </strong>
            </span>
            <span>
              드로우다운: <strong style={{ color: '#3b82f6' }}>{active.ddKrw.toLocaleString()}원 ({active.ddPct.toFixed(2)}%)</strong>
            </span>
            <span>거래: <strong>{active.tradesCount}건</strong> (승률 {active.winRate}%)</span>
          </>
        ) : (
          <span style={{ color: '#64748b' }}>차트 위에 마우스를 올리면 일자별 누적 수익곡선과 Drawdown 상세 수치를 확인할 수 있습니다.</span>
        )}
      </div>

      {/* [Antigravity-Comment] 상단 Equity Curve + 하단 Drawdown 통합 SVG 캔버스 */}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${width} ${totalHeight}`}
        style={{ width: '100%', height: 'auto', display: 'block', background: '#0b0f19', borderRadius: '8px' }}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoveredIdx(null)}
      >
        <defs>
          {/* [Antigravity-Comment] 수익곡선 영역 그라디언트 (상단 진하게 -> 하단 투명) */}
          <linearGradient id="eqFillGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.32" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
          </linearGradient>
          {/* [Antigravity-Comment] 드로우다운 영역 그라디언트 (0% 상단은 옅게 -> 낙폭이 깊을수록 진하게) */}
          <linearGradient id="ddFillGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.08" />
            <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.38" />
          </linearGradient>
        </defs>

        {/* 상단 Equity 0원 기준선 & Y축 눈금 */}
        <line x1={pad.left} y1={eqZeroY} x2={width - pad.right} y2={eqZeroY} stroke="#475569" strokeDasharray="4 4" strokeWidth="1" />
        <text x={pad.left - 8} y={pad.top + 4} textAnchor="end" fill="#94a3b8" fontSize="10">
          +{Math.round(series.maxAbsProfit).toLocaleString()}
        </text>
        <text x={pad.left - 8} y={eqZeroY + 3} textAnchor="end" fill="#cbd5e1" fontSize="10" fontWeight="600">
          0원
        </text>
        <text x={pad.left - 8} y={pad.top + eqPlotH} textAnchor="end" fill="#94a3b8" fontSize="10">
          -{Math.round(series.maxAbsProfit).toLocaleString()}
        </text>

        {/* 상단 누적 수익곡선 영역 & 선 */}
        {eqAreaPath && <path d={eqAreaPath} fill="url(#eqFillGrad)" />}
        {eqLinePath && <path d={eqLinePath} fill="none" stroke={strokeColor} strokeWidth="2.2" strokeLinejoin="round" />}

        {/* 하단 Drawdown 0% 기준선 & 영역 */}
        <line x1={pad.left} y1={ddTopY} x2={width - pad.right} y2={ddTopY} stroke="#334155" strokeWidth="1" />
        <text x={pad.left - 8} y={ddTopY + 4} textAnchor="end" fill="#64748b" fontSize="9.5">
          DD 0%
        </text>
        <text x={pad.left - 8} y={ddTopY + ddPlotH} textAnchor="end" fill="#60a5fa" fontSize="9.5">
          -{series.maxDdPct.toFixed(1)}%
        </text>
        {ddAreaPath && <path d={ddAreaPath} fill="url(#ddFillGrad)" stroke="#3b82f6" strokeWidth="1.2" />}

        {/* X축 날짜 라벨 */}
        {/* [Antigravity-Comment] xStep 간격 또는 마지막 데이터 포인트에만 X축 라벨을 그려 밀집 시 가독성 확보 */}
        {points.map((pt, idx) => (
          idx % xStep === 0 || idx === points.length - 1 ? (
            <text
              key={pt.period}
              x={pt.x}
              y={totalHeight - 8}
              textAnchor="middle"
              fill="#64748b"
              fontSize="10"
            >
              {formatAxisLabel(pt.period, periodMode)}
            </text>
          ) : null
        ))}

        {/* 호버 크로스헤어 & 포인트 강조 */}
        {/* [Antigravity-Comment] 상단 수익곡선부터 하단 DD 영역까지 관통하는 수직 가이드선과 두 차트의 동시 하이라이트 원 */}
        {active && (
          <>
            <line
              x1={active.x}
              y1={pad.top}
              x2={active.x}
              y2={ddTopY + ddPlotH}
              stroke="#94a3b8"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
            <circle cx={active.x} cy={active.yEq} r="4.5" fill={strokeColor} stroke="#f8fafc" strokeWidth="1.5" />
            <circle cx={active.x} cy={active.yDd} r="3.5" fill="#3b82f6" stroke="#f8fafc" strokeWidth="1.2" />
          </>
        )}
      </svg>
    </div>
  );
}