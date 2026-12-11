/**
 * [Antigravity-Comment] 프론트엔드 최상위 루트 컴포넌트 (`App.jsx`)
 *
 * - 아키텍처 위치: `main.jsx`에서 마운트되는 단일 페이지 대시보드 컨트롤 타워.
 * - 주요 책임:
 *   1. 게이트 보안 인증(`kis_gate_passed` / 24시간 TTL + KST 자정 00:00 만료) 및 전역 `kis:auth-expired` 처리.
 *   2. 5개 메인 탭(`REAL_TRADING`, `VIRTUAL_ARENA`, `STATS`, `NEWS`, `SETTINGS`) 네비게이션 및 상태 중앙 집중 관리.
 *   3. 백엔드 SSE(`/api/events/stream`) 실시간 이벤트 구독 + 지수 백오프 자동 재연결 + 폴백 폴링(연결 시 30초 / 미연결 시 5초).
 *   4. 11대 퀀트 봇 제어, 주간 전략군 로테이션, 실전 예산 배분, AI(Gemini/Ollama) 스트리밍 브리핑·뉴스 분석, 긴급 킬스위치 및 확인 모달 오케스트레이션.
 */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from './services/api';
import { sendMarketAnalysisPushNotification, requestNotificationPermission } from './services/notificationService';

// Modular UI Components (Styled with Pretendard & styles.css)
import Modal from './components/common/Modal';
import GateModal from './components/auth/GateModal';
import OnboardingWizard from './components/auth/OnboardingWizard';
import Header from './components/layout/Header';
import MarketBanner from './components/layout/MarketBanner';
import BudgetBar from './components/layout/BudgetBar';
import BotCard from './components/trading/BotCard';
import HybridBoard from './components/trading/HybridBoard';
import PositionsTable from './components/trading/PositionsTable';
import TradesTable from './components/trading/TradesTable';
import LabPanel from './components/lab/LabPanel';
import StatsPanel from './components/stats/StatsPanel';
import NewsPanel from './components/news/NewsPanel';
import SettingsPanel from './components/settings/SettingsPanel';
import OverseasDividendPanel from './components/dividends/OverseasDividendPanel';
import { getStrategyFamilyMeta, summarizeFamilyCounts } from './utils/strategyFamilies';

// [Antigravity-Comment] 24시간 세션 유효기간(밀리초 단위: 86,400,000ms) 및 한국 시간(KST) 자정 날짜 변경 만료 검증 기준 상수
const GATE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * [Antigravity-Comment] 주어진 Date 객체를 한국 표준시(Asia/Seoul) 기준 'YYYY-MM-DD' 문자열로 포맷
 * - `en-CA` 로케일은 ISO 8601 형식(YYYY-MM-DD)을 보장하므로 문자열 비교로 자정 경과 여부를 안전하게 판별할 수 있습니다.
 * @param {Date} [date=new Date()] - 변환할 시각 객체
 * @returns {string} KST 기준 'YYYY-MM-DD' 날짜 문자열
 */
