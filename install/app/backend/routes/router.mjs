import { reviewAnalyzer, antigravityAnalyzer, dailyAnalyzers } from '../services/review_codex.mjs';
import { readDailyReview } from '../services/daily_review.mjs';
import { strategyStats } from '../common/strategy_controls.mjs';
/**
 * [Antigravity-Comment]
 * 파일 역할: HTTP 요청을 파싱하고 CORS, 인증 게이트 검사 및 도메인별 컨트롤러 메서드로 분기하는 중앙 라우터.
 * 아키텍처 위치: backend/routes/router.mjs — node_server.mjs의 http.createServer 콜백에서 모든 요청을 위임받는다.
 * 주요 의존 모듈:
 * - ../controllers/*_controller.mjs (7개 도메인 컨트롤러: Health, Bot, Trade, Market, Ai, News, Settings)
 * - ../common/auth_session.mjs (CORS 헤더 생성 및 세션 쿠키/토큰 인증 검증)
 * - ../db/index.mjs (인증 시 DB 기반 게이트 패스코드 조회용 커넥션)
 * - ./router_helpers.mjs (표준 JSON 에러 응답 유틸)
 */
import { HealthController } from '../controllers/health_controller.mjs';
import { OnboardingController } from '../controllers/onboarding_controller.mjs';
import { BotController } from '../controllers/bot_controller.mjs';
import { TradeController } from '../controllers/trade_controller.mjs';
import { MarketController } from '../controllers/market_controller.mjs';
import { AiController } from '../controllers/ai_controller.mjs';
import { NewsController } from '../controllers/news_controller.mjs';
import { SettingsController } from '../controllers/settings_controller.mjs';
import { DividendController } from '../controllers/dividend_controller.mjs';
import { getDb } from '../db/index.mjs';
import { getCorsHeaders, isRequestAuthenticated } from '../common/auth_session.mjs';
import { parseJsonBody, sendError, sendJson } from './router_helpers.mjs';

/**
 * [Antigravity-Comment]
 * 역할: REST API 및 SSE 스트림 엔드포인트 라우팅을 담당하는 클래스.
 */
export class Router {
  /**
   * [Antigravity-Comment]
   * 역할: 라우터 인스턴스를 초기화하며 컨트롤러에 전달할 서비스 의존성을 주입받는다.
   * 매개변수: `{ newsService }` — 뉴스 수동 갱신(`/api/news/refresh`)에 사용할 NewsService 인스턴스.
   */
  constructor({ newsService }) {
    this.newsService = newsService;
  }

