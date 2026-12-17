/**
 * [Antigravity-Comment] 프론트엔드 백엔드 API 및 SSE 스트림 클라이언트 레이어
 *
 * - 아키텍처 위치: React UI 컴포넌트(`App.jsx` 및 하위 패널)와 Express 백엔드(`/api/*`) 사이의 단일 통신 게이트웨이.
 * - 주요 기능:
 *   1. 동일 출처 쿠키(`credentials: 'same-origin'`) 기반 게이트 세션 자동 전송.
 *   2. HTTP 401 응답 감지 시 전역 `kis:auth-expired` 커스텀 이벤트를 발행하여 즉시 인증 잠금 화면으로 복귀.
 *   3. JSON 응답 파싱 및 백엔드 오류 메시지(`data.message`) 기반 예외 표준화.
 *   4. 대시보드 실시간 푸시 및 Gemini AI 스트리밍 응답을 위한 `EventSource`(SSE) 팩토리 제공.
 */

// [Antigravity-Comment] API 기본 경로 접두사. 빈 문자열('')을 사용하면 개발 시 Vite 프록시, 운영 시 동일 호스트 상대 URL(`/api/...`)로 라우팅됩니다.
const API_BASE = ''; // Proxied by Vite or relative URL

/**
 * [Antigravity-Comment] 모든 REST API 호출을 처리하는 공통 fetch 래퍼 함수
 *
 * @param {string} url - 호출할 백엔드 상대 경로 (예: '/api/bots')
 * @param {RequestInit} [options={}] - HTTP method, body, 추가 headers 등 fetch 옵션
 * @returns {Promise<any>} Content-Type이 JSON이면 파싱된 객체, 그 외에는 원본 Response 객체
 * @throws {Error} HTTP 응답이 ok(2xx)가 아닐 경우 서버의 `data.message` 또는 상태 코드 에러를 throw
 */
async function request(url, options = {}) {
  // [Antigravity-Comment] HttpOnly 세션 쿠키 포함 및 기본 JSON 헤더 병합
  const resp = await fetch(`${API_BASE}${url}`, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
    ...options,
  });

  // [Antigravity-Comment] 게이트 로그인 API(`/api/auth/gate`) 자체의 비밀번호 오입력(401)은 제외하고,
  // 일반 API에서 401이 반환되면 세션 만료로 간주해 App.jsx의 전역 리스너에 로그아웃 신호를 전파합니다.
  if (resp.status === 401 && url !== '/api/auth/gate' && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('kis:auth-expired'));
  }

  // [Antigravity-Comment] 응답 Content-Type에 따라 JSON 파싱 또는 raw Response 반환 분기
  const contentType = resp.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.message || `요청 실패 (${resp.status})`);
    }
    return data;
  }

  // [Antigravity-Comment] 비-JSON 응답(텍스트/바이너리 등)에서 실패 상태 처리
  if (!resp.ok) {
    throw new Error(`요청 실패 (${resp.status})`);
  }
  return resp;
}

/**
 * [Antigravity-Comment] 도메인별 백엔드 API 엔드포인트 모음 객체
 */
