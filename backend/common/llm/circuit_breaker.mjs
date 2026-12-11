/**
 * Gemini API 장애 서킷 브레이커(CircuitBreaker) 및 429 Retry-After 파서
 */
import { NotificationService } from "../notification_service.mjs";

/**
 * [Antigravity-Comment]
 * [서킷 브레이커 (Circuit Breaker) 상태 관리 클래스]
 * - CLOSED: 정상 상태, API 호출 허용
 * - OPEN: 장애 감지 (연속 N회 실패 또는 일일 할당량 소진), API 호출 전면 차단 및 백업/퀀트 Fallback 활성화
 * - HALF_OPEN: 쿨다운(기본 15분) 경과 후 단일 테스트 호출을 허용하여 성공 시 CLOSED로 복구
 *
 * 주요 상태 필드:
 * - `failureThreshold`: OPEN 전환까지의 연속 실패 횟수 임계값 (기본 3회)
 * - `resetTimeoutMs`: OPEN 상태 유지 쿨다운 시간 (단위: ms, 기본 900000ms = 15분)
 * - `alertSentForCurrentOutage`: 단일 장애 구간 동안 경보가 중복 발송되는 것을 막는 플래그
 */
export class CircuitBreaker {
  /**
   * @param {Object} [opts={}] - 서킷 브레이커 설정
   * @param {number} [opts.failureThreshold=3] - OPEN 전환 실패 횟수 임계치
   * @param {number} [opts.resetTimeoutMs=900000] - OPEN -> HALF_OPEN 전환 대기 시간(ms)
   * @param {string} [opts.name='Gemini'] - 로그 및 알림에 표시할 모델/서킷 이름
   */
  constructor({ failureThreshold = 3, resetTimeoutMs = 15 * 60 * 1000, name = 'Gemini' } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.name = name;
    this.state = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
    this.failureCount = 0;
    this.lastFailureTime = 0;
    this.lastStateChange = Date.now();
    this.alertSentForCurrentOutage = false;
  }

  /**
   * [Antigravity-Comment] 현재 서킷 상태에서 외부 API 호출이 허용되는지 검사합니다.
   * - OPEN 상태에서 쿨다운 시간이 지났으면 자동으로 HALF_OPEN으로 전환하고 `true`를 반환합니다.
   * @returns {boolean} 호출 허용 여부
   */
  canExecute() {
    const now = Date.now();
    if (this.state === 'OPEN') {
      if (now - this.lastFailureTime >= this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.lastStateChange = now;
        console.log(`[CircuitBreaker:${this.name}] ⏳ 쿨다운 만료로 상태 전환: OPEN -> HALF_OPEN (테스트 호출 허용)`);
        return true;
      }
      return false; // 아직 OPEN 유지
    }
    return true; // CLOSED or HALF_OPEN
  }

  /**
   * [Antigravity-Comment] API 호출 성공 시 실패 카운터를 초기화하고 OPEN/HALF_OPEN 상태를 CLOSED로 복구합니다.
   * - 장애 경보를 발송했던 상태라면 `NotificationService.notifyCircuitBreakerRecovered()`로 복구 알림을 전송합니다.
   */
  recordSuccess() {
    const prevFailureCount = this.failureCount;
    const hadOutageAlert = this.alertSentForCurrentOutage;
    this.failureCount = 0;
    this.alertSentForCurrentOutage = false;
    if (this.state === 'HALF_OPEN' || this.state === 'OPEN') {
      this.state = 'CLOSED';
      this.lastStateChange = Date.now();
      console.log(`[CircuitBreaker:${this.name}] ✅ 테스트 호출 성공! 서킷 복구 완료: HALF_OPEN -> CLOSED`);
      if (hadOutageAlert) {
        try {
          NotificationService.notifyCircuitBreakerRecovered({
            modelName: this.name,
            previousFailures: prevFailureCount,
          });
        } catch (_) {}
      }
    }
  }