  /**
   * [Antigravity-Comment]
   * 역할: 단일 HTTP 요청을 처리한다. CORS Preflight 응답, 무인증 예외 엔드포인트 처리,
   *       전역 API 인증 게이트 검사, 경로/메서드 매칭 및 예외 처리(500)를 순차 수행한다.
   * 매개변수:
   * - req {http.IncomingMessage}: Node HTTP 요청 객체
   * - res {http.ServerResponse}: Node HTTP 응답 객체
   * 반환값: {Promise<*>} 컨트롤러 처리 완료 프로미스
   * 부수효과: `res.__corsHeaders`에 현재 요청의 CORS 헤더를 부착하여 하위 `sendJson` 헬퍼가 재사용하도록 한다.
   */
  async handleRequest(req, res) {
    // [Antigravity-Comment] 상대 경로 URL을 Host 헤더 기반 절대 URL로 파싱해 pathname과 searchParams를 추출
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method;
    const corsHeaders = getCorsHeaders(req);
    // [Antigravity-Comment] sendJson/sendError 및 SSE 응답에서 공통으로 사용할 수 있도록 응답 객체에 CORS 헤더 캐시
    res.__corsHeaders = corsHeaders;

    // CORS Preflight (동일 호스트 또는 허용된 Origin에만 허용)
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    try {
      // 1. Health & Gate Auth (세션 상태/로그인/로그아웃/헬스체크만 무인증 허용)
      // [Antigravity-Comment] 로그인 화면 진입 전 상태 확인 및 게이트 로그인 수행을 위해 아래 4개 경로만 인증 검사 전에 처리
      if (pathname === '/api/health' && method === 'GET') {
        return await HealthController.getHealth(req, res);
      }
      if (pathname === '/api/auth/session' && method === 'GET') {
        return HealthController.getSession(req, res);
      }
      if (pathname === '/api/auth/gate' && method === 'POST') {
        return await HealthController.postGate(req, res);
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        return HealthController.postLogout(req, res);
      }
      if (pathname === '/api/onboarding/status' && method === 'GET') {
        return OnboardingController.getStatus(req, res);
      }
      if (pathname === '/api/onboarding/complete' && method === 'POST') {
        return await OnboardingController.postComplete(req, res);
      }

      // 전역 백엔드 API 인증 게이트 (프록시 경유 시에도 모든 /api/* 엔드포인트 인증 필수)
      // [Antigravity-Comment] 위 공개 경로를 제외한 모든 `/api/*` 요청은 서명된 세션 쿠키/토큰이 유효해야 통과한다.
      if (pathname.startsWith('/api/')) {
        const authed = isRequestAuthenticated(req, getDb());
        if (!authed) {
          return sendError(res, 401, '인증이 필요합니다. 입장 코드를 입력해주세요.');
        }
      }

      // 1-2. Authenticated Observability & Realtime SSE Stream
      // [Antigravity-Comment] 시스템 메트릭(JSON/Prometheus) 및 대시보드 실시간 이벤트 푸시(SSE)
      if (pathname === '/api/metrics' && method === 'GET') {
        return HealthController.getMetrics(req, res, urlObj);
      }
      if (pathname === '/api/events/stream' && method === 'GET') {
        return HealthController.getEventStream(req, res);
      }

      // 2. Settings & Budget
      // [Antigravity-Comment] 시스템 환경설정, 브로커 API 키, 예산 배분 및 JSON 백업 내보내기/복원
      if (pathname === '/api/system/settings' && method === 'GET') {
        return SettingsController.getSettings(req, res);
      }
      if (pathname === '/api/system/settings' && method === 'POST') {
        return await SettingsController.postSettings(req, res);
      }
      if (pathname === '/api/budget/settings' && method === 'GET') {
        return await SettingsController.getBudgetSettings(req, res);
      }
      if (pathname === '/api/budget/settings' && method === 'POST') {
        return await SettingsController.postBudgetSettings(req, res);
      }
      if (pathname === '/api/budget/real-allocation' && method === 'POST') {
        return await SettingsController.postRealAllocation(req, res);
      }
      if (pathname === '/api/backup/export' && method === 'GET') {
        return SettingsController.exportBackup(req, res);
      }
      if (pathname === '/api/backup/import' && method === 'POST') {
        return await SettingsController.importBackup(req, res);
      }

      // 3. Bots
      // [Antigravity-Comment] 자동매매 봇 목록/성과 조회, 주간 전략군 로테이션, 실전/가상 전환, 수동 매매 및 전략 파라미터 제어
      if (pathname === '/api/bots' && method === 'GET') {
        return BotController.getBots(req, res);
      }
      if (pathname === '/api/bots/weekly-rotation-status' && method === 'GET') {
        return BotController.getWeeklyRotationStatus(req, res);
      }
      if (pathname === '/api/bots/rotate-weekly-top' && method === 'POST') {
        return await BotController.postRotateWeeklyTop(req, res);
      }
      if (pathname === '/api/bots/weekly-rotation-toggle' && method === 'POST') {
        return await BotController.postWeeklyRotationToggle(req, res);
      }
      if (pathname === '/api/bots/select-real' && method === 'POST') {
        return await BotController.postSelectReal(req, res);
      }
      if (pathname.match(/^\/api\/bots\/([^/]+)\/real-toggle$/) && method === 'POST') {
        const botId = pathname.split('/')[3];
        return await BotController.postRealToggle(req, res, botId);
      }
      if (pathname.match(/^\/api\/bots\/([^/]+)\/action$/) && method === 'POST') {
        const botId = pathname.split('/')[3];
        return await BotController.postAction(req, res, botId);
      }
      // [Antigravity-Comment] 전체 가상 봇 일괄 초기화 요청은 botId='all'로 postAction에 위임
      if (pathname === '/api/bots/reset-virtual-all' && method === 'POST') {
        return await BotController.postAction(req, res, 'all');
      }
      if (pathname.match(/^\/api\/bots\/([^/]+)\/virtual-trade$/) && method === 'POST') {
        const botId = pathname.split('/')[3];
        return await BotController.postTrade(req, res, botId);
      }
      if (pathname.match(/^\/api\/bots\/([^/]+)\/config$/) && method === 'POST') {
        // [Antigravity-Comment] URL 인코딩된 botId(특수문자/공백 포함 가능) 복원
        const botId = decodeURIComponent(pathname.split('/')[3]);
        return await BotController.postConfig(req, res, botId);
      }
      if (pathname === '/api/bots/reset-config' && method === 'POST') {
        return await BotController.postResetConfig(req, res);
      }
      if (pathname.match(/^\/api\/bots\/([^/]+)\/update$/) && method === 'POST') {
        const botId = pathname.split('/')[3];
        return await BotController.postUpdate(req, res, botId);
      }
      if (pathname.match(/^\/api\/bots\/([^/]+)\/promote$/) && method === 'POST') {
        const botId = pathname.split('/')[3];
        return BotController.postPromote(req, res, botId);
      }

      // 4. Trades & Positions & Performance
      // [Antigravity-Comment] 체결 내역, 보유 포지션, 기간별 통계, 리더보드, 백테스트/리플레이 및 기본 킬스위치 조회/초기화
      if (pathname === '/api/trades' && method === 'GET') {
        return TradeController.getTrades(req, res, urlObj);
      }
      if (pathname === '/api/positions' && method === 'GET') {
        return await TradeController.getPositions(req, res, urlObj);
      }
      if (pathname === '/api/stats' && method === 'GET') {
        return await TradeController.getStats(req, res, urlObj);
      }
      if (pathname === '/api/stats/monthly-assets' && method === 'GET') {
        return await TradeController.getMonthlyAssets(req, res);
      }
      if (method === 'POST' && ['/api/daily-reviews/codex', '/api/daily-reviews/antigravity'].includes(pathname)) {
        const action = req.headers['x-daily-review'];
        if (!['analyze', 'ask'].includes(action) ||
            (req.headers.origin && req.headers['sec-fetch-site'] !== 'same-origin' && !corsHeaders['Access-Control-Allow-Origin'])) {
          return sendError(res, 403, '허용되지 않은 분석 요청입니다.');
        }
        const date = urlObj.searchParams.get('date');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(res, 400, '점검일 형식 오류');
        const db = getDb();
        const { report } = readDailyReview(db, date);
        if (!report) return sendError(res, 404, '해당 점검일의 보고서가 없습니다.');
        const analyzer = pathname.endsWith('/antigravity') ? antigravityAnalyzer : reviewAnalyzer;
        const result = action === 'ask'
          ? analyzer.ask(db, report, (await parseJsonBody(req)) || {})
          : analyzer.start(db, report, req.headers['x-previous-completion']);
        if (result.state === 'invalid') return sendError(res, 400, '질문은 1~2,000자로 입력해 주세요.');
        if (result.state === 'stale') return sendError(res, 409, '최신 리포트와 문답을 새로고침해 주세요.');
        if (result.state === 'busy') return sendError(res, 409, '이 도구로 다른 요청을 처리하고 있습니다.');
        return sendJson(res, result.state === 'running' ? 202 : 200, result, { 'Cache-Control': 'no-store' });
      }
      if (pathname === '/api/daily-reviews' && method === 'GET') {
        const date = urlObj.searchParams.get('date');
        if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(res, 400, '점검일 형식 오류');
        const data = readDailyReview(getDb(), date);
        if (data.report) {
          data.automatic = Object.keys(dailyAnalyzers);
          data.analysis = reviewAnalyzer.status(getDb(), data.report.date);
          data.antigravity = antigravityAnalyzer.status(getDb(), data.report.date);
        }
        if (date && !data.report) return sendError(res, 404, '해당 점검일의 보고서가 없습니다.');
        return sendJson(res, 200, data, { 'Cache-Control': 'no-store' });
      }
      if (pathname === '/api/performance/strategy-stats' && method === 'GET') {
        return sendJson(res, 200, strategyStats(getDb()));
      }
      if (pathname === '/api/performance/leaderboard' && method === 'GET') {
        return TradeController.getLeaderboard(req, res);
      }
      if (pathname === '/api/performance/fast-replay' && method === 'POST') {
        return await TradeController.postFastReplay(req, res);
      }
      if (pathname === '/api/performance/walk-forward' && method === 'POST') {
        return await TradeController.postWalkForward(req, res);
      }
      if (pathname === '/api/risk/kill-switch' && method === 'GET') {
        return TradeController.getKillSwitch(req, res);
      }
      if (pathname === '/api/risk/kill-switch/reset' && method === 'POST') {
        return await TradeController.postResetKillSwitch(req, res);
      }

      // 4-2. Pre-Trade Risk Guard & Daily Kill-Switch Control API
      // [Antigravity-Comment] 사전 매매 안전 방화벽(Pre-Trade Guard) 한도 설정, 킬스위치 발동/해제, 종목 쿨다운 해제 및 브로커 계좌 대사
      if (pathname === '/api/risk-guard/status' && method === 'GET') {
        return await SettingsController.getRiskGuardStatus(req, res);
      }
      if (pathname === '/api/risk-guard/settings' && method === 'POST') {
        return await SettingsController.postRiskGuardSettings(req, res);
      }
      if (pathname === '/api/risk-guard/kill-switch' && method === 'POST') {
        return await SettingsController.postRiskGuardKillSwitch(req, res);
      }
      if (pathname.match(/^\/api\/risk-guard\/cooldowns\/([^/]+)$/) && method === 'DELETE') {
        const symbol = pathname.split('/')[4];
        return await SettingsController.deleteRiskGuardCooldown(req, res, symbol);
      }
      if (pathname === '/api/risk-guard/reconcile' && method === 'POST') {
        return await SettingsController.postRiskGuardReconcile(req, res);
      }

      // 5. Market & Balance
      // [Antigravity-Comment] 매매 후보 종목 목록 및 실전(토스)+가상 계좌 잔고 통합 조회
      if (pathname === '/api/stocks/candidates' && method === 'GET') {
        return MarketController.getCandidates(req, res);
      }
      if (pathname === '/api/account/balance' && method === 'GET') {
        return await MarketController.getAccountBalance(req, res);
      }

      // 6. AI LLM Decisions & Streams
      // [Antigravity-Comment] Gemini/Ollama 기반 시황 브리핑, 뉴스 분석, 쿼터 조회, 매매 의사결정 및 SSE 스트리밍
      if (pathname === '/api/ai/briefing' && method === 'GET') {
        return AiController.getBriefing(req, res);
      }
      if (pathname === '/api/ai/quota' && method === 'GET') {
        return AiController.getQuota(req, res);
      }
      if (pathname === '/api/ai/save-key' && method === 'POST') {
        return await AiController.postSaveKey(req, res);
      }
      if (pathname === '/api/ai/analyze' && method === 'POST') {
        return await AiController.postAnalyze(req, res);
      }
      if (pathname === '/api/ai/stream-analyze' && (method === 'POST' || method === 'GET')) {
        return await AiController.streamAnalyze(req, res);
      }
      if (pathname === '/api/ai/decisions' && method === 'GET') {
        return AiController.getDecisions(req, res, urlObj);
      }
      if (pathname === '/api/ai/evaluate-and-trade' && method === 'POST') {
        return await AiController.postEvaluateAndTrade(req, res);
      }
      if (pathname === '/api/ai/stream-briefing' && method === 'GET') {
        return await AiController.streamBriefing(req, res);
      }
      if (pathname === '/api/ai/stream-news-analyze' && method === 'GET') {
        return await AiController.streamNewsAnalyze(req, res);
      }

      // 7. News
      // [Antigravity-Comment] 저장된 주식 뉴스 검색/감성 통계 조회 및 즉시 크롤링 갱신 트리거
      if (pathname === '/api/news' && method === 'GET') {
        return NewsController.getNews(req, res, urlObj);
      }
      if (pathname === '/api/news/refresh' && method === 'POST') {
        return await NewsController.postRefresh(req, res, this.newsService);
      }

      // 8. Overseas Stock Dividends
      // [Antigravity-Comment] 키움 REST API 기반 해외주식 배당 이력 조회(DB 전용 50건 페이징·월별 추이·티커별 회수율) 및 수동 증분 동기화
      if (pathname === '/api/dividends' && method === 'GET') {
        return DividendController.getDividends(req, res, urlObj);
      }
      if (pathname === '/api/dividends/monthly' && method === 'GET') {
        return DividendController.getMonthly(req, res, urlObj);
      }
      if (pathname === '/api/dividends/sync' && method === 'POST') {
        return await DividendController.postSync(req, res);
      }
      if (pathname === '/api/dividends/tickers' && method === 'GET') {
        return DividendController.getTickerBoard(req, res, urlObj);
      }
      if (pathname.match(/^\/api\/dividends\/tickers\/([^/]+)\/purchases$/) && method === 'GET') {
        const ticker = decodeURIComponent(pathname.split('/')[4]);
        return DividendController.getTickerPurchases(req, res, ticker);
      }
      if (pathname.match(/^\/api\/dividends\/tickers\/([^/]+)\/purchases$/) && method === 'POST') {
        const ticker = decodeURIComponent(pathname.split('/')[4]);
        return await DividendController.postTickerPurchase(req, res, ticker);
      }
      if (pathname.match(/^\/api\/dividends\/purchases\/([^/]+)$/) && method === 'DELETE') {
        const id = decodeURIComponent(pathname.split('/')[4]);
        return await DividendController.deletePurchase(req, res, id);
      }

      // 404
      // [Antigravity-Comment] 매칭되는 라우트가 없을 경우 404 JSON 에러 응답
      return sendError(res, 404, `Endpoint ${method} ${pathname} not found`);
    } catch (err) {
      if (err.code === 'GATE_UNAVAILABLE') return sendError(res, 503, err.message);
      // [Antigravity-Comment] 컨트롤러에서 미처 잡지 못한 비동기 예외의 최후 안전망
      console.error(`[Router Error] ${method} ${pathname}:`, err);
      return sendError(res, 500, err.message || '서버 내부 오류가 발생했습니다.');
    }
  }
}
