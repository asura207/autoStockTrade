/**
 * [Antigravity-Comment]
 * 파일 역할: 시스템 최초 실행(First-Run) 여부 판별 및 Step-by-Step 초기 설정 온보딩 마법사 API 컨트롤러.
 * 아키텍처 위치: backend/controllers/onboarding_controller.mjs — `/api/onboarding/status`, `/api/onboarding/complete` 라우트를 처리한다.
 * 보안 원칙:
 * - `GET /api/onboarding/status`는 초기화 완료 여부와 런타임 상태(Docker/DB/Python 워커)만 반환하며 민감 정보는 일절 노출하지 않는다.
 * - `POST /api/onboarding/complete`는 시스템이 아직 초기화되지 않은 최초 1회(`!isOnboardingInitialized(db)`)에만 허용되며,
 *   초기화 완료 이후 모든 호출은 403 Forbidden으로 원천 차단하여 비인가 설정 덮어쓰기를 방지한다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../db/index.mjs';
import {
  BROKER_CONFIG_PATH,
  PROJECT_ROOT,
  clearEnvOverrides,
  env,
} from '../config/env.mjs';
import { APP_VERSION } from '../config/version.mjs';
import { metricsCollector } from '../common/metrics_collector.mjs';
import { BotService } from '../services/bot_service.mjs';
import {
  buildSessionCookieHeader,
  createSignedSessionToken,
  hashGatePasscode,
  todayKstDateString,
} from '../common/auth_session.mjs';
import { sendJson, sendError, parseJsonBody } from '../routes/router_helpers.mjs';

const PLACEHOLDER_CREDENTIAL_RE = /^(?:your[_-].+|sample[_-].+|example[_-].+|placeholder.*|12345678|<.+>|•+)$/i;
let onboardingCompleteInFlight = false;

/**
 * API 키/시크릿/계좌번호가 비어 있거나 예시용 더미 플레이스홀더인지 판별한다.
 */
export function isPlaceholderCredential(val) {
  const trimmed = String(val ?? '').trim();
  if (!trimmed) return true;
  return PLACEHOLDER_CREDENTIAL_RE.test(trimmed);
}

/**
 * 더미 플레이스홀더를 제거한 순수 입력 문자열을 반환한다.
 */
export function sanitizeCredentialInput(val) {
  const trimmed = String(val ?? '').trim();
  if (!trimmed || PLACEHOLDER_CREDENTIAL_RE.test(trimmed)) return '';
  return trimmed;
}

/**
 * `.env` 파일이 존재하는 경우 지정된 키를 안전하게 동기화(0o600 권한)한다.
 */
function syncDotEnvIfPresent(projectRoot, updates = {}) {
  const entries = Object.entries(updates).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return;

  for (const [key, val] of entries) {
    process.env[key] = String(val);
  }

  const envPath = path.join(projectRoot, '.env');
  if (!fs.existsSync(envPath)) return;

  try {
    let envContent = fs.readFileSync(envPath, 'utf8');
    for (const [key, val] of entries) {
      const strVal = String(val);
      const lineRegex = new RegExp(`^${key}=.*$`, 'm');
      if (lineRegex.test(envContent)) {
        envContent = envContent.replace(lineRegex, `${key}=${strVal}`);
      } else {
        if (envContent.length > 0 && !envContent.endsWith('\n')) envContent += '\n';
        envContent += `${key}=${strVal}\n`;
      }
    }
    fs.writeFileSync(envPath, envContent, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(envPath, 0o600); } catch (_) {}
  } catch (_) {}
}

/**
 * 시스템이 이미 초기 설정(온보딩)을 완료했는지 여부를 판별한다.
 * 판별 우선순위:
 * 1. DB `system_settings` 테이블의 `onboarding_completed` 값 ('true' / 'false')
 * 2. 자동화 테스트 환경(`AUTOSTOCK_TEST_MODE=1`)에서는 명시적 강제 플래그가 없으면 완료 상태로 간주
 * 3. `config/.setup_completed` 또는 루트 `.setup_completed` 마커 파일 존재 여부
 * 4. `config/broker_config.json` 내 실제(비-플레이스홀더) API 키 등록 여부
 */
