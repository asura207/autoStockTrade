/**
 * [Antigravity-Comment]
 * 파일명: backend/common/metrics_collector.mjs
 *
 * [전체 역할]
 * - 백엔드 프로세스의 핵심 런타임 지표(스케줄러 틱 지연/실패율, LLM 프로바이더별 호출 성공률·레이턴시,
 *   브로커/리스크 이벤트 카운터, Python LLM 워커 프로세스 생존 여부)를 인메모리로 수집·집계합니다.
 * - 대시보드 헬스/메트릭 API용 JSON 스냅샷(`getSnapshot`)과 Prometheus 스크래핑 포맷(`toPrometheusText`)을 제공합니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - 스케줄러(`recordTick`), LLM 게이트웨이(`recordLlmCall`), 이벤트 버스/리스크 가드(`incrementCounter`)에서 호출됩니다.
 * - `backend/config/env.mjs`의 `PROJECT_ROOT`를 기준으로 `logs/.llm_filter.pid`를 조회해 Python 워커 상태를 검사합니다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config/env.mjs';

// [Antigravity-Comment] 틱 레이턴시 통계(avg, p95, max) 계산을 위해 유지하는 최근 틱 소요시간 슬라이딩 윈도우 크기 (최근 100틱)
const MAX_TICK_HISTORY = 100;

/**
 * [Antigravity-Comment]
 * 개별 LLM 프로바이더(ollama, gemini, backup, tier3)의 호출 통계 버킷 초기 객체를 생성합니다.
 *
 * @returns {{ success: number, failure: number, totalLatencyMs: number, lastLatencyMs: number, lastUsedAt: string|null }}
 */
function createProviderBucket() {
  return {
    success: 0,
    failure: 0,
    totalLatencyMs: 0,
    lastLatencyMs: 0,
    lastUsedAt: null,
  };
}

/**
 * [Antigravity-Comment]
 * 시스템 전반의 성능 및 안정성 메트릭을 인메모리로 누적하고 스냅샷/Prometheus 형식으로 내보내는 수집기 클래스입니다.
 */
class MetricsCollector {
  /**
   * [Antigravity-Comment]
   * 인스턴스 생성 시 모든 카운터와 통계 버킷을 초기 상태로 설정합니다.
   */
  constructor() {
    this.reset();
  }

  /**
   * [Antigravity-Comment]
   * 수집된 모든 런타임 메트릭, 히스토리, LLM 버킷 및 카운터를 초기화합니다.
   * 주로 테스트 격리 또는 프로세스 시작 시 호출됩니다.
   */
  reset() {
    this.startedAt = new Date().toISOString();
    this.tickDurationsMs = [];
    this.totalTicks = 0;
    this.totalTickFailures = 0;
    this.consecutiveTickFailures = 0;
    this.lastTickAt = null;
    this.lastTickError = null;
    this.llmProviders = {
      ollama: createProviderBucket(),
      gemini: createProviderBucket(),
      backup: createProviderBucket(),
      tier3: createProviderBucket(),
    };
    this.counters = {
      rateLimit429: 0,
      insufficientPower422: 0,
      killSwitchTriggers: 0,
      duplicateIntentBlocks: 0,
      sseEventsPublished: 0,
    };
  }

  /**
   * [Antigravity-Comment]
   * 매매 스케줄러의 단일 틱(7초 주기 루프) 실행 결과를 기록합니다.
   * 성공 시 연속 실패 카운터(`consecutiveTickFailures`)를 0으로 리셋하고,
   * 실패 시 누적/연속 실패 카운터를 증가시키며 오류 메시지를 최대 300자로 절단해 저장합니다.
   *
   * @param {object} [params] - 틱 실행 결과
   * @param {number} [params.durationMs=0] - 틱 처리 소요 시간(ms)
   * @param {boolean} [params.success=true] - 틱 정상 완료 여부
   * @param {Error|string|null} [params.error=null] - 실패 시 발생한 오류 객체 또는 메시지
   * @returns {number} 갱신된 연속 실패 횟수 (`consecutiveTickFailures`)
   */
  recordTick({ durationMs = 0, success = true, error = null } = {}) {
    const dur = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Number(durationMs) : 0;
    this.totalTicks += 1;
    this.lastTickAt = new Date().toISOString();
    this.tickDurationsMs.push(dur);
    // [Antigravity-Comment] 메모리 고정 유지 및 최근 구간 지연 반영을 위해 FIFO 방식으로 MAX_TICK_HISTORY 초과분 제거
    if (this.tickDurationsMs.length > MAX_TICK_HISTORY) {
      this.tickDurationsMs.shift();
    }
    if (success) {
      this.consecutiveTickFailures = 0;
    } else {
      this.totalTickFailures += 1;
      this.consecutiveTickFailures += 1;
      this.lastTickError = error ? String(error.message || error).slice(0, 300) : 'Unknown tick error';
    }
    return this.consecutiveTickFailures;
  }

