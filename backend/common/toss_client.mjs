import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getUsMarketSessionStatus, isKoreanFxPrimeHours } from './market_session.mjs';

/**
 * [Antigravity-Comment]
 * 파일 역할: 토스증권 Open API (v1.2.28) 정식 연동 클라이언트
 * 아키텍처 위치:
 *   - backend/common 레이어에 위치하며, 실전/가상 매매 엔진, 시세 수집기, 계좌 동기화 라우터에서
 *     미국·국내 주식 실시간 시세, 환율, 계좌 잔고/예수금 및 실전 주문을 수행할 때 호출됩니다.
 *   - kiwoom_client.mjs 등 다른 브로커 클라이언트와 함께 멀티 브로커 추상화의 토스증권 측 구현체를 담당합니다.
 * 주요 의존 모듈 및 외부 연동:
 *   - Node 내장 fs, path: 설정 파일(config/broker_config.json, config/kis_config.json) 및 OAuth 토큰 캐시 파일(.toss_token.json) 입출력
 *   - 외부 API(https://openapi.tossinvest.com):
 *     * OAuth 2.0 Client Credentials 인증 (/oauth2/token) 및 401 자동 복구(동시성 뮤텍스 적용)
 *     * 미국주식 0초 지연 실시간 시세 (/api/v1/prices)
 *     * 미국/국내 시장 캘린더 및 장운영 상태 조회 (/api/v1/market-calendar/US)
 *     * 실시간 USD/KRW 환율 조회 (/api/v1/exchange-rate)
 *     * 계좌 식별자(accountSeq) 기반 매수 가능 예수금(/api/v1/buying-power), 보유종목(/api/v1/holdings), 실전 주문(/api/v1/orders)
 *   - 안전 원칙: 실전 주문/잔고 조회 시 임의의 가상 Mock 주문 fallback을 수행하지 않습니다.
 */
export class TossClient {
  /**
   * [Antigravity-Comment]
   * TossClient 인스턴스를 초기화합니다.
   * @param {string} projectRoot - 설정 파일(config/) 및 토큰 캐시 파일의 기준이 되는 프로젝트 루트 절대 경로
   */
  constructor(projectRoot) {
    /** @type {string} 프로젝트 루트 경로 */
    this.projectRoot = projectRoot;
    /** @type {string|null} 메모리에 캐시된 OAuth 2.0 Bearer 액세스 토큰 */
    this.token = null;
    /** @type {number} 현재 토큰의 만료 시각 (Unix epoch milliseconds) */
    this.tokenExpiresAt = 0;
    /** @type {Promise<string|null>|null} 동시 다발적 토큰 발급 요청을 단일 호출로 병합하기 위한 뮤텍스 프로미스 */
    this._tokenPromise = null;
    /** @type {number|string|null} 토스증권 API 헤더(X-Tossinvest-Account)에 전달할 계좌 순번 ID */
    this.cachedAccountSeq = null;
    /** @type {string|null} 캐시된 실계좌 번호 문자열 */
    this.cachedAccountNo = null;
    /** @type {number} 캐시된 USD/KRW 환율 (API 실패 시 기본 폴백값 1340원) */
    this.cachedExchangeRate = 1340;
    /** @type {number} 마지막 환율 조회 성공 시각 (ms, TTL 5분 캐시 판별용) */
    this.lastExchangeRateTime = 0;
    /** @type {number} 레이트 리밋 계산용 마지막 API 요청 예정 시각 (ms) */
    this.lastRequestTime = 0;
    /** @type {number} 요청 간 최소 대기 간격 (150ms -> 초당 약 6~7건 수준으로 제한하여 429 방지) */
    this.minIntervalMs = 150; // 초당 최대 6~7건 레이트 리밋 보호
    /** @type {Map<string, {timestamp: number, data: Object}>} 종목별 단기 시세 캐시 (기본 4초 TTL) */
    this.priceCache = new Map(); // 단기(1.5초) 시세 캐시
    /** @type {Map<string, string>} 종목 코드별 한글/영문 종목명 보조 캐시 */
    this.stockInfoCache = new Map();
    /** @type {{ code: string, httpStatus: number, message: string, endpoint: string, timestamp: number } | null} 최근 계좌·주문 API 장애 상태 */
    this._lastApiError = null;
    /** @type {number} 마지막 계좌·주문 API 정상 응답 시각 (ms) */
    this._lastApiSuccessAt = 0;
  }

  /**
   * [Antigravity-Comment]
   * 토스 API 응답 오류 본문을 분석해 헬스 배지 표기용 장애 상태를 기록합니다.
   * @param {number} httpStatus - HTTP 응답 상태 코드
   * @param {string} [errBody=''] - 응답 본문 문자열
   * @param {string} [endpoint=''] - 호출된 API 경로
   */
  recordApiHttpError(httpStatus, errBody = '', endpoint = '') {
    const bodyStr = String(errBody || '');
    const lower = bodyStr.toLowerCase();
    const now = Date.now();
    if (lower.includes('ip-not-allowed') || bodyStr.includes('허용되지 않은 IP')) {
      this._lastApiError = {
        code: 'ip-not-allowed',
        httpStatus,
        message: '토스증권 허용 IP 차단 (403 ip-not-allowed) — 허용 IP 설정을 확인하세요',
        endpoint,
        timestamp: now,
      };
      return;
    }
    if (lower.includes('"maintenance"') || lower.includes('maintenance')) {
      this._lastApiError = {
        code: 'maintenance',
        httpStatus,
        message: '토스증권 API 정기점검 중입니다.',
        endpoint,
        timestamp: now,
      };
      return;
    }
    if (httpStatus === 401 || httpStatus === 403) {
      this._lastApiError = {
        code: 'auth-error',
        httpStatus,
        message: `토스증권 API 인증/권한 오류 (HTTP ${httpStatus})`,
        endpoint,
        timestamp: now,
      };
      return;
    }
    if (httpStatus >= 500) {
      this._lastApiError = {
        code: 'api-error',
        httpStatus,
        message: `토스증권 API 서버 오류 (HTTP ${httpStatus})`,
        endpoint,
        timestamp: now,
      };
    }
  }

  /**
   * [Antigravity-Comment]
   * 계좌·주문 API 정상 응답 시 기록된 장애 상태를 해제합니다.
   */
  clearApiError() {
    this._lastApiError = null;
    this._lastApiSuccessAt = Date.now();
  }

  /**
   * [Antigravity-Comment]
   * 프로젝트 config 디렉터리에서 토스증권 API 접속 설정을 읽어옵니다.
   * 동작 순서:
   *   1) config/broker_config.json의 `toss` 섹션 우선 로드
   *   2) 없을 경우 하위 호환용 레거시 config/kis_config.json의 `real` 섹션 폴백 로드
   *   3) 둘 다 없거나 파싱 실패 시 빈 키와 기본 base_url 반환
   * @returns {{api_key: string, api_secret: string, account_no: string, base_url: string}}
   */
  loadConfig() {
    const configPath = path.join(this.projectRoot, 'config', 'broker_config.json');
    const legacyConfigPath = path.join(this.projectRoot, 'config', 'kis_config.json');

    if (fs.existsSync(configPath)) {
      try {
        const conf = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const toss = conf.toss || {};
        return {
          api_key: toss.api_key || '',
          api_secret: toss.api_secret || '',
          account_no: toss.account_no || '',
          base_url: toss.base_url || 'https://openapi.tossinvest.com',
        };
      } catch (e) {
        console.error('[Toss] broker_config.json 파싱 오류:', e.message);
      }
    } else if (fs.existsSync(legacyConfigPath)) {
      try {
        const conf = JSON.parse(fs.readFileSync(legacyConfigPath, 'utf8'));
        return {
          api_key: conf.real?.app_key || '',
          api_secret: conf.real?.app_secret || '',
          account_no: conf.real?.account_no || '',
          base_url: 'https://openapi.tossinvest.com',
        };
      } catch (e) {}
    }

    return {
      api_key: '',
      api_secret: '',
      account_no: '',
      base_url: 'https://openapi.tossinvest.com',
    };
  }