  /**
   * [Antigravity-Comment] 서킷 브레이커를 수동으로 초기화하여 즉시 CLOSED 상태로 복원합니다.
   */
  reset() {
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.lastFailureTime = 0;
    this.lastStateChange = Date.now();
    this.alertSentForCurrentOutage = false;
    console.log(`[CircuitBreaker:${this.name}] 🔄 서킷 브레이커 수동 리셋 완료: -> CLOSED`);
  }

  /**
   * [Antigravity-Comment] RPD(일일 할당량) 소진 또는 장기 429 대기 감지 시 연속 실패 임계치를 기다리지 않고 즉시 OPEN 상태로 전환합니다.
   * @param {Error|string} err - 트리거 사유가 된 오류 객체 또는 메시지
   */
  tripOpen(err) {
    this.lastFailureTime = Date.now();
    this.failureCount = Math.max(this.failureCount + 1, this.failureThreshold);
    this.state = 'OPEN';
    this.lastStateChange = this.lastFailureTime;
    const waitMin = Math.round(this.resetTimeoutMs / 60000);
    console.warn(`[CircuitBreaker:${this.name}] 🔴 서킷 브레이커 즉시 발동(OPEN): 할당량 소진/장기 대기 감지로 향후 ${waitMin}분 동안 Gemini 호출 차단 및 백업 엔진 전환 (${err?.message || err})`);

    if (!this.alertSentForCurrentOutage) {
      this.alertSentForCurrentOutage = true;
      try {
        NotificationService.notifyCircuitBreaker({
          modelName: this.name,
          failureCount: this.failureCount,
          cooldownMin: waitMin,
          reason: err?.message || String(err),
        });
      } catch (_) {}
    } else {
      console.log(`[CircuitBreaker:${this.name}] 🔕 연속 장애 유지 중(누적 ${this.failureCount}회) — 중복 경보 생략 (복구 시 재알림)`);
    }
  }

  /**
   * [Antigravity-Comment] 호출 실패를 기록하고, HALF_OPEN 상태이거나 연속 실패 횟수가 임계치 이상이면 서킷을 OPEN으로 전환합니다.
   * @param {Error|string} err - 발생한 오류
   */
  recordFailure(err) {
    this.lastFailureTime = Date.now();
    this.failureCount++;
    console.warn(`[CircuitBreaker:${this.name}] ⚠️ 호출 실패 감지 (연속 ${this.failureCount}/${this.failureThreshold}회):`, err?.message || err);

    if (this.state === 'HALF_OPEN' || this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
      this.lastStateChange = Date.now();
      const waitMin = Math.round(this.resetTimeoutMs / 60000);
      console.warn(`[CircuitBreaker:${this.name}] 🔴 서킷 브레이커 발동(OPEN): 연속 ${this.failureCount}회 장애로 향후 ${waitMin}분 동안 API 호출 차단 및 순수 퀀트 Fallback 모드 전환`);

      // 4.3 서킷 브레이커 최초 발동 시에만 1회 경보 발송 (연속 장애 재오픈 시 중복 경보 방지, 복구 시 자동 재알림)
      if (!this.alertSentForCurrentOutage) {
        this.alertSentForCurrentOutage = true;
        try {
          NotificationService.notifyCircuitBreaker({
            modelName: this.name,
            failureCount: this.failureCount,
            cooldownMin: waitMin,
            reason: err?.message || String(err),
          });
        } catch (notifyErr) {}
      } else {
        console.log(`[CircuitBreaker:${this.name}] 🔕 연속 장애 유지 중(누적 ${this.failureCount}회) — 중복 경보 생략 (복구 시 재알림)`);
      }
    }
  }

  /**
   * [Antigravity-Comment] 대시보드 모니터링 및 방어 로직에서 참조할 현재 서킷 브레이커 상태 스냅샷을 반환합니다.
   * @returns {{ name: string, state: string, failureCount: number, lastFailureTime: number, remainingCooldownSec: number, isOpen: boolean }}
   */
  getStatus() {
    const now = Date.now();
    const isCoolingDown = this.state === 'OPEN' && (now - this.lastFailureTime < this.resetTimeoutMs);
    const remainingCooldownSec = isCoolingDown ? Math.ceil((this.resetTimeoutMs - (now - this.lastFailureTime)) / 1000) : 0;
    return {
      name: this.name,
      state: this.state,
      failureCount: this.failureCount,
      lastFailureTime: this.lastFailureTime,
      remainingCooldownSec,
      isOpen: this.state === 'OPEN' && isCoolingDown,
    };
  }
}

