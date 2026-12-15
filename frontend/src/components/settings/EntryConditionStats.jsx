import React, { useState } from 'react';

const cell = { padding: '7px 9px', textAlign: 'right', whiteSpace: 'nowrap' };
const first = { ...cell, textAlign: 'left' };

export function EntryConditionStats({ rows = [], botId, scope }) {
  const [selected, setSelected] = useState('');
  const groups = new Map();
  for (const row of rows) {
    if (row.bot_id !== botId || (scope !== 'ALL' && row.market !== scope)) continue;
    const { trade_day: day, algo_version: version, market, trade_mode: mode } = row;
    const date = [day.slice(0, 4), day.slice(4, 6), day.slice(6)].join('-');
    const key = [date, 'v' + version, market === 'US' ? '미국' : '국내', mode === 'REAL' ? '실전' : '가상'].join(' · ');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  if (!groups.size) return <p>최근 7개 거래일에 이 봇의 조건별 평가 기록이 없습니다.</p>;
  const active = groups.has(selected) ? selected : groups.keys().next().value;
  const metrics = groups.get(active).sort((a, b) =>
    (b.failure_pct ?? -1) - (a.failure_pct ?? -1) || b.evaluated - a.evaluated);
  return (
    <section style={{ marginTop: 16 }}>
      <strong>진입 조건별 탈락률</strong>
      <select aria-label="조건 통계 거래일, 버전, 시장, 매매 모드" className="input-field"
        style={{ display: 'block', width: '100%', margin: '8px 0' }}
        value={active} onChange={event => setSelected(event.target.value)}>
        {[...groups.keys()].map(key => <option key={key}>{key}</option>)}
      </select>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr style={{ color: '#94a3b8' }}>
            <th style={first}>조건</th>
            {['평가', '충족', '탈락', '탈락률', '자료 부족'].map(label => <th key={label} style={cell}>{label}</th>)}
          </tr></thead>
          <tbody>{metrics.map(row => (
            <tr key={row.condition_name} style={{ borderTop: '1px solid #334155' }}>
              <th scope="row" style={first}>{row.condition_name}</th>
              {[row.evaluated, row.passed, row.failed].map((n, i) => <td style={cell} key={i}>{n.toLocaleString()}</td>)}
              <td style={{ ...cell, color: '#fbbf24' }}>
                {row.failure_pct == null ? '—' : row.failure_pct.toLocaleString('ko-KR', { maximumFractionDigits: 3 }) + '%'}
              </td>
              <td style={cell}>{row.missing.toLocaleString()}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p style={{ color: '#94a3b8', lineHeight: 1.6 }}>
        최근 7개 거래일의 반복 평가를 집계합니다. 탈락률은 해당 조건을 평가한 횟수 중 탈락한 비율입니다.
        자료 부족과 앞 단계 차단으로 건너뛴 조건은 분모에서 제외합니다. 한 번에 여러 조건에서 탈락할 수 있습니다.
      </p>
    </section>
  );
}
