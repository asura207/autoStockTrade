// 현금과 평가손익을 제외한 전체 보유 원금 기준. 봇 선택 필터 적용 전 목록을 사용한다.
export function summarizeExposure(positions, mode) {
  const groups = new Map();
  let total = 0;
  for (const p of positions) {
    if ((mode && mode !== 'ALL' && p.trade_mode !== mode) || (p.status && p.status !== 'OPEN')) continue;
    const code = p.stock_code;
    const amount = Number(p.buy_amount ?? p.avg_buy_price * p.qty);
    if (!code || !Number.isFinite(amount) || amount <= 0) continue;
    const row = groups.get(code) ?? {code, name:p.stock_name, amount:0, owners:new Set()};
    row.amount += amount;
    if (p.bot_id) row.owners.add(p.bot_id);
    groups.set(code,row);
    total += amount;
  }
  const rows = [...groups.values()].sort((a,b) => b.amount - a.amount);
  return {total,rows,duplicates:rows.filter(r => r.owners.size > 1).length};
}
