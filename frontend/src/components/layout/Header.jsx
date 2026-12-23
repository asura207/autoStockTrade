/**
 * [Antigravity-Comment]
 * @file Header.jsx
 * @description
 * 대시보드 좌측 사이드바(모바일 환경에서는 상단 헤더 및 접이식 상태 서랍) 역할을 수행하는 내비게이션/모니터링 컴포넌트입니다.
 *
 * [아키텍처 내 위치]
 * - `frontend/src/components/layout/`에 위치하며, `App.jsx`의 전체 레이아웃 뼈대를 구성합니다.
 * - 주요 기능:
 *   1. 브랜드/버전(`__APP_VERSION__` 또는 서버 `healthData.version`) 표기
 *   2. 키움(KR)·토스(US)·Ollama AI·국내/미국 장운영·시장 체제·주문 방화벽(킬스위치) 실시간 헬스 모니터링
 *   3. 대시보드 메뉴 전환
 *   4. DB 엔진 상태 표시, KST 자정(00:00) 세션 만료 카운트다운 및 수동 로그아웃
 *
 * [주요 의존 모듈 및 외부 연동]
 * - 전역 빌드 상수 `__APP_VERSION__` (Vite define 주입 가능)
 * - 상위에서 주입되는 `healthData`, `riskGuardStatus` 및 킬스위치/로그아웃 핸들러 콜백
 */
import React from 'react';

/**
 * [Antigravity-Comment]
 * 대시보드 상단/사이드바 네비게이션 탭 목록 상수 (`NAV_TABS`)
 */
export const NAV_TABS = [
  { id: 'REAL_TRADING', icon: '🔥', label: '🔥 실전 매매', title: '실전 매매' },
  { id: 'VIRTUAL_ARENA', icon: '⚡', label: '⚡ 가상 경쟁 아레나', title: '가상 경쟁 아레나' },
  { id: 'DAILY_REVIEW', icon: '📋', label: '📋 일별 점검', title: '일별 점검' },
  { id: 'STATS', icon: '📊', label: '📊 실전 수익/통계', title: '실전 수익/통계' },
  { id: 'OVERSEAS_DIVIDENDS', icon: '💵', label: '💵 해외 주식 배당', title: '해외 주식 배당' },
  { id: 'NEWS', icon: '📰', label: '📰 AI 뉴스/시황', title: 'AI 뉴스/시황' },
  { id: 'SETTINGS', icon: '⚙️', label: '⚙️ 환경설정', title: '환경설정' },
];

/**
 * [Antigravity-Comment]
 * 사이드바 헤더 및 내비게이션 컴포넌트입니다.
 *
 * @param {Object} props
 * @param {Object|null} props.healthData - 백엔드 `/api/health` 폴링 응답 (증권사 연동, AI 엔진, 장 상태, 시장 체제, DB 타입 포함)
 * @param {string} props.activeMenu - 현재 활성화된 대시보드 메뉴 식별자
 * @param {Function} props.setActiveMenu - 메뉴 전환 상태 변경 함수
 * @param {number} [props.botsCount=11] - 가상 경쟁 아레나 메뉴 라벨에 표시할 전체 봇 수 (기본값 11)
 * @param {Object|null} [props.riskGuardStatus=null] - 주문 방화벽 및 긴급 킬스위치 활성 상태 객체
 * @param {Function} props.onEmergencyKillSwitch - [🚨 긴급 실전 정지] 버튼 클릭 시 킬스위치 발동 콜백
 * @param {Function} props.onReleaseKillSwitch - [🔓 킬스위치 해제] 버튼 클릭 시 킬스위치 해제 콜백
 * @param {Function} props.onLogout - 로그아웃(게이트 재잠금) 처리 콜백
 */
