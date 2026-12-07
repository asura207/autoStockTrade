/**
 * [Antigravity-Comment]
 * @file MonthlyDividendChart.jsx
 * @description
 * 선택된 연도(및 선택 티커)의 1월~12월 월별 해외 주식 배당금 추이를 시각화하는 반응형 SVG 선그래프 컴포넌트입니다.
 * - 상단 헤더에 배당 조회 연도 선택 `<select>` 박스, 선택 종목 배지 및 통화 전환 토글(`[USD ($)]` / `[KRW (원)]`)을 제공합니다.
 * - Y축 눈금 라벨과 1월/인접 월 데이터 라벨이 절대 겹치지 않도록 좌우 내부 여백(`innerXPad`), Y축 폭 확보 및 텍스트 외곽선(Halo) 처리를 적용했습니다.
 */
import React, { useMemo, useState, useRef, useCallback } from 'react';

function buildFullYearMonths(data = [], year = '2026') {
  const byMonth = new Map();
  if (Array.isArray(data)) {
    for (const item of data) {
      if (item && item.month) {
        byMonth.set(String(item.month), item);
      }
    }
  }
  const result = [];
  for (let m = 1; m <= 12; m += 1) {
    const ym = `${year}-${String(m).padStart(2, '0')}`;
    const found = byMonth.get(ym);
    result.push({
      month: ym,
      monthNum: m,
      label: found?.label || `${m}월`,
      count: Number(found?.count || 0),
      grossUsd: Number(found?.grossUsd || 0),
      taxUsd: Number(found?.taxUsd || 0),
      netUsd: Number(found?.netUsd || 0),
      grossKrw: Math.round(Number(found?.grossKrw || 0)),
      taxKrw: Math.round(Number(found?.taxKrw || 0)),
      netKrw: Math.round(Number(found?.netKrw || 0)),
    });
  }
  return result;
}

