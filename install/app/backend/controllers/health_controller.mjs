/**
 * [Antigravity-Comment]
 * 파일 역할: 시스템 헬스체크, 메트릭(JSON/Prometheus), 실시간 SSE 스트림 연결 및 게이트 패스코드 인증/로그아웃 컨트롤러.
 * 아키텍처 위치: backend/controllers/health_controller.mjs — `/api/health`, `/api/metrics`, `/api/events/stream`, `/api/auth/*` 라우트를 처리한다.
 * 주요 의존 모듈:
 * - ../services/market_service.mjs (키움/토스 API 헬스 및 시장 레짐 상태 조회)
 * - ../db/index.mjs (시장 레짐 필터 테이블 및 게이트 패스코드 조회)
 * - ../config/version.mjs, ../config/env.mjs (앱 버전 및 Ollama 설정)
 * - ../common/metrics_collector.mjs (메트릭 스냅샷, Prometheus 포맷 변환, Python 워커 상태 체크)
 * - ../common/event_bus.mjs (대시보드 SSE 구독 등록)
 * - ../common/auth_session.mjs (브루트포스 Rate Limit, 타이밍 안전 패스코드 검증, 서명 세션 토큰 및 쿠키 헤더 생성)
 */
import { MarketService } from '../services/market_service.mjs';
import { getDb } from '../db/index.mjs';
import { sendJson, sendError, parseJsonBody } from '../routes/router_helpers.mjs';
import { isOnboardingInitialized } from './onboarding_controller.mjs';
import { APP_VERSION } from '../config/version.mjs';
import { env } from '../config/env.mjs';
import { metricsCollector } from '../common/metrics_collector.mjs';
import { dashboardEventBus } from '../common/event_bus.mjs';
import { getCorsHeaders } from '../common/auth_session.mjs';
import {
  buildSessionCookieHeader,
  checkAuthRateLimit,
  clearAuthFailures,
  createSignedSessionToken,
  getClientIpForAuth,
  getEffectiveGatePasscode,
  isRequestAuthenticated,
  parseRequestCookies,
  recordAuthFailure,
  revokeSessionToken,
  SESSION_COOKIE_NAME,
  todayKstDateString,
  verifyGatePasscode,
} from '../common/auth_session.mjs';

/**
 * [Antigravity-Comment]
 * 역할: 관측성(Health/Metrics/SSE) 및 게이트 인증 관련 엔드포인트 핸들러 클래스.
 */
