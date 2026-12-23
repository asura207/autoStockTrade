import { aiHealth } from "../common/ai_health.mjs";
/**
 * [Antigravity-Comment]
 * 파일 역할: 시스템 환경설정, 증권사/LLM API 키 관리(.env 및 broker_config.json 동기화), 예산 배분,
 *            JSON 백업 내보내기/복원 및 Pre-Trade Risk Guard(사전 매매 방화벽·킬스위치·대사) 제어 컨트롤러.
 * 아키텍처 위치: backend/controllers/settings_controller.mjs — `/api/system/settings`, `/api/budget/*`,
 *                `/api/backup/*`, `/api/risk-guard/*` 라우트를 처리한다.
 * 주요 의존 모듈:
 * - node:fs, node:path (`.env`, `broker_config.json`, 레거시 설정 파일 및 `tunnel.log` 읽기/쓰기)
 * - ../db/index.mjs (`system_settings`, `bots`, `trades` 등 DB 조회/백업/복원)
 * - ../config/env.mjs (환경설정 해석기 및 Ollama keep_alive 검증/정규화 유틸)
 * - ../services/budget_service.mjs, ../services/bot_service.mjs, ../services/market_service.mjs
 * - ../common/pre_trade_guard.mjs (실전 주문 방화벽 한도·킬스위치·종목 쿨다운·계좌 대사)
 * - ../common/auth_session.mjs (게이트 패스코드 변경 시 새 세션 쿠키 재발급)
 */
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../db/index.mjs';
import {
  BROKER_CONFIG_PATH,
  PROJECT_ROOT,
  clearEnvOverrides,
  env,
  isValidOllamaKeepAlive,
  normalizeOllamaKeepAlive,
} from '../config/env.mjs';
import { BudgetService } from '../services/budget_service.mjs';
import { BotService } from '../services/bot_service.mjs';
import { tossClient } from '../services/market_service.mjs';
import {
  getRiskGuardStatus,
  saveGuardSettings,
  activateKillSwitch,
  deactivateKillSwitch,
  deleteSymbolCooldown,
  reconcileLocalWithBroker,
} from '../common/pre_trade_guard.mjs';
import {
  buildSessionCookieHeader,
  createSignedSessionToken,
  getCorsHeaders,
  getEffectiveGatePasscode,
  hashGatePasscode,
  isDefaultGatePasscode,
} from '../common/auth_session.mjs';
import { sendJson, sendError, parseJsonBody } from '../routes/router_helpers.mjs';
import { isPlaceholderCredential } from './onboarding_controller.mjs';

const ALLOWED_SYSTEM_SETTING_KEYS = new Set([
  'gate_passcode',
  'purchase_priority',
  'total_capital',
  'virtual_seed_money',
  'virtual_total_budget',
  'real_total_budget',
  'stats_start_date',
  'daily_loss_limit_pct',
  'virtual_fast_cycle_mode',
  'weekly_auto_rotation_enabled',
  'kr_real_trading_enabled',
  'telegram_bot_token',
  'telegram_chat_id',
  'discord_webhook_url',
  'market_regime',
  'guard_daily_loss_limit_pct',
  'guard_max_daily_real_orders',
  'guard_max_single_order_krw',
  'guard_stoploss_cooldown_min',
  'guard_stoploss_ban_same_day',
  'guard_normal_exit_cooldown_min',
  'guard_max_consecutive_errors',
  'guard_auto_reset_next_day',
  'guard_virtual_unique',
  'guard_virtual_symbol_krw',
  'guard_us_extended_limit_timeout_sec',
  'guard_us_extended_hours_enabled',
  'guard_us_day_market_enabled',
]);

/**
 * [Antigravity-Comment]
 * 역할: 런타임 `process.env`와 프로젝트 루트의 `.env` 파일 내 특정 키를 동기적으로 갱신/추가한다.
 * 매개변수: projectRoot(프로젝트 루트 경로), updates(갱신할 키-값 맵; null/undefined 값은 무시).
 * 부수효과: `.env` 파일이 존재하면 기존 라인을 정규식으로 치환하거나 끝에 추가하며, 파일 권한을 소유자 전용(0o600)으로 제한한다.
 */
function syncDotEnvKeys(projectRoot, updates = {}) {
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
    // [Antigravity-Comment] API 키 등 민감 정보 보호를 위해 0o600 권한으로 저장
    fs.writeFileSync(envPath, envContent, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(envPath, 0o600); } catch (_) {}
  } catch (e) {}
}

/**
 * [Antigravity-Comment]
 * 역할: Ollama 활성화 설정값의 다양한 입력 형태(불리언, 숫자문자, 'yes'/'no' 등)를 불리언으로 파싱한다.
 */
function parseOllamaBool(val, fallback = true) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return fallback;
}

/**
 * [Antigravity-Comment]
 * 역할: 환경설정, 예산 배분, 백업/복원 및 Pre-Trade Risk Guard 제어 핸들러 클래스.
 */