function getKstDateString(date = new Date()) {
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
function clearGateSessionStorage() {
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
function checkGateAuthentication() {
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

/**
 * [Antigravity-Comment] AutoStockTrader 메인 애플리케이션 루트 컴포넌트
 * - 전역 상태(인증, 메뉴, 봇, 포지션/체결, AI 분석·쿼터, 뉴스, 예산/설정, 리스크 가드)를 소유하고 각 하위 패널에 props 및 핸들러를 주입합니다.
 */
export default function App() {
  // [Antigravity-Comment] 1. 게이트 인증 상태 및 최초 실행 온보딩 필요 여부 상태
  const [isAuthenticated, setIsAuthenticated] = useState(() => checkGateAuthentication());
  const [onboardingChecked, setOnboardingChecked] = useState(false);
  const [onboardingRequired, setOnboardingRequired] = useState(false);
  const [onboardingStatus, setOnboardingStatus] = useState(null);

  // [Antigravity-Comment] 2. 사이드바 메뉴 네비게이션 상태 ('REAL_TRADING' | 'VIRTUAL_ARENA' | 'STATS' | 'NEWS' | 'SETTINGS')
  const [activeMenu, setActiveMenu] = useState('REAL_TRADING');

  // [Antigravity-Comment] 3. 전역 알림/확인 모달 상태 (`{ title, message, type, onConfirm, confirmColor, confirmText } | null`)
  const [modalInfo, setModalInfo] = useState(null);

  // [Antigravity-Comment] 4. 백엔드 시스템 헬스체크 상태 (버전, DB/브로커 연결, 스케줄러 상태 등)
  const [healthData, setHealthData] = useState(null);

  // [Antigravity-Comment] 5. 봇, 주간 로테이션, 포지션 및 체결 내역 상태
  const [bots, setBots] = useState([]);
  const [selectedBotId, setSelectedBotId] = useState('');
  /** [Antigravity-Comment] 아레나에서 실전 투입 후보로 체크한 1~3개 봇 ID 목록 */
  const [arenaSelectedIds, setArenaSelectedIds] = useState([]);
  /** [Antigravity-Comment] 5초/30초 폴링 시 사용자의 체크박스 선택이 덮어쓰이지 않도록 최초 1회 초기화 여부를 추적하는 ref */
  const arenaInitRef = useRef(false);
  const [isSelectingRealBots, setIsSelectingRealBots] = useState(false);
  /** [Antigravity-Comment] 전략군별 주간 자동 로테이션 상태 (매주 월요일 08:30 KST 기본 스케줄) */
  const [weeklyRotation, setWeeklyRotation] = useState({
    enabled: true,
    lastRotationDate: '',
    lastSummary: null,
    nextScheduledKst: '매주 월요일 08:30 KST',
  });
  const [isRotatingWeekly, setIsRotatingWeekly] = useState(false);
  const [tradingModeFilter, setTradingModeFilter] = useState('AUTO'); // 'AUTO', 'VIRTUAL', 'REAL', 'ALL'
  const [trades, setTrades] = useState([]);
  const [positions, setPositions] = useState([]);
  /** [Antigravity-Comment] 수동/AI 매매 테스트 시 기본 선택 종목 코드 (기본값: '005930' 삼성전자) */
  const [selectedStockCode, setSelectedStockCode] = useState('005930');

  // [Antigravity-Comment] 6. AI 하이브리드 의사결정 및 일일 API 호출 쿼터 상태 (백엔드 snake_case + 프론트 camelCase 필드 병행 보관)
  const [aiDecisions, setAiDecisions] = useState([]);
  const [latestAnalysis, setLatestAnalysis] = useState(null);
  const [aiQuota, setAiQuota] = useState({
    daily_total_limit: 50,
    auto_reserved_count: 36,
    manual_limit: 14,
    manual_used: 0,
    auto_used: 0,
    remaining_calls: 14,
    schedule_hours: Array.from({ length: 24 }, (_, i) => i),
    next_scheduled_at: '12:00',
    dailyTotalLimit: 50,
    autoReservedCalls: 36,
    manualDailyLimit: 14,
    manualUsedToday: 0,
    remainingManualCalls: 14,
    scheduleHours: Array.from({ length: 24 }, (_, i) => i),
    nextAutoSlotLabel: '12:00',
  });
  const [isAiEvaluating, setIsAiEvaluating] = useState(false);

  // [Antigravity-Comment] 7. AI 시황 브리핑 SSE 스트리밍 상태 및 EventSource 참조(언마운트/재시작 시 정리용)
  const [aiBriefingText, setAiBriefingText] = useState('');
  const [isBriefingStreaming, setIsBriefingStreaming] = useState(false);
  const briefingStreamRef = useRef(null);

  // [Antigravity-Comment] 8. 가상 아레나 리더보드 및 30영업일 KRX 실데이터 백테스팅 상태
  const [leaderboard, setLeaderboard] = useState([]);
  const [isReplaying, setIsReplaying] = useState(false);
  const [replayResult, setReplayResult] = useState(null);

  // [Antigravity-Comment] 9. 실전 매매 전용 성과 통계 상태 (기간 탭은 localStorage 'kis_stats_tab'에 영속화)
  const [statsModeFilter, setStatsModeFilter] = useState('REAL');
  const [statsPeriodTab, setStatsPeriodTab] = useState(
    () => localStorage.getItem('kis_stats_tab') || 'daily'
  );
  const [statsData, setStatsData] = useState(null);

  // [Antigravity-Comment] 10. 증시 뉴스 피드, 감성 카운트, 필터 및 AI 뉴스 심층 분석 스트리밍 상태
  const [newsList, setNewsList] = useState([]);
  const [newsCounts, setNewsCounts] = useState({ total: 0, bullish: 0, bearish: 0, neutral: 0 });
  const [newsPagination, setNewsPagination] = useState({ page: 1, limit: 50, total: 0, totalPages: 1 });
  const [newsQuery, setNewsQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isAiNewsStreaming, setIsAiNewsStreaming] = useState(false);
  const [aiNewsText, setAiNewsText] = useState('');
  const newsStreamRef = useRef(null);

  // [Antigravity-Comment] 11. 계좌 잔고, 가상/실전 예산 배분, 브로커 키 설정, 구매 우선순위 및 리스크 가드 상태
  const [accountBalance, setAccountBalance] = useState(null);
  const [budgetSettings, setBudgetSettings] = useState({
    virtualTotalBudget: 10000000,
    realTotalBudget: 10000000,
    tossAvailableCash: 0,
    tossTotalAssetAmount: 0,
    bots: [],
  });
  const [botRatios, setBotRatios] = useState({});
  const [brokerConfig, setBrokerConfig] = useState({
    account_mode: 'VIRTUAL',
    has_kiwoom_keys: false,
    has_toss_keys: false,
    has_gemini_key: false,
  });
  /** [Antigravity-Comment] 가용 예수금 소진 순서 기본값: 국내 온주 -> 미국 온주 -> 미국 소수점 */
  const [purchasePriority, setPurchasePriority] = useState(['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']);
  const [gatePasscodeMeta, setGatePasscodeMeta] = useState({ configured: true, isDefault: false });
  const [tunnelUrl, setTunnelUrl] = useState(null);
  const [riskGuardStatus, setRiskGuardStatus] = useState(null);

  // [Antigravity-Comment] 현재 선택된 봇 객체 및 실효 거래 모드('REAL' | 'VIRTUAL') 파생 계산
  const selectedBot = bots.find((b) => b.bot_id === selectedBotId) || bots[0];
  const activeTradeMode = tradingModeFilter === 'AUTO'
    ? (selectedBot?.trade_mode || 'VIRTUAL')
    : tradingModeFilter;

  // ========================================================
  // [Antigravity-Comment] DATA FETCHING VIA API SERVICE LAYER
  // - 백그라운드 폴링/SSE 트리거 시 UI를 깨뜨리지 않도록 조회 실패는 조용히 무시(`catch {}`)합니다.
  // ========================================================

  /** [Antigravity-Comment] 서버 헬스/버전/브로커 연결 상태 조회 후 `healthData` 갱신 */
  const fetchHealth = useCallback(async () => {
    try {
      const data = await api.getHealth();
      setHealthData(data);
    } catch {}
  }, []);

  /**
   * [Antigravity-Comment] 전체 퀀트 봇 목록 조회 및 초기 선택 상태 동기화
   * - `arenaInitRef`로 최초 1회만 실전 선택 봇(1~3개, 없으면 상위 3개)으로 아레나 체크박스를 초기화합니다.
   * - `selectedBotId`가 비어 있을 경우 실전 담당 봇 우선, 없으면 첫 번째 봇으로 기본 지정합니다.
   */
  const fetchBots = useCallback(async () => {
    try {
      const data = await api.getBots();
      const botList = data.bots || [];
      setBots(botList);

      // [Antigravity-Comment] 5초 주기 폴링 시에도 사용자가 체크한 1~3개 봇 상태가 초기화되지 않도록 최초 1회만 동기화
      if (!arenaInitRef.current && botList.length > 0) {
        const realSelected = botList.filter((b) => Number(b.is_real_selected) === 1).map((b) => b.bot_id);
        if (realSelected.length >= 1 && realSelected.length <= 3) {
          setArenaSelectedIds(realSelected);
          arenaInitRef.current = true;
        } else if (botList.length >= 3) {
          setArenaSelectedIds([botList[0].bot_id, botList[1].bot_id, botList[2].bot_id]);
          arenaInitRef.current = true;
        }
      }

      if (!selectedBotId && botList.length > 0) {
        const realSelected = botList.find((b) => Number(b.is_real_selected) === 1);
        setSelectedBotId(realSelected ? realSelected.bot_id : botList[0].bot_id);
      }
    } catch {}
  }, [selectedBotId]);

  /**
   * [Antigravity-Comment] 지정 거래 모드('REAL' | 'VIRTUAL' | 'ALL')의 최근 체결(최대 100건) 및 보유 포지션 병렬 조회
   */
  const fetchTradesAndPositions = useCallback(async (mode = activeTradeMode) => {
    try {
      const params = (mode && mode !== 'ALL') ? { mode, limit: 100 } : { limit: 100 };
      const [dataT, dataP] = await Promise.all([
        api.getTrades(params),
        api.getPositions(params),
      ]);
      setTrades(dataT.trades || []);
      setPositions(dataP.positions || []);
    } catch {}
  }, [activeTradeMode]);

  /**
   * [Antigravity-Comment] 최근 AI 종목 판단 15건 및 시황 브리핑/쿼터 상태 동기화
   * - 브리핑 SSE 스트리밍 진행 중(`isBriefingStreaming === true`)에는 수신 중인 텍스트를 덮어쓰지 않습니다.
   */
  const fetchAiDecisions = useCallback(async () => {
    try {
      const data = await api.getAiDecisions(15);
      setAiDecisions(data.decisions || []);
      if (data.latestAnalysis) {
        setLatestAnalysis(data.latestAnalysis);
        if (!isBriefingStreaming && data.latestAnalysis.marketBriefing) {
          setAiBriefingText(data.latestAnalysis.marketBriefing);
        }
      }
      if (data.quota) {
        setAiQuota(data.quota);
      }
    } catch {}
  }, [isBriefingStreaming]);

  /**
   * [Antigravity-Comment] 예산 설정, 시스템 설정(터널 URL, 브로커 키, 구매 우선순위, 패스코드 메타), 실계좌 잔고를 병렬 조회
   */
  const fetchSettingsAndBalance = useCallback(async () => {
    try {
      const [budgetData, settingsData, balanceData] = await Promise.all([
        api.getBudgetSettings(),
        api.getSettings(),
        api.getAccountBalance(),
      ]);
      setBudgetSettings(budgetData);
      setAccountBalance(balanceData);
      if (settingsData.tunnelUrl) {
        setTunnelUrl(settingsData.tunnelUrl);
      }
      if (settingsData.brokerConfig) {
        setBrokerConfig(settingsData.brokerConfig);
      }
      if (settingsData.settings?.purchase_priority) {
        try {
          const parsed = JSON.parse(settingsData.settings.purchase_priority);
          if (Array.isArray(parsed) && parsed.length > 0) {
            setPurchasePriority(parsed);
          }
        } catch (e) {}
      }
      setGatePasscodeMeta({
        configured: settingsData.gate_passcode_configured !== false,
        isDefault: Boolean(settingsData.gate_passcode_is_default),
      });
    } catch {}
  }, []);

  /** [Antigravity-Comment] 가상 경쟁 아레나 11대 봇 수익률 리더보드 조회 */
  const fetchLeaderboard = useCallback(async () => {
    try {
      const data = await api.getLeaderboard();
      setLeaderboard(data.leaderboard || []);
    } catch {}
  }, []);

  /** [Antigravity-Comment] 전략군별 주간 자동 로테이션 상태 및 최근 실행 요약 조회 */
  const fetchWeeklyRotationStatus = useCallback(async () => {
    try {
      const data = await api.getWeeklyRotationStatus();
      if (data && typeof data.enabled === 'boolean') {
        setWeeklyRotation(data);
      }
    } catch {}
  }, []);

  /** [Antigravity-Comment] 통합 리스크 가드(일일 실전 킬스위치, 종목별 쿨다운 등) 상태 조회 */
  const fetchRiskGuardStatus = useCallback(async () => {
    try {
      const data = await api.getRiskGuardStatus();
      if (data && data.killSwitch) {
        setRiskGuardStatus(data);
      }
    } catch {}
  }, []);

  const [apiError, setApiError] = useState(null);

  /** [Antigravity-Comment] 매매 수익/통계(`REAL` | `VIRTUAL`) 기간별(`daily` | `weekly` | `monthly`) 조회 */
  const fetchStats = useCallback(async (mode = statsModeFilter || 'REAL', period = statsPeriodTab) => {
    try {
      const targetMode = mode || 'REAL';
      const data = await api.getStats(targetMode, period);
      setStatsData(data);
      setApiError(null);
    } catch (err) {
      setApiError(`통계 데이터 조회 실패: ${err?.message || '서버 응답 오류'}`);
    }
  }, [statsModeFilter, statsPeriodTab]);

  /**
   * [Antigravity-Comment] 검색어/감성태그/기간 필터를 적용해 증시 뉴스 목록(페이지당 50건) 조회
   */
  const fetchNews = useCallback(async (page = 1) => {
    try {
      const params = { page: String(page), limit: '50' };
      if (newsQuery) params.q = newsQuery;
      if (selectedTag) params.tag = selectedTag;
      if (startDate) params.startDate = startDate;
      if (endDate) params.endDate = endDate;

      const data = await api.getNews(params);
      setNewsList(data.news || []);
      setNewsCounts(data.counts || { total: 0, bullish: 0, bearish: 0, neutral: 0 });
      setNewsPagination(data.pagination || { page: 1, limit: 50, total: 0, totalPages: 1 });
    } catch (err) {
      setApiError(`뉴스 목록 조회 실패: ${err?.message || '네트워크 오류'}`);
    }
  }, [newsQuery, selectedTag, startDate, endDate]);

  // [Antigravity-Comment] 최초 마운트 시 초기 설정(온보딩) 완료 여부 점검: 미초기화 컨테이너면 이전 브라우저 캐시 세션을 비우고 5단계 마법사로 진입
  useEffect(() => {
    let cancelled = false;
    api.getOnboardingStatus()
      .then((data) => {
        if (cancelled) return;
        setOnboardingStatus(data);
        if (data?.onboardingRequired) {
          clearGateSessionStorage();
          setIsAuthenticated(false);
          setOnboardingRequired(true);
        } else {
          setOnboardingRequired(false);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setOnboardingChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // [Antigravity-Comment] 전역 API 401 인증 만료 이벤트(`kis:auth-expired`) 구독: 발생 시 즉시 로컬 스토리지 정리 후 게이트 잠금
  useEffect(() => {
    const handleAuthExpired = () => {
      clearGateSessionStorage();
      setIsAuthenticated(false);
    };
    window.addEventListener('kis:auth-expired', handleAuthExpired);
    return () => window.removeEventListener('kis:auth-expired', handleAuthExpired);
  }, []);

  // [Antigravity-Comment] 인증 완료 시 초기 데이터 일괄 로드 및 10초 주기 헬스/리스크가드 백그라운드 폴링 시작
  // - 언마운트/로그아웃 시 타이머 및 진행 중인 AI SSE 스트림을 정리하여 메모리 누수를 방지합니다.
  useEffect(() => {
    if (!onboardingChecked || onboardingRequired || !isAuthenticated) return;

    let cancelled = false;
    // [Antigravity-Comment] localStorage는 통과했더라도 서버 쿠키 세션이 무효일 수 있으므로 백엔드 세션 이중 확인
    api.getSessionStatus()
      .then((session) => {
        if (cancelled) return;
        if (session?.onboardingRequired) {
          clearGateSessionStorage();
          setIsAuthenticated(false);
          setOnboardingRequired(true);
          return;
        }
        if (!session?.authenticated) {
          clearGateSessionStorage();
          setIsAuthenticated(false);
        }
      })
      .catch(() => {});

    fetchHealth();
    fetchBots();
    fetchAiDecisions();
    fetchSettingsAndBalance();
    fetchWeeklyRotationStatus();
    fetchRiskGuardStatus();

    const healthInterval = setInterval(() => {
      fetchHealth();
      fetchRiskGuardStatus();
    }, 10000);
    return () => {
      cancelled = true;
      clearInterval(healthInterval);
      if (briefingStreamRef.current) briefingStreamRef.current.close();
      if (newsStreamRef.current) newsStreamRef.current.close();
    };
  }, [onboardingChecked, onboardingRequired, isAuthenticated, fetchHealth, fetchBots, fetchAiDecisions, fetchSettingsAndBalance, fetchWeeklyRotationStatus, fetchRiskGuardStatus]);

  // [Antigravity-Comment] 자정(00:00 KST) 날짜 변경 및 보안 세션 만료 감시 타이머 (5초 주기 + 창 포커스/탭 복귀 시 즉시 체크)
  useEffect(() => {
    if (!isAuthenticated) return;

    const checkExpire = () => {
      if (!checkGateAuthentication()) {
        setIsAuthenticated(false);
        setModalInfo({
          title: '인증 세션 만료',
          message: '날짜가 변경되어 보안을 위해 인증 세션이 만료되었습니다.\n인증코드를 다시 입력해주세요.',
          type: 'warning',
        });
      }
    };

    checkExpire();
    const expireTimer = setInterval(checkExpire, 5000); // 5초마다 날짜 변경 및 만료 여부 확인
    window.addEventListener('focus', checkExpire);
    document.addEventListener('visibilitychange', checkExpire);
    return () => {
      clearInterval(expireTimer);
      window.removeEventListener('focus', checkExpire);
      document.removeEventListener('visibilitychange', checkExpire);
    };
  }, [isAuthenticated]);

  /** [Antigravity-Comment] 대시보드 실시간 SSE 연결 여부 (true면 폴링 주기를 30초로 완화, false면 5초 폴백) */
  const [sseConnected, setSseConnected] = useState(false);

  // [Antigravity-Comment] Realtime SSE Dashboard Push Stream (지수 백오프 자동 재연결: 1s -> 2s -> ... -> 최대 30s)
  useEffect(() => {
    if (!isAuthenticated || typeof EventSource === 'undefined') {
      setSseConnected(false);
      return;
    }

    let es = null;
    let reconnectTimer = null;
    let retryDelayMs = 1000;
    let closed = false;

    const connect = () => {
      if (closed) return;
      try {
        es = api.createEventsStream();
      } catch (_) {
        setSseConnected(false);
        return;
      }

      // [Antigravity-Comment] 연결 성공 시 지수 백오프 대기 시간 초기화
      es.addEventListener('connected', () => {
        retryDelayMs = 1000;
        setSseConnected(true);
      });

      // [Antigravity-Comment] 매수/매도 체결 이벤트 수신 시 해당 모드의 포지션·체결·봇 상태·(가상 시 리더보드 / 통계 탭 시 통계) 즉시 갱신
      es.addEventListener('trade_executed', (evt) => {
        try {
          const data = JSON.parse(evt.data || '{}');
          const mode = data?.payload?.mode || (activeMenu === 'VIRTUAL_ARENA' || activeMenu === 'LAB' ? 'VIRTUAL' : 'REAL');
          fetchTradesAndPositions(mode);
          fetchBots();
          if (mode === 'VIRTUAL') fetchLeaderboard();
          if (activeMenu === 'STATS') fetchStats('REAL', statsPeriodTab);
        } catch (_) {}
      });

      // [Antigravity-Comment] 현재가 평가손익/포지션 변동 이벤트 수신 시 해당 모드 포지션 테이블 즉시 갱신
      es.addEventListener('positions_updated', (evt) => {
        try {
          const data = JSON.parse(evt.data || '{}');
          const mode = data?.payload?.mode || (activeMenu === 'VIRTUAL_ARENA' || activeMenu === 'LAB' ? 'VIRTUAL' : 'REAL');
          fetchTradesAndPositions(mode);
        } catch (_) {}
      });

      // [Antigravity-Comment] 봇 상태/로테이션/설정 변경 이벤트 수신 시 봇 목록 및 주간 로테이션 상태 동기화
      es.addEventListener('bots_updated', () => {
        fetchBots();
        fetchWeeklyRotationStatus();
      });

      // [Antigravity-Comment] AI 시장 판단 갱신 이벤트
      es.addEventListener('ai_updated', () => {
        fetchAiDecisions();
      });

      // [Antigravity-Comment] 킬스위치 발동/해제 이벤트 수신 시 봇·헬스·리스크가드 배너 즉시 동기화
      es.addEventListener('kill_switch_updated', () => {
        fetchBots();
        fetchHealth();
        fetchRiskGuardStatus();
      });

      // [Antigravity-Comment] SSE 연결 끊김 시 기존 EventSource 정리 후 2배 지수 백오프(상한 30초)로 재연결 예약
      es.onerror = () => {
        setSseConnected(false);
        if (es) {
          es.close();
          es = null;
        }
        if (!closed) {
          const wait = retryDelayMs;
          retryDelayMs = Math.min(30000, retryDelayMs * 2);
          reconnectTimer = setTimeout(connect, wait);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      setSseConnected(false);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (es) es.close();
    };
  }, [isAuthenticated, activeMenu, statsPeriodTab, fetchTradesAndPositions, fetchBots, fetchLeaderboard, fetchStats, fetchAiDecisions, fetchWeeklyRotationStatus, fetchHealth]);

  // [Antigravity-Comment] 활성 탭별 동적 데이터 동기화 및 폴백 폴링 (SSE 연결 시 30초 저빈도 백업 동기화, 미연결 시 5초 폴백)
  useEffect(() => {
    if (!isAuthenticated) return;
    const pollIntervalMs = sseConnected ? 30000 : 5000;

    if (activeMenu === 'REAL_TRADING' || activeMenu === 'TRADING') {
      fetchTradesAndPositions('REAL');
      fetchAiDecisions();
      const tInterval = setInterval(() => {
        fetchTradesAndPositions('REAL');
        fetchBots();
        fetchAiDecisions();
      }, pollIntervalMs);
      return () => clearInterval(tInterval);
    }

    if (activeMenu === 'VIRTUAL_ARENA' || activeMenu === 'LAB') {
      fetchTradesAndPositions('VIRTUAL');
      fetchLeaderboard();
      fetchWeeklyRotationStatus();
      const labInterval = setInterval(() => {
        fetchTradesAndPositions('VIRTUAL');
        fetchBots();
        fetchLeaderboard();
        fetchWeeklyRotationStatus();
      }, pollIntervalMs);
      return () => clearInterval(labInterval);
    }

    if (activeMenu === 'STATS') {
      fetchStats('REAL', statsPeriodTab);
    }

    if (activeMenu === 'NEWS') {
      fetchNews(1);
      fetchAiDecisions();
    }
  }, [isAuthenticated, sseConnected, activeMenu, activeTradeMode, statsModeFilter, statsPeriodTab, fetchTradesAndPositions, fetchBots, fetchLeaderboard, fetchStats, fetchNews, fetchAiDecisions, fetchWeeklyRotationStatus]);

  // ========================================================
  // [Antigravity-Comment] USER ACTION HANDLERS & CONFIRMATION ALERTS
  // - 실전 매매, 초기화, 설정 저장 등 영향이 큰 액션은 반드시 `Modal` 확인(`type: 'confirm'`) 단계를 거친 뒤 API를 호출합니다.
  // ========================================================

  /** [Antigravity-Comment] 수동/AI 매매 확인 모달에서 종목 코드를 사람이 읽기 쉬운 한글/영문 명칭으로 매핑하는 사전 */
  const CANDIDATE_NAMES = {
    '005930': '삼성전자',
    '000660': 'SK하이닉스',
    '373220': 'LG에너지솔루션',
    '207940': '삼성바이오로직스',
    '005380': '현대차',
    '000270': '기아',
    '068270': '셀트리온',
    '005490': 'POSCO홀딩스',
    '035420': 'NAVER',
    '105560': 'KB금융',
    '247540': '에코프로비엠',
    '086520': '에코프로',
    '041510': '에스엠',
    '028300': 'HLB',
    '259960': '크래프톤',
    '381170': 'TIGER 미국테크TOP10',
    '379810': 'KODEX 미국나스닥100',
    AAPL: '애플 (Apple)',
    NVDA: '엔비디아 (NVIDIA)',
    TSLA: '테슬라 (Tesla)',
    MSFT: '마이크로소프트 (Microsoft)',
    AMZN: '아마존 (Amazon)',
    GOOGL: '알파벳A (Alphabet)',
    META: '메타 (Meta)',
    AVGO: '브로드컴 (Broadcom)',
    AMD: 'AMD',
    QQQ: 'Invesco QQQ ETF',
    SPY: 'SPDR S&P500 ETF',
    XLK: 'SPDR 기술주 ETF (XLK)',
    SMH: 'VanEck 반도체 ETF (SMH)',
    MAGS: 'Roundhill M7 빅테크 ETF (MAGS)',
    SBUX: '스타벅스 (Starbucks)',
  };

  /**
   * [Antigravity-Comment] 봇 제어 액션 통합 핸들러
   * @param {'START'|'STOP'|'TOGGLE_MODE'|'RESET_VIRTUAL'|'RESET_VIRTUAL_ALL'} action - 실행할 제어 명령
   * @param {object} [extra={}] - 추가 파라미터
   */
  const handleBotAction = async (action, extra = {}) => {
    if (!selectedBotId && action !== 'RESET_VIRTUAL_ALL') return;

    // [Antigravity-Comment] 1. 가상 계좌 단일/전체 리셋: 초기 자본금 100만 원으로 원복하는 파괴적 작업이므로 위험 확인 모달 표시
    if (action === 'RESET_VIRTUAL' || action === 'RESET_VIRTUAL_ALL') {
      const isAll = action === 'RESET_VIRTUAL_ALL';
      setModalInfo({
        type: 'confirm',
        confirmColor: 'danger',
        confirmText: '⚠️ 초기화 진행',
        title: isAll ? '⚠️ 가상 전체 초기화 및 새로 시작' : '⚠️ 가상 계좌 초기화',
        message: isAll
          ? `모든 가상 봇(${bots.length || 11}개)의 보유 포지션 및 누적 거래내역이 완전히 삭제됩니다.\n\n각 봇의 초기 자본금이 100만 원(총 ${((bots.length || 11) * 100).toLocaleString()}만 원)으로 재설정되며, 모든 성과 지표(누적 수익률, 실현 손익금, 승률, 익절/손절)가 0으로 초기화된 상태에서 새로운 자율 퀀트 경쟁을 시작합니다.\n\n정말 가상 데이터를 전체 초기화하시겠습니까?`
          : `[${selectedBot?.nickname || selectedBot?.name}]의 모든 가상 보유 포지션과 지금까지 거래한 내역이 모두 삭제됩니다.\n\n초기 자본금(100만 원)으로 원복되어 처음부터 새롭게 거래를 시작합니다.\n\n정말 초기화하시겠습니까?`,
        onConfirm: async () => {
          try {
            const targetId = isAll ? 'all' : selectedBotId;
            const res = isAll ? await api.resetVirtualAll(1000000) : await api.botAction(targetId, action, { ...extra, seedCapital: 1000000 });
            setModalInfo({ title: '초기화 완료', message: res.message, type: 'success' });
            await Promise.all([
              fetchBots(),
              fetchTradesAndPositions(),
              fetchLeaderboard(),
              fetchSettingsAndBalance(),
            ]);
          } catch (err) {
            setModalInfo({ title: '초기화 실패', message: err.message, type: 'error' });
          }
        },
      });
      return;
    }

    /** [Antigravity-Comment] START/STOP/TOGGLE_MODE 실제 API 실행 및 관련 상태 재동기화 내부 헬퍼 */
    const executeAction = async () => {
      try {
        const res = await api.botAction(selectedBotId, action, extra);
        setModalInfo({
          title: action === 'START' ? '거래 시작 완료' : action === 'STOP' ? '거래 중지 완료' : '봇 제어 완료',
          message: res.message,
          type: 'info',
        });
        await fetchBots();
        if (action === 'TOGGLE_MODE' && res.newMode) {
          fetchTradesAndPositions(res.newMode);
        } else {
          fetchTradesAndPositions();
        }
        fetchSettingsAndBalance();
      } catch (err) {
        setModalInfo({ title: '오류', message: err.message, type: 'error' });
      }
    };

    const isReal = selectedBot?.is_real_selected === 1 || selectedBot?.trade_mode === 'REAL';
    const botName = selectedBot ? `${selectedBot.name} (${selectedBot.nickname})` : selectedBotId;

    // [Antigravity-Comment] 실전매매 / 가상매매 거래중지 시 반드시 실행 전 confirm 모달
    if (action === 'STOP') {
      setModalInfo({
        type: 'confirm',
        confirmColor: 'danger',
        confirmText: '⏹ 거래 중지',
        title: isReal ? '⚠️ 실전 거래 중지 확인' : '⏹ 거래 중지 확인',
        message: isReal
          ? `[${botName}]의 실전 자동매매를 일시 중지하시겠습니까?\n\n• 대상: 실전 매매 담당 봇\n• 상태: 거래 중지 대기\n• 안내: 중지 중에는 신규 실전 매수/매도 주문이 전송되지 않습니다.\n\n정말 실전 거래를 중지하시겠습니까?`
          : `[${botName}]의 자동 거래를 중지하시겠습니까?`,
        onConfirm: () => {
          executeAction();
        },
      });
      return;
    }

    // [Antigravity-Comment] 실전매매 / 가상매매 거래시작(실행) 시 반드시 실행 전 confirm 모달
    if (action === 'START') {
      setModalInfo({
        type: 'confirm',
        confirmColor: 'success',
        confirmText: '▶ 거래 시작',
        title: isReal ? '🚨 실전 거래 시작(가동) 확인' : '▶ 거래 시작 확인',
        message: isReal
          ? `[${botName}]의 실전 자동매매를 시작(가동)하시겠습니까?\n\n• 상태: 실전 거래 가동 중 (키움/토스 실계좌 직접 연동)\n• 배정 예산: ${Math.round(Number(selectedBot?.real_allocated_capital || selectedBot?.allocated_capital || 0)).toLocaleString()}원\n• 가용 예수금: ${Math.round(Number(selectedBot?.real_available_krw || 0)).toLocaleString()}원\n• 안내: 퀀트 알고리즘 신호에 따라 실제 증권사 계좌 주문이 즉시 집행될 수 있습니다.\n\n정말 실전 거래를 시작하시겠습니까?`
          : `[${botName}]의 자동 거래를 시작하시겠습니까?`,
        onConfirm: () => {
          executeAction();
        },
      });
      return;
    }

    // [Antigravity-Comment] 거래 모드(VIRTUAL <-> REAL) 전환 시 확인 모달
    if (action === 'TOGGLE_MODE') {
      const nextMode = selectedBot?.trade_mode === 'VIRTUAL' ? '실전 매매 (REAL)' : '가상 매매 (VIRTUAL)';
      setModalInfo({
        type: 'confirm',
        title: '🔄 거래 모드 전환 확인',
        message: `[${botName}]의 거래 모드를 [${nextMode}]로 전환하시겠습니까?`,
        onConfirm: () => {
          executeAction();
        },
      });
      return;
    }

    executeAction();
  };

  /** [Antigravity-Comment] 아레나에서 전체 가상 계좌 초기화 버튼 클릭 시 위임 래퍼 */
  const handleResetVirtualAll = () => handleBotAction('RESET_VIRTUAL_ALL');

  /**
   * [Antigravity-Comment] 가상 아레나에서 선택한 1~3개 봇을 실전 거래 담당으로 확정 지정
   * - 전략군 구성(BREAKOUT/TREND/REVERSION) 요약과 탈락 봇의 미청산 포지션 책임 청산(Position Stickiness) 안내를 모달에 미리 표시합니다.
   * - 확정 시 투자금 배분 비율 설정을 위해 자동으로 `SETTINGS` 탭으로 이동합니다.
   * @param {string[]} selectedBotIds - 선택된 1~3개 봇 ID 배열
   */
  const handleSelectRealBots = async (selectedBotIds) => {
    if (!Array.isArray(selectedBotIds) || selectedBotIds.length < 1 || selectedBotIds.length > 3) {
      setModalInfo({
        title: '선택 안내',
        message: '실전 거래를 담당할 퀀트 봇을 1개에서 최대 3개까지 선택해주세요.',
        type: 'warning',
      });
      return;
    }

    if (isSelectingRealBots) return; // [Antigravity-Comment] 더블클릭 중복 요청 방지

    const count = selectedBotIds.length;
    const selectedBotObjs = selectedBotIds.map((id) => bots.find((x) => x.bot_id === id)).filter(Boolean);
    const selectedBotNames = selectedBotIds
      .map((id) => {
        const b = bots.find((x) => x.bot_id === id);
        if (!b) return id;
        const fm = getStrategyFamilyMeta(b);
        return `${fm.icon} [${fm.shortLabel} · ${fm.code}] ${b.name} (${b.nickname})`;
      })
      .join('\n• ');

    const famCounts = summarizeFamilyCounts(selectedBotObjs);
    const familyBreakdownText = `\n\n[선택 조합 전략군 구성]\n• 🚀 돌파·모멘텀(BREAKOUT): ${famCounts.BREAKOUT}개\n• 📈 추세·수급(TREND): ${famCounts.TREND}개\n• 🎯 평균회귀·스캘핑(REVERSION): ${famCounts.REVERSION}개`;

    // [Antigravity-Comment] Position Stickiness 미리보기: 기존 실전 봇 중 이번에 제외되는 봇에 미청산 포지션이 있으면
    // 타 봇으로 이관하지 않고 원 소유 봇이 청산 수식으로 끝까지 책임 청산함을 사전에 고지합니다.
    const labelOf = (id) => {
      const b = bots.find((x) => x.bot_id === id);
      if (!b) return id;
      const fm = getStrategyFamilyMeta(b);
      return `${fm.icon}[${fm.tinyLabel}] ${b.nickname || b.name}`;
    };
    const prevRealIds = bots
      .filter((b) => Number(b.is_real_selected) === 1)
      .map((b) => b.bot_id)
      .sort();
    const removedWithOpen = prevRealIds
      .filter((id) => !selectedBotIds.includes(id))
      .map((id) => bots.find((x) => x.bot_id === id))
      .filter((b) => b && Number(b.real_open_count || 0) > 0);
    const stickinessPreview =
      removedWithOpen.length > 0
        ? `\n\n[🛡️ 보유 포지션 끝까지 책임 청산 (Position Stickiness)]\n${removedWithOpen
            .map(
              (b) =>
                `• ${labelOf(b.bot_id)} — 미청산 ${Number(b.real_open_count || 0)}건은 타 봇으로 이관하지 않고 원 소유 봇의 청산 수식으로 끝까지 자동 관리됩니다. (신규 매수만 중지)`
            )
            .join('\n')}`
        : '';

    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: `✅ ${count}개 봇 실전 확정`,
      title: `🎯 실전 거래 담당 봇 (${count}개) 지정 확인`,
      message: `선택하신 ${count}개의 퀀트 봇을 실전 매매 담당으로 확정하시겠습니까?\n\n• ${selectedBotNames}${familyBreakdownText}${stickinessPreview}\n\n'확인'을 누르면 확정 후 [환경설정] 화면으로 이동하여 투자금 배분 비율(%)을 설정하게 됩니다.`,
      onConfirm: async () => {
        setIsSelectingRealBots(true);
        try {
          const res = await api.selectRealBots(selectedBotIds);
          if (res.bots && res.bots.length > 0) {
            setBots(res.bots);
          }
          setArenaSelectedIds(selectedBotIds);
          arenaInitRef.current = true;

          const stickinessList = Array.isArray(res.stickinessBots) ? res.stickinessBots : [];
          const stickinessResult = stickinessList.length > 0
            ? `\n\n[🛡️ 기존 포지션 책임 청산 유지 중]\n${stickinessList
                .map((s) => `• ${labelOf(s.bot_id)} — 미청산 ${s.open_positions}건 (원금 ${Math.round(Number(s.locked_capital || 0)).toLocaleString()}원 보호, 청산 대기 중)`)
                .join('\n')}`
            : '';

          setActiveMenu('SETTINGS');
          setModalInfo({
            title: `실전 담당 봇 (${count}개) 확정 완료`,
            message: `선택하신 ${count}개의 봇이 실전 거래 담당으로 지정되었습니다.${stickinessResult}\n\n[환경설정] 화면으로 이동했습니다. 각 봇의 투자금 배분 비율(%)을 조정한 뒤 하단의 [확인] 버튼을 눌러주세요.`,
            type: 'success',
          });
          await fetchBots();
          await fetchSettingsAndBalance();
        } catch (err) {
          setModalInfo({ title: '실전 봇 선택 실패', message: err.message, type: 'error' });
        } finally {
          setIsSelectingRealBots(false);
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 3대 전략군(BREAKOUT/TREND/REVERSION)별 최근 7일 시가평가·승률 1위 봇 즉시 수동 로테이션
   * - 가동 승계(기존 실전 봇 가동 중이면 선출 3개 봇 자동 가동) 및 Position Stickiness 정책을 포함합니다.
   */
  const handleRotateWeeklyTopBots = () => {
    if (isRotatingWeekly) return;
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🏆 주간 1위 3대 봇 선출 및 교체',
      title: '🏆 전략군별 주간 1위 자동 로테이션 실행',
      message:
        '최근 7일 시가 평가(실현손익 + 보유 포지션 실시간 평가손익) 및 승률 복합 점수를 기준으로 3대 전략군별 1위 봇을 즉시 선출하여 실전 담당으로 교체합니다.\n\n' +
        '• 대상: 🚀 BREAKOUT 1위 + 📈 TREND 1위 + 🎯 REVERSION 1위 (총 3대)\n' +
        '• 비중 배분: 주간 -1% 미만 축소(15) · +2% 이상 상향(40) 후 100% 정규화\n' +
        '• 가동 승계: 기존 실전 봇이 가동 중이면 선출된 3대 봇 모두 즉시 가동 승계\n' +
        '• Position Stickiness: 탈락 봇의 미청산 포지션은 원 소유 봇 수식으로 끝까지 책임 청산 후 회수 현금을 자동 재편입합니다.\n\n' +
        '지금 주간 전략군 로테이션을 실행하시겠습니까?',
      onConfirm: async () => {
        setIsRotatingWeekly(true);
        try {
          const res = await api.rotateWeeklyTop('MANUAL');
          if (Array.isArray(res.bots) && res.bots.length > 0) {
            setBots(res.bots);
          }
          if (Array.isArray(res.winners) && res.winners.length > 0) {
            const winIds = res.winners.map((w) => w.bot_id);
            setArenaSelectedIds(winIds);
            arenaInitRef.current = true;
          }
          if (res.status) {
            setWeeklyRotation(res.status);
          }

          const winnerLines = (res.winners || [])
            .map((w) => `• [${w.strategy_family}] ${w.nickname || w.name} — 주간 ${Number(w.weekly_return_pct) >= 0 ? '+' : ''}${w.weekly_return_pct}% | 비중 ${w.ratio}% (가용 ${Math.round(Number(w.available_krw || 0)).toLocaleString()}원)`)
            .join('\n');
          const stickinessLines = Array.isArray(res.stickinessBots) && res.stickinessBots.length > 0
            ? `\n\n[🛡️ 탈락 봇 책임 청산 감시 중 (${res.stickinessBots.length}개 봇)]\n` +
              res.stickinessBots.map((s) => `• ${s.nickname || s.bot_id}: 미청산 ${s.open_positions}건 (${Math.round(Number(s.locked_capital || 0)).toLocaleString()}원)`).join('\n')
            : '';

          setModalInfo({
            title: '🏆 전략군별 주간 1위 로테이션 완료',
            message: `3대 전략군 주간 1위 봇 선출 및 무중단 교체가 완료되었습니다. (${res.inheritedRunning ? '기존 실전 가동 상태 자동 승계 ON' : '대기 상태 유지'})\n\n${winnerLines}${stickinessLines}`,
            type: 'success',
          });
          await Promise.all([fetchBots(), fetchSettingsAndBalance(), fetchWeeklyRotationStatus()]);
        } catch (err) {
          setModalInfo({ title: '주간 로테이션 실패', message: err.message, type: 'error' });
        } finally {
          setIsRotatingWeekly(false);
        }
      },
    });
  };

  /** [Antigravity-Comment] 매주 월요일 08:30 KST 주간 자동 로테이션 스케줄러 활성/비활성 토글 */
  const handleToggleWeeklyAuto = async () => {
    try {
      const nextEnabled = !weeklyRotation.enabled;
      const res = await api.toggleWeeklyRotation(nextEnabled);
      setWeeklyRotation({
        enabled: !!res.enabled,
        lastRotationDate: res.lastRotationDate || '',
        lastSummary: res.lastSummary || null,
        nextScheduledKst: res.nextScheduledKst || '매주 월요일 08:30 KST',
      });
    } catch (err) {
      setModalInfo({ title: '자동 로테이션 설정 실패', message: err.message, type: 'error' });
    }
  };

  /**
   * [Antigravity-Comment] 개별 실전 봇의 자동매매 가동(`is_real_running`) ON/OFF 확인 모달 및 API 호출
   */
  const handleRealToggle = (botId, isRealRunning) => {
    const targetBot = bots.find((b) => b.bot_id === botId);
    const botName = targetBot ? `${targetBot.name} (${targetBot.nickname})` : botId;
    const isStart = !!isRealRunning;

    setModalInfo({
      type: 'confirm',
      confirmColor: isStart ? 'success' : 'danger',
      confirmText: isStart ? '▶ 실전 가동 시작' : '⏹ 실전 거래 중지',
      title: isStart ? '🚨 실전 거래 시작(가동) 확인' : '⚠️ 실전 거래 중지 확인',
      message: isStart
        ? `[${botName}]의 실전 자동매매를 시작(가동)하시겠습니까?\n\n• 상태: 실전 거래 가동 중 (키움/토스 실계좌 직접 연동)\n• 배정 예산: ${Math.round(Number(targetBot?.real_allocated_capital || targetBot?.allocated_capital || 0)).toLocaleString()}원\n• 가용 예수금: ${Math.round(Number(targetBot?.real_available_krw || 0)).toLocaleString()}원\n• 매매 대상: 국내 대표주 1주 온주 및 미국 우량주 소수점\n\n'▶ 실전 가동 시작'을 누르면 실시간 퀀트 알고리즘 신호에 따라 실제 증권사 계좌로 즉시 매수/매도 주문이 집행됩니다.`
        : `[${botName}]의 실전 자동매매를 일시 중지하시겠습니까?\n\n• 상태: 실전 거래 중지 대기\n• 안내: 중지 상태에서는 해당 봇의 신규 실전 매수/매도 주문이 전송되지 않습니다.\n\n'⏹ 실전 거래 중지'를 누르면 해당 봇의 실전 거래가 즉시 중지됩니다.`,
      onConfirm: async () => {
        try {
          const res = await api.realToggleBot(botId, isStart);
          setModalInfo({
            title: isStart ? '실전 거래 가동 완료' : '실전 거래 중지 완료',
            message: res.message,
            type: isStart ? 'success' : 'info',
          });
          await fetchBots();
        } catch (err) {
          setModalInfo({ title: '가동 변경 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 설정 화면에서 입력한 실전 총 투자 예산 및 봇별 배분 비율(%) 저장 후 `REAL_TRADING` 탭으로 이동
   */
  const handleSaveRealAllocation = (totalBudget, allocs) => {
    const summary = allocs
      .map((a) => {
        const b = bots.find((x) => x.bot_id === a.bot_id);
        const name = b ? `${b.name} (${b.nickname})` : a.bot_id;
        return `• ${name}: ${a.ratio}% (배정 예산: ${Math.floor(totalBudget * (a.ratio / 100)).toLocaleString()}원)`;
      })
      .join('\n');

    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '💾 배분 확정 및 실전 적용',
      title: '💾 실전 투자금 배분 저장 및 실전 매매 적용 확인',
      message: `설정한 투자금 및 배분 비율을 실전 거래에 적용하시겠습니까?\n\n총 실전 예산: ${Number(totalBudget).toLocaleString()}원\n\n${summary}\n\n'확인 진행'을 누르면 실전 계좌 잔고를 기준으로 즉시 실전 매매에 적용됩니다.`,
      onConfirm: async () => {
        try {
          const res = await api.saveRealAllocation(totalBudget, allocs);
          if (res.bots && res.bots.length > 0) {
            setBots(res.bots);
          }
          setActiveMenu('REAL_TRADING');
          setModalInfo({
            title: '실전 매매 적용 완료',
            message: `선택하신 ${allocs.length}개 봇의 투자금 배분 비율이 정상 저장되었습니다.\n\n[실전 매매] 화면으로 이동하였으며, 배정된 예산으로 실전 거래가 집행됩니다.`,
            type: 'success',
          });
          await fetchBots();
          await fetchSettingsAndBalance();
        } catch (err) {
          setModalInfo({ title: '배분 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 선택 봇 기준 수동 즉시 매수/매도 주문 집행 (실전 봇이면 Python 실전 주문, 가상 봇이면 모의 체결)
   */
  const handleVirtualTradeTest = async (side, stockCode = selectedStockCode) => {
    if (!selectedBotId) return;

    const code = stockCode;
    const stockName = CANDIDATE_NAMES[code] || code;
    // [Antigravity-Comment] 영문/점(.)으로만 구성된 티커는 미국주식, 숫자 6자리는 국내 KRX 종목으로 판별
    const isUs = /^[A-Za-z.]+$/.test(code);
    const isReal = selectedBot?.is_real_selected === 1 || selectedBot?.trade_mode === 'REAL';
    const sideText = side === 'BUY' ? '🛒 실전 매수' : '📉 실전 매도';

    const proceedManualTrade = async () => {
      try {
        const res = await api.botVirtualTrade(selectedBotId, { side, stockCode });
        setModalInfo({ title: '주문 체결 완료', message: res.message, type: 'success' });
        fetchBots();
        fetchTradesAndPositions();
        fetchLeaderboard();
        fetchSettingsAndBalance();
      } catch (err) {
        setModalInfo({ title: '주문 실패 / 거부', message: err.message, type: 'error' });
      }
    };

    if (isReal) {
      setModalInfo({
        type: 'confirm',
        confirmColor: side === 'BUY' ? 'success' : 'danger',
        confirmText: side === 'BUY' ? '🛒 실전 매수 집행' : '📉 실전 매도 집행',
        title: '🚨 Python 실전 즉시 매매 확인',
        message: `Python 코어 실행기를 통해 실제 증권사 계좌 주문을 즉시 집행하시겠습니까?\n\n• 주문 구분: ${sideText}\n• 대상 종목: ${stockName} (${code})\n• 실행 봇: ${selectedBot?.nickname || selectedBot?.name}\n• 거래 시장: ${isUs ? '🇺🇸 미국주식 (토스증권 실계좌 API)' : '🇰🇷 국내주식 (키움 연동)'}\n• 실행 엔진: 🐍 Python Core Executor (toss_executor.py)\n\n'확인 진행'을 누르시면 실제 증권사 계좌로 즉시 주문이 전송됩니다.`,
        onConfirm: () => {
          proceedManualTrade();
        },
      });
      return;
    }

    setModalInfo({
      type: 'confirm',
      confirmColor: side === 'BUY' ? 'success' : 'danger',
      confirmText: side === 'BUY' ? '🛒 가상 매수 집행' : '📉 가상 매도 집행',
      title: `🧪 가상 즉시 ${side === 'BUY' ? '매수' : '매도'} 확인`,
      message: `가상 체결 엔진을 통해 모의 ${side === 'BUY' ? '매수' : '매도'} 주문을 집행하시겠습니까?\n\n• 주문 구분: ${side === 'BUY' ? '🛒 가상 매수' : '📉 가상 매도'}\n• 대상 종목: ${stockName} (${code})\n• 실행 봇: ${selectedBot?.nickname || selectedBot?.name}\n\n'확인 진행'을 누르시면 가상 잔고 및 모의 포지션에 반영됩니다.`,
      onConfirm: () => {
        proceedManualTrade();
      },
    });
  };

  /**
   * [Antigravity-Comment] 보유 포지션 테이블에서 특정 포지션 즉시 시장가 청산(매도)
   */
  const handleSellPosition = async (positionId, botId) => {
    const targetBot = botId || selectedBotId;
    const targetPos = positions.find((p) => p.id === positionId);

    const proceedSell = async () => {
      try {
        const res = await api.botVirtualTrade(targetBot, { side: 'SELL', positionId });
        setModalInfo({ title: '매도 청산 완료', message: res.message, type: 'info' });
        fetchBots();
        fetchTradesAndPositions();
        fetchLeaderboard();
        fetchSettingsAndBalance();
      } catch (err) {
        setModalInfo({ title: '매도 실패', message: err.message, type: 'error' });
      }
    };

    const isReal = targetPos?.trade_mode === 'REAL';
    const posName = targetPos ? `${targetPos.stock_name} (${targetPos.stock_code})` : `포지션 #${positionId}`;
    const posQty = targetPos?.qty ?? '전량';
    const estAmountStr = targetPos?.evalAmount
      ? `${Math.round(targetPos.evalAmount).toLocaleString()}원`
      : '시장가 산정';

    setModalInfo({
      type: 'confirm',
      confirmColor: 'danger',
      confirmText: '📉 즉시 청산(매도)',
      title: isReal ? '🚨 Python 실전 즉시 청산(매도) 2차 확인' : '🧪 가상 보유 종목 매도(청산) 확인',
      message: isReal
        ? `실전 보유 종목을 시장가로 즉시 청산(매도)하시겠습니까?\n\n• 대상 종목: ${posName}\n• 매도 수량: ${posQty}주\n• 예상 청산금액: ${estAmountStr}\n• 실행 엔진: 🐍 Python Core Executor (토스증권 Open API)\n\n'확인 진행'을 누르시면 토스증권 실계좌로 즉시 매도 주문이 집행됩니다.`
        : `가상 보유 종목을 시장가로 매도(청산)하시겠습니까?\n\n• 대상 종목: ${posName}\n• 매도 수량: ${posQty}주\n• 예상 청산금액: ${estAmountStr}\n\n'확인 진행'을 누르시면 가상 계좌로 매도 대금이 환원됩니다.`,
      onConfirm: () => {
        proceedSell();
      },
    });
  };

  /**
   * [Antigravity-Comment] Gemini AI 실시간 시장 진단 및 선택적 Python 즉시 주문 실행
   * - 사전 가드: 금일 수동 무료 API 잔여 호출 수(`remainingManualCalls`)가 0 이하이면 호출을 차단하고 안내 모달을 띄웁니다.
   * - `executeTrade === true`일 때는 브로커 실주문 가능성을 고지하는 confirm 모달을 먼저 거칩니다.
   */
  const handleAiEvaluateAndTrade = async (executeTrade = false, targetCode = null) => {
    // [Antigravity-Comment] 잔여 무료 API 호출 건수가 0이면 모달 팝업 표시 후 차단
    if ((aiQuota?.remainingManualCalls ?? 14) <= 0) {
      setModalInfo({
        title: '무료 API 호출 한도 안내',
        message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
        type: 'warning',
      });
      return;
    }

    const code = targetCode || selectedStockCode;
    const stockName = CANDIDATE_NAMES[code] || code;
    const isUs = /^[A-Za-z.]+$/.test(code);
    const modeText = selectedBot?.trade_mode === 'REAL' ? '💰 실전매매 (토스 API)' : '🧪 가상매매';

    const proceedAiTrade = async () => {
      setIsAiEvaluating(true);
      try {
        const res = await api.aiEvaluateAndTrade({
          botId: selectedBotId,
          candidateCode: executeTrade ? code : null,
          executeTrade,
        });

        setAiDecisions(res.decisions || []);
        if (res.latestAnalysis) {
          setLatestAnalysis(res.latestAnalysis);
          if (res.latestAnalysis.marketBriefing) {
            setAiBriefingText(res.latestAnalysis.marketBriefing);
          }
        }
        if (res.quota) {
          setAiQuota(res.quota);
        }

        const remCalls = res.quota?.remainingManualCalls ?? Math.max(0, (aiQuota?.remainingManualCalls ?? 14) - 1);
        const maxCalls = res.quota?.manualDailyLimit ?? (aiQuota?.manualDailyLimit ?? 14);
        const quotaNotice = `\n\n• 남은 금일 무료 API 호출 건수: ${remCalls} / ${maxCalls}회\n  (하루 전체 자동분석 예약 6회 제외)`;

        if (executeTrade && res.executedResult) {
          setModalInfo({
            title: 'AI 퀀트 ⨉ Python 주문 실행 완료',
            message: `[${stockName} (${res.executedResult.symbol || code})] 주문이 Python Core Executor를 통해 성공적으로 집행되었습니다.${quotaNotice}`,
            type: 'success',
          });
          fetchTradesAndPositions();
          fetchSettingsAndBalance();
          fetchBots();
          fetchLeaderboard();
        } else if (!executeTrade) {
          setModalInfo({
            title: 'AI 실시간 시장 분석 & 봇 진단 완료',
            message: `Gemini LLM이 ${res.decisions?.length || 0}개 종목에 대한 실시간 시장 분석 및 봇 진단을 완료했습니다.${quotaNotice}`,
            type: 'info',
          });
        }
      } catch (err) {
        if (err.message && err.message.includes('금일 무료 api 호출 한도에 도달했습니다')) {
          setAiQuota((prev) => ({ ...prev, remainingManualCalls: 0 }));
          setModalInfo({
            title: '무료 API 호출 한도 안내',
            message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
            type: 'warning',
          });
        } else {
          setModalInfo({ title: 'AI 분석 실패', message: err.message, type: 'error' });
        }
      } finally {
        setIsAiEvaluating(false);
      }
    };

    // [Antigravity-Comment] 파이썬 즉시 매매 실행 시 확인 Alert 모달
    if (executeTrade) {
      setModalInfo({
        type: 'confirm',
        confirmColor: 'success',
        confirmText: '🤖 AI 즉시 매매 집행',
        title: '🚨 Python 즉시 매매 실행 확인',
        message: `AI 실시간 판단 결과에 따라 Python 실행기를 통해 즉시 매매를 집행하시겠습니까?\n\n• 대상 종목: ${stockName} (${code})\n• 거래 시장: ${isUs ? '🇺🇸 미국주식 (토스 소수점/온주)' : '🇰🇷 국내주식 (키움 시세)'}\n• 실행 모드: ${modeText}\n• 실행 엔진: 🐍 Python Core Executor (toss_executor.py)\n• 현재 남은 무료 API 호출: ${aiQuota?.remainingManualCalls ?? 14}/${aiQuota?.manualDailyLimit ?? 14}회\n\n'확인 진행'을 누르시면 즉시 브로커 주문이 전송됩니다.`,
        onConfirm: () => {
          proceedAiTrade();
        },
      });
      return;
    }

    proceedAiTrade();
  };

  /**
   * [Antigravity-Comment] 과거 30영업일(+65일 워밍업) KRX 일봉 실데이터 기반 11대 퀀트 봇 고속 백테스팅 실행
   */
  const handleFastReplay = async () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '📊 실데이터 백테스팅 시작',
      title: '📊 과거 30영업일 KRX 실데이터 백테스팅 실행 확인',
      message: '실제 과거 30영업일 KRX 일봉 데이터(사전 65영업일 지표 워밍업 포함 총 95영업일 실제 차트)를 기반으로 11대 퀀트 알고리즘의 실전 정밀 백테스팅 및 가상 원장 반영을 진행하시겠습니까?\n\n약 1~2초가 소요됩니다.',
      onConfirm: async () => {
        setIsReplaying(true);
        setReplayResult(null);
        try {
          const res = await api.fastReplay(1000000);
          setReplayResult(res.result);
          await Promise.all([fetchBots(), fetchTradesAndPositions(), fetchLeaderboard()]);
          setModalInfo({
            title: '과거 30영업일 실데이터 백테스팅 완료',
            message: '실제 과거 30영업일 KRX 일봉 차트 기반 백테스팅 및 가상 원장 반영이 완료되었습니다.\n\n11대 봇 리더보드와 체결 내역에서 실제 과거 거래 성적을 확인해 주세요.',
            type: 'success',
          });
        } catch (err) {
          setModalInfo({ title: '백테스팅 실패', message: err.message, type: 'error' });
        } finally {
          setIsReplaying(false);
        }
      },
    });
  };

  /** [Antigravity-Comment] 가상 아레나 우수 봇 실전 승격 요청 */
  const handlePromoteBot = async (botId) => {
    try {
      const res = await api.botPromote(botId);
      setModalInfo({ title: '실전 승격 완료', message: res.result.msg, type: 'success' });
      fetchBots();
      fetchLeaderboard();
    } catch (err) {
      setModalInfo({ title: '오류', message: err.message, type: 'error' });
    }
  };

  /**
   * [Antigravity-Comment] 가상 매매 총 운용 예산 및 봇별 비율 저장 (미수정 봇 비율은 기본 10% 폴백)
   */
  const handleSaveBudget = async () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '💾 예산 저장',
      title: '💾 가상 운용 예산 저장 확인',
      message: `가상 매매 총 운용 자본금을 ${Number(budgetSettings.virtualTotalBudget || 10000000).toLocaleString()}원으로 저장하시겠습니까?`,
      onConfirm: async () => {
        const allocations = bots.map((b) => ({
          bot_id: b.bot_id,
          ratio: botRatios[b.bot_id] ?? Math.round((b.allocation_ratio || 0.1) * 100),
        }));

        try {
          const res = await api.saveBudgetSettings({
            virtualTotalBudget: budgetSettings.virtualTotalBudget,
            realTotalBudget: budgetSettings.realTotalBudget,
            botAllocations: allocations,
          });
          setModalInfo({ title: '예산 저장 완료', message: res.message, type: 'success' });
          fetchSettingsAndBalance();
          fetchBots();
        } catch (err) {
          setModalInfo({ title: '설정 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /** [Antigravity-Comment] 주식 구매 우선순위(KR_UNIT / US_UNIT / US_FRACTIONAL) JSON 직렬화 저장 */
  const handleSavePurchasePriority = async (newPriority) => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '💾 우선순위 저장',
      title: '🎯 주식 구매 우선순위 저장 확인',
      message: '변경하신 주식 구매 우선순위(1~3순위)를 저장하여 향후 자동/전략 매매에 적용하시겠습니까?',
      onConfirm: async () => {
        try {
          await api.saveSettings({
            settings: {
              purchase_priority: JSON.stringify(newPriority),
            },
          });
          setPurchasePriority(newPriority);
          const labels = {
            KR_UNIT: '국내 주식 1주 (온주)',
            US_UNIT: '미국 주식 1주 (온주)',
            US_FRACTIONAL: '미국 주식 소수점 금액',
          };
          const textList = newPriority.map((p, i) => `${i + 1}순위: ${labels[p] || p}`).join('\n');
          setModalInfo({
            title: '구매 우선순위 저장 완료',
            message: `주식 구매 우선순위가 성공적으로 저장되었습니다.\n\n${textList}`,
            type: 'success',
          });
          fetchSettingsAndBalance();
        } catch (err) {
          setModalInfo({ title: '우선순위 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 특정 봇의 익절/손절/거래대금/수식 파라미터(`config_json`) 무중단 저장
   * - 호출 컴포넌트(`SettingsPanel` 내 에디터)에서 에러 상태를 표시할 수 있도록 실패 시 에러를 rethrow합니다.
   */
  const handleSaveBotConfig = async (botId, payload) => {
    try {
      const res = await api.saveBotStrategyConfig(botId, payload);
      if (res && res.bots) {
        setBots(res.bots);
      } else {
        await fetchBots();
      }
      setModalInfo({
        title: '알고리즘 파라미터 저장 완료',
        message: `[${botId}] 봇의 목표 익절(+${payload.take_profit_pct}%), 손절(${payload.stop_loss_pct}%), 거래대금 및 수식 파라미터(config_json)가 성공적으로 저장되었습니다.\n\n다음 스케줄러 틱(7초)부터 즉시 가상 아레나와 실전 매매에 무중단 반영됩니다.`,
        type: 'success',
      });
      return res;
    } catch (err) {
      setModalInfo({
        title: '알고리즘 파라미터 저장 실패',
        message: err.message || '봇 파라미터 저장 중 오류가 발생했습니다.',
        type: 'error',
      });
      throw err;
    }
  };

  /** [Antigravity-Comment] 개별 또는 전체('ALL') 봇 전략 파라미터를 팩토리 기본값으로 복원 */
  const handleResetBotConfig = async (botId = 'ALL') => {
    try {
      const res = await api.resetBotStrategyConfig(botId);
      if (res && res.bots) {
        setBots(res.bots);
      } else {
        await fetchBots();
      }
      setModalInfo({
        title: '알고리즘 파라미터 기본값 복원 완료',
        message: botId === 'ALL'
          ? '11개 모든 퀀트 봇의 알고리즘 파라미터가 팩토리 기본값(Factory Default)으로 성공적으로 복원되었습니다.'
          : `봇 [${botId}]의 파라미터가 초기 권장 기본값으로 복원되었습니다.`,
        type: 'info',
      });
      return res;
    } catch (err) {
      setModalInfo({
        title: '기본값 복원 실패',
        message: err.message || '봇 기본값 복원 중 오류가 발생했습니다.',
        type: 'error',
      });
      throw err;
    }
  };

  /** [Antigravity-Comment] 시스템 보안 입장 코드(Passcode) 변경 저장 및 기본 코드('coin') 여부 메타 갱신 */
  const handleSaveGatePasscode = async (newPasscode) => {
    const cleanCode = (newPasscode || '').trim();
    if (cleanCode.length < 4) {
      setModalInfo({ title: '오류', message: '변경할 입장 코드는 최소 4자 이상이어야 합니다.', type: 'error' });
      return;
    }
    if (cleanCode.toLowerCase() === 'coin') {
      setModalInfo({ title: '보안 오류', message: '기본 입장 코드(coin)는 보안상 사용할 수 없습니다.', type: 'error' });
      return;
    }
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🔑 입장 코드 변경',
      title: '🔑 시스템 입장 코드(Passcode) 변경 확인',
      message: '시스템 보안 입장 코드를 변경하시겠습니까?\n\n변경 후에는 새로운 입장 코드로 인증하셔야 시스템에 접속하실 수 있습니다.',
      onConfirm: async () => {
        try {
          await api.saveSettings({ settings: { gate_passcode: cleanCode } });
          setGatePasscodeMeta({ configured: true, isDefault: false });
          setModalInfo({
            title: '입장 코드 변경 완료',
            message: '시스템 보안 입장 코드가 안전하게 변경되었습니다.',
            type: 'success',
          });
          await fetchSettingsAndBalance();
        } catch (err) {
          setModalInfo({ title: '입장 코드 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /** [Antigravity-Comment] 증권사 Open API · Gemini · 로컬 Ollama AI 연동 키 설정 저장 */
  const handleSaveKeys = async (form, onSuccess) => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🔑 설정 저장',
      title: '🔑 API / AI 연동 설정 변경 확인',
      message: '입력하신 증권사 Open API · Gemini · 로컬 Ollama AI 설정을 저장하시겠습니까?\n\n기존 설정 파일이 갱신됩니다.',
      onConfirm: async () => {
        try {
          const res = await api.saveSettings({ brokerConfig: form });
          setModalInfo({ title: '설정 갱신 완료', message: res.message, type: 'success' });
          if (onSuccess) onSuccess();
          await Promise.all([fetchSettingsAndBalance(), fetchHealth()]);
        } catch (err) {
          setModalInfo({ title: '오류', message: err.message, type: 'error' });
        }
      },
    });
  };

  /** [Antigravity-Comment] PostgreSQL DB 및 거래 원장 JSON 백업 파일 다운로드 트리거 */
  const handleExportBackup = () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '📦 백업 다운로드',
      title: '📦 데이터베이스 백업 내보내기',
      message: '현재 PostgreSQL 데이터베이스 및 모든 설정/거래 원장을 백업 파일로 다운로드하시겠습니까?',
      onConfirm: () => {
        window.open('/api/backup/export', '_blank');
        setModalInfo({
          title: '백업 다운로드 시작',
          message: '데이터베이스 백업 파일 생성을 완료했습니다.\n\n브라우저 다운로드 폴더를 확인해 주세요.',
          type: 'info',
        });
      },
    });
  };

  /** [Antigravity-Comment] 사용자 수동 요청으로 실전 계좌 잔고/예수금 즉시 재동기화 */
  const handleUserRefreshBalance = async () => {
    try {
      await fetchSettingsAndBalance();
      setModalInfo({
        title: '실전 계좌 동기화 완료',
        message: '토스증권 실전 계좌의 실시간 예수금 및 보유 주식 평가 정보가 최신 상태로 갱신되었습니다.',
        type: 'info',
      });
    } catch (err) {
      setModalInfo({ title: '동기화 실패', message: err.message, type: 'error' });
    }
  };

  /** [Antigravity-Comment] 사용자 수동 요청으로 아레나 리더보드 및 봇 수익률 즉시 갱신 */
  const handleUserRefreshLeaderboard = async () => {
    try {
      await Promise.all([fetchLeaderboard(), fetchBots()]);
      setModalInfo({
        title: '아레나 리더보드 갱신 완료',
        message: '11대 퀀트 알고리즘의 실시간 누적 수익률, 거래 건수, 손익 지표가 최신 시세 기준으로 갱신되었습니다.',
        type: 'info',
      });
    } catch (err) {
      setModalInfo({ title: '갱신 실패', message: err.message, type: 'error' });
    }
  };

  /**
   * [Antigravity-Comment] 로컬 백업 JSON 파일을 FileReader로 읽어 `/api/backup/import`로 DB 원장 복원
   * - 401 응답 시 일반 API 래퍼와 동일하게 `kis:auth-expired` 이벤트를 발행합니다.
   */
  const handleImportBackup = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    try {
      const reader = new FileReader();
      reader.onload = async (evt) => {
        try {
          const parsed = JSON.parse(evt.target.result);
          setModalInfo({
            type: 'confirm',
            confirmColor: 'danger',
            confirmText: '♻️ 백업 복원 실행',
            title: '⚠️ 데이터베이스 백업 복원 확인',
            message: `선택한 백업 파일(${file.name})로 시스템 설정 및 봇 파라미터를 복원하시겠습니까?\n\n복원 직전 현재 상태는 서버에 자동 스냅샷 백업됩니다.`,
            onConfirm: async () => {
              try {
                const res = await fetch('/api/backup/import', {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(parsed),
                });
                if (res.status === 401) {
                  window.dispatchEvent(new CustomEvent('kis:auth-expired'));
                }
                const data = await res.json();
                if (res.ok) {
                  setModalInfo({ title: '복원 성공', message: data.message, type: 'success' });
                  fetchSettingsAndBalance();
                  fetchBots();
                } else {
                  setModalInfo({ title: '복원 실패', message: data.message, type: 'error' });
                }
              } catch (err) {
                setModalInfo({ title: '복원 오류', message: err.message, type: 'error' });
              }
            },
          });
        } catch (err) {
          setModalInfo({ title: '파일 파싱 오류', message: err.message, type: 'error' });
        }
      };
      reader.readAsText(file);
    } catch (err) {
      setModalInfo({ title: '오류', message: err.message, type: 'error' });
    }
  };

  /**
   * [Antigravity-Comment] AI 실시간 시장 분석 & 봇 진단 SSE 스트리밍 시작
   * - 토큰(`parsed.char`)을 누적 표시하다가 `parsed.done` 수신 시 쿼터/최신분석/판단목록을 일괄 갱신합니다.
   */
  const handleStartBriefing = () => {
    if ((aiQuota?.remainingManualCalls ?? 14) <= 0) {
      setModalInfo({
        title: '무료 API 호출 한도 안내',
        message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
        type: 'warning',
      });
      return;
    }

    if (briefingStreamRef.current) briefingStreamRef.current.close();
    setAiBriefingText('');
    setIsBriefingStreaming(true);

    const es = api.createBriefingStream();
    briefingStreamRef.current = es;

    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.quotaExceeded || parsed.error) {
          setIsBriefingStreaming(false);
          es.close();
          if (parsed.quota) setAiQuota(parsed.quota);
          else setAiQuota((prev) => ({ ...prev, remainingManualCalls: 0 }));
          setModalInfo({
            title: '무료 API 호출 한도 안내',
            message: parsed.message || '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
            type: 'warning',
          });
          return;
        }
        if (parsed.char) setAiBriefingText((prev) => prev + parsed.char);
        if (parsed.done) {
          setIsBriefingStreaming(false);
          es.close();
          if (parsed.quota) setAiQuota(parsed.quota);
          if (parsed.latestAnalysis) setLatestAnalysis(parsed.latestAnalysis);
          if (parsed.decisions) setAiDecisions(parsed.decisions);
          const remCalls = parsed.quota?.remainingManualCalls ?? Math.max(0, (aiQuota?.remainingManualCalls ?? 14) - 1);
          const maxCalls = parsed.quota?.manualDailyLimit ?? (aiQuota?.manualDailyLimit ?? 14);
          setModalInfo({
            title: 'AI 실시간 시장 분석 & 봇 진단 완료',
            message: `실시간 시장 분석 및 봇 진단 브리핑이 최신화되었습니다.\n\n• 남은 금일 무료 API 호출 건수: ${remCalls} / ${maxCalls}회\n  (하루 전체 자동분석 예약 6회 제외)`,
            type: 'info',
          });
        }
      } catch {}
    };

    es.onerror = () => {
      setIsBriefingStreaming(false);
      es.close();
    };
  };

  /**
   * [Antigravity-Comment] 증시 뉴스 Gemini AI 심층 시황 분석 SSE 스트리밍 시작
   * - 사용자 클릭 제스처 시점에 브라우저 웹 알림 권한을 선요청해 두고, 스트리밍 완료(`parsed.done`) 시 웹푸시 + 차임벨 알림을 발송합니다.
   */
  const handleStartAiNews = () => {
    requestNotificationPermission();

    if ((aiQuota?.remainingManualCalls ?? 14) <= 0) {
      setModalInfo({
        title: '무료 API 호출 한도 안내',
        message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
        type: 'warning',
      });
      return;
    }

    if (newsStreamRef.current) newsStreamRef.current.close();
    setAiNewsText('');
    setIsAiNewsStreaming(true);

    const es = api.createNewsStream();
    newsStreamRef.current = es;

    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.quotaExceeded || parsed.error) {
          setIsAiNewsStreaming(false);
          es.close();
          if (parsed.quota) setAiQuota(parsed.quota);
          else setAiQuota((prev) => ({ ...prev, remainingManualCalls: 0 }));
          setModalInfo({
            title: '무료 API 호출 한도 안내',
            message: parsed.message || '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
            type: 'warning',
          });
          return;
        }
        if (parsed.char) setAiNewsText((prev) => prev + parsed.char);
        if (parsed.done) {
          setIsAiNewsStreaming(false);
          es.close();
          // [Antigravity-Comment] 분석 완료 시 백그라운드 웹푸시 알림 및 2음 차임벨 사운드 트리거
          sendMarketAnalysisPushNotification({
            title: '시황 분석이 끝났습니다',
            body: '수집된 증시 뉴스에 대한 Gemini AI 심층 시황 분석이 완료되었습니다.',
            url: '/#news',
          });
          if (parsed.quota) setAiQuota(parsed.quota);
          const remCalls = parsed.quota?.remainingManualCalls ?? Math.max(0, (aiQuota?.remainingManualCalls ?? 14) - 1);
          const maxCalls = parsed.quota?.manualDailyLimit ?? (aiQuota?.manualDailyLimit ?? 14);
          setModalInfo({
            title: '증시 뉴스 AI 심층 분석 완료',
            message: `수집된 증시 뉴스에 대한 Gemini AI 심층 시황 분석이 완료되었습니다.\n\n• 남은 금일 무료 API 호출 건수: ${remCalls} / ${maxCalls}회\n  (하루 전체 자동분석 예약 6회 제외)`,
            type: 'info',
          });
        }
      } catch {}
    };

    es.onerror = () => {
      setIsAiNewsStreaming(false);
      es.close();
    };
  };

  /**
   * [Antigravity-Comment] 긴급 실전 정지(Daily Kill-Switch) 수동 발동 핸들러
   * - 모든 신규 실전 매수(BUY)만 즉시 차단하며, 기존 실전 보유 포지션의 손절/익절 청산(SELL) 및 가상 아레나는 정상 유지됩니다.
   */
  const handleEmergencyKillSwitch = () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'danger',
      confirmText: '🚨 긴급 실전 정지 발동',
      title: '🚨 긴급 실전 정지(Kill-Switch) 발동 확인',
      message:
        '일일 실전 킬스위치(Daily Kill-Switch)를 즉시 발동하시겠습니까?\n\n' +
        '• 차단 범위: 모든 실전 봇·AI·수동 실전 신규 매수(BUY) 주문 즉시 전면 차단\n' +
        '• 보유 포지션 보호(Position Stickiness): 이미 보유 중인 REAL OPEN 포지션의 손절·익절·트레일링 스탑 감시 및 매도 청산(SELL)은 정상 유지됩니다.\n' +
        '• 가상 경쟁 아레나(Track A)는 영향 없이 계속 가동됩니다.\n\n' +
        '긴급 실전 정지를 발동하시겠습니까?',
      onConfirm: async () => {
        try {
          const res = await api.toggleRiskGuardKillSwitch('ACTIVATE', '대시보드 수동 긴급 실전 정지');
          if (res?.status) setRiskGuardStatus(res.status);
          else await fetchRiskGuardStatus();
          await fetchBots();
          setModalInfo({
            title: '🚨 긴급 실전 킬스위치 발동 완료',
            message: res?.message || '모든 실전 신규 매수가 전면 차단되었습니다.',
            type: 'warning',
          });
        } catch (err) {
          setModalInfo({ title: '킬스위치 발동 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 발동 중인 일일 실전 킬스위치 수동 해제 핸들러
   * - 해제 시 다음 스케줄러 틱부터 신규 실전 매수 게이트가 복구되고 연속 주문 에러 카운터가 0으로 초기화됩니다.
   */
  const handleReleaseKillSwitch = () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🔓 킬스위치 해제',
      title: '🔓 일일 실전 킬스위치 해제 확인',
      message:
        '발동 중인 일일 실전 킬스위치를 수동 해제하시겠습니까?\n\n' +
        `• 현재 발동 사유: ${riskGuardStatus?.killSwitch?.reason || '일일 실전 킬스위치 발동 중'}\n` +
        '• 해제 시 다음 스케줄러 틱부터 실전 신규 매수 게이트가 정상 복구되며 연속 주문 에러 카운터가 0으로 초기화됩니다.',
      onConfirm: async () => {
        try {
          const res = await api.toggleRiskGuardKillSwitch('DEACTIVATE', '대시보드 수동 해제');
          if (res?.status) setRiskGuardStatus(res.status);
          else await fetchRiskGuardStatus();
          await fetchBots();
          setModalInfo({
            title: '🔓 킬스위치 해제 완료',
            message: res?.message || '일일 실전 킬스위치가 안전하게 해제되었습니다.',
            type: 'success',
          });
        } catch (err) {
          setModalInfo({ title: '킬스위치 해제 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  // [Antigravity-Comment] 최초 실행 온보딩 상태 확인 전 로딩 표시 -> 미초기화 시 5단계 온보딩 마법사 -> 이후 보안 게이트 순으로 진입
  if (!onboardingChecked) {
    return (
      <div className="gate-screen">
        <div className="gate-card" style={{ textAlign: 'center' }}>
          <div className="gate-icon">🐳</div>
          <h1 className="gate-title">시스템 상태 확인 중...</h1>
          <p className="gate-desc">초기 설정 및 보안 세션을 점검하고 있습니다.</p>
        </div>
      </div>
    );
  }

  if (onboardingRequired) {
    return (
      <OnboardingWizard
        status={onboardingStatus}
        onCompleted={() => {
          setOnboardingRequired(false);
          setIsAuthenticated(true);
        }}
      />
    );
  }

  if (!isAuthenticated) {
    return <GateModal onAuthenticated={() => setIsAuthenticated(true)} />;
  }

  // ========================================================
  // [Antigravity-Comment] RENDER: MAIN APPLICATION (2:8 LAYOUT VIA styles.css)
  // ========================================================

  return (
    <div className="app-container">
      {/* [Antigravity-Comment] 좌측 20% 고정 사이드바 네비게이션 및 긴급 킬스위치/로그아웃 제어 */}
      <Header
        healthData={healthData}
        activeMenu={activeMenu}
        setActiveMenu={setActiveMenu}
        botsCount={bots?.length || 11}
        riskGuardStatus={riskGuardStatus}
        sseConnected={sseConnected}
        onEmergencyKillSwitch={handleEmergencyKillSwitch}
        onReleaseKillSwitch={handleReleaseKillSwitch}
        onLogout={() => {
          api.logoutGate().catch(() => {});
          clearGateSessionStorage();
          setIsAuthenticated(false);
        }}
      />

      {/* [Antigravity-Comment] 우측 80% 메인 대시보드 콘텐츠 영역 */}
      <main className="main-content">
        {/* API 조회 실패 에러 배너 + 재시도 버튼 */}
        {apiError && (
          <div
            style={{
              background: 'rgba(180, 83, 9, 0.2)',
              border: '1px solid rgba(251, 191, 36, 0.55)',
              borderRadius: '8px',
              padding: '10px 14px',
              marginBottom: '12px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              fontSize: '12.5px',
              color: '#fde68a',
            }}
          >
            <span>⚠️ {apiError}</span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ fontSize: '11px', padding: '4px 10px' }}
                onClick={() => {
                  setApiError(null);
                  fetchHealth();
                  fetchBots();
                  fetchTradesAndPositions();
                  fetchStats();
                }}
              >
                🔄 다시 시도
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ fontSize: '11px', padding: '4px 8px' }}
                onClick={() => setApiError(null)}
              >
                ✕
              </button>
            </div>
          </div>
        )}
        {/* [Antigravity-Comment] 전역 일일 실전 킬스위치 발동 시 상단에 상시 표시되는 긴급 경고 배너 */}
        {riskGuardStatus?.killSwitch?.active && (
          <div
            style={{
              background: 'linear-gradient(90deg, rgba(185, 28, 28, 0.92), rgba(153, 27, 27, 0.88))',
              border: '1px solid rgba(248, 113, 113, 0.85)',
              borderRadius: '10px',
              padding: '14px 18px',
              marginBottom: '16px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              boxShadow: '0 4px 18px rgba(220, 38, 38, 0.35)',
            }}
          >
            <div style={{ flex: 1, minWidth: '240px' }}>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>🚨 일일 실전 킬스위치 발동 중 — 신규 실전 매수 전면 차단</span>
              </div>
              <div style={{ fontSize: '12.5px', color: '#fecaca', marginTop: '4px', lineHeight: 1.45 }}>
                • 사유: <strong>{riskGuardStatus.killSwitch.reason || '일일 리스크 한도 도달 또는 수동 긴급 정지'}</strong>
                {riskGuardStatus.killSwitch.openPositionsCount > 0 && (
                  <span> · 기존 실전 보유 {riskGuardStatus.killSwitch.openPositionsCount}건은 손절/익절 책임 청산 정상 유지</span>
                )}
              </div>
            </div>
            <button
              type="button"
              className="btn-action success"
              style={{
                padding: '8px 14px',
                fontSize: '12.5px',
                fontWeight: 700,
                whiteSpace: 'nowrap',
                background: '#065f46',
                borderColor: '#34d399',
                color: '#ecfdf5',
              }}
              onClick={handleReleaseKillSwitch}
            >
              🔓 킬스위치 해제
            </button>
          </div>
        )}
        {/* [Antigravity-Comment] ========================================================
            MENU 1: 실전 매매 (선택된 1~3개 실전 봇 전용; 미지정 시 아레나 이동/상위 3개 자동 지정 온보딩 카드 표시)
            ======================================================== */}
        {(activeMenu === 'REAL_TRADING' || activeMenu === 'TRADING') && (() => {
          const selectedRealBots = bots.filter((b) => Number(b.is_real_selected) === 1);
          const currentRealBot = selectedRealBots.find((b) => b.bot_id === selectedBotId) || selectedRealBots[0];

          if (selectedRealBots.length === 0) {
            return (
              <div className="board-card" style={{ padding: '40px 24px', textAlign: 'center', borderColor: 'rgba(245, 158, 11, 0.4)', marginTop: '20px' }}>
                <div style={{ fontSize: '42px', marginBottom: '14px' }}>🎯</div>
                <h3 style={{ fontSize: '18px', color: '#f8fafc', marginBottom: '8px' }}>
                  실전 매매를 담당할 퀀트 봇(1~3개)을 먼저 선택해주세요
                </h3>
                <p style={{ color: '#94a3b8', fontSize: '13px', maxWidth: '580px', margin: '0 auto 22px auto', lineHeight: 1.6 }}>
                  11대 퀀트 알고리즘이 24시간 가상 경쟁 아레나에서 상시 모의 거래를 수행하고 있습니다.<br />
                  <strong>[⚡ 가상 경쟁 아레나]</strong> 탭에서 실시간 누적 수익률을 확인하신 후, 실전을 담당할 1~3개의 봇을 체크하여 확정해주세요.
                </p>
                <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
                  <button
                    className="btn-primary"
                    style={{ padding: '10px 24px', fontSize: '14px', fontWeight: 700 }}
                    onClick={() => setActiveMenu('VIRTUAL_ARENA')}
                  >
                    ⚡ 가상 경쟁 아레나로 이동하여 실전 봇 선택하기
                  </button>
                  {bots.length >= 3 && (
                    <button
                      className="btn-action success"
                      style={{ padding: '10px 20px', fontSize: '14px', fontWeight: 700 }}
                      onClick={() => handleSelectRealBots([bots[0].bot_id, bots[1].bot_id, bots[2].bot_id])}
                    >
                      👑 상위 3개 봇으로 자동 지정하기
                    </button>
                  )}
                </div>
              </div>
            );
          }

          return (
            <div>
              {/* [Antigravity-Comment] 상단 AI 한·미 시장 실시간 시황 분석 및 봇 진단 배너 */}
              <MarketBanner
                aiQuota={aiQuota}
                accountBalance={accountBalance}
                onQuotaUpdate={setAiQuota}
                onShowModal={setModalInfo}
                onRefreshAiDecisions={fetchAiDecisions}
              />

              {/* [Antigravity-Comment] 실전 계좌 자산 요약 및 배정 예산 바 */}
              <BudgetBar
                tradingModeFilter="REAL"
                setTradingModeFilter={() => {}}
                activeTradeMode="REAL"
                selectedBot={currentRealBot}
                accountBalance={accountBalance}
                onRefreshBalance={handleUserRefreshBalance}
              />

              {/* [Antigravity-Comment] 선택된 1~3개 실전 봇 탭 전환, 가동/중지 제어 및 주간 로테이션 컨트롤 카드 */}
              <BotCard
                bots={selectedRealBots}
                selectedBotId={currentRealBot?.bot_id}
                setSelectedBotId={setSelectedBotId}
                selectedBot={currentRealBot}
                onBotAction={handleBotAction}
                onRealToggle={handleRealToggle}
                weeklyRotation={weeklyRotation}
                isRotatingWeekly={isRotatingWeekly}
                onRotateWeeklyTopBots={handleRotateWeeklyTopBots}
                onToggleWeeklyAuto={handleToggleWeeklyAuto}
                positionsCount={
                  positions.filter(
                    (p) =>
                      p.bot_id === currentRealBot?.bot_id &&
                      p.trade_mode === 'REAL'
                  ).length
                }
                activeTradeMode="REAL"
              />

              {/* [Antigravity-Comment] AI LLM 판단 결과 & Python Core Executor 하이브리드 실행 보드 */}
              <HybridBoard
                aiDecisions={aiDecisions}
                latestAnalysis={latestAnalysis}
                aiQuota={aiQuota}
                isAiEvaluating={isAiEvaluating}
                onAiEvaluateAndTrade={handleAiEvaluateAndTrade}
              />

              {/* [Antigravity-Comment] 현재 보유 중인 실전 포지션 목록 및 즉시 청산(매도) 테이블 */}
              <PositionsTable
                positions={positions.filter((p) => p.trade_mode === 'REAL')}
                onSellPosition={handleSellPosition}
                activeTradeMode="REAL"
              />

              {/* [Antigravity-Comment] 선택된 실전 봇의 체결 및 실현 손익 내역 테이블 */}
              <TradesTable
                trades={trades.filter(
                  (t) => t.trade_mode === 'REAL' && t.bot_id === currentRealBot?.bot_id
                )}
                activeTradeMode="REAL"
                selectedBot={currentRealBot}
                bots={selectedRealBots}
                onSelectBot={(botId) => setSelectedBotId(botId)}
              />
            </div>
          );
        })()}

        {/* [Antigravity-Comment] ========================================================
            MENU 2: 가상 경쟁 아레나 (11대 퀀트 봇 24시간 모의 경쟁, 백테스팅 및 실전 봇 선출)
            ======================================================== */}
        {(activeMenu === 'VIRTUAL_ARENA' || activeMenu === 'LAB') && (
          <LabPanel
            bots={bots}
            selectedIds={arenaSelectedIds}
            setSelectedIds={setArenaSelectedIds}
            isSelecting={isSelectingRealBots}
            virtualPositions={positions.filter((p) => p.trade_mode === 'VIRTUAL')}
            virtualTrades={trades.filter((t) => t.trade_mode === 'VIRTUAL')}
            onSelectRealBots={handleSelectRealBots}
            weeklyRotation={weeklyRotation}
            isRotatingWeekly={isRotatingWeekly}
            onRotateWeeklyTopBots={handleRotateWeeklyTopBots}
            onToggleWeeklyAuto={handleToggleWeeklyAuto}
            onFastReplay={handleFastReplay}
            onResetVirtualAll={handleResetVirtualAll}
            isReplaying={isReplaying}
            replayResult={replayResult}
            onRefreshLeaderboard={handleUserRefreshLeaderboard}
          />
        )}

        {/* [Antigravity-Comment] ========================================================
            MENU 3: 통계 (실전 매매 전용 일/주/월별 수익률 통계; 탭 상태는 localStorage 'kis_stats_tab' 영속화)
            ======================================================== */}
        {activeMenu === 'STATS' && (
          <StatsPanel
            statsData={statsData}
            statsPeriodTab={statsPeriodTab}
            setStatsPeriodTab={(tab) => {
              setStatsPeriodTab(tab);
              localStorage.setItem('kis_stats_tab', tab);
            }}
            bots={bots}
          />
        )}

        {/* [Antigravity-Comment] ========================================================
            MENU 3-2: 해외 주식 배당 (키움 REST API 수동 증분 동기화 · 월별 추이 선그래프 · 50건 페이징 게시판)
            ======================================================== */}
        {activeMenu === 'OVERSEAS_DIVIDENDS' && (
          <OverseasDividendPanel />
        )}

        {/* [Antigravity-Comment] ========================================================
            MENU 4: 증시뉴스 & 공시 (검색/감성태그/기간 필터링 및 AI 심층 시황 분석)
            ======================================================== */}
        {activeMenu === 'NEWS' && (
          <NewsPanel
            newsList={newsList}
            newsCounts={newsCounts}
            newsPagination={newsPagination}
            newsQuery={newsQuery}
            setNewsQuery={setNewsQuery}
            selectedTag={selectedTag}
            setSelectedTag={setSelectedTag}
            startDate={startDate}
            setStartDate={setStartDate}
            endDate={endDate}
            setEndDate={setEndDate}
            onFetchNews={fetchNews}
            onRefreshNews={async () => {
              try {
                await api.refreshNews();
                await fetchNews(1);
                setModalInfo({
                  title: '증시 뉴스 최신화 완료',
                  message: '국내외 주요 언론사의 실시간 증시 뉴스 및 공시 피드를 성공적으로 새로고침했습니다.',
                  type: 'info',
                });
              } catch (err) {
                setModalInfo({ title: '뉴스 갱신 실패', message: err.message, type: 'error' });
              }
            }}
            aiQuota={aiQuota}
            latestAnalysis={latestAnalysis}
            onQuotaUpdate={setAiQuota}
            onShowModal={setModalInfo}
            onRefreshAiDecisions={fetchAiDecisions}
          />
        )}

        {/* [Antigravity-Comment] ========================================================
            MENU 5: 설정 (예산 배분, 11대 봇 전략 파라미터 튜닝, API 키, 백업/복원, 리스크 가드)
            ======================================================== */}
        {activeMenu === 'SETTINGS' && (
          <SettingsPanel
            appVersion={healthData?.version || (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.7')}
            healthData={healthData}
            accountBalance={accountBalance}
            budgetSettings={budgetSettings}
            setBudgetSettings={setBudgetSettings}
            botRatios={botRatios}
            setBotRatios={setBotRatios}
            bots={bots}
            brokerConfig={brokerConfig}
            purchasePriority={purchasePriority}
            setPurchasePriority={setPurchasePriority}
            gatePasscodeMeta={gatePasscodeMeta}
            tunnelUrl={tunnelUrl}
            weeklyRotation={weeklyRotation}
            isRotatingWeekly={isRotatingWeekly}
            onRotateWeeklyTopBots={handleRotateWeeklyTopBots}
            onToggleWeeklyAuto={handleToggleWeeklyAuto}
            onSavePasscode={handleSaveGatePasscode}
            onSavePriority={handleSavePurchasePriority}
            onSaveBudget={handleSaveBudget}
            onSaveRealAllocation={handleSaveRealAllocation}
            onSaveBotConfig={handleSaveBotConfig}
            onResetBotConfig={handleResetBotConfig}
            onSaveKeys={handleSaveKeys}
            onExportBackup={handleExportBackup}
            onImportBackup={handleImportBackup}
            onGoToArena={() => setActiveMenu('VIRTUAL_ARENA')}
            onShowModal={setModalInfo}
            riskGuardStatus={riskGuardStatus}
            onRefreshRiskGuard={fetchRiskGuardStatus}
            onEmergencyKillSwitch={handleEmergencyKillSwitch}
            onReleaseKillSwitch={handleReleaseKillSwitch}
          />
        )}

        {/* [Antigravity-Comment] 4.3 푸터: 버전, Apache 2.0 라이선스 배지 및 투자 손실 법적 면책 조항 */}
        <footer className="app-footer">
          <div className="app-footer-top">
            <span className="app-footer-badge" style={{ borderColor: 'rgba(56, 189, 248, 0.4)', color: '#38bdf8' }}>
              v{healthData?.version || (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.7')}
            </span>
            <span className="app-footer-badge">
              License: Apache-2.0
            </span>
            <span>© 2026 autoStockTrader Dual-Track Autonomous Quant System</span>
          </div>
          <p className="app-footer-disclaimer">
            ⚠️ <strong>법적 면책 조항 (Disclaimer):</strong> 본 소프트웨어의 사용으로 발생하는 모든 투자 손실의 책임은 사용자 본인에게 있으며, 제작자는 투자 자문이나 수익을 보장하지 않습니다.
          </p>
        </footer>
      </main>

      {/* [Antigravity-Comment] 전역 알림/확인 모달 다이얼로그 */}
      <Modal modalInfo={modalInfo} onClose={() => setModalInfo(null)} />
    </div>
  );
}