export class HealthController {
  /**
   * [Antigravity-Comment]
   * 역할: 로컬 Ollama LLM 서버의 활성화 여부 및 실제 HTTP 연결 가능 상태를 점검한다.
   * 매개변수: 없음.
   * 반환값: {Promise<{enabled: boolean, url: string, reachable: boolean, model: string}>}
   * 참고: 헬스체크 전체 응답 지연을 막기 위해 1500ms(1.5초) 타임아웃 내에 `/api/tags` 응답 여부를 확인한다.
   */
  static async checkOllamaHealth() {
    const enabled = env.USE_LOCAL_OLLAMA_NEWS === true;
    const url = String(env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const model = String(env.OLLAMA_NEWS_MODEL || 'qwen3-news');
    let reachable = false;

    if (enabled && url) {
      try {
        const resp = await fetch(`${url}/api/tags`, {
          method: 'GET',
          signal: AbortSignal.timeout(1500),
        });
        reachable = Boolean(resp && resp.ok);
      } catch (_) {
        // [Antigravity-Comment] Ollama 서버 오프라인/타임아웃 시 예외를 전파하지 않고 reachable=false로 보고
        reachable = false;
      }
    }

    return {
      enabled,
      url,
      reachable,
      model,
    };
  }

  /**
   * [Antigravity-Comment]
   * 역할: 증권사 API(키움/토스), 로컬 Ollama, 시장 레짐, DB 연결(PostgreSQL/SQLite), Python 워커 상태를 종합 반환한다.
   * (`GET /api/health` — 무인증 허용 엔드포인트)
   */
  static async getHealth(req, res) {
    // [Antigravity-Comment] 마켓 헬스체크와 Ollama 헬스체크를 병렬 실행하여 응답 대기 시간 단축
    const [health, ollama] = await Promise.all([
      MarketService.getHealth(),
      HealthController.checkOllamaHealth(),
    ]);
    const db = getDb();
    const filterRow = db ? db.prepare("SELECT * FROM market_regime_filter WHERE id = 1").get() : null;

    return sendJson(res, 200, {
      ok: true,
      version: APP_VERSION,
      service: 'autoStockTrader',
      architecture: '국내(키움 실시간 시세) · 미국(토스 실시간 시세) ⨉ Local Ollama / Gemini LLM ⨉ Python/토스(소수점 매매)',
      hybridModel: {
        domesticQuotes: 'Kiwoom Open API (국내 실시간 호가/시세)',
        usQuotes: 'Toss Securities Open API (미국 0초 지연 실시간 시세 & 환율)',
        llmEngine: ollama.enabled
          ? `Local Ollama (${ollama.model}) + Google Gemini Fallback`
          : 'Google Gemini (News/Catalyst AI Inference)',
        pythonExecutor: 'Python Core Toss Executor (Fractional & Unit Orders)',
        fractionalTrading: true,
      },
      uptime: process.uptime(),
      kiwoomHealth: health.kiwoomHealth,
      tossHealth: health.tossHealth,
      ollama,
      apiHealth: health.kiwoomHealth, // backward compatible
      marketStatus: health.marketStatus,
      marketRegime: health.regimeInfo,
      marketRegimeFilter: filterRow || null,
      dbType: db?.dbConfig?.type || 'sqlite',
      pgConnected: db?.dbConfig?.type === 'postgres',
      pgLocation: db?.dbConfig?.type === 'postgres'
        ? (db.dbConfig.location || (db.dbConfig.host === (process.env.LOCAL_PG_HOST || '127.0.0.1') ? 'local' : 'outer'))
        : 'sqlite',
      pythonWorker: metricsCollector.checkPythonWorkerHealth(),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 런타임 성능/주문/에러 메트릭을 JSON 또는 Prometheus Exposition 포맷(`?format=prometheus`)으로 반환한다.
   * (`GET /api/metrics`)
   */
  static getMetrics(req, res, urlObj) {
    const format = String(urlObj?.searchParams?.get('format') || 'json').toLowerCase();
    if (format === 'prometheus') {
      const corsHeaders = res.__corsHeaders || getCorsHeaders(req);
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...corsHeaders,
      });
      res.end(metricsCollector.toPrometheusText());
      return;
    }
    return sendJson(res, 200, metricsCollector.getSnapshot());
  }

  /**
   * [Antigravity-Comment]
   * 역할: 대시보드 클라이언트를 실시간 이벤트 버스(`dashboardEventBus`)의 SSE 구독자로 연결한다.
   * (`GET /api/events/stream`)
   * 참고: Keep-Alive 유지를 위해 25000ms(25초) 주기로 하트비트 코멘트를 전송한다.
   */
  static getEventStream(req, res) {
    const corsHeaders = res.__corsHeaders || getCorsHeaders(req);
    dashboardEventBus.attachSseResponse(req, res, { corsHeaders, heartbeatMs: 25000 });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 현재 요청의 세션 인증 여부와 KST 기준 오늘 날짜를 확인한다. (`GET /api/auth/session`)
   */
  static getSession(req, res) {
    const db = getDb();
    const authenticated = isRequestAuthenticated(req, db);
    const onboardingRequired = !isOnboardingInitialized(db);
    return sendJson(res, 200, {
      ok: true,
      authenticated,
      onboardingRequired,
      kst_date: todayKstDateString(),
    });
  }

  /**
   * [Antigravity-Comment]
   * 역할: Max-Age=0 쿠키를 발급하여 브라우저의 인증 세션 쿠키를 만료(로그아웃)시킨다. (`POST /api/auth/logout`)
   */
  static postLogout(req, res) {
    try {
      const cookies = parseRequestCookies(req);
      const cookieToken = cookies[SESSION_COOKIE_NAME];
      const headerToken = String(req?.headers?.['x-auth-token'] || '').trim();
      if (cookieToken) revokeSessionToken(cookieToken);
      if (headerToken) revokeSessionToken(headerToken);
    } catch (_) {}
    return sendJson(
      res,
      200,
      { success: true, authenticated: false, message: '로그아웃되었습니다.' },
      { 'Set-Cookie': buildSessionCookieHeader(req, '', 0) }
    );
  }

  /**
   * [Antigravity-Comment]
   * 역할: 입장 코드(passcode)를 검증하여 HMAC 서명 세션 토큰 및 HttpOnly 쿠키를 발급한다. (`POST /api/auth/gate`)
   * 보안 로직:
   * 1. 클라이언트 IP 기반 로그인 실패 횟수 제한(Rate Limit) 검사 -> 차단 시 429 + Retry-After 반환.
   * 2. 타이밍 공격을 방지하기 위해 `timingSafeEqualText`로 상수 시간 비교 수행.
   * 3. 성공 시 실패 카운트 초기화 및 24시간(86400초) 유효 세션 토큰/쿠키 발급; 실패 시 남은 시도 횟수 감소 및 401 반환.
   */
  static async postGate(req, res) {
    const clientIp = getClientIpForAuth(req);
    const rateLimit = checkAuthRateLimit(clientIp);
    if (rateLimit.blocked) {
      const waitMin = Math.ceil(rateLimit.retryAfterSec / 60);
      return sendError(
        res,
        429,
        `로그인 시도 횟수 초과로 일시 차단되었습니다. 약 ${waitMin}분 후 다시 시도해주세요.`,
        { 'Retry-After': String(rateLimit.retryAfterSec) }
      );
    }

    const { passcode } = await parseJsonBody(req);
    const db = getDb();
    const expectedPasscode = getEffectiveGatePasscode(db);
    const inputCode = String(passcode || '').trim();

    if (inputCode && verifyGatePasscode(inputCode, expectedPasscode)) {
      clearAuthFailures(clientIp);
      const now = Date.now();
      const authDate = todayKstDateString(new Date(now));
      // [Antigravity-Comment] 세션 유효 기간: 24시간(밀리초 단위 및 쿠키 Max-Age 86400초)
      const expiresIn = 24 * 60 * 60 * 1000;
      const token = createSignedSessionToken(expectedPasscode);

      return sendJson(
        res,
        200,
        {
          success: true,
          authTime: now,
          authDate,
          expiresIn,
          expiresAt: now + expiresIn,
        },
        { 'Set-Cookie': buildSessionCookieHeader(req, token, 86400) }
      );
    }

    // [Antigravity-Comment] 인증 실패 기록 누적(연속 실패 시 15분 차단)
    const failRec = recordAuthFailure(clientIp);
    const failMsg =
      failRec.remaining > 0
        ? `입장 코드가 올바르지 않습니다. (남은 시도 ${failRec.remaining}회)`
        : '입장 코드 오류 누적으로 15분간 접속이 제한됩니다.';
    return sendError(res, 401, failMsg);
  }
}