export function isOnboardingInitialized(dbInstance = null) {
  const db = dbInstance || getDb();

  if (db) {
    try {
      const row = db.prepare("SELECT value FROM system_settings WHERE key = 'onboarding_completed'").get();
      if (row && row.value === 'true') return true;
      if (row && row.value === 'false') return false;
    } catch (_) {}
  }

  if (process.env.AUTOSTOCK_TEST_MODE === '1' && process.env.AUTOSTOCK_TEST_FORCE_ONBOARDING !== '1') {
    return true;
  }

  const configMarker = path.join(PROJECT_ROOT, 'config', '.setup_completed');
  const rootMarker = path.join(PROJECT_ROOT, '.setup_completed');
  if (fs.existsSync(configMarker) || fs.existsSync(rootMarker)) {
    return true;
  }

  if (fs.existsSync(BROKER_CONFIG_PATH)) {
    try {
      const bConf = JSON.parse(fs.readFileSync(BROKER_CONFIG_PATH, 'utf8')) || {};
      if (bConf.onboarding_completed === true) return true;
      const hasRealKey =
        !isPlaceholderCredential(bConf.kiwoom?.app_key) ||
        !isPlaceholderCredential(bConf.toss?.api_key) ||
        !isPlaceholderCredential(bConf.gemini?.api_key);
      if (hasRealKey) return true;
    } catch (_) {}
  }

  return false;
}

export class OnboardingController {
  /**
   * GET /api/onboarding/status
   * 최초 실행 여부 및 Step 1 시스템/DB 상태 점검 정보를 반환한다.
   */
  static getStatus(req, res) {
    const db = getDb();
    const initialized = isOnboardingInitialized(db);
    const isDocker = process.env.DOCKER_ENV === 'true' || fs.existsSync('/.dockerenv');
    const defaultOllamaUrl = isDocker ? 'http://host.docker.internal:11434' : 'http://127.0.0.1:11434';

    return sendJson(res, 200, {
      ok: true,
      version: APP_VERSION,
      initialized,
      onboardingRequired: !initialized,
      environment: {
        isDocker,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        dbType: db?.dbConfig?.type || 'sqlite',
        pgConnected: db?.dbConfig?.type === 'postgres',
        pgDatabase: db?.dbConfig?.database || null,
        pythonWorker: metricsCollector.checkPythonWorkerHealth(),
        defaultOllamaUrl,
        defaultOllamaModel: 'qwen3-news',
        defaultRealBudget: 10000000,
        defaultVirtualSeedPerBot: 1000000,
      },
    });
  }

  /**
   * POST /api/onboarding/complete
   * 최초 실행 시 사용자가 Step-by-Step으로 입력한 설정을 검증·저장하고 인증 세션을 즉시 발급한다.
   */
  static async postComplete(req, res) {
    // 루프백(127.0.0.1 / ::1) 전용 제한 — LAN/외부 클라이언트 최초 온보딩 선점 차단
    const rawIp = String(req?.socket?.remoteAddress || '').trim();
    const isLoopback = rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1';
    if (!isLoopback) {
      return sendError(res, 403, '초기 온보딩 설정은 로컬 호스트(127.0.0.1)에서만 완료할 수 있습니다.');
    }

    if (onboardingCompleteInFlight) {
      return sendError(res, 409, '초기 온보딩 설정이 이미 진행 중입니다. 잠시 후 다시 확인해주세요.');
    }
    const expectedBootstrapToken = String(process.env.ONBOARDING_BOOTSTRAP_TOKEN || '').trim();
    if (expectedBootstrapToken) {
      const providedToken = String(req?.headers?.['x-onboarding-token'] || '').trim();
      if (!providedToken || providedToken !== expectedBootstrapToken) {
        return sendError(res, 403, '유효한 일회성 온보딩 부트스트랩 토큰(X-Onboarding-Token)이 필요합니다.');
      }
    }

    const db = getDb();
    if (isOnboardingInitialized(db)) {
      return sendError(
        res,
        403,
        '이미 초기 설정이 완료된 시스템입니다. 설정 변경은 로그인 후 [환경설정] 메뉴를 이용해주세요.'
      );
    }

    onboardingCompleteInFlight = true;
    try {
      return await OnboardingController._executeComplete(req, res, db);
    } finally {
      onboardingCompleteInFlight = false;
    }
  }