function formatUsdFull(val) {
  const n = Number(val || 0);
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatKrwFull(val) {
  return `${Math.round(Number(val || 0)).toLocaleString('ko-KR')}원`;
}

function formatPointLabel(val, currencyMode) {
  const n = Number(val || 0);
  if (currencyMode === 'USD') {
    if (n >= 1000) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 1 })}`;
    return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  const krw = Math.round(n);
  if (krw >= 100000) {
    const man = krw / 10000;
    return `${man >= 100 ? Math.round(man).toLocaleString('ko-KR') : man.toFixed(1)}만원`;
  }
  return `${krw.toLocaleString('ko-KR')}원`;
}

function formatYAxisTick(tickVal, currencyMode) {
  if (tickVal <= 0) return currencyMode === 'USD' ? '$0' : '0원';
  if (currencyMode === 'USD') {
    return tickVal >= 100
      ? `$${Math.round(tickVal).toLocaleString('en-US')}`
      : `$${tickVal.toFixed(1)}`;
  }
  const krw = Math.round(tickVal);
  if (krw >= 100000) {
    const man = krw / 10000;
    return `${man >= 100 ? Math.round(man).toLocaleString('ko-KR') : man.toFixed(0)}만원`;
  }
  return `${krw.toLocaleString('ko-KR')}원`;
}

export default function MonthlyDividendChart({
  data = [],
  year = '2026',
  currency = 'USD',
  availableYears = ['2026', '2025'],
  onYearChange,
  selectedTicker = '',
  selectedTickerName = '',
  onClearTicker,
}) {
  const currencyMode = currency === 'KRW' ? 'KRW' : 'USD';
  const [taxBasis, setTaxBasis] = useState('NET'); // 'NET' (세후) | 'GROSS' (세전)
  const [hoveredIdx, setHoveredIdx] = useState(null);
  const svgRef = useRef(null);

  const yearOptions = useMemo(() => {
    const set = new Set(Array.isArray(availableYears) ? availableYears.map(String) : []);
    if (year) set.add(String(year));
    return Array.from(set)
      .filter((y) => /^\d{4}$/.test(y))
      .sort((a, b) => b.localeCompare(a));
  }, [availableYears, year]);

  const months = useMemo(() => buildFullYearMonths(data, year), [data, year]);

  const width = 920;
  const height = 264;
  const pad = { left: 88, right: 28, top: 34, bottom: 38 };
  const innerXPad = 38;
  const gridW = width - pad.left - pad.right;
  const dataSpanW = gridW - innerXPad * 2;
  const plotH = height - pad.top - pad.bottom;

  const chartSeries = useMemo(() => {
    const pickValue = (m) => {
      if (taxBasis === 'GROSS') {
        return currencyMode === 'USD' ? m.grossUsd : m.grossKrw;
      }
      return currencyMode === 'USD' ? m.netUsd : m.netKrw;
    };

    const values = months.map(pickValue);
    const rawMax = Math.max(0, ...values);
    const niceMax = rawMax <= 0
      ? (currencyMode === 'USD' ? 100 : 100000)
      : rawMax * 1.28;

    const pts = months.map((m, idx) => {
      const val = pickValue(m);
      const x = pad.left + innerXPad + (idx / 11) * dataSpanW;
      const y = pad.top + plotH - (val / niceMax) * plotH;
      return {
        ...m,
        val,
        x,
        y,
      };
    });

    const ticks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const tickVal = niceMax * ratio;
      const y = pad.top + plotH - ratio * plotH;
      const label = formatYAxisTick(tickVal, currencyMode);
      return { ratio, y, label };
    });

    return { pts, niceMax, rawMax, ticks };
  }, [months, currencyMode, taxBasis, pad.left, pad.top, innerXPad, dataSpanW, plotH]);

  const linePath = useMemo(() => {
    const { pts } = chartSeries;
    if (pts.length === 0) return '';
    return pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  }, [chartSeries]);

  const areaPath = useMemo(() => {
    const { pts } = chartSeries;
    if (pts.length === 0) return '';
    const baseY = (pad.top + plotH).toFixed(1);
    return `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY} L ${pts[0].x.toFixed(1)} ${baseY} Z`;
  }, [chartSeries, linePath, pad.top, plotH]);

  const handleMouseMove = useCallback((e) => {
    if (!svgRef.current || chartSeries.pts.length === 0) return;
    const rect = svgRef.current.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * width;
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < chartSeries.pts.length; i += 1) {
      const diff = Math.abs(chartSeries.pts[i].x - mx);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    setHoveredIdx(best);
  }, [chartSeries.pts]);

  const active = hoveredIdx !== null && chartSeries.pts[hoveredIdx]
    ? chartSeries.pts[hoveredIdx]
    : null;

  const strokeColor = currencyMode === 'USD' ? '#38bdf8' : '#10b981';

  return (
    <div className="board-card dividend-chart-card">
      {/* 그래프 상단 컨트롤 영역: 차트 제목(선택 종목 표시) + 연도 SELECT BOX + 통화 전환 토글 */}
      <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <div className="card-title">
            📈 {year}년 {selectedTicker ? `[${selectedTicker}]` : ''} 월별 배당금 추이
          </div>
          {selectedTicker ? (
            <span className="dividend-chart-ticker-chip">
              <span>{selectedTickerName ? `${selectedTicker} · ${selectedTickerName}` : selectedTicker}</span>
              {typeof onClearTicker === 'function' && (
                <button
                  type="button"
                  className="dividend-chart-ticker-clear"
                  onClick={onClearTicker}
                  title="전체 종목 그래프로 복귀"
                >
                  ✕ 전체보기
                </button>
              )}
            </span>
          ) : (
            <span style={{ fontSize: '12px', color: '#94a3b8' }}>
              (전체 종목 · {taxBasis === 'GROSS' ? '세전' : '세후 실수령'} · {currencyMode === 'USD' ? 'USD $' : 'KRW ₩'} 기준)
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <label className="dividend-year-select-wrap" htmlFor="dividend-year-select">
            <span className="dividend-year-select-label">조회 연도</span>
            <select
              id="dividend-year-select"
              className="dividend-year-select"
              value={year}
              onChange={(e) => {
                setHoveredIdx(null);
                if (typeof onYearChange === 'function') {
                  onYearChange(e.target.value);
                }
              }}
            >
              {yearOptions.map((yr) => (
                <option key={yr} value={yr}>
                  {yr}년 배당 이력
                </option>
              ))}
            </select>
          </label>

          <div className="dividend-currency-toggle" role="group" aria-label="배당 차트 세전/세후 전환">
            <button
              type="button"
              className={`dividend-toggle-btn ${taxBasis === 'NET' ? 'active' : ''}`}
              onClick={() => setTaxBasis('NET')}
            >
              세후 (실수령)
            </button>
            <button
              type="button"
              className={`dividend-toggle-btn ${taxBasis === 'GROSS' ? 'active krw' : ''}`}
              onClick={() => setTaxBasis('GROSS')}
            >
              세전
            </button>
          </div>
        </div>
      </div>

      {/* 호버 상세 툴팁 바 */}
      <div className="dividend-chart-tooltip-bar">
        {active ? (
          <>
            <span>
              📅 <strong>{year}년 {active.monthNum}월{selectedTicker ? ` (${selectedTicker})` : ''}</strong>
            </span>
            <span>
              세후 배당금:{' '}
              <strong style={{ color: currencyMode === 'USD' ? '#38bdf8' : '#34d399' }}>
                {currencyMode === 'USD' ? formatUsdFull(active.netUsd) : formatKrwFull(active.netKrw)}
              </strong>{' '}
              <span style={{ color: '#94a3b8' }}>
                ({currencyMode === 'USD' ? formatKrwFull(active.netKrw) : formatUsdFull(active.netUsd)})
              </span>
            </span>
            <span>
              세전:{' '}
              <strong>
                {currencyMode === 'USD' ? formatUsdFull(active.grossUsd) : formatKrwFull(active.grossKrw)}
              </strong>{' '}
              · 세금:{' '}
              <strong style={{ color: '#f87171' }}>
                -{currencyMode === 'USD' ? formatUsdFull(active.taxUsd) : formatKrwFull(active.taxKrw)}
              </strong>
            </span>
            <span>
              지급 건수: <strong style={{ color: '#34d399' }}>{active.count}건</strong>
            </span>
          </>
        ) : (
          <span style={{ color: '#64748b' }}>
            {selectedTicker
              ? `[${selectedTicker}] 월별 포인트에 마우스를 올리면 ${currencyMode === 'USD' ? 'USD($)' : 'KRW(원)'} 기준 세전·세후 배당금과 지급 건수를 확인할 수 있습니다.`
              : `월별 포인트에 마우스를 올리면 해당 월의 ${currencyMode === 'USD' ? 'USD($)' : 'KRW(원)'} 기준 세전·세후 배당금과 지급 건수를 확인할 수 있습니다.`}
          </span>
        )}
      </div>

      <div style={{ position: 'relative' }}>
        <svg
          ref={svgRef}
          viewBox={`0 0 ${width} ${height}`}
          style={{
            width: '100%',
            height: 'auto',
            display: 'block',
            background: '#0b0f19',
            borderRadius: '8px',
            border: '1px solid rgba(30, 41, 59, 0.8)',
          }}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoveredIdx(null)}
        >
          <defs>
            <linearGradient id="divAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.30" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {chartSeries.ticks.map((t) => (
            <g key={t.ratio}>
              <line
                x1={pad.left}
                y1={t.y}
                x2={width - pad.right}
                y2={t.y}
                stroke={t.ratio === 0 ? '#334155' : '#1e293b'}
                strokeDasharray={t.ratio === 0 ? undefined : '4 4'}
                strokeWidth="1"
              />
              <text
                x={pad.left - 12}
                y={t.y + 4}
                textAnchor="end"
                fill="#94a3b8"
                fontSize="10.5"
              >
                {t.label}
              </text>
            </g>
          ))}

          <line
            x1={pad.left}
            y1={pad.top}
            x2={pad.left}
            y2={pad.top + plotH}
            stroke="#1e293b"
            strokeWidth="1"
          />

          {areaPath && <path d={areaPath} fill="url(#divAreaGrad)" />}
          {linePath && (
            <path
              d={linePath}
              fill="none"
              stroke={strokeColor}
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {active && (
            <line
              x1={active.x}
              y1={pad.top}
              x2={active.x}
              y2={pad.top + plotH}
              stroke="#64748b"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          )}

          {chartSeries.pts.map((pt, idx) => {
            const isHovered = hoveredIdx === idx;
            const hasValue = pt.val > 0;
            const pointLabel = formatPointLabel(pt.val, currencyMode);

            return (
              <g key={pt.month}>
                <text
                  x={pt.x}
                  y={height - 12}
                  textAnchor="middle"
                  fill={isHovered ? '#f8fafc' : '#94a3b8'}
                  fontWeight={isHovered ? '700' : '500'}
                  fontSize="11"
                >
                  {pt.label}
                </text>

                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={isHovered ? 5.5 : hasValue ? 4.2 : 3}
                  fill={hasValue || isHovered ? strokeColor : '#1e293b'}
                  stroke={hasValue || isHovered ? '#f8fafc' : '#475569'}
                  strokeWidth={isHovered ? '2' : '1.4'}
                />

                {hasValue && (
                  <text
                    x={pt.x}
                    y={Math.max(16, pt.y - 11)}
                    textAnchor="middle"
                    fill={isHovered ? '#ffffff' : '#e2e8f0'}
                    fontSize="10"
                    fontWeight="600"
                    style={{
                      paintOrder: 'stroke',
                      stroke: '#0b0f19',
                      strokeWidth: '4px',
                      strokeLinejoin: 'round',
                    }}
                  >
                    {pointLabel}
                  </text>
                )}
              </g>
            );
          })}

          {active && (() => {
            const boxW = 224;
            const boxH = 56;
            const boxX = Math.min(
              width - pad.right - boxW,
              Math.max(pad.left + 8, active.x - boxW / 2)
            );
            const boxY = active.y > pad.top + 74
              ? active.y - boxH - 16
              : Math.min(pad.top + plotH - boxH - 4, active.y + 16);
            return (
              <g pointerEvents="none">
                <rect
                  x={boxX}
                  y={boxY}
                  width={boxW}
                  height={boxH}
                  rx="7"
                  fill="rgba(15, 23, 42, 0.96)"
                  stroke={strokeColor}
                  strokeWidth="1"
                />
                <text x={boxX + 10} y={boxY + 18} fill="#f8fafc" fontSize="11" fontWeight="700">
                  {year}년 {active.monthNum}월{selectedTicker ? ` [${selectedTicker}]` : ''} · 지급 {active.count}건
                </text>
                <text x={boxX + 10} y={boxY + 35} fill={strokeColor} fontSize="11" fontWeight="600">
                  {taxBasis === 'GROSS' ? '세전' : '세후'}{' '}
                  {currencyMode === 'USD'
                    ? formatUsdFull(taxBasis === 'GROSS' ? active.grossUsd : active.netUsd)
                    : formatKrwFull(taxBasis === 'GROSS' ? active.grossKrw : active.netKrw)}{' '}
                  ({currencyMode === 'USD'
                    ? formatKrwFull(taxBasis === 'GROSS' ? active.grossKrw : active.netKrw)
                    : formatUsdFull(taxBasis === 'GROSS' ? active.grossUsd : active.netUsd)})
                </text>
                <text x={boxX + 10} y={boxY + 49} fill="#94a3b8" fontSize="9.8">
                  {taxBasis === 'GROSS' ? '세후' : '세전'}{' '}
                  {currencyMode === 'USD'
                    ? formatUsdFull(taxBasis === 'GROSS' ? active.netUsd : active.grossUsd)
                    : formatKrwFull(taxBasis === 'GROSS' ? active.netKrw : active.grossKrw)}{' '}
                  / 세금 -{currencyMode === 'USD' ? formatUsdFull(active.taxUsd) : formatKrwFull(active.taxKrw)}
                </text>
              </g>
            );
          })()}
        </svg>
      </div>
    </div>
  );
}
