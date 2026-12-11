/**
 * 실전 주문 트랜잭션, API 오류 쿨다운 및 최근 체결 상태 메시지 보호 유틸리티
 */
import { runTransaction } from "../../db/index.mjs";
import { resetPreTradeGuardMemoryForTest } from "../../common/pre_trade_guard.mjs";
import { metricsCollector } from "../../common/metrics_collector.mjs";

export function withDbTransaction(db, fn) {
  if (db && typeof db.transaction === 'function') {
    return db.transaction(fn)();
  }
  return runTransaction(fn);
}

// [Antigravity-Comment] 브로커 API 오류(429 레이트 리밋, 422 예수금 부족 등) 발생 시 스코프별 재주문 보호 쿨다운 메모리 맵 (key -> { untilMs, reason })
const realOrderCooldowns = new Map();
// [Antigravity-Comment] 봇별 최근 실전 체결 시각(ms)을 보관하여 직후 Idle/탐색 문구가 체결 알림을 즉시 덮어쓰지 않도록 보호하는 맵
const recentRealExecByBot = new Map();
// [Antigravity-Comment] 실전 체결 상태 메시지(`[🐍 Python 실전...`)를 대시보드에 최소 유지할 시간(5분 = 300,000ms)
const REAL_EXEC_MSG_HOLD_MS = 5 * 60 * 1000;

/**
 * [Antigravity-Comment]
 * 단위 테스트 격리를 위해 메모리 상의 실전 주문 쿨다운, 최근 체결 표시, pre_trade_guard 상태를 모두 초기화합니다.
 */
export function clearRealOrderCooldownsForTest() {
  realOrderCooldowns.clear();
  recentRealExecByBot.clear();
  resetPreTradeGuardMemoryForTest();
}

/**
 * [Antigravity-Comment]
 * 특정 봇의 실전 매수/매도 체결 완료 시각을 기록하여 일정 시간 동안 상태 메시지가 유실되지 않도록 합니다.
 * @param {number|string} botId - 체결된 봇 ID
 * @param {number} [nowMs=Date.now()] - 기록 기준 시각(ms)
 */
export function markRecentRealExecution(botId, nowMs = Date.now()) {
  if (!botId) return;
  recentRealExecByBot.set(botId, nowMs);
}

/**
 * [Antigravity-Comment]
 * 봇의 현재 `real_status_msg`가 최근 5분 이내의 실전 체결 결과(`[🐍 Python 실전...`)인지 검사합니다.
 * 7초 주기 루프가 다음 틱에서 곧바로 "진입 조건 탐색 중" 문구로 덮어써 사용자가 체결 내역을 놓치는 현상을 방지합니다.
 * @param {object} realBot - 봇 레코드
 * @param {number} [nowMs=Date.now()] - 현재 시각(ms)
 * @returns {boolean} 최근 체결 문구를 유지해야 하면 true
 */
export function shouldPreserveRecentRealExecMsg(realBot, nowMs = Date.now()) {
  if (!realBot?.bot_id) return false;
  const msg = String(realBot.real_status_msg || '');
  if (!msg.startsWith('[🐍 Python 실전')) return false;
  const execTs = recentRealExecByBot.get(realBot.bot_id);
  if (!Number.isFinite(execTs)) return false;
  return nowMs >= execTs && (nowMs - execTs) < REAL_EXEC_MSG_HOLD_MS;
}

/**
 * [Antigravity-Comment]
 * 실전 봇의 대기/오류/차단 상태 문구를 DB와 메모리 객체에 반영하고 대시보드 SSE 이벤트를 발행합니다.
 * - `force`가 false이면 최근 5분 이내 체결 문구를 보호합니다.
 * - 기존 상태 문구와 완전히 동일하면 불필요한 DB UPDATE 및 이벤트 발행을 생략합니다.
 * @param {object} db - DB 핸들
 * @param {object} realBot - 봇 객체 (부수효과: real_status_msg, last_status_msg가 인메모리에서도 갱신됨)
 * @param {string} statusMsg - 기록할 실전 상태 메시지
 * @param {string} nowIso - ISO-8601 타임스탬프
 * @param {object} [options] - `{ force: 강제 덮어쓰기 여부, lastStatusMsg: 요약 상태 별도 지정 }`
 * @returns {boolean} DB 갱신 성공 시 true
 */
