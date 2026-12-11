/**
 * 키움 투자자별 수급(ka10059/ka10060/ka10063) 파싱 및 정규화 유틸리티
 */
/**
 * [Antigravity-Comment]
 * 키움 투자자별 수급 값 파서 (ka10059/ka10060/ka10063 공통)
 * - 응답 값은 전부 문자열이며 부호(+/-)와 천 단위 쉼표가 섞여 올 수 있다.
 * - 투자자 칸의 부호는 순매수/순매도 방향이므로 절대 `Math.abs`를 적용하지 않는다.
 * - 파싱 불가면 `NaN`을 반환해 호출부가 "데이터 없음"으로 처리하게 한다 (0으로 추정 금지).
 * @param {string|number|null|undefined} raw 원본 값 (단위: 백만원)
 * @returns {number} 순매수 금액(백만원) 또는 NaN
 */
export function parseInvestorNetAmount(raw) {
  if (raw === null || raw === undefined) return NaN;
  const cleaned = String(raw).replace(/,/g, '').trim();
  if (cleaned === '' || cleaned === '-' || cleaned === '+') return NaN;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * [Antigravity-Comment]
 * ka10059/ka10060 응답 행(`stk_invsr_orgn[_chart]`) 정규화
 * - `dt`를 YYYYMMDD 8자리로 정규화하고, 날짜 중복을 제거해 최신 행만 남긴다.
 * - 검산: 순매수(`trde_tp=0`)는 개인+외국인+기관계+기타법인 합이 0이어야 한다.
 *   백만원 반올림으로 ±5까지는 허용하고, 그 이상이면 경고를 남긴 뒤에도 행은 그대로 쓴다
 *   (경고만 하고 버리지 않는다 — 부분 데이터라도 streak 계산에 쓸 수 있기 때문).
 * @param {Array<object>} rawRows 키움 응답 리스트
 * @returns {Array<object>} 거래일 내림차순 정렬된 정규화 행
 *   `{ trade_date, close_price, foreign_net_amt, institution_net_amt,
 *      individual_net_amt, etc_corp_net_amt, foreign_sub_total }`
 */
export function normalizeInvestorFlowRows(rawRows = []) {
  const byDate = new Map();
  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    if (!row || typeof row !== 'object') continue;
    const tradeDate = String(row.dt || '').replace(/[^0-9]/g, '').slice(0, 8);
    if (!/^\d{8}$/.test(tradeDate)) continue;
    if (byDate.has(tradeDate)) continue;
    const foreign = parseInvestorNetAmount(row.frgnr_invsr);
    const institution = parseInvestorNetAmount(row.orgn);
    const individual = parseInvestorNetAmount(row.ind_invsr);
    const etcCorp = parseInvestorNetAmount(row.etc_corp);
    const subTotal = ['fnnc_invt', 'insrnc', 'invtrt', 'etc_fnnc', 'bank', 'penfnd_etc', 'samo_fund']
      .map((k) => parseInvestorNetAmount(row[k]))
      .reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);
    // 검산: 개인+외국인+기관계+기타법인 = 0 (±5 백만원 허용)
    if ([individual, foreign, institution, etcCorp].every(Number.isFinite)) {
      const gap = individual + foreign + institution + etcCorp;
      if (Math.abs(gap) > 5) {
        console.warn(`[Kiwoom] 투자자 수급 합계 검산 경고 (${tradeDate}): 개인+외국인+기관+기타법인=${gap}백만원 (0이어야 함)`);
      }
    }
    byDate.set(tradeDate, {
      trade_date: tradeDate,
      close_price: Math.abs(parseInvestorNetAmount(row.cur_prc)) || null,
      foreign_net_amt: foreign,
      institution_net_amt: institution,
      individual_net_amt: individual,
      etc_corp_net_amt: etcCorp,
      institution_sub_total_amt: subTotal,
    });
  }
  return [...byDate.values()].sort((a, b) => (a.trade_date < b.trade_date ? 1 : -1));
}
