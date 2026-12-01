/**
 * [Antigravity-Comment]
 * 파일 역할: 백엔드 애플리케이션 전역 환경변수 로더, 런타임 설정 해석기 및 경로·보안 기본값 제공 모듈.
 * 아키텍처 위치: backend/config/env.mjs — 서버 부트스트랩(node_server.mjs), 컨트롤러, 서비스 계층 전반에서 참조하는 최하위 설정 계층.
 * 주요 의존 모듈: node:fs, node:path, node:url (외부 라이브러리 의존 없이 Node 내장 모듈만 사용).
 * 설정 우선순위: runtimeOverrides(런타임 setter 오버라이드) > 외부 프로세스 환경변수(process.env) > config/broker_config.json > .env 파일 > 코드 내 기본값.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// [Antigravity-Comment] ESM 환경에서 현재 파일과 디렉터리 경로 및 프로젝트 루트(/autoStockTrader) 절대 경로 산출
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// [Antigravity-Comment] backend/config 에서 2단계 상위로 이동한 워크스페이스 루트 경로 (데이터/로그/설정 파일 기준점)
export const PROJECT_ROOT = path.resolve(__dirname, '../..');

// [Antigravity-Comment] 프로세스 시작 시점(loadEnv 호출 전) OS/셸/PM2 등에서 이미 주입된 환경변수 키 집합.
// .env 값보다 외부 주입 환경변수를 우선시하기 위한 판별 기준으로 사용된다.
const preExistingEnvKeys = new Set(Object.keys(process.env));
// [Antigravity-Comment] .env 파일에서 파싱해 읽어온 원본 키-값 캐시 (외부 변경 여부 비교용)
const envFileLoadedValues = {};
// [Antigravity-Comment] 런타임 중 env 객체의 setter로 명시 변경된 설정값 저장소 (최우선 순위)
const runtimeOverrides = {};

/**
 * [Antigravity-Comment]
 * 역할: 프로젝트 루트의 `.env` 파일을 동기적으로 읽어 `process.env`와 `envFileLoadedValues`에 적재한다.
 * 매개변수: 없음.
 * 반환값: 없음 (void).
 * 부수효과: `.env`에 정의된 키 중 현재 `process.env`에 비어 있거나 없는 항목을 채운다. (기존 외부 환경변수는 덮어쓰지 않음)
 */
export function loadEnv() {
  const envPath = path.join(PROJECT_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      // [Antigravity-Comment] 빈 줄 및 '#'으로 시작하는 주석 줄 건너뛰기
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx !== -1) {
        const k = trimmed.slice(0, eqIdx).trim();
        const v = trimmed.slice(eqIdx + 1).trim();
        if (k) {
          envFileLoadedValues[k] = v;
          // [Antigravity-Comment] 이미 process.env에 값이 설정되어 있으면 셸/외부 환경변수를 우선 보존
          if (!process.env[k]) {
            process.env[k] = v;
          }
        }
      }
    }
  }
}
// [Antigravity-Comment] 모듈 임포트 즉시 1회 .env를 로드하여 하위 상수 초기화에 반영
loadEnv();

// [Antigravity-Comment] HTTP 백엔드 서버 바인딩 포트 (단위: TCP 포트 번호, 기본값 8100 — 프론트엔드/프록시와 맞추기 위한 표준 포트)
export const PORT = parseInt(process.env.PORT || '8100', 10);
// [Antigravity-Comment] 증권사(키움/토스) 및 LLM(Gemini/Ollama) 인증 정보·모델 설정이 저장되는 JSON 파일 경로
export const BROKER_CONFIG_PATH = path.join(PROJECT_ROOT, 'config', 'broker_config.json');
// [Antigravity-Comment] 대시보드 접근 인증용 기본 게이트 패스코드 (미설정 시 'coin'으로 폴백하며 하단에서 보안 경고 출력)
export const GATE_PASSCODE = process.env.GATE_PASSCODE || 'coin';
// [Antigravity-Comment] PostgreSQL 사용 여부 플래그 (문자열 'true'일 때만 활성화, 기본값 false -> SQLite 사용)
export const USE_POSTGRES = String(process.env.USE_POSTGRES || '').toLowerCase() === 'true';