export function updateRealBotIdleStatus(db, realBot, statusMsg, nowIso, { force = false, lastStatusMsg = null } = {}) {
  if (!db || !realBot?.bot_id || !statusMsg) return false;
  const nowMs = Date.parse(nowIso) || Date.now();
  if (!force && shouldPreserveRecentRealExecMsg(realBot, nowMs)) return false;
  const nextLastMsg = lastStatusMsg || statusMsg;
  if (realBot.real_status_msg === statusMsg && realBot.last_status_msg === nextLastMsg) return false;
  try {
    db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
      .run(statusMsg, nextLastMsg, nowIso, realBot.bot_id);
    realBot.real_status_msg = statusMsg;
    realBot.last_status_msg = nextLastMsg;
    try {
      dashboardEventBus.publish('bots_updated', { reason: 'real_status_changed', botId: realBot.bot_id });
    } catch (_) {}
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * [Antigravity-Comment]
 * 지정된 키의 실전 주문 쿨다운이 아직 유효한지 확인하고, 만료되었으면 맵에서 지연 삭제(lazy cleanup)합니다.
 * @param {string} key - 쿨다운 스코프 키 (예: `'API_429'`, `'US_BUYING_POWER'`, `'KR_BUYING_POWER:005930'`)
 * @param {number} [nowMs=Date.now()] - 현재 시각(ms)
 * @returns {{ untilMs: number, reason: string }|null} 활성 쿨다운 정보 또는 null
 */
export function getRealOrderCooldown(key, nowMs = Date.now()) {
  const entry = realOrderCooldowns.get(key);
  if (!entry) return null;
  if (nowMs >= entry.untilMs) {
    realOrderCooldowns.delete(key);
    return null;
  }
  return entry;
}

/**
 * [Antigravity-Comment]
 * 실전 주문 보호용 쿨다운을 설정합니다.
 * @param {string} key - 쿨다운 스코프 키
 * @param {number} durationMs - 지속 시간(ms)
 * @param {string} reason - 쿨다운 사유
 * @param {number} [nowMs=Date.now()] - 기준 시각(ms)
 */
export function setRealOrderCooldown(key, durationMs, reason, nowMs = Date.now()) {
  realOrderCooldowns.set(key, {
    untilMs: nowMs + durationMs,
    reason,
  });
}

/**
 * [Antigravity-Comment]
 * 실전 주문 실패/거부 메시지를 분석해 적절한 보호 쿨다운을 자동 등록합니다.
 * - 429 / rate-limit: 전 계좌 주문 60초 쿨다운(`API_429`) 및 메트릭 카운터 증가
 * - 매수(BUY) 시 예수금/주문가능 달러 부족(422 포함): 5분 쿨다운 등록
 *   (단, 매도 수량 부족 오류 `insufficient-sellable-quantity`가 섞인 경우 예수금 부족으로 오인하지 않도록 제외)
 * @param {'KR'|'US'} market - 시장 구분
 * @param {string} symbol - 종목 코드
 * @param {string} errMsg - 브로커 에러 메시지
 * @param {number} [nowMs=Date.now()] - 현재 시각(ms)
 * @param {'BUY'|'SELL'} [side='BUY'] - 주문 방향
 * @returns {{ kind: string, cooldownMs: number }|null} 적용된 쿨다운 요약 또는 null
 */
export function handleRealOrderFailureCooldown(market, symbol, errMsg, nowMs = Date.now(), side = 'BUY') {
  const msg = String(errMsg || '');
  const normSide = String(side || 'BUY').toUpperCase();
  if (msg.includes('429') || msg.toLowerCase().includes('rate-limit')) {
    metricsCollector.incrementCounter('rateLimit429', 1);
    setRealOrderCooldown('API_429', 60 * 1000, 'API 429 레이트 리밋 보호', nowMs);
    return { kind: 'RATE_LIMIT', cooldownMs: 60 * 1000 };
  }
  const isSellQtyError =
    msg.includes('insufficient-sellable-quantity') ||
    msg.includes('매도 가능 수량이 부족');
  if (
    normSide === 'BUY' &&
    !isSellQtyError &&
    (
      msg.includes('insufficient-buying-power') ||
      msg.includes('422') ||
      msg.includes('주문가능 달러') ||
      msg.includes('예수금 부족')
    )
  ) {
    metricsCollector.incrementCounter('insufficientPower422', 1);
    const scopeKey = market === 'US' ? 'US_BUYING_POWER' : `KR_BUYING_POWER:${symbol}`;
    setRealOrderCooldown(scopeKey, 5 * 60 * 1000, '주문 가능 금액/달러 부족(422) 보호', nowMs);
    return { kind: 'INSUFFICIENT_POWER', cooldownMs: 5 * 60 * 1000 };
  }
  return null;
}