export default function Header({
  healthData,
  activeMenu,
  setActiveMenu,
  botsCount = 11,
  riskGuardStatus = null,
  sseConnected = false,
  onEmergencyKillSwitch,
  onReleaseKillSwitch,
  onLogout,
}) {
  // [Antigravity-Comment] 국내/미국 장운영 단계 및 배지 정보
  const marketStatus = healthData?.marketStatus;
  // [Antigravity-Comment] 현재 시장 체제(Regime: NORMAL 등) 정보
  const regime = healthData?.marketRegime;
  // [Antigravity-Comment] 주문 방화벽 킬스위치 발동 여부를 boolean으로 정규화
  const killSwitchActive = Boolean(riskGuardStatus?.killSwitch?.active);
  const appVersion = healthData?.version || (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.21');

  // [Antigravity-Comment] KST 자정(00:00) 세션 만료까지 남은 시간을 표시하는 문자열 상태
  const [remainingSessionStr, setRemainingSessionStr] = React.useState('자정(00:00) 만료');
  // [Antigravity-Comment] 모바일 뷰(<= 900px)에서 실시간 상태 패널 및 푸터 노출 토글 상태
  const [mobileStatusOpen, setMobileStatusOpen] = React.useState(false);

  // [Antigravity-Comment] 마운트 시 즉시 1회 및 30초 간격으로 KST 자정까지 남은 세션 유효 시간을 계산·갱신
  React.useEffect(() => {
    /**
     * [Antigravity-Comment]
     * 브라우저 로컬 타임존과 무관하게 `Asia/Seoul` 기준 현재 시·분을 추출해 자정(24:00)까지의 잔여 분을 계산합니다.
     */
    const updateRemaining = () => {
      const now = new Date();
      const kstParts = {};
      for (const p of new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Seoul',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).formatToParts(now)) {
        kstParts[p.type] = p.value;
      }
      // [Antigravity-Comment] 일부 브라우저/로케일에서 자정을 '24'시로 반환할 수 있어 `% 24`로 0~23 범위 정규화
      const h = parseInt(kstParts.hour || '0', 10) % 24;
      const m = parseInt(kstParts.minute || '0', 10);
      const elapsedMin = h * 60 + m;
      const remainMin = Math.max(0, 24 * 60 - elapsedMin);
      const hours = Math.floor(remainMin / 60);
      const mins = remainMin % 60;
      setRemainingSessionStr(`자정 만료 (${hours}시간 ${mins}분 남음)`);
    };

    updateRemaining();
    const timer = setInterval(updateRemaining, 30000);
    // [Antigravity-Comment] 언마운트 시 주기 타이머 누수 방지 정리
    return () => clearInterval(timer);
  }, []);

  return (
    <aside className="sidebar">
      {/* Brand Header */}
      <div className="brand">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <div className="brand-icon">📈</div>
          <div>
            <div className="brand-title" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span>Kiwoom ⨉ Toss</span>
              <span className="brand-version-badge" title="시스템 버전">
                v{appVersion}
              </span>
            </div>
            <div className="brand-subtitle">AI Quant Trader</div>
          </div>
        </div>

        {/* Mobile Header Actions (Visible only on mobile <= 900px) */}
        {/* [Antigravity-Comment] 모바일 반응형 전용 컨트롤: 상태 패널 펼치기/접기 및 빠른 로그아웃 */}
        <div className="mobile-header-actions">
          <button
            type="button"
            className="mobile-status-btn"
            onClick={() => setMobileStatusOpen(!mobileStatusOpen)}
          >
            {mobileStatusOpen ? '▲ 접기' : '⚡ 시스템 상태'}
          </button>
          <button
            type="button"
            className="mobile-logout-btn"
            onClick={onLogout}
            title="로그아웃"
          >
            🚪
          </button>
        </div>
      </div>

      {/* Real-time Status Panel */}
      {/* [Antigravity-Comment] 브로커/AI/시장/리스크 가드 실시간 상태 표시 패널 */}
      <div className={`status-panel ${mobileStatusOpen ? 'mobile-open' : ''}`}>
        {/* [Antigravity-Comment] 키움증권(국내 시세) 연결 상태: green(정상연결) / yellow(가상대기) / 기타(미연결) */}
        <div className="status-row">
          <span className="status-label">키움 시세(KR)</span>
          <span className={`status-pill ${healthData?.kiwoomHealth?.status || 'gray'}`}>
            ● {healthData?.kiwoomHealth?.status === 'green' ? '정상연결' : healthData?.kiwoomHealth?.status === 'yellow' ? '가상대기' : '미연결'}
          </span>
        </div>
        {/* [Antigravity-Comment] 토스증권(미국 시세 및 실전 매매) 연결 상태: green(실시간연동) / yellow(가상대기·점검중) / red(IP차단·인증오류·API오류) */}
        <div className="status-row">
          <span className="status-label">토스 시세/매매(US)</span>
          <span
            className={`status-pill ${healthData?.tossHealth?.status || 'gray'}`}
            title={healthData?.tossHealth?.label || ''}
          >
            ● {healthData?.tossHealth?.badgeText
              || (healthData?.tossHealth?.status === 'green'
                ? '실시간연동'
                : healthData?.tossHealth?.status === 'red'
                ? 'API오류'
                : healthData?.tossHealth?.status === 'yellow'
                ? '가상대기'
                : '미연결')}
          </span>
        </div>
        {/* [Antigravity-Comment] 로컬/원격 맥북 Ollama AI 상태: 비활성 시 Gemini 백업, 도달 가능 시 연결됨, 미도달 시 오프라인(백업) */}
        <div className="status-row">
          <span className="status-label">맥북 Ollama AI</span>
          <span
            className={`status-pill ${
              !healthData?.ollama?.enabled
                ? 'gray'
                : healthData?.ollama?.reachable
                ? 'green'
                : 'yellow'
            }`}
            title={`${healthData?.ollama?.model || 'qwen3-news'} @ ${healthData?.ollama?.url || '-'}`}
          >
            ● {!healthData?.ollama?.enabled
              ? '비활성 (Gemini)'
              : healthData?.ollama?.reachable
              ? '연결됨'
              : '오프라인 (백업)'}
          </span>
        </div>
        <div className="status-row">
          <span className="status-label">실시간 SSE 스트림</span>
          <span className={`status-pill ${sseConnected ? 'green' : 'yellow'}`}>
            ● {sseConnected ? '실시간 연결' : '폴링 폴백'}
          </span>
        </div>
        {/* [Antigravity-Comment] 한국 증시(KRX) 장운영 단계 및 세부 배지 */}
        <div className="status-row">
          <span className="status-label">국내 장운영</span>
          <span className="status-pill gray" style={{ fontSize: '10px' }}>
            {marketStatus?.kr?.phase || marketStatus?.phase || 'CHECKING'}
          </span>
        </div>
        <div style={{ fontSize: '11px', color: '#cbd5e1', marginTop: '2px' }}>
          {marketStatus?.kr?.badge || marketStatus?.badge || '장 상태 확인 중...'}
        </div>
        {/* [Antigravity-Comment] 미국 증시 장운영 정보가 존재할 때만 US 상태 행 추가 렌더링 */}
        {marketStatus?.us && (
          <>
            <div className="status-row" style={{ marginTop: '4px' }}>
              <span className="status-label">미국 장운영</span>
              <span className={`status-pill ${marketStatus.us.color || 'gray'}`} style={{ fontSize: '10px' }}>
                {marketStatus.us.phase || 'CLOSED'}
              </span>
            </div>
            <div style={{ fontSize: '11px', color: '#cbd5e1', marginTop: '2px' }}>
              {marketStatus.us.badge}
            </div>
          </>
        )}
        {/* [Antigravity-Comment] 전체 시장 체제(NORMAL vs 경보 상태) */}
        <div className="status-row" style={{ marginTop: '4px' }}>
          <span className="status-label">시장 체제</span>
          <span className={`status-pill ${regime?.regime === 'NORMAL' ? 'green' : 'red'}`}>
            {regime?.regime || 'NORMAL'}
          </span>
        </div>
        {/* [Antigravity-Comment] 주문 방화벽(킬스위치) 상태 표시 */}
        <div className="status-row" style={{ marginTop: '6px' }}>
          <span className="status-label">주문 방화벽</span>
          <span className={`status-pill ${killSwitchActive ? 'red' : 'green'}`}>
            {killSwitchActive ? '🚨 킬스위치 발동' : '🛡️ 정상 보호'}
          </span>
        </div>
        {/* [Antigravity-Comment] 킬스위치 발동 여부에 따라 [킬스위치 해제] 또는 [긴급 실전 정지] 액션 버튼 토글 */}
        <div style={{ marginTop: '8px' }}>
          {killSwitchActive ? (
            <button
              type="button"
              className="btn-action success"
              style={{
                width: '100%',
                padding: '7px 10px',
                fontSize: '12px',
                fontWeight: 700,
                borderColor: 'rgba(16, 185, 129, 0.6)',
              }}
              onClick={onReleaseKillSwitch}
            >
              🔓 킬스위치 해제
            </button>
          ) : (
            <button
              type="button"
              className="btn-action danger"
              style={{
                width: '100%',
                padding: '7px 10px',
                fontSize: '12px',
                fontWeight: 700,
                background: 'rgba(239, 68, 68, 0.16)',
                borderColor: 'rgba(239, 68, 68, 0.55)',
                color: '#fca5a5',
              }}
              onClick={onEmergencyKillSwitch}
            >
              🚨 긴급 실전 정지
            </button>
          )}
        </div>
      </div>

      {/* Navigation Menus (NAV_TABS) */}
      {/* [Antigravity-Comment] 대시보드 탭 메뉴 (해외 주식 배당 포함) */}
      <nav className="nav-menu">
        {NAV_TABS.map((tab) => {
          const displayTitle = tab.id === 'VIRTUAL_ARENA'
            ? `${tab.title} (${botsCount}대 봇)`
            : tab.title;
          return (
            <div
              key={tab.id}
              className={`nav-item ${activeMenu === tab.id ? 'active' : ''}`}
              onClick={() => setActiveMenu(tab.id)}
            >
              <span>{tab.icon}</span>
              <span>{displayTitle}</span>
            </div>
          );
        })}
      </nav>

      {/* Sidebar Footer */}
      {/* [Antigravity-Comment] 하단 푸터: 활성 DB 백엔드(PostgreSQL vs SQLite WAL), 버전, 세션 만료 타이머, 로그아웃 */}
      <div className={`sidebar-footer ${mobileStatusOpen ? 'mobile-open' : ''}`}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>
            {healthData?.dbType === 'postgres' || healthData?.pgConnected
              ? 'PostgreSQL: 🟢 정상'
              : 'SQLite WAL: 🟢 정상'}
          </span>
          <span style={{ fontSize: '10px', color: '#38bdf8', fontWeight: 600 }}>v{appVersion}</span>
        </div>
        <div>
          Database: {healthData?.dbType === 'postgres' || healthData?.pgConnected ? 'PostgreSQL 16' : 'SQLite (WAL)'}
        </div>
        <div style={{ color: '#38bdf8', marginTop: '4px', fontSize: '10.5px' }}>
          ⏱️ 인증 만료: {remainingSessionStr}
        </div>
        <div
          style={{ cursor: 'pointer', color: '#ef4444', marginTop: '6px' }}
          onClick={onLogout}
        >
          🚪 로그아웃 (게이트 락)
        </div>
      </div>
    </aside>
  );
}