/**
 * [Antigravity-Comment] Gemini API 오류 응답의 HTTP 헤더(`Retry-After`) 및 JSON 본문(`RetryInfo` / 정규식)을 파싱해 재시도 대기시간과 일일 할당량 소진 여부를 판별합니다.
 * - `Retry-After`는 초 단위 숫자 또는 HTTP 날짜 문자열 모두 지원합니다.
 * - HTTP 429 응답이면서 `headerRetryMs > maxRetryWaitMs`이거나 일일 할당량 소진 문구(`requests_per_day`, `rpd`, `daily quota` 등)가 포함되면 `isDailyQuotaExhausted: true`를 반환합니다.
 * @param {Response|Object} resp - fetch 응답 객체 (headers, status 포함)
 * @param {string} [errText=''] - 응답 본문 텍스트
 * @param {number} [maxRetryWaitMs=30000] - 허용 가능한 최대 재시도 대기시간 상한(ms)
 * @returns {{ headerRetryMs: number, bodyRetryMs: number, rawRetryDelayMs: number, isDailyQuotaExhausted: boolean }}
 */
export function parseGeminiRetryInfo(resp, errText = '', maxRetryWaitMs = 30000) {
  let headerRetryMs = 0;
  try {
    const rawHeader =
      typeof resp?.headers?.get === 'function'
        ? resp.headers.get('retry-after')
        : (resp?.headers?.['retry-after'] ?? resp?.headers?.['Retry-After'] ?? null);
    if (rawHeader !== null && rawHeader !== undefined && String(rawHeader).trim() !== '') {
      const trimmed = String(rawHeader).trim();
      const asNum = Number(trimmed);
      if (Number.isFinite(asNum) && asNum > 0) {
        headerRetryMs = Math.ceil(asNum * 1000);
      } else {
        const parsedDateMs = Date.parse(trimmed);
        if (Number.isFinite(parsedDateMs) && parsedDateMs > Date.now()) {
          headerRetryMs = Math.ceil(parsedDateMs - Date.now());
        }
      }
    }
  } catch (_) {}

  let bodyRetryMs = 0;
  try {
    const errJson = JSON.parse(errText);
    const retryInfo = errJson?.error?.details?.find((d) => d['@type']?.includes('RetryInfo'));
    if (retryInfo?.retryDelay) {
      const seconds = parseFloat(String(retryInfo.retryDelay).replace(/s$/i, ''));
      if (Number.isFinite(seconds) && seconds > 0) {
        bodyRetryMs = Math.ceil(seconds * 1000);
      }
    }
  } catch (_) {}

  // JSON RetryInfo 파싱에 실패했거나 필드가 없는 경우 평문 에러 메시지에서 `retry in Xs` 패턴 보조 추출
  if (bodyRetryMs <= 0 && errText) {
    const m = String(errText).match(/retry(?:[\s_-]*(?:after|in|delay))?[\s:=]+(\d+(?:\.\d+)?)\s*s?\b/i);
    if (m) {
      const seconds = parseFloat(m[1]);
      if (Number.isFinite(seconds) && seconds > 0) {
        bodyRetryMs = Math.ceil(seconds * 1000);
      }
    }
  }

  const rawRetryDelayMs = Math.max(headerRetryMs, bodyRetryMs);
  const status = Number(resp?.status || 0);
  const hasExplicitDailyQuotaText =
    status === 429 &&
    /generate_requests_per_model_per_day|requests_per_day|\brpd\b|daily\s*(?:quota|limit)|per\s*day/i.test(String(errText || ''));
  const isDailyQuotaExhausted =
    status === 429 && (headerRetryMs > maxRetryWaitMs || hasExplicitDailyQuotaText);

  return {
    headerRetryMs,
    bodyRetryMs,
    rawRetryDelayMs,
    isDailyQuotaExhausted,
  };
}