  /**
   * [Antigravity-Comment]
   * LLM 프로바이더별 API 호출 성공/실패 및 응답 지연시간(ms)을 기록합니다.
   * 알 수 없는 프로바이더 키가 전달되면 `'gemini'` 버킷으로 정규화해 누락을 방지합니다.
   *
   * @param {string} providerKey - 프로바이더 식별자 (`'ollama' | 'gemini' | 'backup' | 'tier3'`)
   * @param {object} [params] - 호출 결과
   * @param {boolean} [params.success=true] - 호출 성공 여부
   * @param {number} [params.latencyMs=0] - API 왕복 지연시간(ms)
   */
  recordLlmCall(providerKey, { success = true, latencyMs = 0 } = {}) {
    const key = ['ollama', 'gemini', 'backup', 'tier3'].includes(providerKey) ? providerKey : 'gemini';
    const bucket = this.llmProviders[key];
    const lat = Number.isFinite(Number(latencyMs)) && Number(latencyMs) >= 0 ? Number(latencyMs) : 0;
    if (success) bucket.success += 1;
    else bucket.failure += 1;
    bucket.totalLatencyMs += lat;
    bucket.lastLatencyMs = Math.round(lat);
    bucket.lastUsedAt = new Date().toISOString();
  }

  /**
   * [Antigravity-Comment]
   * 사전 정의된 운영 이벤트 카운터(`rateLimit429`, `insufficientPower422`, `killSwitchTriggers`,
   * `duplicateIntentBlocks`, `sseEventsPublished`)를 지정한 값만큼 증가시킵니다.
   *
   * @param {string} name - 카운터 키 이름
   * @param {number} [delta=1] - 증가량
   */
  incrementCounter(name, delta = 1) {
    if (Object.prototype.hasOwnProperty.call(this.counters, name)) {
      this.counters[name] += Number(delta || 1);
    }
  }

  /**
   * [Antigravity-Comment]
   * Python LLM 필터 워커(`llm_filter_worker.py`)의 PID 파일을 읽어 프로세스 생존 여부를 확인합니다.
   * `process.kill(pid, 0)` 호출 시 `EPERM`이 발생하면 권한만 없을 뿐 프로세스는 살아있는 것으로 판정합니다.
   *
   * @param {string} [pidFilePath] - PID 파일 경로 (기본: `<PROJECT_ROOT>/logs/.llm_filter.pid`)
   * @returns {{ pidFileExists: boolean, pid: number|null, alive: boolean }} 워커 헬스 상태
   */
  checkPythonWorkerHealth(pidFilePath = path.join(PROJECT_ROOT, 'logs', '.llm_filter.pid')) {
    try {
      if (!fs.existsSync(pidFilePath)) {
        return { pidFileExists: false, pid: null, alive: false };
      }
      const raw = fs.readFileSync(pidFilePath, 'utf8').trim();
      const pid = parseInt(raw, 10);
      if (!Number.isFinite(pid) || pid <= 0) {
        return { pidFileExists: true, pid: null, alive: false };
      }
      try {
        process.kill(pid, 0);
        return { pidFileExists: true, pid, alive: true };
      } catch (err) {
        if (err && err.code === 'EPERM') {
          return { pidFileExists: true, pid, alive: true };
        }
        return { pidFileExists: true, pid, alive: false };
      }
    } catch (_) {
      return { pidFileExists: false, pid: null, alive: false };
    }
  }