export const api = {
  // ========================================================
  // [Antigravity-Comment] Auth (게이트 패스코드 보안 인증 및 세션 관리)
  // ========================================================
  /** [Antigravity-Comment] 현재 서버 세션 쿠키 유효 여부 조회 */
  getSessionStatus: () => request('/api/auth/session'),
  /** [Antigravity-Comment] 입장 코드(passcode) 검증 및 세션 쿠키 발급 */
  verifyGate: (passcode) =>
    request('/api/auth/gate', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  /** [Antigravity-Comment] 서버 측 게이트 인증 세션 파기(로그아웃) */
  logoutGate: () =>
    request('/api/auth/logout', {
      method: 'POST',
    }),
  /** [Antigravity-Comment] 최초 실행(온보딩 필요) 여부 및 컨테이너/DB 환경 점검 조회 */
  getOnboardingStatus: () => request('/api/onboarding/status'),
  /** [Antigravity-Comment] 최초 실행 5단계 온보딩 설정 저장 및 초기 인증 세션 발급 */
  completeOnboarding: (payload) =>
    request('/api/onboarding/complete', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ========================================================
  // [Antigravity-Comment] Health & System (서버 상태, API 키 및 시스템 설정)
  // ========================================================
  /** [Antigravity-Comment] 백엔드 헬스체크, 버전, 스케줄러/브로커 연결 상태 조회 */
  getHealth: () => request('/api/health'),
  /** [Antigravity-Comment] 시스템 설정, 브로커 키 보유 여부, 터널 URL, 구매 우선순위 조회 */
  getSettings: () => request('/api/system/settings'),
  /** [Antigravity-Comment] 시스템 일반 설정(구매 우선순위, 입장 코드) 및 브로커/AI 키 저장 */
  saveSettings: (payload) =>
    request('/api/system/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ========================================================
  // [Antigravity-Comment] Budget (가상/실전 총 투자 예산 및 봇별 자본 배분)
  // ========================================================
  /** [Antigravity-Comment] 가상/실전 총 예산, 토스 실계좌 예수금, 봇별 배분 비율 조회 */
  getBudgetSettings: () => request('/api/budget/settings'),
  /** [Antigravity-Comment] 가상/실전 예산 및 봇별 배분 비율 저장 */
  saveBudgetSettings: (payload) =>
    request('/api/budget/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  /** [Antigravity-Comment] 선택된 실전 봇(1~3개)에 대한 실전 총 예산 및 비율(%) 확정 저장 */
  saveRealAllocation: (realTotalBudget, allocations) =>
    request('/api/budget/real-allocation', {
      method: 'POST',
      body: JSON.stringify({ realTotalBudget, allocations }),
    }),

  // ========================================================
  // [Antigravity-Comment] Bots (11대 퀀트 봇 제어, 주간 로테이션, 전략 파라미터)
  // ========================================================
  /** [Antigravity-Comment] 전체 퀀트 봇 목록 및 실시간 수익률/포지션/가동 상태 조회 */
  getBots: () => request('/api/bots'),
  /** [Antigravity-Comment] 전략군별 주간 자동 로테이션 활성화 여부 및 최근 실행 이력 조회 */
  getWeeklyRotationStatus: () => request('/api/bots/weekly-rotation-status'),
  /** [Antigravity-Comment] 3대 전략군(BREAKOUT/TREND/REVERSION) 각 1위 봇을 즉시 선출해 실전 교체 */
  rotateWeeklyTop: (trigger = 'MANUAL') =>
    request('/api/bots/rotate-weekly-top', {
      method: 'POST',
      body: JSON.stringify({ trigger }),
    }),
  /** [Antigravity-Comment] 매주 월요일 08:30 KST 주간 자동 로테이션 스케줄러 ON/OFF 토글 */
  toggleWeeklyRotation: (enabled) =>
    request('/api/bots/weekly-rotation-toggle', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  /** [Antigravity-Comment] 아레나에서 선택한 1~3개 봇 ID 배열을 실전 매매 담당으로 확정 */
  selectRealBots: (selectedBotIds) =>
    request('/api/bots/select-real', {
      method: 'POST',
      body: JSON.stringify({ selectedBotIds }),
    }),
  /** [Antigravity-Comment] 특정 실전 봇의 자동매매 가동(`is_real_running`: true/false) 전환 */
  realToggleBot: (botId, is_real_running) =>
    request(`/api/bots/${botId}/real-toggle`, {
      method: 'POST',
      body: JSON.stringify({ is_real_running }),
    }),
  /** [Antigravity-Comment] 봇 단위 제어 액션 실행 (START, STOP, TOGGLE_MODE, RESET_VIRTUAL 등) */
  botAction: (botId, action, extra = {}) =>
    request(`/api/bots/${botId}/action`, {
      method: 'POST',
      body: JSON.stringify({ action, ...extra }),
    }),
  /** [Antigravity-Comment] 특정 봇으로 즉시 수동 매수/매도(가상 또는 실전 Python 실행기) 집행 */
  botVirtualTrade: (botId, { side, stockCode, positionId }) =>
    request(`/api/bots/${botId}/virtual-trade`, {
      method: 'POST',
      body: JSON.stringify({ side, stockCode, positionId }),
    }),
  /** [Antigravity-Comment] 봇의 일반 메타데이터/설정 업데이트 */
  botUpdate: (botId, payload) =>
    request(`/api/bots/${botId}/update`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  /** [Antigravity-Comment] 가상 아레나 우수 봇을 실전 모드로 승격 */
  botPromote: (botId) =>
    request(`/api/bots/${botId}/promote`, {
      method: 'POST',
    }),
  /** [Antigravity-Comment] 모든 가상 봇의 포지션/거래내역을 삭제하고 초기 자본금(기본 100만 원)으로 리셋 */
  resetVirtualAll: (seedCapital = 1000000) =>
    request('/api/bots/reset-virtual-all', {
      method: 'POST',
      body: JSON.stringify({ action: 'RESET_VIRTUAL_ALL', seedCapital }),
    }),
  /** [Antigravity-Comment] 특정 봇의 익절/손절/거래대금 및 수식 파라미터(`config_json`) 무중단 저장 */
  saveBotStrategyConfig: (botId, payload) =>
    request(`/api/bots/${encodeURIComponent(botId)}/config`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  /** [Antigravity-Comment] 지정 봇(또는 `'ALL'`)의 전략 파라미터를 팩토리 기본값으로 복원 */
  resetBotStrategyConfig: (botId = 'ALL') =>
    request('/api/bots/reset-config', {
      method: 'POST',
      body: JSON.stringify({ botId }),
    }),

  // ========================================================
  // [Antigravity-Comment] Trades & Positions (체결 원장 및 보유 포지션 조회)
  // ========================================================
  /** [Antigravity-Comment] 체결 거래 내역 조회 (`mode`: REAL/VIRTUAL, `limit` 등 쿼리 필터 지원) */
  getTrades: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/api/trades${query ? `?${query}` : ''}`);
  },
  /** [Antigravity-Comment] 현재 보유 중인 미청산 포지션 목록 조회 */
  getPositions: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/api/positions${query ? `?${query}` : ''}`);
  },

  // ========================================================
  // [Antigravity-Comment] Lab, Risk-Guard & Stats (백테스팅, 리스크 가드, 실시간 SSE, 실전 통계)
  // ========================================================
  /** [Antigravity-Comment] 11대 퀀트 봇 가상 경쟁 아레나 리더보드 조회 */
  analyzeDailyReview: (date, provider = 'codex', completedAt) => request('/api/daily-reviews/' + provider + '?date=' + encodeURIComponent(date), {
    method: 'POST', headers: { 'X-Daily-Review': 'analyze', ...(completedAt && { 'X-Previous-Completion': completedAt }) },
  }),
  askDailyReview: (date, provider, message) => request('/api/daily-reviews/' + provider + '?date=' + encodeURIComponent(date), {
    method: 'POST', headers: { 'X-Daily-Review': 'ask' }, body: JSON.stringify(message),
  }),
  getDailyReview: date => request('/api/daily-reviews' + (date ? '?date=' + encodeURIComponent(date) : '')),
  getStrategyStats: () => request('/api/performance/strategy-stats'),
  getLeaderboard: () => request('/api/performance/leaderboard'),
  /** [Antigravity-Comment] 과거 30영업일(+65일 워밍업) KRX 일봉 실데이터 기반 고속 백테스팅 실행 */
  fastReplay: (seedCapital) =>
    request('/api/performance/fast-replay', {
      method: 'POST',
      body: JSON.stringify({ seedCapital }),
    }),
  /** [Antigravity-Comment] 학습 구간(`trainDays`) 및 검증 구간(`testDays`) 롤링 워크포워드 검증 실행 */
  runWalkForward: ({ botId, market, configOverride, trainDays = 40, testDays = 20, seedCapital = 1000000 } = {}) =>
    request('/api/performance/walk-forward', {
      method: 'POST',
      body: JSON.stringify({ botId, market, configOverride, trainDays, testDays, seedCapital }),
    }),
  /** [Antigravity-Comment] 레거시 킬스위치 상태 조회 */
  getKillSwitch: () => request('/api/risk/kill-switch'),
  /** [Antigravity-Comment] 레거시 킬스위치 리셋 및 일일 손실 한도(%) 재설정 */
  resetKillSwitch: (dailyLossLimitPct = null) =>
    request('/api/risk/kill-switch/reset', {
      method: 'POST',
      body: JSON.stringify({ dailyLossLimitPct }),
    }),
  /** [Antigravity-Comment] 통합 리스크 가드 상태(일일 킬스위치, 종목별 쿨다운, 정합성 리포트) 조회 */
  getRiskGuardStatus: () => request('/api/risk-guard/status'),
  /** [Antigravity-Comment] 리스크 가드 한도 및 보호 설정 저장 */
  saveRiskGuardSettings: (payload) =>
    request('/api/risk-guard/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  /** [Antigravity-Comment] 실전 일일 킬스위치 수동 발동('ACTIVATE') 또는 해제('DEACTIVATE') */
  toggleRiskGuardKillSwitch: (action, reason = '') =>
    request('/api/risk-guard/kill-switch', {
      method: 'POST',
      body: JSON.stringify({ action, reason }),
    }),
  /** [Antigravity-Comment] 특정 종목의 손절 후 재매수 쿨다운 잠금 수동 해제 */
  deleteRiskGuardCooldown: (symbol) =>
    request(`/api/risk-guard/cooldowns/${encodeURIComponent(symbol)}`, {
      method: 'DELETE',
    }),
  /** [Antigravity-Comment] DB 원장 포지션과 실증권사 계좌 잔고 간 즉시 대조(Reconcile) 실행 */
  runRiskGuardReconcile: () =>
    request('/api/risk-guard/reconcile', {
      method: 'POST',
    }),
  /** [Antigravity-Comment] 시스템 성능 및 런타임 메트릭 조회 */
  getMetrics: () => request('/api/metrics'),
  /** [Antigravity-Comment] 대시보드 실시간 푸시 이벤트(`trade_executed`, `bots_updated`, `kill_switch_updated` 등) SSE 연결 생성 */
  createEventsStream: () => new EventSource('/api/events/stream', { withCredentials: true }),
  /** [Antigravity-Comment] 기간별(`daily`/`weekly`/`monthly`) 실전 매매 성과 통계 조회 */
  getStats: (mode = 'REAL', period = 'daily') =>
    request(`/api/stats?mode=${encodeURIComponent(mode)}&period=${encodeURIComponent(period)}`),
  /** [Antigravity-Comment] 월별 자산 추이 데이터 조회 */
  getMonthlyAssets: () => request('/api/stats/monthly-assets'),

  // ========================================================
  // [Antigravity-Comment] Market & Account (관심 후보 종목 및 실계좌 잔고)
  // ========================================================
  /** [Antigravity-Comment] 국내/미국 감시 대상 후보 종목 리스트 조회 */
  getCandidates: () => request('/api/stocks/candidates'),
  /** [Antigravity-Comment] 키움/토스 실전 계좌 예수금 및 평가 잔고 조회 */
  getAccountBalance: () => request('/api/account/balance'),

  // ========================================================
  // [Antigravity-Comment] AI & LLM (Gemini/Ollama 시황 브리핑, 호출 쿼터, AI 판단 매매)
  // ========================================================
  /** [Antigravity-Comment] 최신 AI 시황 브리핑 조회 */
  getAiBriefing: () => request('/api/ai/briefing'),
  /** [Antigravity-Comment] 일일 무료 AI 호출 쿼터(자동 예약 36회/수동 14회 등) 현황 조회 */
  getAiQuota: () => request('/api/ai/quota'),
  /** [Antigravity-Comment] Gemini API 키 단독 저장 */
  saveAiKey: (gemini_api_key) =>
    request('/api/ai/save-key', {
      method: 'POST',
      body: JSON.stringify({ gemini_api_key }),
    }),
  /** [Antigravity-Comment] AI 시장 종합 분석 즉시 실행 */
  analyzeAiMarket: () =>
    request('/api/ai/analyze', {
      method: 'POST',
    }),
  /** [Antigravity-Comment] 최근 AI 종목 판단 이력 및 최신 분석/쿼터 조회 */
  getAiDecisions: (limit = 15) => request(`/api/ai/decisions?limit=${limit}`),
  /** [Antigravity-Comment] AI 실시간 판단 수행 및 선택적으로 Python Core Executor를 통한 즉시 주문 집행 */
  aiEvaluateAndTrade: ({ botId, candidateCode, executeTrade }) =>
    request('/api/ai/evaluate-and-trade', {
      method: 'POST',
      body: JSON.stringify({ botId, candidateCode, executeTrade }),
    }),

  // ========================================================
  // [Antigravity-Comment] News (증시 뉴스 및 공시 피드)
  // ========================================================
  /** [Antigravity-Comment] 검색어(`q`), 감성 태그(`tag`), 날짜(`startDate`/`endDate`), 페이지네이션 기반 뉴스 조회 */
  getNews: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/api/news${query ? `?${query}` : ''}`);
  },
  /** [Antigravity-Comment] RSS/크롤러를 트리거하여 최신 증시 뉴스 즉시 수집 */
  refreshNews: () =>
    request('/api/news/refresh', {
      method: 'POST',
    }),

  // ========================================================
  // [Antigravity-Comment] Overseas Dividends (해외 주식 배당 게시판·월별 추이·수동 증분 동기화)
  // ========================================================
  /** [Antigravity-Comment] 해외 주식 배당 게시판 목록(1페이지 50건) 및 요약 KPI/동기화 상태 조회 (DB 전용, ticker 필터 지원) */
  fetchOverseasDividends: ({ year = '', page = 1, pageSize = 50, search = '', ticker = '' } = {}) => {
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
    });
    if (year && String(year).trim()) {
      params.set('year', String(year).trim());
    }
    if (ticker && String(ticker).trim()) {
      params.set('ticker', String(ticker).trim());
    }
    if (search && String(search).trim()) {
      params.set('search', String(search).trim());
    }
    return request(`/api/dividends?${params.toString()}`);
  },
  /** [Antigravity-Comment] 지정 연도(및 선택 티커) 1월~12월 월별 배당금 합계 시계열 조회 (DB 전용) */
  fetchMonthlyDividends: (year = '', ticker = '') => {
    const params = new URLSearchParams();
    if (year && String(year).trim()) {
      params.set('year', String(year).trim());
    }
    if (ticker && String(ticker).trim()) {
      params.set('ticker', String(ticker).trim());
    }
    const qs = params.toString();
    return request(`/api/dividends/monthly${qs ? `?${qs}` : ''}`);
  },
  /** [Antigravity-Comment] 키움 REST API 수동 배당 이력 동기화 실행 (최초 2025-01-01~오늘, 이후 증분) */
  syncOverseasDividends: (payload = null) =>
    request('/api/dividends/sync', {
      method: 'POST',
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    }),
  /** [Antigravity-Comment] 티커별 구매가·세전/세후 배당·원금 회수율 게시판 및 상단 KPI 조회 (DB 전용) */
  fetchTickerDividendBoard: ({
    year = 'ALL',
    search = '',
    sortBy = 'netDividendUsd',
    sortDir = 'desc',
    page = 1,
    pageSize = 50,
  } = {}) => {
    const params = new URLSearchParams({
      year: String(year || 'ALL'),
      sortBy: String(sortBy || 'netDividendUsd'),
      sortDir: String(sortDir || 'desc'),
      page: String(page || 1),
      pageSize: String(pageSize || 50),
    });
    if (search && String(search).trim()) {
      params.set('search', String(search).trim());
    }
    return request(`/api/dividends/tickers?${params.toString()}`);
  },
  /** [Antigravity-Comment] 특정 티커의 개별 매수 이력 목록 조회 */
  fetchTickerPurchases: (ticker) =>
    request(`/api/dividends/tickers/${encodeURIComponent(String(ticker || '').trim().toUpperCase())}/purchases`),
  /** [Antigravity-Comment] 특정 티커의 수동 매수 이력 추가 */
  addTickerPurchase: (ticker, payload) =>
    request(`/api/dividends/tickers/${encodeURIComponent(String(ticker || '').trim().toUpperCase())}/purchases`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  /** [Antigravity-Comment] 특정 매수 이력 삭제 */
  deleteTickerPurchase: (id) =>
    request(`/api/dividends/purchases/${encodeURIComponent(String(id))}`, {
      method: 'DELETE',
    }),

  // ========================================================
  // [Antigravity-Comment] SSE Streams (AI 텍스트 토큰 실시간 스트리밍 엔드포인트)
  // ========================================================
  /** [Antigravity-Comment] AI 시황 브리핑 스트리밍 SSE 생성 */
  createBriefingStream: () => new EventSource(`${API_BASE}/api/ai/stream-briefing`),
  /** [Antigravity-Comment] AI 시장 분석 스트리밍 SSE 생성 */
  createAnalyzeStream: () => new EventSource(`${API_BASE}/api/ai/stream-analyze`),
  /** [Antigravity-Comment] 증시 뉴스 심층 분석 스트리밍 SSE 생성 */
  createNewsStream: () => new EventSource(`${API_BASE}/api/ai/stream-news-analyze`),
};

/**
 * [Antigravity-Comment] 개별 named export 호환 함수 — 봇 전략 파라미터 저장 (`api.saveBotStrategyConfig`와 동일 동작)
 */
export async function saveBotStrategyConfig(botId, payload) {
  return request(`/api/bots/${encodeURIComponent(botId)}/config`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * [Antigravity-Comment] 개별 named export 호환 함수 — 봇 전략 파라미터 기본값 복원 (`api.resetBotStrategyConfig`와 동일 동작)
 */
export async function resetBotStrategyConfig(botId = 'ALL') {
  return request('/api/bots/reset-config', {
    method: 'POST',
    body: JSON.stringify({ botId }),
  });
}

/**
 * [Antigravity-Comment] 개별 named export 호환 함수 — 해외 주식 배당 게시판 조회
 */
export async function fetchOverseasDividends(params = {}) {
  return api.fetchOverseasDividends(params);
}

/**
 * [Antigravity-Comment] 개별 named export 호환 함수 — 월별 배당 추이 조회
 */
export async function fetchMonthlyDividends(year = '', ticker = '') {
  return api.fetchMonthlyDividends(year, ticker);
}

/**
 * [Antigravity-Comment] 개별 named export 호환 함수 — 해외 주식 배당 수동 동기화
 */
export async function syncOverseasDividends() {
  return api.syncOverseasDividends();
}

export async function fetchTickerDividendBoard(params = {}) {
  return api.fetchTickerDividendBoard(params);
}

export async function fetchTickerPurchases(ticker) {
  return api.fetchTickerPurchases(ticker);
}

export async function addTickerPurchase(ticker, payload) {
  return api.addTickerPurchase(ticker, payload);
}

export async function deleteTickerPurchase(id) {
  return api.deleteTickerPurchase(id);
}

export default api;

