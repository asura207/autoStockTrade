/**
 * [Antigravity-Comment]
 * 파일명: backend/common/auth_session.mjs
 *
 * [전체 역할]
 * - 대시보드 및 백엔드 API 접근을 보호하는 HMAC-SHA256 서명 기반 세션 인증 모듈입니다.
 * - 입장 코드(Gate Passcode) 기반 토큰 발급/검증, KST 일일 자동 만료, IP별 로그인 실패 레이트 리밋,
 *   신뢰 프록시 판별 및 동적 CORS 헤더 생성 기능을 제공합니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - API 서버(`node_server.mjs`) 및 인증 미들웨어에서 요청 검증 시 직접 호출됩니다.
 * - `backend/config/env.mjs`의 `PROJECT_ROOT`를 사용하여 비밀키 파일(`data/.session_secret`) 경로를 결정합니다.
 * - SQLite `system_settings` 테이블(`gate_passcode` 키)에서 동적 입장 코드를 조회하며, 미설정 시 환경변수/기본값으로 폴백합니다.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config/env.mjs';

// [Antigravity-Comment] 브라우저 쿠키에 저장되는 세션 식별자 이름 (HttpOnly 쿠키 키)
export const SESSION_COOKIE_NAME = 'autoStockTrader_session';
// [Antigravity-Comment] 세션 토큰 최대 유효 기간 (밀리초 단위: 24시간 = 86,400,000ms). 단, KST 날짜 변경 시 조기 만료됨.
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
// [Antigravity-Comment] 동일 IP에서 허용되는 최대 연속 인증 실패 횟수 (5회 실패 시 계정/IP 잠금 발동)
const AUTH_RATE_LIMIT_MAX_ATTEMPTS = 5;
// [Antigravity-Comment] 인증 실패 횟수를 누적 추적하는 시간 윈도우 (밀리초 단위: 10분)
const AUTH_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
// [Antigravity-Comment] 최대 실패 횟수 초과 시 적용되는 일시 차단(잠금) 지속 시간 (밀리초 단위: 15분)
const AUTH_RATE_LIMIT_LOCK_MS = 15 * 60 * 1000;

// [Antigravity-Comment] IP별 인증 실패 이력을 보관하는 인메모리 맵 (키: 클라이언트 IP, 값: { count, firstFailAt, lockedUntil })
const authFailedAttemptsByIp = new Map();
// [Antigravity-Comment] 디스크 I/O 및 환경변수 파싱을 반복하지 않기 위한 프로세스 내 세션 HMAC 비밀키 캐시
let cachedSessionSecret = null;

/**
 * [Antigravity-Comment]
 * KST(Asia/Seoul) 기준 'YYYY-MM-DD' 형식의 날짜 문자열을 반환합니다.
 * 세션 토큰의 일일 단위 자동 만료(`kst_date` 클레임 대조)에 사용됩니다.
 *
 * @param {Date} [date=new Date()] - 변환할 기준 시각
 * @returns {string} 'YYYY-MM-DD' 형식의 KST 날짜 문자열 (en-CA 로캘 포맷 활용)
 */
export function todayKstDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * [Antigravity-Comment]
 * 두 문자열을 SHA-256 해시 다이제스트로 정규화한 뒤 상수 시간(`crypto.timingSafeEqual`)으로 비교합니다.
 * 입력 문자열 길이가 달라도 고정 길이(32바이트)로 해싱되므로 타이밍 공격(Timing Attack) 및 길이 노출을 방지합니다.
 *
 * @param {string} a - 비교할 첫 번째 문자열
 * @param {string} b - 비교할 두 번째 문자열
 * @returns {boolean} 두 문자열이 동일하면 true, 다르면 false
 */