/**
 * [Antigravity-Comment]
 * 역할: `config/broker_config.json` 파일을 예외 없이 안전하게 파싱해 객체로 반환한다.
 * 매개변수: 없음.
 * 반환값: {Object} 파싱된 브로커 설정 객체 (파일 부재 또는 JSON 손상 시 빈 객체 `{}` 폴백).
 */
function readBrokerConfigSafe() {
  if (!fs.existsSync(BROKER_CONFIG_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(BROKER_CONFIG_PATH, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

/**
 * [Antigravity-Comment]
 * 현재 설정된 계좌 매매 기본 모드(`'REAL'` | `'VIRTUAL'`)를 반환합니다.
 * - 우선순위: `process.env.ACCOUNT_MODE` -> `config/broker_config.json`의 `account_mode` -> (테스트 모드는 `'REAL'`, 운영 기본값은 `'VIRTUAL'`)
 */
export function getBrokerAccountMode(projectRoot = PROJECT_ROOT) {
  const envMode = String(process.env.ACCOUNT_MODE || '').trim().toUpperCase();
  if (envMode === 'VIRTUAL' || envMode === 'REAL') return envMode;

  const cfgPath = projectRoot ? path.join(projectRoot, 'config', 'broker_config.json') : BROKER_CONFIG_PATH;
  if (fs.existsSync(cfgPath)) {
    try {
      const conf = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
      const fileMode = String(conf.account_mode || '').trim().toUpperCase();
      if (fileMode === 'VIRTUAL') return 'VIRTUAL';
      if (fileMode === 'REAL') return 'REAL';
    } catch (_) {}
  }

  return process.env.AUTOSTOCK_TEST_MODE === '1' ? 'REAL' : 'VIRTUAL';
}

/**
 * [Antigravity-Comment]
 * 역할: 문자열/불리언 등 다양한 표현('true', '1', 'yes', 'on' / 'false', '0', 'no', 'off')을 불리언으로 정규화한다.
 * 매개변수: val(변환 대상 값), fallback(판별 불가 또는 빈 값일 때 반환할 기본 불리언, 기본 true).
 * 반환값: {boolean} 정규화된 불리언 값.
 */
function parseBoolFlag(val, fallback = true) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return fallback;
}

// [Antigravity-Comment] Ollama keep_alive 값 검증용 정규식: 순수 숫자(예: -1, 0, 300) 또는 Go duration 문자열(예: 5m, 1h, 30s)
const OLLAMA_KEEP_ALIVE_NUM_RE = /^-?\d+(?:\.\d+)?$/;
const OLLAMA_KEEP_ALIVE_DURATION_RE = /^-?(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h))+$/i;

/**
 * [Antigravity-Comment]
 * 역할: 입력값이 Ollama `/api/chat`의 `keep_alive` 파라미터 형식(유한 숫자 또는 duration 문자열)에 부합하는지 검증한다.
 * 매개변수: val(검사할 값).
 * 반환값: {boolean} 유효한 keep_alive 형식이면 true, 아니면 false.
 */
export function isValidOllamaKeepAlive(val) {
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return OLLAMA_KEEP_ALIVE_NUM_RE.test(trimmed) || OLLAMA_KEEP_ALIVE_DURATION_RE.test(trimmed);
}

/**
 * [Antigravity-Comment]
 * Ollama /api/chat keep_alive 정규화.
 * Ollama는 "-1"(단위 없는 문자열)을 400 오류로 거부하므로 순수 숫자 문자열은 number로 변환한다.
 * 매개변수: val(원본 keep_alive 값), fallback(유효하지 않을 때 사용할 기본값, 기본 -1 = 모델 메모리 상시 유지).
 * 반환값: {number|string} 정규화된 숫자(number) 또는 소문자 duration 문자열.
 */
export function normalizeOllamaKeepAlive(val, fallback = -1) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : fallback;
  }
  const trimmed = String(val).trim();
  if (!trimmed) return fallback;
  // [Antigravity-Comment] 단위 없는 숫자 문자열("-1", "0", "300")은 Ollama API 호환성을 위해 number 타입으로 변환
  if (OLLAMA_KEEP_ALIVE_NUM_RE.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : fallback;
  }
  if (OLLAMA_KEEP_ALIVE_DURATION_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return fallback;
}

/**
 * [Antigravity-Comment]
 * 역할: 특정 키가 `.env` 초기값보다 우선하는 외부 환경변수(프로세스 시작 전 주입 또는 런타임 process.env 직접 변경)인지 판별한다.
 * 매개변수: key(환경변수 키 이름).
 * 반환값: {boolean} 외부 오버라이드가 존재하면 true.
 */
function hasExternalEnvOverride(key) {
  if (preExistingEnvKeys.has(key) && process.env[key] !== undefined && process.env[key] !== '') return true;
  if (
    process.env[key] !== undefined &&
    process.env[key] !== '' &&
    process.env[key] !== envFileLoadedValues[key]
  ) {
    return true;
  }
  return false;
}

/**
 * [Antigravity-Comment]
 * 역할: 런타임 중 `env.<KEY> = ...`로 설정된 모든 메모리 오버라이드를 초기화하고 `.env` 파일을 다시 읽어 상태를 동기화한다.
 * 매개변수: 없음.
 * 반환값: 없음.
 * 부수효과: `runtimeOverrides` 객체 비우기 및 `loadEnv()` 재실행 (설정 저장 API 이후 최신 `.env` 반영용).
 */
export function clearEnvOverrides() {
  for (const k of Object.keys(runtimeOverrides)) {
    delete runtimeOverrides[k];
  }
  loadEnv();
}

/**
 * [Antigravity-Comment]
 * 역할: 동적 getter/setter를 제공하는 중앙 환경설정 프록시 객체.
 * 참고: 정적 상수(PORT 등)는 프로세스 기동 시 고정되며, LLM/Ollama/백업 LLM 설정은
 *       설정 파일(`broker_config.json`)이나 `.env` 변경 시 서버 재시작 없이 즉시 반영되도록 getter로 조회한다.
 */
export const env = {
  get PORT() {
    return PORT;
  },
  get BROKER_CONFIG_PATH() {
    return BROKER_CONFIG_PATH;
  },
  get GATE_PASSCODE() {
    return GATE_PASSCODE;
  },
  get USE_POSTGRES() {
    return USE_POSTGRES;
  },
  get PROJECT_ROOT() {
    return PROJECT_ROOT;
  },
  // [Antigravity-Comment] 뉴스/시황 분석에 로컬 Ollama 우선 사용 여부 (기본값 true)
  get USE_LOCAL_OLLAMA_NEWS() {
    if (runtimeOverrides.USE_LOCAL_OLLAMA_NEWS !== undefined) {
      return parseBoolFlag(runtimeOverrides.USE_LOCAL_OLLAMA_NEWS, true);
    }
    if (hasExternalEnvOverride('USE_LOCAL_OLLAMA_NEWS')) {
      return parseBoolFlag(process.env.USE_LOCAL_OLLAMA_NEWS, true);
    }
    const bConf = readBrokerConfigSafe();
    if (bConf.use_local_ollama_news !== undefined) {
      return parseBoolFlag(bConf.use_local_ollama_news, true);
    }
    if (bConf.ollama?.use_local_ollama_news !== undefined) {
      return parseBoolFlag(bConf.ollama.use_local_ollama_news, true);
    }
    return parseBoolFlag(process.env.USE_LOCAL_OLLAMA_NEWS, true);
  },
  set USE_LOCAL_OLLAMA_NEWS(val) {
    if (val === undefined || val === null) {
      delete runtimeOverrides.USE_LOCAL_OLLAMA_NEWS;
      delete process.env.USE_LOCAL_OLLAMA_NEWS;
      return;
    }
    const parsed = parseBoolFlag(val, true);
    runtimeOverrides.USE_LOCAL_OLLAMA_NEWS = parsed;
    process.env.USE_LOCAL_OLLAMA_NEWS = String(parsed);
  },
  // [Antigravity-Comment] 로컬 Ollama 서버 엔드포인트 URL (후행 슬래시 제거 정규화, Docker는 host.docker.internal, 로컬은 127.0.0.1 기본값)
  get OLLAMA_BASE_URL() {
    const defaultOllamaUrl =
      process.env.DOCKER_ENV === 'true' ? 'http://host.docker.internal:11434' : 'http://127.0.0.1:11434';
    const raw = (() => {
      if (runtimeOverrides.OLLAMA_BASE_URL !== undefined) {
        return runtimeOverrides.OLLAMA_BASE_URL;
      }
      if (hasExternalEnvOverride('OLLAMA_BASE_URL')) {
        return process.env.OLLAMA_BASE_URL;
      }
      const bConf = readBrokerConfigSafe();
      if (bConf.ollama_base_url) return bConf.ollama_base_url;
      if (bConf.ollama?.base_url) return bConf.ollama.base_url;
      return process.env.OLLAMA_BASE_URL || defaultOllamaUrl;
    })();
    return String(raw || defaultOllamaUrl).trim().replace(/\/+$/, '');
  },
  set OLLAMA_BASE_URL(val) {
    if (val === undefined || val === null) {
      delete runtimeOverrides.OLLAMA_BASE_URL;
      delete process.env.OLLAMA_BASE_URL;
      return;
    }
    const clean = String(val).trim().replace(/\/+$/, '');
    runtimeOverrides.OLLAMA_BASE_URL = clean;
    process.env.OLLAMA_BASE_URL = clean;
  },
  // [Antigravity-Comment] 뉴스 분석에 사용할 Ollama 모델 태그명 (기본값 'qwen3-news')
  get OLLAMA_NEWS_MODEL() {
    const raw = (() => {
      if (runtimeOverrides.OLLAMA_NEWS_MODEL !== undefined) {
        return runtimeOverrides.OLLAMA_NEWS_MODEL;
      }
      if (hasExternalEnvOverride('OLLAMA_NEWS_MODEL')) {
        return process.env.OLLAMA_NEWS_MODEL;
      }
      const bConf = readBrokerConfigSafe();
      if (bConf.ollama_news_model) return bConf.ollama_news_model;
      if (bConf.ollama?.model) return bConf.ollama.model;
      return process.env.OLLAMA_NEWS_MODEL || 'qwen3-news';
    })();
    return String(raw || 'qwen3-news').trim();
  },
  set OLLAMA_NEWS_MODEL(val) {
    if (val === undefined || val === null) {
      delete runtimeOverrides.OLLAMA_NEWS_MODEL;
      delete process.env.OLLAMA_NEWS_MODEL;
      return;
    }
    const clean = String(val).trim();
    runtimeOverrides.OLLAMA_NEWS_MODEL = clean;
    process.env.OLLAMA_NEWS_MODEL = clean;
  },
  // [Antigravity-Comment] Ollama HTTP 요청 타임아웃 (단위: ms, 기본값 25000ms = 25초; 양수가 아니면 기본값 폴백)
  get OLLAMA_TIMEOUT_MS() {
    const raw = (() => {
      if (runtimeOverrides.OLLAMA_TIMEOUT_MS !== undefined) {
        return runtimeOverrides.OLLAMA_TIMEOUT_MS;
      }
      if (hasExternalEnvOverride('OLLAMA_TIMEOUT_MS')) {
        return process.env.OLLAMA_TIMEOUT_MS;
      }
      const bConf = readBrokerConfigSafe();
      if (bConf.ollama_timeout_ms) return bConf.ollama_timeout_ms;
      if (bConf.ollama?.timeout_ms) return bConf.ollama.timeout_ms;
      return process.env.OLLAMA_TIMEOUT_MS || '25000';
    })();
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 25000;
  },
  set OLLAMA_TIMEOUT_MS(val) {
    if (val === undefined || val === null) {
      delete runtimeOverrides.OLLAMA_TIMEOUT_MS;
      delete process.env.OLLAMA_TIMEOUT_MS;
      return;
    }
    const num = Number(val);
    const clean = Number.isFinite(num) && num > 0 ? num : 25000;
    runtimeOverrides.OLLAMA_TIMEOUT_MS = clean;
    process.env.OLLAMA_TIMEOUT_MS = String(clean);
  },
  // [Antigravity-Comment] Gemini API 429/일시 오류 재시도 시 최대 대기 상한 (단위: ms, 기본 및 상한 30000ms = 30초)
  get GEMINI_MAX_RETRY_WAIT_MS() {
    const raw = (() => {
      if (runtimeOverrides.GEMINI_MAX_RETRY_WAIT_MS !== undefined) {
        return runtimeOverrides.GEMINI_MAX_RETRY_WAIT_MS;
      }
      if (hasExternalEnvOverride('GEMINI_MAX_RETRY_WAIT_MS')) {
        return process.env.GEMINI_MAX_RETRY_WAIT_MS;
      }
      const bConf = readBrokerConfigSafe();
      if (bConf.gemini_max_retry_wait_ms) return bConf.gemini_max_retry_wait_ms;
      if (bConf.gemini?.max_retry_wait_ms) return bConf.gemini.max_retry_wait_ms;
      return process.env.GEMINI_MAX_RETRY_WAIT_MS || '30000';
    })();
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return 30000;
    // [Antigravity-Comment] 장시간 블로킹 방지를 위해 30초 상한으로 클램프
    return Math.min(30000, Math.round(num));
  },
  set GEMINI_MAX_RETRY_WAIT_MS(val) {
    if (val === undefined || val === null) {
      delete runtimeOverrides.GEMINI_MAX_RETRY_WAIT_MS;
      delete process.env.GEMINI_MAX_RETRY_WAIT_MS;
      return;
    }
    const num = Number(val);
    const clean = Number.isFinite(num) && num > 0 ? Math.min(30000, Math.round(num)) : 30000;
    runtimeOverrides.GEMINI_MAX_RETRY_WAIT_MS = clean;
    process.env.GEMINI_MAX_RETRY_WAIT_MS = String(clean);
  },
  // [Antigravity-Comment] Ollama 모델 메모리 유지 시간 (기본값 -1: 언로드 없이 상시 유지)
  get OLLAMA_KEEP_ALIVE() {
    const raw = (() => {
      if (runtimeOverrides.OLLAMA_KEEP_ALIVE !== undefined) {
        return runtimeOverrides.OLLAMA_KEEP_ALIVE;
      }
      if (hasExternalEnvOverride('OLLAMA_KEEP_ALIVE')) {
        return process.env.OLLAMA_KEEP_ALIVE;
      }
      const bConf = readBrokerConfigSafe();
      if (bConf.ollama_keep_alive !== undefined && bConf.ollama_keep_alive !== null && bConf.ollama_keep_alive !== '') {
        return bConf.ollama_keep_alive;
      }
      if (bConf.ollama?.keep_alive !== undefined && bConf.ollama?.keep_alive !== null && bConf.ollama?.keep_alive !== '') {
        return bConf.ollama.keep_alive;
      }
      return process.env.OLLAMA_KEEP_ALIVE ?? -1;
    })();
    return normalizeOllamaKeepAlive(raw, -1);
  },
  set OLLAMA_KEEP_ALIVE(val) {
    if (val === undefined || val === null || val === '') {
      delete runtimeOverrides.OLLAMA_KEEP_ALIVE;
      delete process.env.OLLAMA_KEEP_ALIVE;
      return;
    }
    const clean = normalizeOllamaKeepAlive(val, -1);
    runtimeOverrides.OLLAMA_KEEP_ALIVE = clean;
    process.env.OLLAMA_KEEP_ALIVE = String(clean);
  },
  // Tier 2.5 OpenAI-Compatible 백업 LLM 프로바이더 설정 (nvidia_nim | groq | openrouter | openai_compat | none)
  // [Antigravity-Comment] 허용 목록 외의 값은 안전하게 'none'(비활성)으로 정규화한다.
  get BACKUP_LLM_PROVIDER() {
    const raw = runtimeOverrides.BACKUP_LLM_PROVIDER !== undefined
      ? runtimeOverrides.BACKUP_LLM_PROVIDER
      : (hasExternalEnvOverride('BACKUP_LLM_PROVIDER')
        ? process.env.BACKUP_LLM_PROVIDER
        : (readBrokerConfigSafe().backup_llm_provider || process.env.BACKUP_LLM_PROVIDER || 'none'));
    const clean = String(raw || 'none').trim().toLowerCase();
    return ['none', 'nvidia_nim', 'groq', 'openrouter', 'openai_compat'].includes(clean) ? clean : 'none';
  },
  set BACKUP_LLM_PROVIDER(val) {
    if (val === undefined || val === null || val === '') {
      delete runtimeOverrides.BACKUP_LLM_PROVIDER;
      delete process.env.BACKUP_LLM_PROVIDER;
      return;
    }
    const clean = String(val).trim().toLowerCase();
    runtimeOverrides.BACKUP_LLM_PROVIDER = clean;
    process.env.BACKUP_LLM_PROVIDER = clean;
  },
  // [Antigravity-Comment] 백업 LLM API 기본 URL (명시값이 없으면 프로바이더별 공식 엔드포인트 자동 매핑)
  get BACKUP_LLM_BASE_URL() {
    const raw = runtimeOverrides.BACKUP_LLM_BASE_URL !== undefined
      ? runtimeOverrides.BACKUP_LLM_BASE_URL
      : (hasExternalEnvOverride('BACKUP_LLM_BASE_URL')
        ? process.env.BACKUP_LLM_BASE_URL
        : (readBrokerConfigSafe().backup_llm_base_url || process.env.BACKUP_LLM_BASE_URL || ''));
    if (raw) return String(raw).trim().replace(/\/+$/, '');
    const p = this.BACKUP_LLM_PROVIDER;
    if (p === 'nvidia_nim') return 'https://integrate.api.nvidia.com/v1';
    if (p === 'groq') return 'https://api.groq.com/openai/v1';
    if (p === 'openrouter') return 'https://openrouter.ai/api/v1';
    return '';
  },
  set BACKUP_LLM_BASE_URL(val) {
    if (val === undefined || val === null || val === '') {
      delete runtimeOverrides.BACKUP_LLM_BASE_URL;
      delete process.env.BACKUP_LLM_BASE_URL;
      return;
    }
    const clean = String(val).trim().replace(/\/+$/, '');
    runtimeOverrides.BACKUP_LLM_BASE_URL = clean;
    process.env.BACKUP_LLM_BASE_URL = clean;
  },
  // [Antigravity-Comment] 백업 LLM 인증용 API 키 (앞뒤 공백 제거)
  get BACKUP_LLM_API_KEY() {
    const raw = runtimeOverrides.BACKUP_LLM_API_KEY !== undefined
      ? runtimeOverrides.BACKUP_LLM_API_KEY
      : (hasExternalEnvOverride('BACKUP_LLM_API_KEY')
        ? process.env.BACKUP_LLM_API_KEY
        : (readBrokerConfigSafe().backup_llm_api_key || process.env.BACKUP_LLM_API_KEY || ''));
    return String(raw || '').trim();
  },
  set BACKUP_LLM_API_KEY(val) {
    if (val === undefined || val === null || val === '') {
      delete runtimeOverrides.BACKUP_LLM_API_KEY;
      delete process.env.BACKUP_LLM_API_KEY;
      return;
    }
    const clean = String(val).trim();
    runtimeOverrides.BACKUP_LLM_API_KEY = clean;
    process.env.BACKUP_LLM_API_KEY = clean;
  },
  // [Antigravity-Comment] 백업 LLM 모델명 (미지정 시 선택된 프로바이더별 기본 권장 모델로 폴백)
  get BACKUP_LLM_MODEL() {
    const raw = runtimeOverrides.BACKUP_LLM_MODEL !== undefined
      ? runtimeOverrides.BACKUP_LLM_MODEL
      : (hasExternalEnvOverride('BACKUP_LLM_MODEL')
        ? process.env.BACKUP_LLM_MODEL
        : (readBrokerConfigSafe().backup_llm_model || process.env.BACKUP_LLM_MODEL || ''));
    if (raw) return String(raw).trim();
    const p = this.BACKUP_LLM_PROVIDER;
    if (p === 'nvidia_nim') return 'meta/llama-3.1-70b-instruct';
    if (p === 'groq') return 'llama-3.3-70b-versatile';
    if (p === 'openrouter') return 'meta-llama/llama-3.3-70b-instruct';
    return 'gpt-4o-mini';
  },
  set BACKUP_LLM_MODEL(val) {
    if (val === undefined || val === null || val === '') {
      delete runtimeOverrides.BACKUP_LLM_MODEL;
      delete process.env.BACKUP_LLM_MODEL;
      return;
    }
    const clean = String(val).trim();
    runtimeOverrides.BACKUP_LLM_MODEL = clean;
    process.env.BACKUP_LLM_MODEL = clean;
  },
  // [Antigravity-Comment] 백업 LLM 요청 타임아웃 (단위: ms, 기본값 15000ms = 15초)
  get BACKUP_LLM_TIMEOUT_MS() {
    const raw = runtimeOverrides.BACKUP_LLM_TIMEOUT_MS ?? process.env.BACKUP_LLM_TIMEOUT_MS ?? 15000;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 15000;
  },
  set BACKUP_LLM_TIMEOUT_MS(val) {
    if (val === undefined || val === null) {
      delete runtimeOverrides.BACKUP_LLM_TIMEOUT_MS;
      delete process.env.BACKUP_LLM_TIMEOUT_MS;
      return;
    }
    const num = Number(val);
    runtimeOverrides.BACKUP_LLM_TIMEOUT_MS = Number.isFinite(num) && num > 0 ? num : 15000;
    process.env.BACKUP_LLM_TIMEOUT_MS = String(runtimeOverrides.BACKUP_LLM_TIMEOUT_MS);
  },
};

// 4.1 기본 게이트 패스코드 사용 시 보안 경고 출력
// [Antigravity-Comment] 초기 기본 비밀번호('coin') 노출 위험을 기동 로그로 경고한다.
if (GATE_PASSCODE === 'coin') {
  console.warn('\x1b[33m%s\x1b[0m', '⚠️ [보안 경고] 기본 게이트 패스코드(coin)가 사용 중입니다.');
  console.warn('\x1b[33m%s\x1b[0m', '   외부 포트포워딩(9900, 8100) 또는 원격 환경에서는 .env의 GATE_PASSCODE 또는 [환경설정] 메뉴에서 안전한 비밀번호로 변경하세요.');
}

// Ensure base directories exist
// [Antigravity-Comment] SQLite DB/상태(data), 로그(logs), 증권사·LLM 설정(config) 저장용 기본 디렉터리를 기동 시 자동 보장
fs.mkdirSync(path.join(PROJECT_ROOT, 'data'), { recursive: true });
fs.mkdirSync(path.join(PROJECT_ROOT, 'logs'), { recursive: true });
fs.mkdirSync(path.join(PROJECT_ROOT, 'config'), { recursive: true });