export class SettingsController {
  /**
   * [Antigravity-Comment]
   * 역할: DB `system_settings`, Cloudflare 터널 URL(tunnel.log 스캔), 그리고 마스킹 처리된 증권사/LLM 설정(`brokerConfig`)을 조회한다.
   * (`GET /api/system/settings`)
   * 보안 주의: `gate_passcode` 평문은 응답에서 제거하고 기본값 여부(`gate_passcode_is_default`)만 노출하며,
   *            API 키·시크릿·계좌번호는 마스킹 문자열(`••••`)로 치환해 반환한다.
   */
  static getSettings(req, res) {
    const db = getDb();
    const rows = db.prepare('SELECT key, value, updated_at FROM system_settings').all();
    const settingsMap = {};
    for (const r of rows) settingsMap[r.key] = r.value;
    if (!settingsMap.purchase_priority) {
      settingsMap.purchase_priority = JSON.stringify(['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']);
    }
    const effectivePasscode = getEffectiveGatePasscode(db);
    // 평문 입장 코드 및 웹훅 토큰은 API 응답으로 절대 노출하지 않음
    delete settingsMap.gate_passcode;
    delete settingsMap.telegram_bot_token;
    delete settingsMap.discord_webhook_url;
    if (!settingsMap.virtual_fast_cycle_mode) {
      settingsMap.virtual_fast_cycle_mode = 'false';
    }

    // [Antigravity-Comment] PUBLIC_URL이 없으면 logs/tunnel.log 및 최근 일별 회전 로그에서 trycloudflare.com 주소를 역순 탐색
    let tunnelUrl = process.env.PUBLIC_URL || '';
    if (!tunnelUrl && PROJECT_ROOT) {
      const logsDir = path.join(PROJECT_ROOT, 'logs');
      const tunnelLogCandidates = [path.join(logsDir, 'tunnel.log')];
      try {
        const rotatedTunnelLogs = fs
          .readdirSync(logsDir)
          .filter((f) => /^tunnel\.log_\d{8}$/.test(f))
          .sort()
          .reverse()
          .slice(0, 3)
          .map((f) => path.join(logsDir, f));
        tunnelLogCandidates.push(...rotatedTunnelLogs);
      } catch (e) {}

      for (const candidatePath of tunnelLogCandidates) {
        if (!fs.existsSync(candidatePath)) continue;
        try {
          const logContent = fs.readFileSync(candidatePath, 'utf8');
          const matches = logContent.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/g);
          if (matches && matches.length > 0) {
            tunnelUrl = matches[matches.length - 1];
            break;
          }
        } catch (e) {}
      }
    }

    let bConf = {
      account_mode: 'VIRTUAL',
      kiwoom: { app_key: '', app_secret: '' },
      toss: { api_key: '', api_secret: '', account_no: '' },
      gemini: { api_key: '' },
    };
    if (fs.existsSync(BROKER_CONFIG_PATH)) {
      try {
        bConf = JSON.parse(fs.readFileSync(BROKER_CONFIG_PATH, 'utf8'));
      } catch (e) {}
    }