  static async _executeComplete(req, res, db) {
    if (isOnboardingInitialized(db)) {
      return sendError(
        res,
        403,
        '이미 초기 설정이 완료된 시스템입니다. 설정 변경은 로그인 후 [환경설정] 메뉴를 이용해주세요.'
      );
    }

    const body = await parseJsonBody(req);
    const nowIso = new Date().toISOString();
    const isDocker = process.env.DOCKER_ENV === 'true' || fs.existsSync('/.dockerenv');
    const defaultOllamaUrl = isDocker ? 'http://host.docker.internal:11434' : 'http://127.0.0.1:11434';

    // 1. 보안 게이트 패스코드 검증 (필수, 기본값 'coin' 금지)
    const gatePasscode = String(body?.security?.gate_passcode ?? '').trim();
    if (gatePasscode.length < 4) {
      return sendError(res, 400, '보안 게이트 입장 코드는 최소 4자 이상 입력해주세요.');
    }
    if (gatePasscode.toLowerCase() === 'coin') {
      return sendError(res, 400, '기본 입장 코드(coin)는 보안상 사용할 수 없습니다. 다른 코드를 입력해주세요.');
    }

    // 2. 증권사 API 키 정제 및 운영 모드 검증
    const requestedMode = String(body?.account_mode || 'VIRTUAL').toUpperCase() === 'REAL' ? 'REAL' : 'VIRTUAL';
    const kiwoomSkip = Boolean(body?.kiwoom?.skip);
    const tossSkip = Boolean(body?.toss?.skip);

    const kiwoomAppKey = kiwoomSkip ? '' : sanitizeCredentialInput(body?.kiwoom?.app_key);
    const kiwoomAppSecret = kiwoomSkip ? '' : sanitizeCredentialInput(body?.kiwoom?.app_secret);

    const tossApiKey = tossSkip ? '' : sanitizeCredentialInput(body?.toss?.api_key);
    const tossApiSecret = tossSkip ? '' : sanitizeCredentialInput(body?.toss?.api_secret);
    const tossAccountNo = tossSkip ? '' : sanitizeCredentialInput(body?.toss?.account_no).replace(/[^0-9]/g, '');

    if ((kiwoomAppKey && !kiwoomAppSecret) || (!kiwoomAppKey && kiwoomAppSecret)) {
      return sendError(res, 400, '키움증권 연동 시 App Key와 App Secret을 모두 입력하거나 건너뛰기를 선택해주세요.');
    }
    if ((tossApiKey || tossApiSecret || tossAccountNo) && !(tossApiKey && tossApiSecret && tossAccountNo)) {
      return sendError(res, 400, '토스증권 연동 시 API Key, API Secret, 계좌번호를 모두 입력하거나 건너뛰기를 선택해주세요.');
    }
    if (requestedMode === 'REAL' && !(tossApiKey && tossApiSecret && tossAccountNo)) {
      return sendError(res, 400, '실전 매매(REAL) 모드로 시작하려면 토스증권 API 키와 계좌번호를 입력해야 합니다. 키가 없다면 가상 매매(VIRTUAL) 모드를 선택해주세요.');
    }

    // 3. AI (Gemini / Local Ollama) 검증
    const geminiApiKey = sanitizeCredentialInput(body?.ai?.gemini_api_key);
    const useLocalOllama =
      body?.ai?.use_local_ollama_news !== undefined ? Boolean(body.ai.use_local_ollama_news) : true;
    const rawOllamaUrl = String(body?.ai?.ollama_base_url ?? '').trim().replace(/\/+$/, '');
    if (rawOllamaUrl) {
      try {
        const parsed = new URL(rawOllamaUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return sendError(res, 400, 'Ollama 서버 주소는 http:// 또는 https:// 로 시작해야 합니다.');
        }
      } catch (_) {
        return sendError(res, 400, `올바른 Ollama URL 형식이 아닙니다. (예: ${defaultOllamaUrl})`);
      }
    }
    const resolvedOllamaUrl = rawOllamaUrl || defaultOllamaUrl;
    const resolvedOllamaModel = String(body?.ai?.ollama_news_model || 'qwen3-news').trim() || 'qwen3-news';

    // 4. 알림 웹훅 설정 정제 (선택)
    const tgBotToken = sanitizeCredentialInput(body?.notifications?.telegram_bot_token);
    const tgChatId = sanitizeCredentialInput(body?.notifications?.telegram_chat_id);
    const discordWebhookUrl = sanitizeCredentialInput(body?.notifications?.discord_webhook_url);
    if (discordWebhookUrl) {
      try {
        const parsedHook = new URL(discordWebhookUrl);
        if (parsedHook.protocol !== 'https:' && parsedHook.protocol !== 'http:') {
          return sendError(res, 400, '디스코드 웹훅 URL 형식이 올바르지 않습니다.');
        }
      } catch (_) {
        return sendError(res, 400, '디스코드 웹훅 URL 형식이 올바르지 않습니다.');
      }
    }

    // 5. 초기 투자 예산 검증
    const realTotalBudgetRaw = Number(body?.budget?.real_total_budget ?? 10000000);
    const virtualSeedRaw = Number(body?.budget?.virtual_seed_per_bot ?? 1000000);
    if (!Number.isFinite(realTotalBudgetRaw) || realTotalBudgetRaw < 100000) {
      return sendError(res, 400, '실전 매매 총 예산은 최소 100,000원 이상이어야 합니다.');
    }
    if (!Number.isFinite(virtualSeedRaw) || virtualSeedRaw < 100000) {
      return sendError(res, 400, '가상 아레나 봇당 시드 머니는 최소 100,000원 이상이어야 합니다.');
    }
    const realTotalBudget = Math.round(realTotalBudgetRaw);
    const virtualSeedPerBot = Math.round(virtualSeedRaw);
    const virtualTotalBudget = virtualSeedPerBot * 11;

    // 6. config/broker_config.json 및 호환 파일 원자적 저장
    const configDir = path.join(PROJECT_ROOT, 'config');
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

    const brokerConfig = {
      onboarding_completed: true,
      onboarding_completed_at: nowIso,
      account_mode: requestedMode,
      kiwoom: {
        app_key: kiwoomAppKey,
        app_secret: kiwoomAppSecret,
        base_url: 'https://openapi.kiwoom.com',
      },
      toss: {
        api_key: tossApiKey,
        api_secret: tossApiSecret,
        account_no: tossAccountNo,
        base_url: 'https://openapi.tossinvest.com',
      },
      gemini: {
        api_key: geminiApiKey,
        model: 'gemini-2.5-flash',
        max_retry_wait_ms: 30000,
      },
      use_local_ollama_news: useLocalOllama,
      ollama_base_url: resolvedOllamaUrl,
      ollama_news_model: resolvedOllamaModel,
      ollama_timeout_ms: 25000,
      ollama_keep_alive: -1,
      gemini_max_retry_wait_ms: 30000,
      ollama: {
        use_local_ollama_news: useLocalOllama,
        base_url: resolvedOllamaUrl,
        model: resolvedOllamaModel,
        timeout_ms: 25000,
        keep_alive: -1,
      },
      real: {
        kiwoom_app_key: kiwoomAppKey,
        kiwoom_app_secret: kiwoomAppSecret,
        toss_api_key: tossApiKey,
        toss_api_secret: tossApiSecret,
        toss_account_no: tossAccountNo,
        gemini_api_key: geminiApiKey,
      },
      virtual: {
        kiwoom_app_key: kiwoomAppKey,
        kiwoom_app_secret: kiwoomAppSecret,
        toss_api_key: tossApiKey,
        toss_api_secret: tossApiSecret,
        toss_account_no: tossAccountNo,
        gemini_api_key: geminiApiKey,
      },
    };

    fs.writeFileSync(BROKER_CONFIG_PATH, JSON.stringify(brokerConfig, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try { fs.chmodSync(BROKER_CONFIG_PATH, 0o600); } catch (_) {}

    // 레거시 호환 파일 동기화 및 기존 캐시 토큰 제거
    try {
      const kisConfigPath = path.join(configDir, 'kis_config.json');
      const kisSync = {
        account_mode: requestedMode,
        real: {
          app_key: kiwoomAppKey,
          app_secret: kiwoomAppSecret,
          account_no: tossAccountNo,
          account_code: '01',
          base_url: 'https://api.kiwoom.com',
        },
        virtual: {
          app_key: kiwoomAppKey,
          app_secret: kiwoomAppSecret,
          account_no: tossAccountNo,
          account_code: '01',
          base_url: 'https://api.kiwoom.com',
        },
        gemini: {
          api_key: geminiApiKey,
          model: 'gemini-2.5-flash',
        },
      };
      fs.writeFileSync(kisConfigPath, JSON.stringify(kisSync, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(kisConfigPath, 0o600); } catch (_) {}

      if (geminiApiKey) {
        const stockConfigPath = path.join(configDir, 'stock_config.json');
        fs.writeFileSync(
          stockConfigPath,
          JSON.stringify({ gemini_api_key: geminiApiKey, gemini: { api_key: geminiApiKey, model: 'gemini-2.5-flash' } }, null, 2),
          { encoding: 'utf8', mode: 0o600 }
        );
        try { fs.chmodSync(stockConfigPath, 0o600); } catch (_) {}
      }

      const tossTokenPath = path.join(configDir, '.toss_token.json');
      if (fs.existsSync(tossTokenPath)) {
        fs.unlinkSync(tossTokenPath);
      }
    } catch (_) {}

    // 런타임 환경변수 동기화
    syncDotEnvIfPresent(PROJECT_ROOT, {
      GEMINI_API_KEY: geminiApiKey,
      USE_LOCAL_OLLAMA_NEWS: String(useLocalOllama),
      OLLAMA_BASE_URL: resolvedOllamaUrl,
      OLLAMA_NEWS_MODEL: resolvedOllamaModel,
      ...(tgBotToken ? { TELEGRAM_BOT_TOKEN: tgBotToken } : {}),
      ...(tgChatId ? { TELEGRAM_CHAT_ID: tgChatId } : {}),
      ...(discordWebhookUrl ? { DISCORD_WEBHOOK_URL: discordWebhookUrl } : {}),
    });
    clearEnvOverrides();
    env.USE_LOCAL_OLLAMA_NEWS = useLocalOllama;
    env.OLLAMA_BASE_URL = resolvedOllamaUrl;
    env.OLLAMA_NEWS_MODEL = resolvedOllamaModel;

    // 7. DB system_settings 저장 및 가상 봇 시드 머니 초기화
    const stmtSet = db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `);
    const hashedPasscode = hashGatePasscode(gatePasscode);
    stmtSet.run('gate_passcode', hashedPasscode, nowIso);
    stmtSet.run('real_total_budget', String(realTotalBudget), nowIso);
    stmtSet.run('virtual_seed_money', String(virtualSeedPerBot), nowIso);
    stmtSet.run('virtual_total_budget', String(virtualTotalBudget), nowIso);
    stmtSet.run('onboarding_completed', 'true', nowIso);
    stmtSet.run('onboarding_completed_at', nowIso, nowIso);
    if (tgBotToken) stmtSet.run('telegram_bot_token', tgBotToken, nowIso);
    if (tgChatId) stmtSet.run('telegram_chat_id', tgChatId, nowIso);
    if (discordWebhookUrl) stmtSet.run('discord_webhook_url', discordWebhookUrl, nowIso);

    try {
      await BotService.handleAction('all', 'RESET_VIRTUAL_ALL', virtualSeedPerBot);
    } catch (_) {}

    // 8. 영구 마커 파일 기록 (/app/config 볼륨 마운트 경로에 저장하여 컨테이너 재생성 시에도 유지)
    const setupMarkerPath = path.join(configDir, '.setup_completed');
    fs.writeFileSync(
      setupMarkerPath,
      JSON.stringify(
        {
          completed_at: nowIso,
          version: APP_VERSION,
          account_mode: requestedMode,
        },
        null,
        2
      ),
      { encoding: 'utf8', mode: 0o600 }
    );

    // 9. 설정한 패스코드로 즉시 인증 세션 쿠키 발급 (이중 로그인 불필요)
    const now = Date.now();
    const authDate = todayKstDateString(new Date(now));
    const expiresIn = 24 * 60 * 60 * 1000;
    const token = createSignedSessionToken(hashedPasscode);

    return sendJson(
      res,
      200,
      {
        ok: true,
        success: true,
        initialized: true,
        authTime: now,
        authDate,
        expiresIn,
        expiresAt: now + expiresIn,
        message: '초기 설정이 완료되었습니다. AutoStockTrader 대시보드로 진입합니다.',
      },
      { 'Set-Cookie': buildSessionCookieHeader(req, token, 86400) }
    );
  }
}