  /**
   * [Antigravity-Comment]
   * API 호출 과다(429 Too Many Requests)를 예방하기 위한 간이 스로틀러(Rate Limiter)입니다.
   * 계산 방식:
   *   - 이전 예약 시각(this.lastRequestTime)이 현재 시각보다 과거면 현재 시각으로 보정합니다.
   *   - wait = clamp(lastRequestTime - now, 0, 1000)으로 최대 대기 시간을 1초로 상한 제한합니다.
   *   - 다음 요청이 순차적으로 간격을 두도록 lastRequestTime을 minIntervalMs만큼 전진시킵니다.
   * @returns {Promise<void>}
   */
  async rateLimitWait() {
    const now = Date.now();
    if (this.lastRequestTime < now) {
      this.lastRequestTime = now;
    }
    const wait = Math.min(1000, Math.max(0, this.lastRequestTime - now));
    this.lastRequestTime = Math.min(now + 1000, this.lastRequestTime + this.minIntervalMs);
    if (wait > 0) {
      await new Promise((res) => setTimeout(res, wait));
    }
  }

  /**
   * [Antigravity-Comment]
   * 프로세스 간·재기동 시에도 유효한 OAuth 토큰을 재사용하기 위한 로컬 캐시 파일 경로를 반환합니다.
   * @returns {string} config/.toss_token.json 절대 경로
   */
  getTokenFilePath() {
    return path.join(this.projectRoot, 'config', '.toss_token.json');
  }

  /**
   * [Antigravity-Comment]
   * 디스크의 .toss_token.json에서 유효한 토큰을 로드하여 인스턴스 메모리에 복원합니다.
   * 안전 여유시간 60초(60000ms) 이상 남은 토큰만 유효한 것으로 간주합니다.
   * @returns {string|null} 유효한 액세스 토큰 또는 null
   */
  loadCachedToken() {
    const tokenFile = this.getTokenFilePath();
    if (fs.existsSync(tokenFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
        if (data.access_token && data.expires_at > Date.now() + 60000) {
          this.token = data.access_token;
          this.tokenExpiresAt = data.expires_at;
          return this.token;
        }
      } catch (e) {}
    }
    return null;
  }