export function timingSafeEqualText(a, b) {
  const da = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const db = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

const SCRYPT_PREFIX = 'scrypt$';

/**
 * [Antigravity-Comment]
 * 저장된 패스코드 문자열이 `scrypt$<saltHex>$<derivedHex>` 해시 포맷인지 판별합니다.
 */
export function isHashedPasscode(val) {
  return /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/i.test(String(val ?? '').trim());
}

/**
 * [Antigravity-Comment]
 * 평문 입장 코드를 16바이트 랜덤 솔트 기반 `crypto.scryptSync` 해시 문자열(`scrypt$<salt>$<hash>`)로 변환합니다.
 * 이미 해시된 문자열이 전달되면 이중 해싱하지 않고 그대로 반환합니다.
 */
export function hashGatePasscode(plain) {
  const trimmed = String(plain ?? '').trim();
  if (!trimmed) throw new Error('입장 코드가 비어 있습니다.');
  if (isHashedPasscode(trimmed)) return trimmed;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(trimmed, Buffer.from(salt, 'hex'), 32).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}

/**
 * [Antigravity-Comment]
 * 사용자 입력 입장 코드(`inputCode`)를 저장된 패스코드(`storedValue`: scrypt 해시 또는 레거시 평문)와 상수 시간 비교합니다.
 */
// 서버 측 로그아웃 세션 폐기 목록 (token -> expMs)
const revokedSessionTokens = new Map();

function pruneRevokedTokens(nowMs = Date.now()) {
  if (revokedSessionTokens.size === 0) return;
  for (const [tok, exp] of revokedSessionTokens.entries()) {
    if (!Number.isFinite(exp) || exp <= nowMs) {
      revokedSessionTokens.delete(tok);
    }
  }
}

export function revokeSessionToken(token, ttlMs = 24 * 60 * 60 * 1000) {
  if (!token || typeof token !== 'string') return;
  pruneRevokedTokens();
  let exp = Date.now() + ttlMs;
  try {
    const parts = token.split('.');
    if (parts.length === 2) {
      const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      if (Number(payload?.exp) > Date.now()) exp = Number(payload.exp);
    }
  } catch (_) {}
  revokedSessionTokens.set(token, exp);
}

export function verifyGatePasscode(inputCode, storedValue) {
  const input = String(inputCode ?? '').trim();
  const stored = String(storedValue ?? '').trim();
  if (!input || !stored) return false;
  if (!isHashedPasscode(stored)) {
    return false;
  }
  const [, saltHex, hashHex] = stored.split('$');
  const actualBuf = crypto.scryptSync(input, Buffer.from(saltHex, 'hex'), 32);
  const expectedBuf = Buffer.from(hashHex, 'hex');
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * [Antigravity-Comment]
 * 현재 유효 패스코드(해시 또는 평문)가 초기 기본값(`'coin'`)인지 판별합니다.
 */
export function isDefaultGatePasscode(storedValue) {
  return verifyGatePasscode('coin', storedValue);
}

/**
 * [Antigravity-Comment]
 * 입장 코드 변경 시 기존에 발급된 모든 세션 토큰을 즉시 무효화하기 위한 버전 태그를 생성합니다.
 * 입장 코드 평문을 토큰에 직접 넣지 않고 SHA-256 앞 16자리 hex만 추출하여 저장합니다.
 *
 * @param {string} passcode - 현재 유효한 입장 코드
 * @returns {string} 16자리 hex 버전 태그
 */
function passcodeVersionTag(passcode) {
  return crypto.createHash('sha256').update(String(passcode ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * [Antigravity-Comment]
 * HMAC 세션 서명 키를 로드하거나 `data/.session_secret`(권한 0600)에 새로 생성합니다.
 *
 * [우선순위 및 폴백 흐름]
 * 1. 메모리 캐시(`cachedSessionSecret`) 존재 시 즉시 반환
 * 2. 환경변수 `SESSION_SECRET`(16자 이상) 설정 시 해당 값 사용
 * 3. 테스트 모드(`:memory:` SQLite 또는 `AUTOSTOCK_TEST_MODE=1`)에서는 디스크 오염 방지를 위해 임시 랜덤 키 생성
 * 4. 운영 환경에서는 `data/.session_secret` 파일에서 32자 이상 키를 읽거나, 없으면 32바이트 랜덤 hex를 생성해 0600 권한으로 저장
 * 5. 파일 시스템 오류 발생 시 프로세스 수명 동안 유효한 메모리 랜덤 키로 안전 폴백
 *
 * @returns {string} HMAC 서명용 비밀키 문자열
 */
export function getSessionSecret() {
  if (cachedSessionSecret) return cachedSessionSecret;

  const envSecret = String(process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) {
    cachedSessionSecret = envSecret;
    return cachedSessionSecret;
  }

  // 단위 테스트(:memory:)에서는 디스크 파일을 오염시키지 않고 메모리 비밀키 사용
  if (process.env.SQLITE_DB_PATH === ':memory:' || process.env.AUTOSTOCK_TEST_MODE === '1') {
    cachedSessionSecret = crypto.randomBytes(32).toString('hex');
    return cachedSessionSecret;
  }

  const secretPath = path.join(PROJECT_ROOT, 'data', '.session_secret');
  try {
    if (fs.existsSync(secretPath)) {
      const saved = fs.readFileSync(secretPath, 'utf8').trim();
      if (saved.length >= 32) {
        cachedSessionSecret = saved;
        return cachedSessionSecret;
      }
    }
    // [Antigravity-Comment] 비밀키 디렉터리(0700) 및 파일(0600)을 소유자 전용 권한으로 생성해 타 사용자 열람 차단
    fs.mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(secretPath, 0o600); } catch {}
    cachedSessionSecret = generated;
    return cachedSessionSecret;
  } catch {
    cachedSessionSecret = crypto.randomBytes(32).toString('hex');
    return cachedSessionSecret;
  }
}

/**
 * [Antigravity-Comment]
 * 테스트 격리를 위해 메모리에 캐시된 세션 비밀키와 IP별 인증 실패 레이트 리밋 맵을 초기화합니다.
 * 부수효과: `cachedSessionSecret`을 null로 만들고 `authFailedAttemptsByIp`를 비웁니다.
 */
export function resetAuthSessionStateForTest() {
  cachedSessionSecret = null;
  authFailedAttemptsByIp.clear();
}

/**
 * [Antigravity-Comment]
 * DB(`system_settings.gate_passcode`)에 저장된 입장 코드를 반환합니다.
 * DB 조회 실패나 응답 불일치 시 다른 코드로 인증하지 않는다.
 *
 * @param {object|null} db - better-sqlite3 데이터베이스 인스턴스
 * @returns {string} 현재 적용 중인 입장 코드 문자열
 */
export function getEffectiveGatePasscode(db) {
  // 초기 입장 코드 설정은 seedInitialData에서 처리한다.
  try {
    const row = db.prepare("SELECT key, value FROM system_settings WHERE key = 'gate_passcode'").get();
    if (row?.key === 'gate_passcode' && typeof row.value === 'string' && row.value.trim()) {
      return row.value.trim();
    }
  } catch { /* 인증 실패 횟수와 구분하여 호출자에게 서비스 장애로 전달한다. */ }
  throw Object.assign(new Error('입장 코드 설정을 조회하지 못했습니다. 잠시 후 다시 시도해 주세요.'), {
    code: 'GATE_UNAVAILABLE',
  });
}

/**
 * [Antigravity-Comment]
 * HMAC-SHA256으로 서명된 세션 토큰(`<base64url_payload>.<base64url_sig>`)을 생성합니다.
 * 페이로드에는 발급시각(`iat`), 만료시각(`exp`), KST 날짜(`kst_date`), 입장코드 버전(`v`), 랜덤 논스(`nonce`)가 포함됩니다.
 *
 * @param {string} passcode - 토큰 버전 태그 산출에 사용할 현재 입장 코드
 * @returns {string} 서명된 세션 토큰 문자열
 */
export function createSignedSessionToken(passcode) {
  const nowMs = Date.now();
  const payload = {
    iat: nowMs,
    exp: nowMs + SESSION_TTL_MS,
    kst_date: todayKstDateString(new Date(nowMs)),
    v: passcodeVersionTag(passcode),
    nonce: crypto.randomBytes(8).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

/**
 * [Antigravity-Comment]
 * 전달된 세션 토큰의 서명 무결성, 만료 시각, KST 당일 여부, 입장 코드 버전을 순차 검증합니다.
 *
 * [검증 단계]
 * 1. `<payload>.<sig>` 2단 구조 형식 확인
 * 2. HMAC-SHA256 재계산 후 `timingSafeEqual`로 서명 위변조 검증
 * 3. `payload.exp`가 현재 시각(`Date.now()`)보다 큰지 만료 여부 확인
 * 4. `payload.kst_date`가 오늘 KST 날짜와 일치하는지 확인 (자정 경과 시 재로그인 강제)
 * 5. `payload.v`가 현재 입장 코드의 버전 태그와 일치하는지 확인 (비밀번호 변경 시 기존 세션 일괄 무효화)
 *
 * @param {string} token - 클라이언트가 전달한 세션 토큰
 * @param {string} passcode - 현재 유효한 입장 코드
 * @returns {boolean} 유효한 세션 토큰이면 true, 아니면 false
 */
export function verifySignedSessionToken(token, passcode) {
  if (!token || typeof token !== 'string') return false;
  pruneRevokedTokens();
  if (revokedSessionTokens.has(token)) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return false;
    if (Number(payload.exp || 0) <= Date.now()) return false;
    if (String(payload.kst_date || '') !== todayKstDateString()) return false;
    if (!timingSafeEqualText(payload.v || '', passcodeVersionTag(passcode))) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * [Antigravity-Comment]
 * HTTP 요청의 `Cookie` 헤더 문자열을 파싱하여 `{ key: value }` 객체로 반환합니다.
 * 첫 번째 `=` 기준으로만 분리하여 값 내부에 `=`가 포함된 토큰(예: Base64 패딩)도 손상 없이 보존합니다.
 *
 * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
 * @returns {Record<string, string>} 파싱된 쿠키 맵
 */
export function parseRequestCookies(req) {
  const raw = String(req?.headers?.cookie || '');
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

/**
 * [Antigravity-Comment]
 * HTTP 요청에서 인증 토큰을 추출합니다.
 * 1순위: 세션 쿠키(`SESSION_COOKIE_NAME`)
 * 2순위: `Authorization: Bearer <token>` 헤더
 *
 * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
 * @returns {string} 추출된 토큰 문자열 (없으면 빈 문자열)
 */
export function extractAuthToken(req) {
  const cookies = parseRequestCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  const authHeader = String(req?.headers?.authorization || '').trim();
  if (/^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  return '';
}

/**
 * [Antigravity-Comment]
 * HTTP 요청이 유효한 인증 세션을 보유하고 있는지 최종 판정합니다.
 *
 * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
 * @param {object|null} db - SQLite DB 인스턴스
 * @returns {boolean} 인증 통과 시 true, 미인증/만료/위변조 시 false
 */
export function isRequestAuthenticated(req, db) {
  const token = extractAuthToken(req);
  if (!token) return false;
  const expected = getEffectiveGatePasscode(db);
  return verifySignedSessionToken(token, expected);
}

/**
 * [Antigravity-Comment]
 * 로그인 성공 시 응답 `Set-Cookie` 헤더에 설정할 세션 쿠키 문자열을 생성합니다.
 * 리버스 프록시(`x-forwarded-proto: https`) 또는 직접 TLS 소켓(`req.socket.encrypted`) 환경이면
 * `Secure` 속성을 자동으로 추가하고, XSS 방지를 위해 `HttpOnly`와 `SameSite=Lax`를 항상 적용합니다.
 *
 * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
 * @param {string} token - 발급된 세션 토큰
 * @param {number} [maxAgeSec=86400] - 쿠키 만료 시간(초), 기본 24시간
 * @returns {string} `Set-Cookie` 헤더 값 문자열
 */
export function buildSessionCookieHeader(req, token, maxAgeSec = 86400) {
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = xfProto.split(',')[0]?.trim() === 'https' || Boolean(req?.socket?.encrypted);
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps ? '; Secure' : ''}`;
}

/**
 * [Antigravity-Comment]
 * 소켓 원격 주소가 로컬 루프백(`127.0.0.1`, `::1`, IPv4-mapped `::ffff:127.0.0.1`)인지 판별합니다.
 * 로컬 리버스 프록시(예: Nginx, cloudflared)로부터 전달된 헤더를 신뢰할지 결정할 때 사용합니다.
 *
 * @param {string} [remoteAddress=''] - `req.socket.remoteAddress` 값
 * @returns {boolean} 루프백 주소이면 true
 */
export function isLoopbackAddress(remoteAddress = '') {
  const raw = String(remoteAddress || '');
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}

/**
 * [Antigravity-Comment]
 * 레이트 리밋 식별용 실제 클라이언트 IP 주소를 추출합니다.
 * 스푸핑 방지를 위해 실제 소켓 연결이 루프백(신뢰 가능한 로컬 프록시)인 경우에만
 * `CF-Connecting-IP` 또는 `X-Forwarded-For` 헤더를 신뢰하며, 그 외에는 소켓 IP를 직접 사용합니다.
 *
 * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
 * @returns {string} 정규화된 클라이언트 IPv4/IPv6 문자열
 */
export function getClientIpForAuth(req) {
  const rawRemote = String(req?.socket?.remoteAddress || '127.0.0.1');
  if (isLoopbackAddress(rawRemote)) {
    const cfIp = String(req?.headers?.['cf-connecting-ip'] || '').trim();
    if (cfIp) return cfIp;
    const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0]?.trim();
    if (xff) return xff;
  }
  // [Antigravity-Comment] Node.js 듀얼 스택 소켓의 '::ffff:' 접두어를 제거해 순수 IPv4 형태로 통일
  return rawRemote.replace(/^::ffff:/, '') || '127.0.0.1';
}

/**
 * [Antigravity-Comment]
 * 특정 IP가 현재 인증 레이트 리밋(잠금 상태)에 걸려 있는지 확인합니다.
 * 부수효과:
 * - 맵 크기가 1000건을 넘으면 만료된 기록을 일괄 가비지 컬렉션하여 메모리 누수를 방지합니다.
 * - 해당 IP의 실패 윈도우(`AUTH_RATE_LIMIT_WINDOW_MS`)가 지났으면 기록을 삭제합니다.
 *
 * @param {string} ip - 클라이언트 IP 주소
 * @returns {{ blocked: boolean, retryAfterSec: number }} 차단 여부 및 남은 잠금 시간(초)
 */
export function checkAuthRateLimit(ip) {
  const now = Date.now();
  if (authFailedAttemptsByIp.size > 1000) {
    for (const [k, rec] of authFailedAttemptsByIp.entries()) {
      if (rec.lockedUntil <= now && now - rec.firstFailAt > AUTH_RATE_LIMIT_WINDOW_MS) {
        authFailedAttemptsByIp.delete(k);
      }
    }
  }
  const rec = authFailedAttemptsByIp.get(ip);
  if (!rec) return { blocked: false, retryAfterSec: 0 };
  if (rec.lockedUntil > now) {
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)) };
  }
  if (now - rec.firstFailAt > AUTH_RATE_LIMIT_WINDOW_MS) {
    authFailedAttemptsByIp.delete(ip);
    return { blocked: false, retryAfterSec: 0 };
  }
  return { blocked: false, retryAfterSec: 0 };
}

/**
 * [Antigravity-Comment]
 * 특정 IP의 인증 실패 횟수를 1 증가시키고, 최대 허용 횟수(`AUTH_RATE_LIMIT_MAX_ATTEMPTS`) 도달 시 잠금을 설정합니다.
 * 이전 실패 기록이 없거나 윈도우 시간이 경과했으면 카운트를 1로 새로 시작합니다.
 * 부수효과: `authFailedAttemptsByIp` 맵 상태를 갱신합니다.
 *
 * @param {string} ip - 클라이언트 IP 주소
 * @returns {{ count: number, firstFailAt: number, lockedUntil: number, remaining: number, maxAttempts: number }} 갱신된 실패 상태 및 잔여 시도 횟수
 */
export function recordAuthFailure(ip) {
  const now = Date.now();
  let rec = authFailedAttemptsByIp.get(ip);
  if (!rec || now - rec.firstFailAt > AUTH_RATE_LIMIT_WINDOW_MS) {
    rec = { count: 1, firstFailAt: now, lockedUntil: 0 };
  } else {
    rec.count += 1;
  }
  if (rec.count >= AUTH_RATE_LIMIT_MAX_ATTEMPTS) {
    rec.lockedUntil = now + AUTH_RATE_LIMIT_LOCK_MS;
  }
  authFailedAttemptsByIp.set(ip, rec);
  return {
    ...rec,
    remaining: Math.max(0, AUTH_RATE_LIMIT_MAX_ATTEMPTS - rec.count),
    maxAttempts: AUTH_RATE_LIMIT_MAX_ATTEMPTS,
  };
}

/**
 * [Antigravity-Comment]
 * 로그인 성공 시 해당 IP의 인증 실패 누적 기록을 삭제합니다.
 * 부수효과: `authFailedAttemptsByIp` 맵에서 해당 IP 엔트리를 제거합니다.
 *
 * @param {string} ip - 클라이언트 IP 주소
 */
export function clearAuthFailures(ip) {
  authFailedAttemptsByIp.delete(ip);
}

/**
 * [Antigravity-Comment]
 * 동일 호스트(`Host` 또는 신뢰된 루프백 프록시의 `X-Forwarded-Host`) 또는
 * 환경변수 `CORS_ALLOWED_ORIGINS` 목록에 포함된 Origin에 대해서만 CORS 허용 헤더를 생성합니다.
 * 허용되지 않은 Origin에는 `Vary: Origin`만 반환하여 교차 출처 크리덴셜 노출을 차단합니다.
 *
 * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
 * @returns {Record<string, string>} 응답에 병합할 CORS 관련 HTTP 헤더 객체
 */
export function getCorsHeaders(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return {};
  const rawRemote = String(req?.socket?.remoteAddress || '');
  // [Antigravity-Comment] 외부 클라이언트가 X-Forwarded-Host를 위조하지 못하도록 루프백 프록시 경유 요청만 신뢰
  const trustedProxy = isLoopbackAddress(rawRemote);
  const host = String(req?.headers?.host || '').trim();
  const forwardedHost = trustedProxy
    ? String(req?.headers?.['x-forwarded-host'] || '').split(',')[0]?.trim()
    : '';
  const allowedList = String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const matchesHost = (h) => Boolean(h && (origin === `http://${h}` || origin === `https://${h}`));

  if (matchesHost(host) || matchesHost(forwardedHost) || allowedList.includes(origin)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      Vary: 'Origin',
    };
  }
  return { Vary: 'Origin' };
}
