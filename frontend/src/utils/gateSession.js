/**
 * 웹 대시보드 보안 게이트 세션 스토리지 및 KST 자정 만료 판별 유틸리티
 */
export const GATE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * [Antigravity-Comment] 주어진 Date 객체를 한국 표준시(Asia/Seoul) 기준 'YYYY-MM-DD' 문자열로 포맷
 * - `en-CA` 로케일은 ISO 8601 형식(YYYY-MM-DD)을 보장하므로 문자열 비교로 자정 경과 여부를 안전하게 판별할 수 있습니다.
 * @param {Date} [date=new Date()] - 변환할 시각 객체
 * @returns {string} KST 기준 'YYYY-MM-DD' 날짜 문자열
 */
export function getKstDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * [Antigravity-Comment] 브라우저 localStorage에 저장된 게이트 인증 토큰/시각/날짜 3종 키 일괄 삭제
 * - 부수효과: 다음 `checkGateAuthentication()` 호출 시 false가 되어 잠금 화면(`GateModal`)으로 전환됩니다.
 */
export function clearGateSessionStorage() {
  localStorage.removeItem('kis_gate_passed');
  localStorage.removeItem('kis_gate_auth_time');
  localStorage.removeItem('kis_gate_auth_date');
}

/**
 * [Antigravity-Comment] 클라이언트 측 게이트 보안 세션 유효성 검증
 *
 * - 검증 규칙:
 *   1. `kis_gate_passed === 'true'` 여부 확인
 *   2. 인증 타임스탬프(`kis_gate_auth_time`) 및 인증 일자(`kis_gate_auth_date`) 존재/숫자 파싱 확인
 *   3. 경과 시간(`Date.now() - authTime`) >= 24시간 또는 KST 기준 날짜가 오늘(`todayKst`)과 다르면 즉시 스토리지 정리 후 만료 처리
 * @returns {boolean} 유효한 인증 상태이면 true, 만료 또는 미인증 시 false
 */
export function checkGateAuthentication() {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  const passed = localStorage.getItem('kis_gate_passed');
  const authTimeStr = localStorage.getItem('kis_gate_auth_time');
  const authDateStr = localStorage.getItem('kis_gate_auth_date');

  if (passed !== 'true') return false;

  // [Antigravity-Comment] 인증 시각(kis_gate_auth_time) 또는 인증 일자(YYYY-MM-DD)가 없으면 만료 처리하여 재인증 요구
  if (!authTimeStr || !authDateStr) {
    clearGateSessionStorage();
    return false;
  }

  const authTime = parseInt(authTimeStr, 10);
  if (isNaN(authTime)) {
    clearGateSessionStorage();
    return false;
  }

  const todayKst = getKstDateString();
  const authDateFromTime = getKstDateString(new Date(authTime));
  const elapsed = Date.now() - authTime;

  // [Antigravity-Comment] 24시간(GATE_SESSION_TTL_MS) 경과 또는 자정(00:00 KST) 날짜 변경 시 세션 만료 및 재인증 요구
  if (elapsed >= GATE_SESSION_TTL_MS || authDateStr !== todayKst || authDateFromTime !== todayKst) {
    clearGateSessionStorage();
    return false;
  }

  return true;
}