    return sendJson(res, 200, {
      settings: settingsMap,
      gate_passcode_configured: true,
      gate_passcode_is_default: isDefaultGatePasscode(effectivePasscode),
      tunnelUrl: tunnelUrl || null,
      brokerConfig: {
        account_mode: bConf.account_mode || 'VIRTUAL',
        has_kiwoom_keys: !!(!isPlaceholderCredential(bConf.kiwoom?.app_key) && !isPlaceholderCredential(bConf.kiwoom?.app_secret)),
        has_toss_keys: !!(!isPlaceholderCredential(bConf.toss?.api_key) && !isPlaceholderCredential(bConf.toss?.api_secret) && !isPlaceholderCredential(bConf.toss?.account_no)),
        has_gemini_key: !!(!isPlaceholderCredential(bConf.gemini?.api_key) || !isPlaceholderCredential(process.env.GEMINI_API_KEY)),
        // [Antigravity-Comment] 이미 저장된 민감 키는 마스킹 처리하여 프론트엔드에서 기존 값 유지/변경 여부를 구분 가능하게 함
        kiwoom_app_key: !isPlaceholderCredential(bConf.kiwoom?.app_key) ? '••••••••••••••••' : '',
        kiwoom_app_secret: !isPlaceholderCredential(bConf.kiwoom?.app_secret) ? '••••••••••••••••' : '',
        toss_api_key: !isPlaceholderCredential(bConf.toss?.api_key) ? '••••••••••••••••' : '',
        toss_api_secret: !isPlaceholderCredential(bConf.toss?.api_secret) ? '••••••••••••••••' : '',
        toss_account_no: !isPlaceholderCredential(bConf.toss?.account_no) ? '••••••••' : '',
        gemini_api_key: (!isPlaceholderCredential(bConf.gemini?.api_key) || !isPlaceholderCredential(process.env.GEMINI_API_KEY)) ? '••••••••••••••••' : '',
        use_local_ollama_news:
          bConf.use_local_ollama_news !== undefined
            ? parseOllamaBool(bConf.use_local_ollama_news, true)
            : (bConf.ollama?.use_local_ollama_news !== undefined
              ? parseOllamaBool(bConf.ollama.use_local_ollama_news, true)
              : env.USE_LOCAL_OLLAMA_NEWS),
        ollama_base_url: bConf.ollama_base_url || bConf.ollama?.base_url || env.OLLAMA_BASE_URL,
        ollama_news_model: bConf.ollama_news_model || bConf.ollama?.model || env.OLLAMA_NEWS_MODEL,
        ollama_timeout_ms: Number(bConf.ollama_timeout_ms || bConf.ollama?.timeout_ms || env.OLLAMA_TIMEOUT_MS || 25000),
        gemini_max_retry_wait_ms: Number(bConf.gemini_max_retry_wait_ms || bConf.gemini?.max_retry_wait_ms || env.GEMINI_MAX_RETRY_WAIT_MS || 30000),
        ollama_keep_alive:
          bConf.ollama_keep_alive !== undefined && bConf.ollama_keep_alive !== null && bConf.ollama_keep_alive !== ''
            ? normalizeOllamaKeepAlive(bConf.ollama_keep_alive, env.OLLAMA_KEEP_ALIVE)
            : (bConf.ollama?.keep_alive !== undefined && bConf.ollama?.keep_alive !== null && bConf.ollama?.keep_alive !== ''
              ? normalizeOllamaKeepAlive(bConf.ollama.keep_alive, env.OLLAMA_KEEP_ALIVE)
              : env.OLLAMA_KEEP_ALIVE),
      },
    });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 시스템 설정(`system_settings` 테이블) 및 브로커/LLM 설정(`broker_config.json`, `.env`, 레거시 설정 파일)을 저장한다.
   * (`POST /api/system/settings`)
   * 부수효과:
   * - `gate_passcode` 변경 시 새 패스코드 기준 서명 세션 쿠키(`Set-Cookie`)를 즉시 재발급하여 현재 세션이 끊기지 않게 유지한다.
   * - 마스킹 문자(`•`)로 시작하지 않는 새 키가 전달된 경우에만 기존 자격 증명을 덮어쓴다.
   * - 증권사 자격 증명 변경 시 기존 캐시된 토스 OAuth 토큰 파일(`.toss_token.json`)을 삭제해 재발급을 강제한다.
   */
  static async postSettings(req, res) {
    const db = getDb();
    const body = await parseJsonBody(req);
    const nowIso = new Date().toISOString();
    let updatedPasscode = null;

    if (body.settings) {
      for (const k of Object.keys(body.settings)) {
        if (!ALLOWED_SYSTEM_SETTING_KEYS.has(k)) {
          return sendError(res, 400, `허용되지 않은 시스템 설정 키입니다: ${k}`);
        }
      }
      if (Object.prototype.hasOwnProperty.call(body.settings, 'gate_passcode')) {
        const trimmedCode = String(body.settings.gate_passcode ?? '').trim();
        if (trimmedCode.length < 4) {
          return sendError(res, 400, '변경할 입장 코드는 최소 4자 이상이어야 합니다.');
        }
        if (trimmedCode.toLowerCase() === 'coin') {
          return sendError(res, 400, '기본 입장 코드(coin)는 보안상 사용할 수 없습니다.');
        }
      }

      // guard_* 키는 saveGuardSettings와 동일한 범위 검증을 강제 (가드 우회 차단)
      const guardPatch = {};
      const GUARD_CORE_KEYS = new Set([
        'guard_virtual_unique',
        'guard_virtual_symbol_krw',
        'guard_max_single_order_krw',
        'guard_max_daily_real_orders',
        'guard_daily_loss_limit_pct',
        'guard_max_consecutive_errors',
        'guard_stoploss_cooldown_min',
        'guard_normal_exit_cooldown_min',
        'guard_stoploss_ban_same_day',
        'guard_auto_reset_next_day',
      ]);
      const GUARD_BOOL_KEYS = new Set([
        'guard_virtual_unique',
        'guard_stoploss_ban_same_day',
        'guard_auto_reset_next_day',
        'guard_us_extended_hours_enabled',
        'guard_us_day_market_enabled',
      ]);
      for (const [k, v] of Object.entries(body.settings)) {
        if (GUARD_BOOL_KEYS.has(k)) {
          const s = String(v).toLowerCase();
          if (v !== true && v !== false && s !== 'true' && s !== 'false') {
            return sendError(res, 400, `가드 설정(${k})은 true 또는 false여야 합니다.`);
          }
          if (GUARD_CORE_KEYS.has(k)) {
            guardPatch[k] = v === true || s === 'true';
          }
          continue;
        }
        if (GUARD_CORE_KEYS.has(k) || k === 'guard_us_extended_limit_timeout_sec') {
          const num = Number(v);
          if (!Number.isFinite(num)) {
            return sendError(res, 400, `가드 설정(${k})은 유한한 숫자여야 합니다.`);
          }
          if (k === 'guard_virtual_symbol_krw' && (!Number.isSafeInteger(num) || num < 0)) {
            return sendError(res, 400, 'guard_virtual_symbol_krw는 0 이상의 정수여야 합니다.');
          }
          if (k === 'guard_max_single_order_krw' && (num < 10000 || num > 1000000000)) {
            return sendError(res, 400, 'guard_max_single_order_krw 범위(10,000~1,000,000,000)를 벗어났습니다.');
          }
          if (k === 'guard_max_daily_real_orders' && (num < 1 || num > 500)) {
            return sendError(res, 400, 'guard_max_daily_real_orders 범위(1~500)를 벗어났습니다.');
          }
          if (k === 'guard_daily_loss_limit_pct' && (num > -0.5 || num < -50)) {
            return sendError(res, 400, 'guard_daily_loss_limit_pct 범위(-50 ~ -0.5)를 벗어났습니다.');
          }
          if (k === 'guard_max_consecutive_errors' && (num < 1 || num > 20)) {
            return sendError(res, 400, 'guard_max_consecutive_errors 범위(1~20)를 벗어났습니다.');
          }
          if (k === 'guard_stoploss_cooldown_min' && (num < 1 || num > 1440)) {
            return sendError(res, 400, 'guard_stoploss_cooldown_min 범위(1~1440)를 벗어났습니다.');
          }
          if (k === 'guard_normal_exit_cooldown_min' && (num < 0 || num > 240)) {
            return sendError(res, 400, 'guard_normal_exit_cooldown_min 범위(0~240)를 벗어났습니다.');
          }
          if (k === 'guard_us_extended_limit_timeout_sec' && (num < 5 || num > 240)) {
            return sendError(res, 400, 'guard_us_extended_limit_timeout_sec 범위(5~240)를 벗어났습니다.');
          }
          if (GUARD_CORE_KEYS.has(k)) {
            guardPatch[k] = num;
          }
          continue;
        }
        if (k === 'daily_loss_limit_pct') {
          const num = Number(v);
          if (!Number.isFinite(num) || num > -0.5 || num < -50) {
            return sendError(res, 400, 'daily_loss_limit_pct 범위(-50 ~ -0.5)를 벗어났습니다.');
          }
          guardPatch.guard_daily_loss_limit_pct = num;
        }
        if (k === 'total_capital' || k === 'real_total_budget') {
          const num = Number(v);
          if (!Number.isFinite(num) || num < 0 || num > 100000000000) {
            return sendError(res, 400, `${k} 값이 유효 범위를 벗어났습니다.`);
          }
        }
      }

      if (Object.keys(guardPatch).length > 0) {
        saveGuardSettings(guardPatch, db);
      }

      const stmt = db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      `);
      for (const [k, v] of Object.entries(body.settings)) {
        if (GUARD_CORE_KEYS.has(k) || k === 'daily_loss_limit_pct') continue;
        if (k === 'gate_passcode') {
          const hashed = hashGatePasscode(String(v).trim());
          stmt.run(k, hashed, nowIso);
          updatedPasscode = hashed;
        } else {
          stmt.run(k, String(v), nowIso);
        }
      }
    }

    if (body.brokerConfig || body.kisConfig) {
      let currentConf = {
        account_mode: 'REAL',
        kiwoom: { app_key: '', app_secret: '', base_url: 'https://api.kiwoom.com' },
        toss: { api_key: '', api_secret: '', account_no: '', base_url: 'https://openapi.tossinvest.com' },
        gemini: { api_key: '', model: 'gemini-flash-lite-latest' },
      };
      if (fs.existsSync(BROKER_CONFIG_PATH)) {
        try {
          currentConf = JSON.parse(fs.readFileSync(BROKER_CONFIG_PATH, 'utf8'));
        } catch (e) {}
      }

      const bc = body.brokerConfig || body.kisConfig;
      if (bc.account_mode) currentConf.account_mode = bc.account_mode;

      if (!currentConf.kiwoom) currentConf.kiwoom = { app_key: '', app_secret: '', base_url: 'https://api.kiwoom.com' };
      if (!currentConf.toss) currentConf.toss = { api_key: '', api_secret: '', account_no: '', base_url: 'https://openapi.tossinvest.com' };
      if (!currentConf.gemini) currentConf.gemini = { api_key: '', model: 'gemini-flash-lite-latest' };

      const envUpdates = {};
      let brokerCredentialsChanged = false;

      // [Antigravity-Comment] 마스킹 플레이스홀더('•')가 아닌 실제 신규 입력값만 반영하여 기존 키 유실 방지
      if (bc.kiwoom_app_key && !bc.kiwoom_app_key.startsWith('•')) {
        currentConf.kiwoom.app_key = bc.kiwoom_app_key.trim();
        brokerCredentialsChanged = true;
      }
      if (bc.kiwoom_app_secret && !bc.kiwoom_app_secret.startsWith('•')) {
        currentConf.kiwoom.app_secret = bc.kiwoom_app_secret.trim();
        brokerCredentialsChanged = true;
      }

      if (bc.toss_api_key && !bc.toss_api_key.startsWith('•')) {
        currentConf.toss.api_key = bc.toss_api_key.trim();
        brokerCredentialsChanged = true;
      }
      if (bc.toss_api_secret && !bc.toss_api_secret.startsWith('•')) {
        currentConf.toss.api_secret = bc.toss_api_secret.trim();
        brokerCredentialsChanged = true;
      }
      if (bc.toss_account_no && !bc.toss_account_no.startsWith('•')) {
        currentConf.toss.account_no = bc.toss_account_no.trim();
        brokerCredentialsChanged = true;
      }

      if (bc.gemini_api_key && !bc.gemini_api_key.startsWith('•')) {
        const cleanGeminiKey = bc.gemini_api_key.trim();
        currentConf.gemini.api_key = cleanGeminiKey;
        envUpdates.GEMINI_API_KEY = cleanGeminiKey;
      }

      if (Object.prototype.hasOwnProperty.call(bc, 'use_local_ollama_news')) {
        const nextUseOllama = parseOllamaBool(bc.use_local_ollama_news, true);
        currentConf.use_local_ollama_news = nextUseOllama;
        currentConf.ollama = { ...(currentConf.ollama || {}), use_local_ollama_news: nextUseOllama };
        envUpdates.USE_LOCAL_OLLAMA_NEWS = String(nextUseOllama);
      }

      if (Object.prototype.hasOwnProperty.call(bc, 'ollama_base_url')) {
        const rawOllamaUrl = String(bc.ollama_base_url ?? '').trim().replace(/\/+$/, '');
        if (rawOllamaUrl) {
          try {
            const parsedUrl = new URL(rawOllamaUrl);
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
              return sendError(res, 400, 'Ollama 서버 주소는 http:// 또는 https:// 로 시작해야 합니다.');
            }
          } catch (_) {
            return sendError(res, 400, '올바른 Ollama URL 형식이 아닙니다. (예: http://127.0.0.1:11434)');
          }
        }
        const defaultOllamaUrl =
          process.env.DOCKER_ENV === 'true' ? 'http://host.docker.internal:11434' : 'http://127.0.0.1:11434';
        const resolvedUrl = rawOllamaUrl || defaultOllamaUrl;
        currentConf.ollama_base_url = resolvedUrl;
        currentConf.ollama = { ...(currentConf.ollama || {}), base_url: resolvedUrl };
        envUpdates.OLLAMA_BASE_URL = resolvedUrl;
      }

      if (Object.prototype.hasOwnProperty.call(bc, 'ollama_news_model')) {
        const cleanOllamaModel = String(bc.ollama_news_model ?? '').trim();
        if (cleanOllamaModel) {
          currentConf.ollama_news_model = cleanOllamaModel;
          currentConf.ollama = { ...(currentConf.ollama || {}), model: cleanOllamaModel };
          envUpdates.OLLAMA_NEWS_MODEL = cleanOllamaModel;
        }
      }

      if (Object.prototype.hasOwnProperty.call(bc, 'ollama_timeout_ms')) {
        const timeoutNum = Number(bc.ollama_timeout_ms);
        // [Antigravity-Comment] 타임아웃 허용 범위: 1초(1000ms) ~ 10분(600000ms)
        if (Number.isFinite(timeoutNum) && timeoutNum >= 1000 && timeoutNum <= 600000) {
          const cleanTimeout = Math.round(timeoutNum);
          currentConf.ollama_timeout_ms = cleanTimeout;
          currentConf.ollama = { ...(currentConf.ollama || {}), timeout_ms: cleanTimeout };
          envUpdates.OLLAMA_TIMEOUT_MS = String(cleanTimeout);
        }
      }

      if (Object.prototype.hasOwnProperty.call(bc, 'gemini_max_retry_wait_ms')) {
        const waitNum = Number(bc.gemini_max_retry_wait_ms);
        // [Antigravity-Comment] Gemini 재시도 최대 대기 시간 허용 범위: 1초 ~ 30초
        if (Number.isFinite(waitNum) && waitNum >= 1000 && waitNum <= 30000) {
          const cleanWait = Math.round(waitNum);
          currentConf.gemini_max_retry_wait_ms = cleanWait;
          currentConf.gemini = { ...(currentConf.gemini || {}), max_retry_wait_ms: cleanWait };
          envUpdates.GEMINI_MAX_RETRY_WAIT_MS = String(cleanWait);
        }
      }

      if (Object.prototype.hasOwnProperty.call(bc, 'ollama_keep_alive')) {
        const rawKeepAlive = bc.ollama_keep_alive;
        if (rawKeepAlive === undefined || rawKeepAlive === null || String(rawKeepAlive).trim() === '') {
          currentConf.ollama_keep_alive = -1;
          currentConf.ollama = { ...(currentConf.ollama || {}), keep_alive: -1 };
          envUpdates.OLLAMA_KEEP_ALIVE = '-1';
        } else if (!isValidOllamaKeepAlive(rawKeepAlive)) {
          return sendError(res, 400, '올바른 Ollama keep_alive 형식이 아닙니다. (예: -1, 1h, 30m, 0)');
        } else {
          const normalizedKeepAlive = normalizeOllamaKeepAlive(rawKeepAlive, -1);
          currentConf.ollama_keep_alive = normalizedKeepAlive;
          currentConf.ollama = { ...(currentConf.ollama || {}), keep_alive: normalizedKeepAlive };
          envUpdates.OLLAMA_KEEP_ALIVE = String(normalizedKeepAlive);
        }
      }

      if (Object.keys(envUpdates).length > 0) {
        syncDotEnvKeys(PROJECT_ROOT, envUpdates);
        clearEnvOverrides();
      }

      // 실전(real) 및 가상(virtual) 양쪽 슬롯 모두 동일한 최신 키로 동기화
      currentConf.real = {
        kiwoom_app_key: currentConf.kiwoom.app_key,
        kiwoom_app_secret: currentConf.kiwoom.app_secret,
        toss_api_key: currentConf.toss.api_key,
        toss_api_secret: currentConf.toss.api_secret,
        toss_account_no: currentConf.toss.account_no,
        gemini_api_key: currentConf.gemini.api_key,
      };
      currentConf.virtual = { ...currentConf.real };

      fs.writeFileSync(BROKER_CONFIG_PATH, JSON.stringify(currentConf, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(BROKER_CONFIG_PATH, 0o600); } catch (_) {}

      // 레거시 kis_config.json 및 stock_config.json의 real/virtual/gemini 슬롯도 동일하게 동기화
      try {
        const kisConfigPath = path.join(PROJECT_ROOT, 'config', 'kis_config.json');
        const kisSync = {
          account_mode: currentConf.account_mode || 'REAL',
          real: {
            app_key: currentConf.kiwoom.app_key,
            app_secret: currentConf.kiwoom.app_secret,
            account_no: currentConf.toss.account_no,
            account_code: '01',
            base_url: 'https://api.kiwoom.com',
          },
          virtual: {
            app_key: currentConf.kiwoom.app_key,
            app_secret: currentConf.kiwoom.app_secret,
            account_no: currentConf.toss.account_no,
            account_code: '01',
            base_url: 'https://api.kiwoom.com',
          },
          gemini: {
            api_key: currentConf.gemini.api_key,
            model: currentConf.gemini.model || 'gemini-flash-lite-latest',
          },
        };
        fs.writeFileSync(kisConfigPath, JSON.stringify(kisSync, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(kisConfigPath, 0o600); } catch (_) {}

        const stockConfigPath = path.join(PROJECT_ROOT, 'config', 'stock_config.json');
        if (currentConf.gemini.api_key) {
          fs.writeFileSync(
            stockConfigPath,
            JSON.stringify(
              {
                gemini_api_key: currentConf.gemini.api_key,
                gemini: { api_key: currentConf.gemini.api_key, model: currentConf.gemini.model || 'gemini-flash-lite-latest' },
              },
              null,
              2
            ),
            { encoding: 'utf8', mode: 0o600 }
          );
          try { fs.chmodSync(stockConfigPath, 0o600); } catch (_) {}
        }

        // 키 교체 시 기존 캐시 토큰 무효화
        if (brokerCredentialsChanged) {
          const tossTokenPath = path.join(PROJECT_ROOT, 'config', '.toss_token.json');
          if (fs.existsSync(tossTokenPath)) {
            fs.unlinkSync(tossTokenPath);
          }
        }
      } catch (e) {}
    }

    const extraHeaders = updatedPasscode
      ? { 'Set-Cookie': buildSessionCookieHeader(req, createSignedSessionToken(updatedPasscode), 86400) }
      : {};
    return sendJson(res, 200, { success: true, message: '설정이 성공적으로 저장되었습니다.' }, extraHeaders);
  }

  /**
   * [Antigravity-Comment]
   * 역할: 총 예산 및 봇별 자본 배분율 설정을 조회한다. (`GET /api/budget/settings`)
   */
  static async getBudgetSettings(req, res) {
    try {
      const result = await BudgetService.getBudgetSettings();
      return sendJson(res, 200, result);
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 총 예산 및 봇별 배분율을 검증 후 저장한다. (`POST /api/budget/settings`)
   */
  static async postBudgetSettings(req, res) {
    try {
      const body = await parseJsonBody(req);
      const result = await BudgetService.saveBudgetSettings(body);
      return sendJson(res, 200, {
        success: true,
        message: '예산 및 봇별 배분율이 성공적으로 저장되었습니다.',
        ...result,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: DB 내 설정·봇·체결내역·포지션·성과로그·AI 브리핑·뉴스 데이터를 JSON 파일 다운로드로 내보낸다.
   * (`GET /api/backup/export`)
   * 보안 주의: `gate_passcode` 항목은 백업 파일에 포함되지 않도록 SQL WHERE 조건으로 제외한다.
   */
  static exportBackup(req, res) {
    const db = getDb();
    const exportData = {
      exportedAt: new Date().toISOString(),
      version: '1.0.0',
      system_settings: db
        .prepare("SELECT * FROM system_settings WHERE key NOT IN ('gate_passcode', 'telegram_bot_token', 'discord_webhook_url')")
        .all(),
      bots: db.prepare('SELECT * FROM bots').all(),
      trades: db.prepare('SELECT * FROM trades').all(),
      bot_positions: db.prepare('SELECT * FROM bot_positions').all(),
      virtual_performance_logs: db.prepare('SELECT * FROM virtual_performance_logs').all(),
      ai_market_briefings: db.prepare('SELECT * FROM ai_market_briefings').all(),
      stock_news: db.prepare('SELECT * FROM stock_news').all(),
      ai_news_briefings: db.prepare('SELECT * FROM ai_news_briefings').all(),
    };

    const corsHeaders = res.__corsHeaders || getCorsHeaders(req);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="kis_quant_backup_${Date.now()}.json"`,
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders,
    });
    res.end(JSON.stringify(exportData, null, 2));
  }

  /**
   * [Antigravity-Comment]
   * 역할: 백업 JSON 페이로드를 읽어 `system_settings`와 `bots` 테이블을 Upsert 복원한다. (`POST /api/backup/import`)
   * 보안/안전 주의: 백업에 `gate_passcode`가 섞여 있어도 덮어쓰지 않고 건너뛴다.
   */
  static async importBackup(req, res) {
    const db = getDb();
    const data = await parseJsonBody(req);
    if (!data || !Array.isArray(data.bots) || !Array.isArray(data.system_settings)) {
      return sendError(res, 400, '올바른 백업 JSON 형식이 아닙니다.');
    }

    // [1-10] 백업 복원 사전 검증: 가드 우회 값(-100 등), 비정상 TP/SL, 손상된 config_json 차단
    for (const s of data.system_settings) {
      if (!s || !s.key || s.key === 'gate_passcode' || !ALLOWED_SYSTEM_SETTING_KEYS.has(s.key)) continue;
      const k = s.key;
      const v = s.value;
      if (k === 'guard_daily_loss_limit_pct' || k === 'daily_loss_limit_pct') {
        const num = Number(v);
        if (!Number.isFinite(num) || num > -0.5 || num < -50) {
          return sendError(res, 400, `백업 내 ${k}(${v})가 허용 범위(-50 ~ -0.5)를 벗어났습니다.`);
        }
      } else if (k === 'guard_max_single_order_krw') {
        const num = Number(v);
        if (!Number.isFinite(num) || num < 10000 || num > 1000000000) {
          return sendError(res, 400, `백업 내 ${k}(${v})가 허용 범위를 벗어났습니다.`);
        }
      } else if (k === 'guard_max_daily_real_orders') {
        const num = Number(v);
        if (!Number.isFinite(num) || num < 1 || num > 500) {
          return sendError(res, 400, `백업 내 ${k}(${v})가 허용 범위를 벗어났습니다.`);
        }
      } else if (k === 'guard_max_consecutive_errors') {
        const num = Number(v);
        if (!Number.isFinite(num) || num < 1 || num > 20) {
          return sendError(res, 400, `백업 내 ${k}(${v})가 허용 범위를 벗어났습니다.`);
        }
      } else if (k === 'guard_stoploss_cooldown_min') {
        const num = Number(v);
        if (!Number.isFinite(num) || num < 1 || num > 1440) {
          return sendError(res, 400, `백업 내 ${k}(${v})가 허용 범위를 벗어났습니다.`);
        }
      } else if (k === 'guard_normal_exit_cooldown_min') {
        const num = Number(v);
        if (!Number.isFinite(num) || num < 0 || num > 240) {
          return sendError(res, 400, `백업 내 ${k}(${v})가 허용 범위를 벗어났습니다.`);
        }
      }
    }
    for (const b of data.bots) {
      if (!b || !b.bot_id) {
        return sendError(res, 400, '백업 내 bot_id가 누락된 항목이 있습니다.');
      }
      if (b.stop_loss_pct !== undefined && b.stop_loss_pct !== null) {
        const sl = Number(b.stop_loss_pct);
        if (!Number.isFinite(sl) || sl < -30 || sl > -0.5) {
          return sendError(res, 400, `백업 내 봇(${b.bot_id}) stop_loss_pct(${sl})가 허용 범위(-30 ~ -0.5)를 벗어났습니다.`);
        }
      }
      if (b.take_profit_pct !== undefined && b.take_profit_pct !== null) {
        const tp = Number(b.take_profit_pct);
        if (!Number.isFinite(tp) || tp < 0.5 || tp > 100) {
          return sendError(res, 400, `백업 내 봇(${b.bot_id}) take_profit_pct(${tp})가 허용 범위(0.5 ~ 100)를 벗어났습니다.`);
        }
      }
      if (b.config_json !== undefined && b.config_json !== null && typeof b.config_json === 'string') {
        try {
          const parsedCfg = JSON.parse(b.config_json);
          if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) {
            return sendError(res, 400, `백업 내 봇(${b.bot_id}) config_json 형식이 올바르지 않습니다.`);
          }
        } catch (_) {
          return sendError(res, 400, `백업 내 봇(${b.bot_id}) config_json 파싱에 실패했습니다.`);
        }
      }
    }

    // 복원 전 자동 스냅샷 백업 저장 (복구 사고 방지)
    let preRestoreBackupFile = null;
    try {
      const backupDir = path.join(PROJECT_ROOT, 'data', 'backup_pre_restore');
      fs.mkdirSync(backupDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      preRestoreBackupFile = path.join(backupDir, `pre_restore_${ts}.json`);
      const currentSnapshot = {
        created_at: new Date().toISOString(),
        system_settings: db.prepare("SELECT key, value, updated_at FROM system_settings WHERE key != 'gate_passcode'").all(),
        bots: db.prepare('SELECT * FROM bots').all(),
      };
      fs.writeFileSync(preRestoreBackupFile, JSON.stringify(currentSnapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}

    const stmtSet = db.prepare('INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at');
    const stmtBot = db.prepare(`
      INSERT INTO bots (bot_id, name, nickname, strategy_type, trade_mode, description,
                        allocation_ratio, allocated_capital, virtual_krw, is_running,
                        min_volume_krw, stop_loss_pct, take_profit_pct, config_json, last_status_msg, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET
        name = EXCLUDED.name, nickname = EXCLUDED.nickname, virtual_krw = EXCLUDED.virtual_krw,
        is_running = EXCLUDED.is_running, stop_loss_pct = EXCLUDED.stop_loss_pct,
        take_profit_pct = EXCLUDED.take_profit_pct,
        config_json = COALESCE(EXCLUDED.config_json, bots.config_json)
    `);

    const applyRestore = () => {
      for (const s of data.system_settings) {
        if (!s || !s.key || s.key === 'gate_passcode' || !ALLOWED_SYSTEM_SETTING_KEYS.has(s.key)) continue;
        stmtSet.run(s.key, s.value, s.updated_at || new Date().toISOString());
      }
      for (const b of data.bots) {
        stmtBot.run(
          b.bot_id, b.name, b.nickname, b.strategy_type, b.trade_mode, b.description,
          b.allocation_ratio, b.allocated_capital, b.virtual_krw, b.is_running,
          b.min_volume_krw, b.stop_loss_pct, b.take_profit_pct, b.config_json, b.last_status_msg, b.updated_at
        );
      }
    };

    if (typeof db.transaction === 'function') {
      db.transaction(applyRestore)();
    } else {
      db.exec('BEGIN');
      try {
        applyRestore();
        db.exec('COMMIT');
      } catch (txErr) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw txErr;
      }
    }

    return sendJson(res, 200, {
      success: true,
      preRestoreBackup: preRestoreBackupFile ? path.basename(preRestoreBackupFile) : null,
      message: '데이터가 성공적으로 복원되었습니다.',
    });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 선택된 실전 담당 봇들의 총 실전 투자금(`realTotalBudget`)과 봇별 배분 비율(`allocations`)을 저장한다.
   * (`POST /api/budget/real-allocation`)
   */
  static async postRealAllocation(req, res) {
    try {
      const { realTotalBudget, allocations } = await parseJsonBody(req);
      const bots = await BotService.updateRealBudgetAllocations(realTotalBudget, allocations);
      return sendJson(res, 200, {
        success: true,
        message: '선택된 실전 담당 봇들의 투자금 배분 비율이 성공적으로 저장되었습니다.',
        bots,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: Pre-Trade Risk Guard(일일 손실 한도, 1회 주문 한도, 킬스위치, 종목 쿨다운, 대사 불일치) 상태를 조회한다.
   * (`GET /api/risk-guard/status`)
   * 참고: 테스트 모드(`AUTOSTOCK_TEST_MODE === '1'`)가 아닐 때는 실시간 토스 계좌 잔고도 함께 반영해 상태 계산.
   */
  static async getRiskGuardStatus(req, res) {
    try {
      const db = getDb();
      let tossBal = null;
      if (process.env.AUTOSTOCK_TEST_MODE !== '1') {
        try {
          tossBal = await tossClient.getAccountBalance();
        } catch (_) {}
      }
      const status = getRiskGuardStatus({ db, tossBal });
      status.aiHealth = aiHealth.snapshot();
      return sendJson(res, 200, { success: true, ...status });
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 사전 매매 안전 방화벽 한도 설정을 저장하고 갱신된 상태를 반환한다. (`POST /api/risk-guard/settings`)
   */
  static async postRiskGuardSettings(req, res) {
    try {
      const body = await parseJsonBody(req);
      const db = getDb();
      const settings = saveGuardSettings(body || {}, db);
      const status = getRiskGuardStatus({ db });
      return sendJson(res, 200, {
        success: true,
        message: '실전 주문 안전 방화벽 한도 설정이 저장되었습니다.',
        settings,
        status,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 대시보드에서 긴급 실전 킬스위치를 수동 발동(`ACTIVATE`)하거나 해제(`DEACTIVATE`)한다.
   * (`POST /api/risk-guard/kill-switch`)
   * 참고: 킬스위치 발동 시 신규 실전 매수는 전면 차단되지만 기존 보유 포지션의 익절/손절 청산 감시는 유지된다.
   */
  static async postRiskGuardKillSwitch(req, res) {
    try {
      const body = await parseJsonBody(req);
      const action = String(body?.action || '').toUpperCase();
      const reason = String(body?.reason || '').trim();
      const db = getDb();

      if (action === 'ACTIVATE') {
        const resKs = activateKillSwitch(
          reason || '사용자가 대시보드에서 긴급 실전 정지(Kill-Switch)를 수동 발동했습니다.',
          'MANUAL_DASHBOARD',
          { db }
        );
        const status = getRiskGuardStatus({ db });
        return sendJson(res, 200, {
          success: true,
          message: '🚨 긴급 실전 킬스위치가 발동되었습니다. 모든 실전 신규 매수가 즉시 전면 차단됩니다. (기존 보유 포지션 청산 감시는 유지)',
          killSwitch: resKs,
          status,
        });
      }

      if (action === 'DEACTIVATE') {
        const resKs = deactivateKillSwitch('MANUAL_DASHBOARD', { db });
        const status = getRiskGuardStatus({ db });
        return sendJson(res, 200, {
          success: true,
          message: '🔓 일일 실전 킬스위치가 해제되었습니다. 실전 신규 매수 게이트가 정상 복구됩니다.',
          killSwitch: resKs,
          status,
        });
      }

      return sendError(res, 400, "action은 'ACTIVATE' 또는 'DEACTIVATE'여야 합니다.");
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 특정 종목에 걸려 있는 재매수 쿨다운 및 대사 불일치 잠금을 수동 해제한다.
   * (`DELETE /api/risk-guard/cooldowns/:symbol`)
   */
  static async deleteRiskGuardCooldown(req, res, symbol) {
    try {
      const cleanSymbol = decodeURIComponent(String(symbol || '')).trim().toUpperCase();
      if (!cleanSymbol) {
        return sendError(res, 400, '해제할 종목 코드를 입력해주세요.');
      }
      const db = getDb();
      const removed = deleteSymbolCooldown(cleanSymbol, { db });
      const status = getRiskGuardStatus({ db });
      return sendJson(res, 200, {
        success: true,
        removed,
        symbol: cleanSymbol,
        message: removed
          ? `[${cleanSymbol}] 종목의 쿨다운/대사 잠금이 해제되었습니다.`
          : `[${cleanSymbol}] 종목에 활성 쿨다운이 없습니다.`,
        status,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 토스 실전 계좌 잔고/보유종목을 강제 새로고침하여 로컬 DB 포지션 및 활성 실전 봇 가용 원화(`available_krw`)와 수동 대사(Reconcile)한다.
   * (`POST /api/risk-guard/reconcile`)
   */
  static async postRiskGuardReconcile(req, res) {
    try {
      const db = getDb();
      const result = await reconcileLocalWithBroker({
        db,
        fetchBalanceFn: (opts) => tossClient.getAccountBalance(opts),
        forceRefresh: true,
        isManual: true,
        onReconciled: (d, bal) => BotService.syncActiveRealBotsAvailableKrw(d, bal),
      });
      const status = getRiskGuardStatus({ db });
      return sendJson(res, 200, {
        success: true,
        reconcile: result,
        message: result.message,
        status,
      });
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }
}