  /**
   * [Antigravity-Comment]
   * 발급받은 OAuth 액세스 토큰과 만료 시각을 파일(.toss_token.json) 및 메모리에 저장합니다.
   * 부수효과: 파일 권한을 소유자 전용(0o600)으로 설정하여 토큰 노출을 방지합니다.
   * @param {string} token - 발급받은 Bearer 액세스 토큰
   * @param {number} expiresInSec - 토큰 유효 기간(초)
   */
  saveCachedToken(token, expiresInSec) {
    const tokenFile = this.getTokenFilePath();
    const tmpFile = `${tokenFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      const expiresAt = Date.now() + (expiresInSec * 1000);
      fs.writeFileSync(tmpFile, JSON.stringify({ access_token: token, expires_at: expiresAt }), { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmpFile, 0o600); } catch (_) {}
      fs.renameSync(tmpFile, tokenFile);
      this.token = token;
      this.tokenExpiresAt = expiresAt;
    } catch (e) {
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
    }
  }

  /**
   * [Antigravity-Comment]
   * 1. 토스증권 OAuth 2.0 인증 토큰 발급 및 조회 (공용 캐시 파일 .toss_token.json 공유)
   * 처리 흐름:
   *   1) forceRefresh가 false이면 메모리 캐시 -> 파일 캐시 순으로 잔여 수명 60초 초과 토큰 확인
   *   2) 동시 호출 중복 발급 방지를 위해 진행 중인 _tokenPromise가 있으면 그대로 await 공유
   *   3) POST /oauth2/token (grant_type=client_credentials, 타임아웃 8초) 호출 후 성공 시 캐시 저장
   *   4) 키 미설정 또는 네트워크/HTTP 오류 시 예외를 던지지 않고 null 반환
   * @param {boolean} [forceRefresh=false] - true면 기존 캐시를 무시하고 신규 토큰 강제 발급
   * @returns {Promise<string|null>} 액세스 토큰 문자열 또는 실패 시 null
   */
  async getAuthToken(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh) {
      if (this.token && this.tokenExpiresAt > now + 60000) {
        return this.token;
      }
      const fileToken = this.loadCachedToken();
      if (fileToken) {
        return fileToken;
      }
    }

    if (this._tokenPromise) {
      return this._tokenPromise;
    }

    this._tokenPromise = (async () => {
      const config = this.loadConfig();
      if (!config.api_key || !config.api_secret) {
        return null;
      }

      await this.rateLimitWait();

      try {
        const params = new URLSearchParams();
        params.append('grant_type', 'client_credentials');
        params.append('client_id', config.api_key);
        params.append('client_secret', config.api_secret);

        const resp = await fetch(`${config.base_url}/oauth2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          signal: AbortSignal.timeout(8000),
        });

        if (resp.ok) {
          const data = await resp.json();
          if (data.access_token) {
            // expires_in 미제공 시 토스 표준 24시간(86400초) 기본값 사용
            const expiresInSec = data.expires_in ? parseInt(data.expires_in, 10) : 86400;
            this.saveCachedToken(data.access_token, expiresInSec);
            return this.token;
          }
        } else {
          const errText = await resp.text();
          console.warn(`[Toss] 인증 토큰 발급 실패 (${resp.status}):`, errText);
        }
      } catch (e) {
        console.warn(`[Toss] 인증 토큰 발급 네트워크 오류: ${e.message}`);
      }
      return null;
    })().finally(() => {
      // 다음 갱신 시 새 요청이 가능하도록 뮤텍스 해제
      this._tokenPromise = null;
    });

    return this._tokenPromise;
  }

  /**
   * [Antigravity-Comment]
   * 공통 인증 API 호출 래퍼입니다. (401 / token-revoked 자동 갱신 및 1회 재시도 지원)
   * 처리 흐름:
   *   1) 유효한 OAuth 토큰 획득 (불가 시 즉시 Error throw)
   *   2) needAccountSeq === true이면 getAccountSeq()로 accountSeq 조회 후 `X-Tossinvest-Account` 헤더 주입
   *   3) rateLimitWait() 스로틀링 적용 후 fetch 실행 (기본 타임아웃 10초)
   *   4) HTTP 401 응답 및 retryCount > 0이면 메모리 토큰 무효화 -> forceRefresh 재발급 -> 재귀 재시도
   * @param {string} urlPath - `/api/...` 상대 경로 또는 전체 URL
   * @param {RequestInit} [options={}] - fetch 옵션 (headers, method, body, signal 등)
   * @param {boolean} [needAccountSeq=true] - 계좌 헤더(`X-Tossinvest-Account`) 필요 여부 (시세/환율/계좌목록 조회는 false)
   * @param {number} [retryCount=1] - 401 인증 만료 시 남은 재시도 횟수
   * @returns {Promise<Response>} fetch Response 객체
   * @throws {Error} 토큰 발급 불가 또는 네트워크 오류 시 예외 발생
   */
  // 공통 인증 요청 래퍼 (401 / token-revoked 자동 갱신 및 재시도 지원)
  async fetchWithAuth(urlPath, options = {}, needAccountSeq = true, retryCount = 1, backoffRetries = 2) {
    const config = this.loadConfig();
    let token = await this.getAuthToken();
    if (!token) {
      throw new Error('토스증권 API 인증 토큰을 발급받을 수 없습니다. API 키/시크릿 설정을 확인해주세요.');
    }

    let accountSeq = null;
    if (needAccountSeq) {
      const accInfo = await this.getAccountSeq();
      if (!accInfo || !accInfo.accountSeq) {
        throw new Error('토스증권 계좌 식별자(accountSeq)를 확인할 수 없어 요청을 차단합니다.');
      }
      accountSeq = accInfo.accountSeq;
    }

    const method = String(options.method || 'GET').toUpperCase();
    const isOrderPost = String(urlPath).includes('/api/v1/orders') && method === 'POST';
    const fullUrl = urlPath.startsWith('http') ? urlPath : `${config.base_url}${urlPath}`;

    for (let attempt = 0; attempt <= backoffRetries; attempt++) {
      await this.rateLimitWait();

      const headers = {
        ...(options.headers || {}),
        Authorization: `Bearer ${this.token || token}`,
      };
      if (needAccountSeq && accountSeq) {
        headers['X-Tossinvest-Account'] = String(accountSeq);
      }

      const resp = await fetch(fullUrl, {
        ...options,
        headers,
        signal: options.signal || AbortSignal.timeout(10000),
      });

      if (resp.status === 401 && retryCount > 0) {
        console.warn('[Toss] 토큰 만료 또는 취소 감지(401). 최신 토큰으로 재발급 후 재시도합니다.');
        this.token = null;
        this.tokenExpiresAt = 0;
        await this.getAuthToken(true);
        return this.fetchWithAuth(urlPath, options, needAccountSeq, retryCount - 1, backoffRetries);
      }

      // 422 등은 즉시 반환 (재시도 금지). 429/5xx만 지수 백오프 (주문 POST는 429 + clientOrderId 존재 시에만)
      const isRetryable = resp.status === 429 || (resp.status >= 500 && resp.status < 600);
      const canRetryOrder = !isOrderPost || (resp.status === 429 && typeof options.body === 'string' && options.body.includes('clientOrderId'));
      if (isRetryable && canRetryOrder && attempt < backoffRetries) {
        const delayMs = 500 * (2 ** attempt);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      if (resp.status === 403) {
        const clonedBody = typeof resp.clone === 'function' ? await resp.clone().text().catch(() => '') : '';
        this.recordApiHttpError(403, clonedBody, urlPath);
      } else if (resp.ok && (needAccountSeq || String(urlPath).includes('/api/v1/accounts'))) {
        if (this._lastApiError && (this._lastApiError.code === 'ip-not-allowed' || this._lastApiError.code === 'auth-error')) {
          this.clearApiError();
        }
      }

      return resp;
    }
  }

  // 2. 토스증권 계좌 식별자 (accountSeq) 조회 (GET /api/v1/accounts, accountSeq=1 폴백 제거)
  async getAccountSeq() {
    if (this.cachedAccountSeq) {
      return { accountSeq: this.cachedAccountSeq, accountNo: this.cachedAccountNo };
    }

    const config = this.loadConfig();
    if (!config.api_key || !config.api_secret) {
      return null;
    }

    if (this._accountSeqPromise) {
      return this._accountSeqPromise;
    }

    this._accountSeqPromise = (async () => {
      const resp = await this.fetchWithAuth('/api/v1/accounts', { method: 'GET' }, false);
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        this.recordApiHttpError(resp.status, errText, '/api/v1/accounts');
        throw new Error(`토스 계좌 목록 조회 실패 (HTTP ${resp.status}): ${errText}`);
      }
      const data = await resp.json();
      const accounts = Array.isArray(data.result) ? data.result : [];
      if (accounts.length === 0) {
        throw new Error('토스 계좌 목록이 비어 있어 accountSeq를 확정할 수 없습니다.');
      }

      const targetNo = String(config.account_no || '').trim();
      let matched = null;
      if (targetNo) {
        matched = accounts.find((a) => String(a.accountNo || '').trim() === targetNo) || null;
        if (!matched) {
          throw new Error(`설정된 토스 계좌번호(${targetNo})와 일치하는 계좌를 찾을 수 없습니다.`);
        }
      } else {
        if (accounts.length > 1) {
          throw new Error('토스 계좌가 복수 개이나 설정된 account_no가 비어 있어 계좌를 특정할 수 없습니다.');
        }
        matched = accounts[0];
      }

      if (!matched.accountSeq) {
        throw new Error('토스 계좌 응답에 accountSeq가 누락되었습니다.');
      }
      this.cachedAccountSeq = matched.accountSeq;
      this.cachedAccountNo = matched.accountNo;
      return { accountSeq: matched.accountSeq, accountNo: matched.accountNo };
    })().finally(() => {
      this._accountSeqPromise = null;
    });

    return this._accountSeqPromise;
  }

  /**
   * [Antigravity-Comment]
   * 3. USD/KRW 실시간 환율을 조회합니다. (GET /api/v1/exchange-rate, 5분 캐시)
   * 실패 시 직전 캐시 환율(cachedExchangeRate) 또는 기본값 1340원을 반환합니다.
   * @returns {Promise<number>} 원/달러 환율 (KRW per 1 USD)
   */
  // 3. USD/KRW 실시간 환율 조회 (GET /api/v1/exchange-rate)
  async getExchangeRate() {
    const now = Date.now();
    // [Antigravity-Comment] 300,000ms(5분) 이내 유효한 캐시가 있으면 네트워크 호출 생략
    if (now - this.lastExchangeRateTime < 300000 && this.cachedExchangeRate > 0) {
      return this.cachedExchangeRate;
    }

    try {
      const resp = await this.fetchWithAuth('/api/v1/exchange-rate?baseCurrency=USD&quoteCurrency=KRW', { method: 'GET' }, false);
      if (resp.ok) {
        const data = await resp.json();
        const rate = parseFloat(data.result?.rate || '1340');
        if (rate > 0) {
          this.cachedExchangeRate = rate;
          this.lastExchangeRateTime = now;
          return rate;
        }
      }
    } catch (e) {
      console.warn('[Toss] 환율 조회 실패:', e.message);
    }

    return this.cachedExchangeRate || 1340;
  }

  /**
   * [Antigravity-Comment]
   * 1.1 미국주식 소수점 최소 주문 단위($1.00)에 해당하는 실시간 원화 최소 예산을 올림(ceil)하여 반환합니다.
   * @returns {Promise<number>} 최소 소수점 주문 원화 금액 (KRW)
   */
  // 1.1 미국 소수점 최소 주문 단위($1.00, 1,000원 상당)의 실시간 동적 원화 최소 예산 반환
  async getMinFractionalOrderBudgetKrw() {
    const rate = await this.getExchangeRate();
    return Math.ceil(rate * 1.0);
  }

  /**
   * [Antigravity-Comment]
   * 1.3 한국 정규장 주간 시간대(평일 09:00~15:30 KST)에 사전 수동 환전을 권장할지 판별합니다.
   * 판별 기준:
   *   - UTC 시각에 +9시간을 더해 KST 요일(1~5=월~금)과 분 단위 시각(540~930분) 계산
   *   - 평일 주간 정규장 중이면서 보유 USD가 $50 미만이고 보유 KRW가 10,000원 이상이면 권장(`isRecommended: true`)
   *   - 이유: 토스증권 기준 주간 수동 환전(95% 우대)이 야간 자동 환전(50% 우대 + 시장가 ±3% 여유금)보다 유리하기 때문
   * @param {number} availableUsd - 현재 주문 가능 외화 (USD)
   * @param {number} availableCash - 현재 주문 가능 원화 예수금 (KRW)
   * @returns {Object} 환전 권장 여부, 우대율 안내, 사용자 표시용 메시지 객체
   */
  // 1.3 평일 주간 정규장(09:00~15:30) 사전 수동 환전 권장 여부 판별
  checkDaytimeExchangeRecommendation(availableUsd, availableCash) {
    const now = new Date();
    const utcHours = now.getUTCHours();
    const utcMinutes = now.getUTCMinutes();
    const kstMinutes = (utcHours * 60 + utcMinutes + 9 * 60) % (24 * 60);
    const day = (now.getUTCDay() + (utcHours + 9 >= 24 ? 1 : 0)) % 7; // 0=Sun, 6=Sat

    const isWeekday = day >= 1 && day <= 5;
    const isDaytimeRegular = isWeekday && kstMinutes >= 9 * 60 && kstMinutes <= 15 * 60 + 30;

    const usd = Number(availableUsd || 0);
    const krw = Number(availableCash || 0);
    const isRecommended = isDaytimeRegular && usd < 50 && krw >= 10000;

    return {
      isRecommended,
      isDaytimeRegular,
      availableUsd: usd,
      availableCash: krw,
      discountDaytime: '95% 우대',
      discountNight: '50% 우대',
      nightBufferNotice: '야간 원화 자동 환전 시 50% 우대 및 시장가 주문 ±3% 여유금 환전 발생',
      message: isRecommended
        ? `💡 [주간 사전 환전 권장] 평일 정규장 시간(09:00~15:30)에는 토스증권 95% 환율 우대가 적용됩니다. 야간 미국장 원화 자동 환전(50% 우대 및 ±3% 여유금 발생) 전, 토스 앱에서 미리 달러(USD)로 환전해두시면 수수료를 대폭 절감할 수 있습니다. (현재 보유 외화: $${usd.toFixed(2)})`
        : null,
    };
  }

  /**
   * [Antigravity-Comment]
   * 4. 토스증권 API 설정, OAuth 토큰 인증 및 최근 계좌·주문 API 장애 상태를 대시보드 상태 배지 형식으로 반환합니다.
   * @returns {Promise<{status: 'green'|'yellow'|'red', code: string, badgeText: string, label: string, hasKeys: boolean, lastErrorAt?: number}>}
   */
  // 4. 토스증권 API 통신 및 인증 상태 확인
  async getApiHealth() {
    const config = this.loadConfig();
    if (!config.api_key || !config.account_no) {
      return {
        status: 'yellow',
        code: 'unconfigured',
        badgeText: '가상대기',
        label: '토스증권 API 미설정 (가상 매매 체결 엔진 가동)',
        hasKeys: false,
      };
    }

    const token = await this.getAuthToken();
    if (!token) {
      return {
        status: 'yellow',
        code: 'no-token',
        badgeText: '인증대기',
        label: '토스증권 통신 대기 중',
        hasKeys: true,
      };
    }

    const now = Date.now();
    const err = this._lastApiError;
    const isFreshError = Boolean(err && (now - err.timestamp) <= 10 * 60 * 1000 && err.timestamp >= this._lastApiSuccessAt);
    if (isFreshError) {
      if (err.code === 'ip-not-allowed') {
        return {
          status: 'red',
          code: 'ip-not-allowed',
          badgeText: 'IP차단',
          label: err.message,
          hasKeys: true,
          lastErrorAt: err.timestamp,
        };
      }
      if (err.code === 'maintenance') {
        return {
          status: 'yellow',
          code: 'maintenance',
          badgeText: '점검중',
          label: err.message,
          hasKeys: true,
          lastErrorAt: err.timestamp,
        };
      }
      if (err.code === 'auth-error') {
        return {
          status: 'red',
          code: 'auth-error',
          badgeText: '인증오류',
          label: err.message,
          hasKeys: true,
          lastErrorAt: err.timestamp,
        };
      }
      return {
        status: 'red',
        code: err.code || 'api-error',
        badgeText: 'API오류',
        label: err.message || '토스증권 계좌/주문 API 오류',
        hasKeys: true,
        lastErrorAt: err.timestamp,
      };
    }

    if (this._partialBalanceCache?.isPartialError && (now - (this._partialBalanceCacheTime || 0)) <= 2 * 60 * 1000) {
      if (this._partialBalanceCache.isMaintenance) {
        return {
          status: 'yellow',
          code: 'maintenance',
          badgeText: '점검중',
          label: '토스증권 API 정기점검 중',
          hasKeys: true,
          lastErrorAt: this._partialBalanceCacheTime,
        };
      }
      return {
        status: 'red',
        code: 'partial-error',
        badgeText: 'API오류',
        label: '토스증권 계좌 잔고/보유종목 조회 실패 (부분 장애)',
        hasKeys: true,
        lastErrorAt: this._partialBalanceCacheTime,
      };
    }

    return {
      status: 'green',
      code: 'ok',
      badgeText: '실시간연동',
      label: '토스증권 Open API 정상 연동 완료 (미국 실시간 시세 지원)',
      hasKeys: true,
    };
  }

  /**
   * [Antigravity-Comment]
   * 5. 미국/국내 주식의 실시간 시세 및 1호가 정보를 조회합니다. (GET /api/v1/prices)
   * 처리 로직:
   *   1) 종목코드 정규화(대문자/trim) 후 4초(4000ms) 이내 `priceCache` 히트 시 즉시 반환
   *   2) 정규식 `/^[A-Z.]+$/`로 미국 주식 여부 판별 (예: AAPL, BRK.B -> US / 005930 -> KR)
   *   3) 미국 주식은 USD 시세에 실시간 환율(usdRate)을 곱해 원화 환산 가격을 함께 제공
   *   4) 국내 주식은 KRX 호가단위(adjustKRXTickSize)로 보정한 정수 원화 가격 반환
   *   5) API 키 미설정/토큰 없음/통신 오류 시 `getFallbackPrice()`(isMock: true)로 폴백
   * @param {string} stockCode - 종목 코드 또는 티커
   * @returns {Promise<Object|null>} 시세 정보 객체 (종목코드 비어있으면 null)
   */
  // 5. 미국/국내 주식 실시간 시세 및 1호가 조회 (1안 채택: 미국 주식 토스 직통 조회)
  async getCurrentPrice(stockCode) {
    const symbol = String(stockCode || '').trim().toUpperCase();
    if (!symbol) return null;

    const now = Date.now();
    const cached = this.priceCache.get(symbol);
    if (cached && now - cached.timestamp < 4000) {
      return cached.data;
    }

    const config = this.loadConfig();
    const token = await this.getAuthToken();
    const isUsStock = /^[A-Z.]+$/.test(symbol);
    const usdRate = await this.getExchangeRate();

    if (token && config.api_key) {
      try {
        const priceResp = await this.fetchWithAuth(`/api/v1/prices?symbols=${symbol}`, { method: 'GET' }, false);
        if (priceResp && priceResp.ok) {
          const pData = await priceResp.json();
          const priceItem = (Array.isArray(pData.result) && pData.result.length > 0) ? pData.result[0] : null;

          if (priceItem && priceItem.lastPrice) {
            const rawPrice = parseFloat(priceItem.lastPrice);
            const knownNames = {
              AAPL: '애플',
              NVDA: '엔비디아',
              TSLA: '테슬라',
              MSFT: '마이크로소프트',
              QQQ: 'Invesco QQQ',
              SBUX: '스타벅스',
              AMZN: '아마존',
              GOOGL: '알파벳A',
              META: '메타',
              AVGO: '브로드컴',
              AMD: 'AMD',
              SPY: 'SPDR S&P500 ETF',
              XLK: 'SPDR 기술주 ETF',
              SMH: 'VanEck 반도체 ETF',
              MAGS: 'Roundhill M7 ETF',
            };
            const stockName = this.stockInfoCache.get(symbol) || knownNames[symbol] || symbol;

            let formattedPrice;
            if (isUsStock) {
              const currentPriceUsd = rawPrice;
              const currentPriceKrw = Math.round(currentPriceUsd * usdRate);
              formattedPrice = {
                stockCode: symbol,
                stockName,
                market: 'US',
                currency: 'USD',
                isFractional: true,
                currentPrice: currentPriceKrw,
                currentPriceUsd,
                askPrice1: null,
                bidPrice1: null,
                askPrice1Usd: null,
                bidPrice1Usd: null,
                volume: null,
                changeRate: 0.0,
                exchangeRate: usdRate,
                provider: '토스증권(실시간)',
                isMock: false,
                timestamp: priceItem.timestamp,
                fetchedAt: new Date(now).toISOString(),
              };
            } else {
              const currentPriceKrw = Math.round(rawPrice);
              formattedPrice = {
                stockCode: symbol,
                stockName,
                market: 'KR',
                currency: 'KRW',
                isFractional: false,
                currentPrice: adjustKRXTickSize(currentPriceKrw),
                askPrice1: null,
                bidPrice1: null,
                volume: null,
                changeRate: 0.0,
                provider: '토스증권(실시간)',
                isMock: false,
                timestamp: priceItem.timestamp,
                fetchedAt: new Date(now).toISOString(),
              };
            }

            this.priceCache.set(symbol, { timestamp: now, data: formattedPrice });
            return formattedPrice;
          }
        }
      } catch (e) {
        console.warn(`[Toss] 실시간 시세 조회 예외 (${symbol}):`, e.message);
      }
    }

    return this.getFallbackPrice(symbol, isUsStock, usdRate);
  }

  /**
   * [Antigravity-Comment]
   * 6. 다건 종목의 실시간 시세를 단일 API 요청으로 일괄 조회하고 `priceCache`를 동기화합니다.
   * API 호출 수를 대폭 줄이기 위해 쉼표(,) 구분자로 최대 200개 종목을 한 번에 요청합니다.
   * @param {string[]} [symbols=[]] - 조회할 종목 코드 배열
   * @returns {Promise<Array<Object>>} 표준화된 시세 객체 배열 (토큰 미보유 또는 오류 시 빈 배열)
   */
  // 6. 다건 종목 실시간 일괄 시세 조회 (최대 200건, 단일 요청으로 1초 내 수집 및 캐시 동기화)
  async getMultiplePrices(symbols = []) {
    if (!symbols || symbols.length === 0) return [];
    const validSymbols = symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean);
    if (validSymbols.length === 0) return [];

    const token = await this.getAuthToken();
    const usdRate = await this.getExchangeRate();
    if (token) {
      try {
        const resp = await this.fetchWithAuth(`/api/v1/prices?symbols=${validSymbols.join(',')}`, { method: 'GET' }, false);
        if (resp.ok) {
          const data = await resp.json();
          const items = data.result || [];
          const knownNames = {
            AAPL: '애플',
            NVDA: '엔비디아',
            TSLA: '테슬라',
            MSFT: '마이크로소프트',
            QQQ: 'Invesco QQQ',
            SBUX: '스타벅스',
            AMZN: '아마존',
            GOOGL: '알파벳A',
            META: '메타',
            AVGO: '브로드컴',
            AMD: 'AMD',
            SPY: 'SPDR S&P500 ETF',
            XLK: 'SPDR 기술주 ETF',
            SMH: 'VanEck 반도체 ETF',
            MAGS: 'Roundhill M7 ETF',
          };
          const mapped = items.map((it) => {
            const isUs = it.currency === 'USD' || /^[A-Z.]+$/.test(it.symbol);
            const raw = parseFloat(it.lastPrice || '0');
            const priceKrw = isUs ? Math.round(raw * usdRate) : Math.round(raw);
            const formatted = {
              stockCode: it.symbol,
              stockName: this.stockInfoCache.get(it.symbol) || knownNames[it.symbol] || it.symbol,
              market: isUs ? 'US' : 'KR',
              currency: it.currency || (isUs ? 'USD' : 'KRW'),
              isFractional: isUs,
              currentPrice: priceKrw,
              currentPriceUsd: isUs ? raw : parseFloat((raw / usdRate).toFixed(2)),
              askPrice1: null,
              bidPrice1: null,
              askPrice1Usd: null,
              bidPrice1Usd: null,
              volume: null,
              changeRate: 0.0,
              exchangeRate: usdRate,
              provider: '토스증권(실시간)',
              isMock: false,
              timestamp: it.timestamp,
              fetchedAt: new Date().toISOString(),
            };
            this.priceCache.set(it.symbol, { timestamp: Date.now(), data: formatted });
            return formatted;
          });
          return mapped;
        }
      } catch (e) {
        console.warn('[Toss] 다건 시세 조회 실패:', e.message);
      }
    }
    return [];
  }

  /**
   * [Antigravity-Comment]
   * 7. 미국 주식 시장의 현재 장 운영 단계(정규/프리/애프터/데이마켓/휴장)와 소수점 주문 가능 여부를 판별합니다.
   * 처리 세부사항:
   *   - `/api/v1/market-calendar/US` 응답을 5분(`300000ms`)간 `_usCalendarCache`에 캐싱
   *   - 한국 시각 자정 이후(00:00~09:50 KST)에는 미국 전 영업일(`previousBusinessDay`) 세션이 진행 중이므로
   *     `previousBusinessDay`와 `today`를 모두 순회하여 현재 시각 포함 여부를 검사
   *   - 소수점 주문 가능(`isFractionalOrderable`): 정규장 시작 ~ 정규장 종료 1시간 전(`reg.end - 3600000`)까지만 true
   *   - API 통신 불가 시 동절기 기준 KST 시간대(23:30~06:00 정규장, 23:30~05:00 소수점)로 안전 폴백
   * @returns {Promise<{isOpen: boolean, phase: string, isFractionalOrderable: boolean, nextFractionalTime: string, badge: string, color: string, exchangeRate: number, date?: string}>}
   */
  // 7. 토스증권 기반 미국장 운영 상태 및 소수점 주문 가능 시간 판별 (GET /api/v1/market-calendar/US)
  async getUsMarketStatus() {
    const usdRate = await this.getExchangeRate();
    const token = await this.getAuthToken();
    const now = new Date();
    const nowMs = now.getTime();

    let cal = null;
    if (this._usCalendarCache && (nowMs - this._usCalendarCacheTime < 300000)) {
      cal = this._usCalendarCache;
    } else if (token) {
      try {
        const resp = await this.fetchWithAuth('/api/v1/market-calendar/US', { method: 'GET' }, false);
        if (resp.ok) {
          const data = await resp.json();
          if (data.result) {
            cal = data.result;
            this._usCalendarCache = cal;
            this._usCalendarCacheTime = nowMs;
          }
        }
      } catch (e) {
        console.warn('[Toss] 미국 마켓 캘린더 조회 실패:', e.message);
      }
    }

    if (cal) {
      const parseRange = (m) => (m ? { start: new Date(m.startTime).getTime(), end: new Date(m.endTime).getTime(), startStr: m.startTime, endStr: m.endTime } : null);
      // KST 자정 이후(00:00~09:50)에는 전 영업일(previousBusinessDay)의 정규장/애프터마켓이 진행 중이므로 둘 다 검사
      const candidates = [cal.previousBusinessDay, cal.today].filter(Boolean);
      const nextRegStart = cal.today?.regularMarket?.startTime || cal.nextBusinessDay?.regularMarket?.startTime || '23:30';
      const nextRegTimeOnly = String(nextRegStart).includes('T') ? String(nextRegStart).split('T')[1].slice(0, 5) : '23:30';
      let nextRegTimeLabel = nextRegTimeOnly;
      // [Antigravity-Comment] 다음 정규장 개장일이 KST 오늘과 다르면(예: 주말/휴장) 요일 접두어(예: "월 23:30") 부여
      if (String(nextRegStart).includes('T')) {
        const nextDateObj = new Date(nextRegStart);
        if (!Number.isNaN(nextDateObj.getTime())) {
          const fmtKstYmd = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
          const todayKstYmd = fmtKstYmd(now);
          const nextKstYmd = fmtKstYmd(nextDateObj);
          if (nextKstYmd !== todayKstYmd) {
            const wk = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', weekday: 'short' }).format(nextDateObj);
            nextRegTimeLabel = `${wk} ${nextRegTimeOnly}`;
          }
        }
      }

      for (const dayObj of candidates) {
        const reg = parseRange(dayObj.regularMarket);
        const pre = parseRange(dayObj.preMarket);
        const aft = parseRange(dayObj.afterMarket);
        const day = parseRange(dayObj.dayMarket);
        const usSessionNow = getUsMarketSessionStatus(now);

        if (reg && nowMs >= reg.start && nowMs <= reg.end) {
          // 토스증권 소수점 금액/수량 주문은 정규장 종료 1시간 전까지만 접수 가능
          const fractionalEndMs = reg.end - 3600000;
          const isFractionalOrderable = nowMs >= reg.start && nowMs <= fractionalEndMs;
          return {
            isOpen: true,
            phase: 'REGULAR',
            calendarVerified: true,
            isFractionalOrderable,
            nextFractionalTime: nextRegTimeLabel,
            badge: isFractionalOrderable ? '🟢 미국 정규장 진행중 (소수점 즉시체결)' : '🟢 미국 정규장 마감임박 (온주만 가능)',
            color: 'green',
            exchangeRate: usdRate,
            date: dayObj.date,
            usSession: { ...usSessionNow, session: 'US_REGULAR', canBuyUnit: true, canSellUnit: true, canTradeFractional: isFractionalOrderable, isExtended: false },
          };
        }
        if (pre && nowMs >= pre.start && nowMs <= pre.end) {
          return {
            isOpen: true,
            phase: 'PRE_MARKET',
            isFractionalOrderable: false,
            nextFractionalTime: nextRegTimeLabel,
            badge: '🟡 미국 프리마켓 진행중',
            color: 'yellow',
            exchangeRate: usdRate,
            date: dayObj.date,
            usSession: { ...usSessionNow, session: 'US_PRE_MARKET', canBuyUnit: true, canSellUnit: true, canTradeFractional: false, isExtended: true },
          };
        }
        if (aft && nowMs >= aft.start && nowMs <= aft.end) {
          return {
            isOpen: true,
            phase: 'AFTER_MARKET',
            isFractionalOrderable: false,
            nextFractionalTime: nextRegTimeLabel,
            badge: '🟡 미국 애프터마켓 진행중',
            color: 'yellow',
            exchangeRate: usdRate,
            date: dayObj.date,
            usSession: { ...usSessionNow, session: 'US_AFTER_MARKET', canBuyUnit: true, canSellUnit: true, canTradeFractional: false, isExtended: true },
          };
        }
        if (day && nowMs >= day.start && nowMs <= day.end) {
          return {
            isOpen: true,
            phase: 'DAY_MARKET',
            isFractionalOrderable: false,
            nextFractionalTime: nextRegTimeLabel,
            badge: '🟡 미국 주간거래(데이마켓) 진행중',
            color: 'yellow',
            exchangeRate: usdRate,
            date: dayObj.date,
            usSession: usSessionNow.session === 'US_ATS_ONLY' || usSessionNow.session === 'US_BLOCKED_MAINTENANCE' || usSessionNow.session === 'US_BLOCKED_TRANSITION'
              ? usSessionNow
              : { ...usSessionNow, session: 'US_DAY_MARKET', canBuyUnit: true, canSellUnit: true, canTradeFractional: false, isExtended: true },
          };
        }
      }

      const nextOpen = cal.today?.regularMarket?.startTime || cal.nextBusinessDay?.regularMarket?.startTime || cal.nextBusinessDay?.date;
      const closedSession = getUsMarketSessionStatus(now);
      return {
        isOpen: false,
        phase: 'CLOSED',
        isFractionalOrderable: false,
        nextFractionalTime: nextRegTimeLabel,
        badge: nextOpen ? `⚪ 미국장 대기 (정규장 개장: ${nextRegTimeLabel})` : '⚪ 미국장 마감/휴장',
        color: 'gray',
        exchangeRate: usdRate,
        usSession: closedSession,
      };
    }

    // 통신 불가 시 America/New_York 기반 23시간 세션 판별 폴백 (서머타임 자동 반영)
    const fallbackSession = getUsMarketSessionStatus(now);
    const phaseMap = {
      US_REGULAR: 'REGULAR',
      US_PRE_MARKET: 'PRE_MARKET',
      US_AFTER_MARKET: 'AFTER_MARKET',
      US_DAY_MARKET: 'DAY_MARKET',
      US_ATS_ONLY: 'DAY_MARKET',
    };
    const fallbackPhase = phaseMap[fallbackSession.session] || 'CLOSED';
    const isUsOpen = fallbackSession.canBuyUnit || fallbackSession.canSellUnit;

    return {
      isOpen: isUsOpen,
      phase: fallbackPhase,
      isFractionalOrderable: fallbackSession.canTradeFractional,
      nextFractionalTime: '23:30',
      badge: fallbackSession.session === 'US_REGULAR'
        ? '🟢 미국 정규장 진행중'
        : isUsOpen
          ? `🟡 ${fallbackSession.label}`
          : `⚪ ${fallbackSession.label}`,
      color: fallbackSession.session === 'US_REGULAR' ? 'green' : (isUsOpen ? 'yellow' : 'gray'),
      exchangeRate: usdRate,
      usSession: fallbackSession,
    };
  }

  /**
   * [Antigravity-Comment]
   * 실시간 시세 API 미설정 또는 조회 실패 시 반환하는 고정 기준가 시뮬레이션(Mock) 폴백 객체입니다.
   * 주의: `isMock: true` 플래그가 설정되므로 실전 주문 및 가상 체결 엔진은 이 시세를 실제 주문에 사용하지 않습니다.
   * @param {string} symbol - 종목 코드
   * @param {boolean} isUsStock - 미국 주식 여부
   * @param {number} usdRate - 적용 환율
   * @returns {Object} Mock 시세 객체
   */
  // 시세 조회 실패 또는 미설정 시의 고정밀 폴백
  getFallbackPrice(symbol, isUsStock, usdRate) {
    const knownBase = {
      AAPL: 228.5,
      NVDA: 135.2,
      TSLA: 255.0,
      MSFT: 425.0,
      AMZN: 259.8,
      GOOGL: 296.4,
      META: 632.7,
      AVGO: 329.0,
      AMD: 433.7,
      QQQ: 485.0,
      SPY: 733.8,
      XLK: 162.6,
      SMH: 454.8,
      MAGS: 67.7,
      SBUX: 98.5,
    };
    const baseUsd = knownBase[symbol] || 150.0;
    const currentPriceUsd = baseUsd;
    const currentPrice = isUsStock ? Math.round(currentPriceUsd * usdRate) : 50000;

    return {
      stockCode: symbol,
      stockName: symbol,
      market: isUsStock ? 'US' : 'KR',
      currency: isUsStock ? 'USD' : 'KRW',
      isFractional: isUsStock,
      currentPrice,
      currentPriceUsd: isUsStock ? currentPriceUsd : undefined,
      askPrice1: null,
      bidPrice1: null,
      askPrice1Usd: null,
      bidPrice1Usd: null,
      volume: null,
      changeRate: 0.0,
      exchangeRate: usdRate,
      provider: '토스증권(가상시뮬레이션)',
      isMock: true,
    };
  }

  /**
   * [Antigravity-Comment]
   * 8. 토스증권 실전 계좌의 예수금(KRW/USD), 보유주식 평가액 및 총자산을 통합 조회합니다.
   * 캐싱 및 장애 방어 전략:
   *   - 정상 응답 캐시(`_balanceCache`): 5초(5000ms) TTL, `options.forceRefresh = true`로 우회 가능
   *   - 부분 장애/정기점검 백오프 캐시(`_partialBalanceCache`): 일반 장애 20초, 서버 정기점검(`isMaintenance`) 60초 TTL
   *     -> 7초 주기 폴링 루프에서 API 에러 폭주 방지
   *   - 동시 호출 시 `_balancePromise` 뮤텍스로 단일 실행 보장 (단, `forceRefresh`는 캐시 초기화 후 즉시 실행)
   *   - 콜드 스타트(기존 유효 캐시 없음)에서 예수금·보유종목 모두 실패 시,
   *     잘못된 빈 계좌(`isMock: false, holdings: []`)로 오인되어 포지션 동기화가 꼬이는 것을 막기 위해
   *     `isMock: true, holdings: null` 상태로 안전 반환
   *   - 부분 성공 시에는 성공한 항목만 갱신하고 실패한 항목은 직전 `_balanceCache` 값으로 보완
   * @param {Object} [options={}]
   * @param {boolean} [options.forceRefresh=false] - 주문 직후 등 캐시를 무시하고 즉시 최신 잔고를 강제 조회할지 여부
   * @returns {Promise<Object>} 계좌 예수금, 보유 종목 배열, 환율, 검증 플래그(`cashVerified`, `holdingsVerified`, `isPartialError`, `isMaintenance`) 포함 객체
   */
  // 8. 토스증권 계좌 실제 예수금, 보유주식 평가액, 총 자산 조회 (5초 캐싱 & 부분장애 20초 백오프 & 뮤텍스 보호, forceRefresh로 캐시 우회 지원)
  async getAccountBalance(options = {}) {
    const forceRefresh = Boolean(options?.forceRefresh);
    const nowTs = Date.now();
    if (forceRefresh) {
      this._balanceCache = null;
      this._balanceCacheTime = 0;
      this._partialBalanceCache = null;
      this._partialBalanceCacheTime = 0;
    }

    if (!forceRefresh && this._balanceCache && nowTs - this._balanceCacheTime < 5000) {
      return this._balanceCache;
    }

    // 부분 장애(500 maintenance 등) 시 일반 20초, 서버 정기점검(isMaintenance) 시 60초 백오프 캐시로 7초 틱당 3종 API 폭주 방지
    const partialTtlMs = this._partialBalanceCache?.isMaintenance ? 60000 : 20000;
    if (!forceRefresh && this._partialBalanceCache && nowTs - this._partialBalanceCacheTime < partialTtlMs) {
      return this._partialBalanceCache;
    }

    if (!forceRefresh && this._balancePromise) {
      return this._balancePromise;
    }

    this._balancePromise = (async () => {
      const config = this.loadConfig();
      const token = await this.getAuthToken();

      if (token) {
        try {
          const accInfo = await this.getAccountSeq();
          if (!accInfo || !accInfo.accountSeq) {
            throw new Error('토스 계좌 식별자(accountSeq)를 확인할 수 없습니다.');
          }
          const accountSeq = accInfo.accountSeq;
          const accountNo = accInfo.accountNo || config.account_no;
          const usdRate = await this.getExchangeRate();

          // 1) KRW 및 USD 주문 가능 예수금 (GET /api/v1/buying-power)
          let availableCash = null;
          let availableUsd = null;
          let isMaintenance = false;
          try {
            const bpResp = await this.fetchWithAuth('/api/v1/buying-power?currency=KRW', { method: 'GET' }, true);
            if (bpResp.ok) {
              const bpData = await bpResp.json();
              availableCash = parseInt(bpData.result?.cashBuyingPower || '0', 10);
            } else {
              const errBody = await bpResp.text();
              this.recordApiHttpError(bpResp.status, errBody, '/api/v1/buying-power?currency=KRW');
              if (String(errBody).includes('"maintenance"')) {
                isMaintenance = true;
              }
              // [Antigravity-Comment] 동일 에러 로그가 7초마다 반복 출력되지 않도록 60초 간격으로 경고 스로틀링
              if (!this._lastKrwBpWarnTime || Date.now() - this._lastKrwBpWarnTime >= 60000) {
                this._lastKrwBpWarnTime = Date.now();
                console.warn('[Toss] buying-power(KRW) 조회 실패:', bpResp.status, errBody);
              }
            }

            const bpUsdResp = await this.fetchWithAuth('/api/v1/buying-power?currency=USD', { method: 'GET' }, true);
            if (bpUsdResp.ok) {
              const bpUsdData = await bpUsdResp.json();
              availableUsd = parseFloat(bpUsdData.result?.cashBuyingPower || '0');
            } else {
              const usdErrBody = await bpUsdResp.text().catch(() => '');
              this.recordApiHttpError(bpUsdResp.status, usdErrBody, '/api/v1/buying-power?currency=USD');
            }
          } catch (e) {
            if (!this._lastKrwBpWarnTime || Date.now() - this._lastKrwBpWarnTime >= 60000) {
              this._lastKrwBpWarnTime = Date.now();
              console.warn('[Toss] buying-power 호출 오류:', e.message);
            }
          }

          // 2) 보유 주식 현황 및 평가 금액 (GET /api/v1/holdings)
          let stockEvalAmount = null;
          let totalPurchaseAmount = 0;
          let holdings = null;
          let profitRate = 0.0;

          try {
            const holdResp = await this.fetchWithAuth('/api/v1/holdings', { method: 'GET' }, true);
            if (holdResp.ok) {
              const holdData = await holdResp.json();
              const res = holdData.result || {};

              // [Antigravity-Comment] 국내(KRW)와 해외(USD) 평가액·매입액을 실시간 환율로 원화 합산
              const krwMarket = parseFloat(res.marketValue?.amount?.krw || '0');
              const usdMarket = parseFloat(res.marketValue?.amount?.usd || '0');
              stockEvalAmount = Math.round(krwMarket + (usdMarket * usdRate));

              const krwPurchase = parseFloat(res.totalPurchaseAmount?.krw || '0');
              const usdPurchase = parseFloat(res.totalPurchaseAmount?.usd || '0');
              totalPurchaseAmount = Math.round(krwPurchase + (usdPurchase * usdRate));

              const totalProfit = stockEvalAmount - totalPurchaseAmount;
              if (totalPurchaseAmount > 0) {
                profitRate = parseFloat(((totalProfit / totalPurchaseAmount) * 100).toFixed(2));
              }

              holdings = (res.items || []).map((it) => {
                const isUsd = it.currency === 'USD';
                const rate = isUsd ? usdRate : 1;
                const lastPrice = parseFloat(it.lastPrice || '0');
                const avgPrice = parseFloat(it.averagePurchasePrice || '0');
                const qty = parseFloat(it.quantity || '0');
                const evalKrw = Math.round(parseFloat(it.marketValue?.amount || '0') * rate);
                const profitKrw = Math.round(parseFloat(it.profitLoss?.amount || '0') * rate);
                const profitPct = parseFloat((parseFloat(it.profitLoss?.rate || '0') * 100).toFixed(2));

                return {
                  stockCode: it.symbol,
                  stockName: it.name,
                  currency: it.currency || 'KRW',
                  qty,
                  avgBuyPrice: Math.round(avgPrice * rate),
                  currentPrice: Math.round(lastPrice * rate),
                  evalAmount: evalKrw,
                  unrealizedProfitKrw: profitKrw,
                  unrealizedProfitPct: profitPct,
                };
              });
            } else {
              const holdErrBody = await holdResp.text();
              this.recordApiHttpError(holdResp.status, holdErrBody, '/api/v1/holdings');
              console.warn('[Toss] holdings 조회 실패:', holdResp.status, holdErrBody);
            }
          } catch (e) {
            console.warn('[Toss] holdings 호출 오류:', e.message);
          }

          const krwCashVerified = availableCash !== null;
          const usdCashVerified = availableUsd !== null;
          const cashVerified = krwCashVerified && usdCashVerified;
          const holdingsVerified = holdings !== null;
          const isPartialError = !cashVerified || !holdingsVerified;

          // 만약 모든 요청이 실패했고 기존 유효 캐시가 존재하면 캐시 보존 (단, 검증 플래그 명시 & 부분장애 백오프 캐시 갱신)
          if (!krwCashVerified && !usdCashVerified && !holdingsVerified && this._balanceCache) {
            const unverifiedCached = {
              ...this._balanceCache,
              krwCashVerified: false,
              usdCashVerified: false,
              cashVerified: false,
              holdingsVerified: false,
              isPartialError: true,
              isMaintenance,
            };
            this._partialBalanceCache = unverifiedCached;
            this._partialBalanceCacheTime = Date.now();
            return unverifiedCached;
          }

          // 콜드 스타트(_balanceCache 없음)에서 예수금·보유 모두 실패하면 가짜 빈 실계좌(isMock:false, holdings:[]) 반환 차단
          if (!krwCashVerified && !usdCashVerified && !holdingsVerified && !this._balanceCache) {
            const failedColdObj = {
              availableCash: 0,
              availableUsd: 0,
              availableUsdKrw: 0,
              totalCashKrw: 0,
              usdRate,
              stockEvalAmount: 0,
              totalAssetAmount: 0,
              totalProfitKrw: 0,
              profitRate: 0,
              holdings: null,
              accountNo,
              accountSeq,
              provider: isMaintenance ? '토스증권(정기점검)' : '토스증권(조회실패)',
              isMock: true,
              krwCashVerified: false,
              usdCashVerified: false,
              cashVerified: false,
              holdingsVerified: false,
              isPartialError: true,
              isMaintenance,
            };
            this._partialBalanceCache = failedColdObj;
            this._partialBalanceCacheTime = Date.now();
            return failedColdObj;
          }

          const finalCash = availableCash !== null ? availableCash : (this._balanceCache?.availableCash || 0);
          const finalEval = stockEvalAmount !== null ? stockEvalAmount : (this._balanceCache?.stockEvalAmount || 0);
          const finalHoldings = holdings !== null ? holdings : (this._balanceCache?.holdings || null);
          const finalUsd = availableUsd !== null ? availableUsd : (this._balanceCache?.availableUsd ?? 0.0);
          const availableUsdKrw = Math.floor(finalUsd * usdRate);
          const totalCashKrw = finalCash + availableUsdKrw;
          const totalAssetAmount = totalCashKrw + finalEval;
          const totalProfitKrw = finalEval - totalPurchaseAmount;

          const daytimeExchange = this.checkDaytimeExchangeRecommendation(finalUsd, finalCash);
          const usSession = getUsMarketSessionStatus();
          const isFxPrimeHours = isKoreanFxPrimeHours();

          const resObj = {
            availableCash: finalCash,
            availableUsd: finalUsd,
            krw_cash: finalCash,
            usd_cash: finalUsd,
            usd_krw_rate: usdRate,
            us_session: usSession,
            is_fx_prime_hours: isFxPrimeHours,
            availableUsdKrw,
            totalCashKrw,
            usdRate,
            stockEvalAmount: finalEval,
            totalAssetAmount,
            totalProfitKrw,
            profitRate,
            holdings: Array.isArray(finalHoldings) ? finalHoldings : [],
            accountNo,
            accountSeq,
            provider: '토스증권(실전)',
            isMock: false,
            krwCashVerified,
            usdCashVerified,
            cashVerified,
            holdingsVerified,
            isPartialError,
            isMaintenance,
            daytimeExchange,
          };
          // [Antigravity-Comment] 모든 하위 조회(KRW/USD 예수금, 보유종목)가 검증된 경우에만 정상 5초 캐시 갱신 및 장애 상태 해제
          if (cashVerified && holdingsVerified) {
            this.clearApiError();
            this._balanceCache = resObj;
            this._balanceCacheTime = Date.now();
            this._partialBalanceCache = null;
            this._partialBalanceCacheTime = 0;
          } else {
            this._partialBalanceCache = resObj;
            this._partialBalanceCacheTime = Date.now();
          }
          return resObj;
        } catch (e) {
          console.warn('[Toss] 실시간 계좌 잔고 파싱 오류:', e.message);
          if (this._balanceCache) return this._balanceCache;
        }
      }

      if (this._balanceCache) return this._balanceCache;

      // API 키 미설정 시의 기본 반환
      const fallbackObj = {
        availableCash: 0,
        availableUsd: 0,
        krw_cash: 0,
        usd_cash: 0,
        usd_krw_rate: 1345,
        us_session: getUsMarketSessionStatus(),
        is_fx_prime_hours: isKoreanFxPrimeHours(),
        availableUsdKrw: 0,
        totalCashKrw: 0,
        usdRate: 1345,
        stockEvalAmount: 0,
        totalAssetAmount: 0,
        totalProfitKrw: 0,
        profitRate: 0.0,
        holdings: [],
        provider: '토스증권(미연결)',
        isMock: true,
        daytimeExchange: this.checkDaytimeExchangeRecommendation(0, 0),
      };
      this._balanceCache = fallbackObj;
      this._balanceCacheTime = Date.now();
      return fallbackObj;
    })().finally(() => {
      this._balancePromise = null;
    });

    return this._balancePromise;
  }

  /**
   * [Antigravity-Comment]
   * 9. 토스증권 실전 주문을 API로 전송합니다. (POST /api/v1/orders)
   * 동작 규칙:
   *   - API Key 및 계좌번호가 없으면 즉시 예외 발생
   *   - `price`가 전달되면 `adjustKRXTickSize(price)`로 KRX 호가단위에 맞춘 `LIMIT`(지정가) 주문,
   *     0 또는 미지정이면 `MARKET`(시장가) 주문으로 전송
   *   - `clientOrderId`는 중복 주문 식별을 위해 타임스탬프+난수로 생성
   *   - 실전 안전 원칙상 API 거부 시 어떠한 가상 더미 주문도 생성하지 않고 즉시 Error throw
   * @param {Object} params
   * @param {'BUY'|'SELL'} params.orderType - 매수/매도 구분
   * @param {string} params.stockCode - 종목 코드
   * @param {number} params.qty - 주문 수량
   * @param {number} [params.price] - 지정가 주문 가격 (0 또는 생략 시 시장가)
   * @returns {Promise<{orderNo: string, stockCode: string, qty: number, price: number, status: 'SUBMITTED', raw: Object}>}
   * @throws {Error} 설정 미비 또는 토스증권 API 주문 거부 시 예외 발생
   */
  // 9. 토스증권 국내주식 실전 주문 발송 (POST /api/v1/orders)
  // 실전 주문은 엄격하게 토스증권 실제 API로만 전송되며, 실패 시 어떠한 가상 더미 주문도 생성하지 않습니다.
  async sendOrder({ orderType, stockCode, qty, price, clientOrderId: providedClientOrderId = '' }) {
    const config = this.loadConfig();

    if (!config.api_key || !config.account_no) {
      throw new Error('토스증권 API Key 또는 계좌번호가 등록되지 않았습니다. [설정] 메뉴에서 먼저 등록해주세요.');
    }
    if (config.is_mock) {
      throw new Error('모의/가상 모드에서는 토스 실전 주문(sendOrder)을 호출할 수 없습니다.');
    }

    const normSide = String(orderType || '').trim().toUpperCase();
    if (normSide !== 'BUY' && normSide !== 'SELL') {
      throw new Error(`유효하지 않은 주문 구분(orderType): ${orderType} (BUY 또는 SELL만 허용)`);
    }
    const cleanCode = String(stockCode || '').trim().toUpperCase();
    if (!cleanCode || !/^[A-Z0-9._-]{1,16}$/.test(cleanCode)) {
      throw new Error(`유효하지 않은 종목코드(stockCode): ${stockCode}`);
    }
    const numQty = Number(qty);
    if (!Number.isFinite(numQty) || numQty <= 0) {
      throw new Error(`유효하지 않은 주문 수량(qty): ${qty}`);
    }
    const numPrice = price !== undefined && price !== null && price !== '' ? Number(price) : 0;
    if (!Number.isFinite(numPrice) || numPrice < 0) {
      throw new Error(`유효하지 않은 주문 가격(price): ${price}`);
    }

    const orderPrice = numPrice > 0 ? adjustKRXTickSize(numPrice) : 0;
    const clientOrderId = providedClientOrderId || `order-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

    const payload = {
      clientOrderId,
      symbol: cleanCode,
      side: normSide,
      orderType: orderPrice > 0 ? 'LIMIT' : 'MARKET',
      quantity: String(numQty),
      ...(orderPrice > 0 ? { price: String(orderPrice) } : {}),
    };

    const resp = await this.fetchWithAuth('/api/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }, true);

    const data = await resp.json();
    if (resp.ok) {
      return {
        orderNo: data.result?.orderId || clientOrderId,
        clientOrderId,
        stockCode: cleanCode,
        side: normSide,
        qty: numQty,
        price: orderPrice,
        status: data.result?.status || 'SUBMITTED',
        isPendingFill: !['FILLED', 'COMPLETED', 'EXECUTED'].includes(String(data.result?.status || '').toUpperCase()),
        raw: data,
      };
    } else {
      const errorMsg = data.error?.message || JSON.stringify(data);
      console.warn(`[Toss] 실전 주문 응답 거부: ${errorMsg}`);
      throw new Error(`토스증권 주문 실패: ${errorMsg}`);
    }
  }
}

/**
 * [Antigravity-Comment]
 * KRX(한국거래소) 가격대별 호가단위(Tick Size) 규정에 맞게 주문 가격을 내림(floor) 보정합니다.
 * 구간별 호가단위:
 *   - 2,000원 미만: 1원 / 2,000~5,000원 미만: 5원 / 5,000~20,000원 미만: 10원
 *   - 20,000~50,000원 미만: 50원 / 50,000~200,000원 미만: 100원
 *   - 200,000~500,000원 미만: 500원 / 500,000원 이상: 1,000원
 * @param {number} price - 보정 전 원화 가격
 * @returns {number} KRX 호가단위에 맞춘 가격
 */
// KRX 한국거래소 호가단위 (Tick Size) 보정 유틸리티
function adjustKRXTickSize(price) {
  if (price < 2000) return price;
  if (price < 5000) return Math.floor(price / 5) * 5;
  if (price < 20000) return Math.floor(price / 10) * 10;
  if (price < 50000) return Math.floor(price / 50) * 50;
  if (price < 200000) return Math.floor(price / 100) * 100;
  if (price < 500000) return Math.floor(price / 500) * 500;
  return Math.floor(price / 1000) * 1000;
}