  /**
   * [Antigravity-Comment]
   * 최근 기록된 틱 소요시간 배열(`tickDurationsMs`)로부터 표본 수, 평균, P95(95백분위수), 최대값을 계산합니다.
   *
   * @returns {{ sampleCount: number, avgMs: number, p95Ms: number, maxMs: number }} 틱 레이턴시 요약 통계
   */
  getTickLatencyStats() {
    const arr = this.tickDurationsMs;
    if (arr.length === 0) {
      return { sampleCount: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
    }
    const sorted = [...arr].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return {
      sampleCount: sorted.length,
      avgMs: Math.round(sum / sorted.length),
      p95Ms: Math.round(sorted[p95Idx]),
      maxMs: Math.round(sorted[sorted.length - 1]),
    };
  }

  /**
   * [Antigravity-Comment]
   * 현재 시점의 전체 시스템 메트릭(프로세스 가동시간, 스케줄러 상태, LLM 성공률/평균지연, 카운터, Python 워커 상태)을
   * JSON 직렬화 가능한 스냅샷 객체로 조합하여 반환합니다.
   *
   * @param {object} [options] - 스냅샷 옵션
   * @param {string} [options.pidFilePath] - Python 워커 PID 파일 경로 오버라이드
   * @returns {object} 전체 메트릭 스냅샷
   */
  getSnapshot({ pidFilePath } = {}) {
    const llm = {};
    for (const [k, b] of Object.entries(this.llmProviders)) {
      const total = b.success + b.failure;
      llm[k] = {
        success: b.success,
        failure: b.failure,
        total,
        successRatePct: total > 0 ? parseFloat(((b.success / total) * 100).toFixed(1)) : 0,
        avgLatencyMs: total > 0 ? Math.round(b.totalLatencyMs / total) : 0,
        lastLatencyMs: b.lastLatencyMs,
        lastUsedAt: b.lastUsedAt,
      };
    }

    return {
      startedAt: this.startedAt,
      uptimeSec: Math.round(process.uptime()),
      scheduler: {
        totalTicks: this.totalTicks,
        totalTickFailures: this.totalTickFailures,
        consecutiveTickFailures: this.consecutiveTickFailures,
        lastTickAt: this.lastTickAt,
        lastTickError: this.lastTickError,
        latency: this.getTickLatencyStats(),
      },
      llm,
      counters: { ...this.counters },
      pythonWorker: this.checkPythonWorkerHealth(pidFilePath),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * [Antigravity-Comment]
   * `getSnapshot()` 결과를 Prometheus exposition text format(v0.0.4) 문자열로 직렬화합니다.
   * `/metrics` 엔드포인트에서 모니터링 시스템(Prometheus/Grafana) 스크래핑 응답으로 사용됩니다.
   *
   * @param {object} [options] - 포맷팅 옵션
   * @param {string} [options.pidFilePath] - Python 워커 PID 파일 경로 오버라이드
   * @returns {string} 개행으로 끝나는 Prometheus 메트릭 텍스트
   */
  toPrometheusText({ pidFilePath } = {}) {
    const snap = this.getSnapshot({ pidFilePath });
    const lines = [
      '# HELP autostock_uptime_seconds Process uptime in seconds',
      '# TYPE autostock_uptime_seconds gauge',
      `autostock_uptime_seconds ${snap.uptimeSec}`,
      '# HELP autostock_scheduler_ticks_total Total 7s scheduler ticks executed',
      '# TYPE autostock_scheduler_ticks_total counter',
      `autostock_scheduler_ticks_total ${snap.scheduler.totalTicks}`,
      '# HELP autostock_scheduler_tick_failures_total Total 7s scheduler tick failures',
      '# TYPE autostock_scheduler_tick_failures_total counter',
      `autostock_scheduler_tick_failures_total ${snap.scheduler.totalTickFailures}`,
      '# HELP autostock_scheduler_consecutive_failures Current consecutive scheduler tick failures',
      '# TYPE autostock_scheduler_consecutive_failures gauge',
      `autostock_scheduler_consecutive_failures ${snap.scheduler.consecutiveTickFailures}`,
      '# HELP autostock_scheduler_tick_duration_ms Scheduler tick duration summary in ms',
      '# TYPE autostock_scheduler_tick_duration_ms gauge',
      `autostock_scheduler_tick_duration_ms{stat="avg"} ${snap.scheduler.latency.avgMs}`,
      `autostock_scheduler_tick_duration_ms{stat="p95"} ${snap.scheduler.latency.p95Ms}`,
      `autostock_scheduler_tick_duration_ms{stat="max"} ${snap.scheduler.latency.maxMs}`,
      '# HELP autostock_llm_calls_total LLM calls by provider and outcome',
      '# TYPE autostock_llm_calls_total counter',
    ];
    for (const [provider, stats] of Object.entries(snap.llm)) {
      lines.push(`autostock_llm_calls_total{provider="${provider}",outcome="success"} ${stats.success}`);
      lines.push(`autostock_llm_calls_total{provider="${provider}",outcome="failure"} ${stats.failure}`);
    }
    lines.push('# HELP autostock_llm_avg_latency_ms Average LLM call latency in ms by provider');
    lines.push('# TYPE autostock_llm_avg_latency_ms gauge');
    for (const [provider, stats] of Object.entries(snap.llm)) {
      lines.push(`autostock_llm_avg_latency_ms{provider="${provider}"} ${stats.avgLatencyMs}`);
    }
    lines.push('# HELP autostock_cooldown_events_total Broker rate-limit/buying-power cooldown events');
    lines.push('# TYPE autostock_cooldown_events_total counter');
    lines.push(`autostock_cooldown_events_total{kind="429"} ${snap.counters.rateLimit429}`);
    lines.push(`autostock_cooldown_events_total{kind="422"} ${snap.counters.insufficientPower422}`);
    lines.push(`autostock_kill_switch_triggers_total ${snap.counters.killSwitchTriggers}`);
    lines.push(`autostock_duplicate_intent_blocks_total ${snap.counters.duplicateIntentBlocks}`);
    lines.push('# HELP autostock_python_worker_alive Whether llm_filter_worker.py PID is alive (1 or 0)');
    lines.push('# TYPE autostock_python_worker_alive gauge');
    lines.push(`autostock_python_worker_alive ${snap.pythonWorker.alive ? 1 : 0}`);
    return `${lines.join('\n')}\n`;
  }
}

// [Antigravity-Comment] 프로세스 전역에서 공유하는 메트릭 수집기 싱글톤 인스턴스
export const metricsCollector = new MetricsCollector();
export default metricsCollector;
