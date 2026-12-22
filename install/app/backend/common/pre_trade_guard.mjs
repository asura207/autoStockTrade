import { freshQuote } from './quote_safety.mjs';
import { aiHealth } from "./ai_health.mjs";
/** [Antigravity-Comment]
 * backend/common/pre_trade_guard.mjs
 *
 * [파일 역할 및 아키텍처 내 위치]
 * - 본 모듈은 실전 매매(Track B: trade_mode === 'REAL') 경로 전체를 총괄하는
 *   중앙 집중식 사전 주문 안전 방화벽(Pre-Trade Risk Guard) 및 일일 킬스위치(Daily Kill-Switch) 계층입니다.
 * - 매매 엔진, 봇 오케스트레이터, 수동 주문 API, AI 주문 실행기 등 모든 실전 브로커(토스증권) 주문 직전에
 *   `validatePreTradeOrder`가 호출되어 이중 주문, 비정상 시세, 계좌 불일치, 과다 손실 등을 사전 차단합니다.
 * - Track A(가상 경쟁 아레나)는 방해하지 않으며, 킬스위치 발동 시에도 기존 OPEN 포지션의 책임 청산(SELL)은 허용합니다(Position Stickiness).
 *
 * [주요 의존 모듈 및 외부 연동 요약]
 * - `../db/index.mjs` (`getDb`): SQLite/PostgreSQL 호환 DB 인스턴스 조회 (`system_settings`, `risk_guard_logs`, `symbol_cooldowns`, `trades`, `bot_positions`, `order_intents` 테이블 접근)
 * - `./trade_ledger.mjs`: 미국 종목 판별(`isUsSymbol`), 매도 수수료/제세금 계산(`calculateOrderSellCosts`), 포지션/거래 일괄 청산(`closeTradeAndPosition`)
 * - `./risk_guard.mjs` (`updateOrderIntentStatus`): 원장 복원 시 미완료 주문 의도 상태(`LEDGER_SYNC_FAILED` -> `CONFIRMED`) 갱신
 * - `./notification_service.mjs`: 킬스위치 발동, 타임아웃 격리, 외부 수동 청산 등 위험 경보 알림 발송
 * - `./event_bus.mjs` (`dashboardEventBus`): 대시보드 실시간 SSE/WS 상태 브로드캐스트(`kill_switch_updated`)
 * - `./metrics_collector.mjs`: 킬스위치 발동 횟수 등 운영 메트릭 카운터 수집
 *
 * [5대 핵심 방어 계층]
 *   1. 이중 주문 방지 In-Flight 락(TTL 60s) & 타임아웃 모호 상태 격리(RECONCILE_REQUIRED)
 *   2. 손절 종목 재진입 쿨다운(기본 60분 / 당일 금지) & 일반 청산 5분 쿨다운 (DB 영속)
 *   3. 비정상 시세(Bad Tick) 및 주문 수치 무결성 검증 (가격/수량/환율/±30%/단일틱±12%/스프레드>3%/Stale>60s)
 *   4. 로컬 DB 원장 ↔ 토스 실계좌 사전 대사 (매수 전 예수금·중복보유 / 매도 전 수동청산 EXTERNAL_MANUAL_CLOSE / 10분 주기 대사)
 *   5. 하드 리밋(1회 주문금액 상한, 일일 최대 매수 횟수) & 일일 킬스위치(일일 손실률, 연속 실패, 수동 긴급정지)
 */

import crypto from 'node:crypto';
import { getDb, runTransaction } from '../db/index.mjs';
import { getBrokerAccountMode } from '../config/env.mjs';
import { isUsSymbol, calculateOrderSellCosts, closeTradeAndPosition, recoverPartialSell } from './trade_ledger.mjs';
import { updateOrderIntentStatus } from './risk_guard.mjs';
import { NotificationService } from './notification_service.mjs';
import { dashboardEventBus } from './event_bus.mjs';
import { metricsCollector } from './metrics_collector.mjs';

// ============================================================================
// [Antigravity-Comment] 인메모리 상태 저장소 (프로세스 단위 휘발성 상태)
// - 주의: 프로세스 재시작 시 초기화되며, 영속성이 필요한 쿨다운/킬스위치/대사잠금은 DB와 병행 관리됨
// ============================================================================
// [Antigravity-Comment] 동일 종목+방향의 동시 중복 API 호출(따닥)을 막기 위한 In-Flight 락 맵 (단위: ms 타임스탬프, 기본 TTL 60초)
const pendingOrders = new Map();       // `${stockCode}:${side}` -> { clientOrderId, botId, stockCode, side, acquiredAtMs, expiresAtMs }
// [Antigravity-Comment] 브로커 타임아웃 등으로 체결 여부가 불확실해진 종목의 신규 매수를 임시 격리하는 메모리 캐시 (DB symbol_cooldowns와 이중 동기화)
const reconcileLocks = new Map();      // `${stockCode}` -> { stockCode, reason, lockedAtIso, expiresAtMs }
// [Antigravity-Comment] 단일 틱 급변(±12% Bad Tick) 탐지를 위해 최근 정상 검증된 종목별 가격과 기록 시각(ms)을 캐싱
const lastNormalTickCache = new Map(); // `${stockCode}` -> { price, updatedAtMs }
// [Antigravity-Comment] 브로커 실전 주문 API 연속 실패 누적 카운터 (성공 시 0으로 초기화, 설정 한도 도달 시 킬스위치 자동 발동)
let consecutiveOrderErrors = 0;

/**
 * [Antigravity-Comment]
 * 실전 주문 방화벽 기본 설정 상수 (system_settings 테이블에 값이 없을 때 사용되는 안전 기본값)
 * - guard_max_single_order_krw: 1회 실전 주문 최대 금액 상한 (단위: 원, 기본 1,000,000원) — Fat-Finger 주문 방지
 * - guard_max_daily_real_orders: 하루(KST 기준) 허용되는 실전 매수 최대 횟수 (단위: 회, 기본 20회) — 무한 루프 매수 방지
 * - guard_daily_loss_limit_pct: 당일 누적 손익률 킬스위치 발동 임계치 (단위: %, 기본 -3.0%) — 이하 도달 시 신규 매수 전면 차단
 * - guard_max_consecutive_errors: 연속 주문 실패 허용 상한 (단위: 회, 기본 3회) — 장애 상황에서 반복 주문 방지
 * - guard_stoploss_cooldown_min: 손절 청산 후 동일 종목 재진입 금지 시간 (단위: 분, 기본 60분) — 뇌동/복수 매매 방지
 * - guard_normal_exit_cooldown_min: 일반 익절/청산 후 동일 종목 최소 재진입 대기 시간 (단위: 분, 기본 5분)
 * - guard_stoploss_ban_same_day: 손절 종목 당일(KST 23:59:59까지) 재매수 전면 금지 여부 (기본 false)
 * - guard_auto_reset_next_day: 익영업일 KST 08:50 이후 킬스위치 자동 해제 여부 (기본 false, 안전상 수동 해제 권장)
 */
export const DEFAULT_GUARD_SETTINGS = {
  guard_virtual_unique: true,
  guard_virtual_symbol_krw: 0,
  guard_max_single_order_krw: 1000000,
  guard_max_daily_real_orders: 20,
  guard_daily_loss_limit_pct: -3.0,
  guard_max_consecutive_errors: 3,
  guard_stoploss_cooldown_min: 60,
  guard_normal_exit_cooldown_min: 5,
  guard_stoploss_ban_same_day: false,
  guard_auto_reset_next_day: false,
};

/**
 * [Antigravity-Comment]
 * 주어진 시각을 한국 표준시(Asia/Seoul, KST) 기준 'YYYY-MM-DD' 문자열로 변환합니다.
 * - 일일 킬스위치 및 당일 거래 횟수 집계의 날짜 경계가 서버 OS 타임존(UTC 등)에 영향받지 않도록 고정합니다.
 * @param {Date|string|number} [date=new Date()] 변환할 시각 (유효하지 않은 Date인 경우 현재 시각으로 폴백)
 * @returns {string} KST 기준 'YYYY-MM-DD' 형식 문자열
 */
function formatKstDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  // [Antigravity-Comment] 'en-CA' 로캘은 표준 ISO 유사 형식(YYYY-MM-DD)을 반환하므로 날짜 키 생성에 적합
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(Number.isNaN(d.getTime()) ? new Date() : d);
}

/**
 * [Antigravity-Comment]
 * KST 날짜 문자열('YYYY-MM-DD')에 해당하는 하루(00:00:00 ~ 익일 00:00:00 KST)의 UTC ISO 범위 [startIso, endIso)를 계산합니다.
 * - DB에 UTC ISO 문자열로 저장된 `buy_date`, `sell_date`를 KST 일자 기준으로 정확히 필터링하기 위해 사용됩니다.
 * @param {string} kstYmd 'YYYY-MM-DD' 형식의 KST 날짜 문자열
 * @returns {{ startIso: string, endIso: string }} UTC ISO 시작/종료 시각
 */
function getKstDayRangeUtcIso(kstYmd) {
  const start = new Date(`${kstYmd}T00:00:00+09:00`);
  // [Antigravity-Comment] 파싱 실패 시 현재 시각 기준 24시간 범위로 안전 폴백
  if (Number.isNaN(start.getTime())) {
    const now = new Date();
    return {
      startIso: now.toISOString(),
      endIso: new Date(now.getTime() + 86400000).toISOString(),
    };
  }
  return {
    startIso: start.toISOString(),
    endIso: new Date(start.getTime() + 86400000).toISOString(),
  };
}

/**
 * [Antigravity-Comment]
 * 주어진 시각의 KST 요일, 날짜(YYYY-MM-DD), 정수형 시분(HHMM) 정보를 추출합니다.
 * - 킬스위치 익영업일 08:50 자동 해제(`guard_auto_reset_next_day`) 판정 시 주말 제외 및 장 시작 전 시각 확인에 활용됩니다.
 * @param {Date} [date=new Date()] 기준 시각
 * @returns {{ weekday: string, ymd: string, hhmm: number }} KST 요일('Mon'~'Sun'), 날짜 문자열, 0~2359 범위 HHMM 정수
 */
function getKstDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const rawHour = Number(map.hour);
  // [Antigravity-Comment] 일부 런타임에서 자정을 24시로 반환하는 Intl 포맷 특성을 0시로 정규화
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.minute);
  return {
    weekday: map.weekday,
    ymd: `${map.year}-${map.month}-${map.day}`,
    hhmm: hour * 100 + minute,
  };
}

/**
 * [Antigravity-Comment]
 * `system_settings` 테이블에 키-값 설정을 UPSERT(존재 시 갱신, 미존재 시 삽입)합니다.
 * @param {object} db DB 핸들
 * @param {string} key 설정 키
 * @param {string|number|boolean} value 저장할 값 (문자열로 직렬화됨)
 * @param {string} [nowIso] 갱신 시각 UTC ISO
 */
function upsertSystemSetting(db, key, value, nowIso = new Date().toISOString()) {
  if (!db) return;
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(String(key), String(value ?? ''), nowIso);
}

/**
 * [Antigravity-Comment]
 * `system_settings` 테이블에서 지정한 키의 문자열 값을 안전하게 조회합니다.
 * - DB 미초기화, 키 부재, 쿼리 예외 시 애플리케이션 중단을 막기 위해 `fallback`을 반환합니다.
 * @param {object} db DB 핸들
 * @param {string} key 조회할 설정 키
 * @param {string} [fallback=''] 미존재 또는 오류 시 반환할 기본값
 * @returns {string} 설정 값 문자열
 */
function readSystemSetting(db, key, fallback = '') {
  if (!db) return fallback;
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key);
    return row && row.value !== undefined && row.value !== null ? String(row.value) : fallback;
  } catch (_) {
    return fallback;
  }
}

/**
 * [Antigravity-Comment]
 * 입력 값을 유한한 숫자(`Number.isFinite`)로 변환하며, NaN/Infinity/비수치일 경우 `fallback`을 반환합니다.
 * @param {*} val 변환할 값
 * @param {number} [fallback=0] 유한 숫자가 아닐 때 반환할 기본값
 * @returns {number}
 */
function safeFinite(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * [Antigravity-Comment]
 * 단위/통합 테스트 간 상태 격리를 위해 인메모리 방화벽 상태(In-Flight 락, 대사 잠금, 직전 시세 캐시, 연속 실패 카운터)를 모두 초기화합니다.
 * - 주의: 프로덕션 운영 코드에서는 호출하지 않습니다.
 */
export function resetPreTradeGuardMemoryForTest() {
  pendingOrders.clear();
  reconcileLocks.clear();
  lastNormalTickCache.clear();
  consecutiveOrderErrors = 0;
}

// ============================================================================
// [Antigravity-Comment] 감사 로그 기록 (risk_guard_logs)
// ============================================================================
/**
 * [Antigravity-Comment]
 * 방화벽 차단, 쿨다운 등록, 킬스위치 발동/해제, 계좌 대사 불일치 등 모든 리스크 이벤트를 `risk_guard_logs` 테이블에 영속 기록합니다.
 * - 로깅 실패가 주문/청산 본 흐름을 방해하지 않도록 내부 예외는 무시(fail-safe)합니다.
 * @param {object} [db=getDb()] DB 핸들
 * @param {object} [options] 로그 메타데이터
 * @param {string} [options.eventType='BLOCKED'] 이벤트 유형 (BLOCKED, KILL_SWITCH_ON, KILL_SWITCH_OFF, COOLDOWN_SET, RECONCILE_MISMATCH 등)
 * @param {string} [options.botId=''] 관련 봇 ID
 * @param {string} [options.stockCode=''] 종목 코드
 * @param {string} [options.side=''] 주문 방향 ('BUY' | 'SELL' | '')
 * @param {string} [options.ruleCode=''] 규칙 식별 코드 (예: IN_FLIGHT_LOCK, BAD_TICK, MAX_SINGLE_ORDER)
 * @param {string} [options.reason=''] 사용자/운영자용 상세 사유
 * @param {object|null} [options.payload=null] 추가 진단 컨텍스트 (JSON 직렬화 저장)
 * @param {string} [options.nowIso] 기록 시각 UTC ISO
 */
export function logRiskGuardEvent(
  db = getDb(),
  {
    eventType = 'BLOCKED',
    botId = '',
    stockCode = '',
    side = '',
    ruleCode = '',
    reason = '',
    payload = null,
    nowIso = new Date().toISOString(),
  } = {}
) {
  if (!db) return;
  try {
    const payloadJson = payload ? JSON.stringify(payload) : null;
    db.prepare(`
      INSERT INTO risk_guard_logs (
        event_type, bot_id, stock_code, side, rule_code, reason, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(eventType),
      String(botId || ''),
      String(stockCode || ''),
      String(side || ''),
      String(ruleCode || ''),
      String(reason || ''),
      payloadJson,
      nowIso
    );
  } catch (_) {}
}

// ============================================================================
// [Antigravity-Comment] 방화벽 설정 읽기/저장 (system_settings 연동)
// ============================================================================
/**
 * [Antigravity-Comment]
 * DB(`system_settings`)에서 방화벽 설정을 읽어 하한선/부호 보정 등 정규화된 설정 객체를 반환합니다.
 * - 기존 레거시 키(`daily_loss_limit_pct`)와의 하위 호환성을 유지하며, 0% 손실 한도 등 무의미한 값은 기본값(-3.0%)으로 보정합니다.
 * @param {object} [db=getDb()] DB 핸들
 * @returns {typeof DEFAULT_GUARD_SETTINGS} 정규화된 방화벽 설정 객체
 */
export function getGuardSettings(db = getDb()) {
  const maxSingle = safeFinite(readSystemSetting(db, 'guard_max_single_order_krw', '1000000'), 1000000);
  const maxDaily = safeFinite(readSystemSetting(db, 'guard_max_daily_real_orders', '20'), 20);
  const rawGuardLoss = readSystemSetting(db, 'guard_daily_loss_limit_pct', '');
  // [Antigravity-Comment] 신규 키가 비어 있으면 과거 버전에서 사용하던 `daily_loss_limit_pct` 키를 폴백으로 참조
  const rawLegacyLoss = readSystemSetting(db, 'daily_loss_limit_pct', '-3.0');
  const lossLimitNum = safeFinite(rawGuardLoss !== '' ? rawGuardLoss : rawLegacyLoss, -3.0);
  const maxConsecErr = safeFinite(readSystemSetting(db, 'guard_max_consecutive_errors', '3'), 3);
  const stopCooldown = safeFinite(readSystemSetting(db, 'guard_stoploss_cooldown_min', '60'), 60);
  const normalCooldown = safeFinite(readSystemSetting(db, 'guard_normal_exit_cooldown_min', '5'), 5);
  const banSameDay = readSystemSetting(db, 'guard_stoploss_ban_same_day', 'false').toLowerCase() === 'true';
  const autoResetNextDay = readSystemSetting(db, 'guard_auto_reset_next_day', 'false').toLowerCase() === 'true';

  // [Antigravity-Comment] DB 수동 조작 등으로 비정상적인 최소치가 들어와도 방화벽이 무력화되지 않도록 하한 클램핑 적용
  return {
    guard_virtual_unique: readSystemSetting(db, 'guard_virtual_unique', 'true') !== 'false',
    guard_virtual_symbol_krw: Math.max(0, Math.round(safeFinite(readSystemSetting(db, 'guard_virtual_symbol_krw', '0'), 0))),
    guard_max_single_order_krw: Math.max(10000, Math.round(maxSingle)),
    guard_max_daily_real_orders: Math.max(1, Math.round(maxDaily)),
    guard_daily_loss_limit_pct: lossLimitNum === 0 ? -3.0 : -Math.abs(lossLimitNum),
    guard_max_consecutive_errors: Math.max(1, Math.round(maxConsecErr)),
    guard_stoploss_cooldown_min: Math.max(1, Math.round(stopCooldown)),
    guard_normal_exit_cooldown_min: Math.max(0, Math.round(normalCooldown)),
    guard_stoploss_ban_same_day: banSameDay,
    guard_auto_reset_next_day: autoResetNextDay,
  };
}

/**
 * [Antigravity-Comment]
 * UI/API로부터 전달받은 방화벽 설정 변경 요청을 검증한 뒤 `system_settings`에 저장합니다.
 * - 부분 업데이트(patch)를 지원하며, 미전달 필드는 현재 DB 설정값을 유지합니다.
 * - 허용 범위를 벗어난 값 입력 시 명시적 한국어 메시지와 함께 Error를 throw하여 잘못된 설정 저장을 차단합니다.
 * - 부수효과: `system_settings` 테이블 다수 행 UPSERT (레거시 `daily_loss_limit_pct` 동시 동기화).
 * @param {Partial<typeof DEFAULT_GUARD_SETTINGS>} [payload={}] 변경할 설정 필드들
 * @param {object} [db=getDb()] DB 핸들
 * @returns {typeof DEFAULT_GUARD_SETTINGS} 저장 후 재조회된 최신 방화벽 설정
 * @throws {Error} DB 미초기화 또는 각 설정 필드의 허용 범위 위반 시
 */
export function saveGuardSettings(payload = {}, db = getDb()) {
  if (!db) throw new Error('데이터베이스가 초기화되지 않았습니다.');
  const current = getGuardSettings(db);
  const nowIso = new Date().toISOString();

  const unique = payload.guard_virtual_unique ?? current.guard_virtual_unique;
  const cap = payload.guard_virtual_symbol_krw ?? current.guard_virtual_symbol_krw;
  if (typeof unique !== 'boolean' || !Number.isSafeInteger(cap) || cap < 0) {
    throw new Error('가상 중복 제한은 참/거짓, 종목별 한도는 0 이상의 정수여야 합니다.');
  }
  const nextMaxSingle = payload.guard_max_single_order_krw !== undefined
    ? Number(payload.guard_max_single_order_krw)
    : current.guard_max_single_order_krw;
  if (!Number.isFinite(nextMaxSingle) || nextMaxSingle < 10000 || nextMaxSingle > 1000000000) {
    throw new Error('1회 최대 실전 주문 금액은 10,000원 ~ 10억 원 범위여야 합니다.');
  }

  const nextMaxDaily = payload.guard_max_daily_real_orders !== undefined
    ? Number(payload.guard_max_daily_real_orders)
    : current.guard_max_daily_real_orders;
  if (!Number.isFinite(nextMaxDaily) || nextMaxDaily < 1 || nextMaxDaily > 500) {
    throw new Error('일일 최대 실전 주문 횟수는 1 ~ 500회 범위여야 합니다.');
  }

  const rawLoss = payload.guard_daily_loss_limit_pct !== undefined
    ? Number(payload.guard_daily_loss_limit_pct)
    : current.guard_daily_loss_limit_pct;
  if (!Number.isFinite(rawLoss) || Math.abs(rawLoss) < 0.5 || Math.abs(rawLoss) > 50) {
    throw new Error('일일 누적 손실 킬스위치 한도는 -0.5% ~ -50% 범위여야 합니다.');
  }
  // [Antigravity-Comment] 사용자가 양수(예: 3.0)로 입력하더라도 항상 음수(-3.0) 손실률로 정규화
  const nextLossLimit = -Math.abs(Number(rawLoss.toFixed(2)));

  const nextMaxErr = payload.guard_max_consecutive_errors !== undefined
    ? Number(payload.guard_max_consecutive_errors)
    : current.guard_max_consecutive_errors;
  if (!Number.isFinite(nextMaxErr) || nextMaxErr < 1 || nextMaxErr > 20) {
    throw new Error('연속 주문 실패 허용 횟수는 1 ~ 20회 범위여야 합니다.');
  }

  const nextStopCooldown = payload.guard_stoploss_cooldown_min !== undefined
    ? Number(payload.guard_stoploss_cooldown_min)
    : current.guard_stoploss_cooldown_min;
  if (!Number.isFinite(nextStopCooldown) || nextStopCooldown < 1 || nextStopCooldown > 1440) {
    throw new Error('손절 종목 쿨다운은 1 ~ 1,440분 범위여야 합니다.');
  }

  const nextNormalCooldown = payload.guard_normal_exit_cooldown_min !== undefined
    ? Number(payload.guard_normal_exit_cooldown_min)
    : current.guard_normal_exit_cooldown_min;
  if (!Number.isFinite(nextNormalCooldown) || nextNormalCooldown < 0 || nextNormalCooldown > 240) {
    throw new Error('일반 청산 최소 쿨다운은 0 ~ 240분 범위여야 합니다.');
  }

  const nextBanSameDay = payload.guard_stoploss_ban_same_day !== undefined
    ? Boolean(payload.guard_stoploss_ban_same_day === true || payload.guard_stoploss_ban_same_day === 'true')
    : current.guard_stoploss_ban_same_day;

  const nextAutoReset = payload.guard_auto_reset_next_day !== undefined
    ? Boolean(payload.guard_auto_reset_next_day === true || payload.guard_auto_reset_next_day === 'true')
    : current.guard_auto_reset_next_day;

  upsertSystemSetting(db, 'guard_virtual_unique', String(unique), nowIso);
  upsertSystemSetting(db, 'guard_virtual_symbol_krw', cap, nowIso);
  upsertSystemSetting(db, 'guard_max_single_order_krw', Math.round(nextMaxSingle), nowIso);
  upsertSystemSetting(db, 'guard_max_daily_real_orders', Math.round(nextMaxDaily), nowIso);
  upsertSystemSetting(db, 'guard_daily_loss_limit_pct', nextLossLimit, nowIso);
  // [Antigravity-Comment] 레거시 킬스위치 한도 참조 모듈과의 정합성을 위해 구 키도 함께 갱신
  upsertSystemSetting(db, 'daily_loss_limit_pct', nextLossLimit, nowIso);
  upsertSystemSetting(db, 'guard_max_consecutive_errors', Math.round(nextMaxErr), nowIso);
  upsertSystemSetting(db, 'guard_stoploss_cooldown_min', Math.round(nextStopCooldown), nowIso);
  upsertSystemSetting(db, 'guard_normal_exit_cooldown_min', Math.round(nextNormalCooldown), nowIso);
  upsertSystemSetting(db, 'guard_stoploss_ban_same_day', String(nextBanSameDay), nowIso);
  upsertSystemSetting(db, 'guard_auto_reset_next_day', String(nextAutoReset), nowIso);

  return getGuardSettings(db);
}

/**
 * [1-4] 체결가·주문가 슬리피지 이탈 가드 (시장가 직전가/호가 대비 이탈 한도, 지정가 대비 체결가 이탈 검사)
 * @param {object} params
 * @returns {{ allowed: boolean, deviationPct: number|null, code: string|null, reason: string|null }}
 */
export function validateOrderPriceDeviation({
  side = 'BUY',
  orderType = 'MARKET',
  referencePrice = 0,
  limitPrice = 0,
  executionPrice = 0,
  maxMarketDeviationPct = 3.0,
  maxLimitDeviationPct = 0.5,
} = {}) {
  const ref = Number(referencePrice);
  const lim = Number(limitPrice);
  const exec = Number(executionPrice);
  const upperType = String(orderType || 'MARKET').toUpperCase();
  const upperSide = String(side || 'BUY').toUpperCase();

  if (upperType === 'LIMIT' && Number.isFinite(lim) && lim > 0) {
    if (Number.isFinite(ref) && ref > 0) {
      const devPct = Math.abs((lim - ref) / ref) * 100;
      if (devPct > maxMarketDeviationPct * 2) {
        return {
          allowed: false,
          deviationPct: Number(devPct.toFixed(2)),
          code: 'LIMIT_PRICE_OUTLIER',
          reason: `지정가(${lim})가 기준가(${ref}) 대비 ${devPct.toFixed(2)}% 이탈(허용 ${(maxMarketDeviationPct * 2).toFixed(1)}%)`,
        };
      }
    }
    if (Number.isFinite(exec) && exec > 0) {
      const adverseDevPct = upperSide === 'BUY'
        ? ((exec - lim) / lim) * 100
        : ((lim - exec) / lim) * 100;
      if (adverseDevPct > maxLimitDeviationPct) {
        return {
          allowed: false,
          deviationPct: Number(adverseDevPct.toFixed(2)),
          code: 'LIMIT_EXECUTION_SLIPPAGE',
          reason: `지정가 체결가(${exec})가 지정가(${lim}) 대비 불리하게 ${adverseDevPct.toFixed(2)}% 이탈(허용 ${maxLimitDeviationPct}%)`,
        };
      }
    }
  } else if (Number.isFinite(ref) && ref > 0 && Number.isFinite(exec) && exec > 0) {
    const devPct = Math.abs((exec - ref) / ref) * 100;
    if (devPct > maxMarketDeviationPct) {
      return {
        allowed: false,
        deviationPct: Number(devPct.toFixed(2)),
        code: 'MARKET_SLIPPAGE_EXCEEDED',
        reason: `시장가 체결가(${exec})가 기준가(${ref}) 대비 ${devPct.toFixed(2)}% 이탈(허용 ${maxMarketDeviationPct}%)`,
      };
    }
  }
  return { allowed: true, deviationPct: 0, code: null, reason: null };
}

// ============================================================================
// [Antigravity-Comment] 1.1 In-Flight 주문 락 (Idempotency Lock, TTL 60초) & 타임아웃 대사 격리
// ============================================================================
/**
 * [Antigravity-Comment]
 * `pendingOrders` 맵에서 만료 시각(`expiresAtMs`)이 지난 In-Flight 주문 락을 정리합니다.
 * - 예외 등으로 락 해제가 누락되어도 영구 데드락이 발생하지 않도록 TTL 기반으로 자동 회수합니다.
 * @param {number} [nowMs=Date.now()] 현재 Epoch 밀리초
 */
function cleanupExpiredInFlightLocks(nowMs = Date.now()) {
  for (const [key, entry] of pendingOrders.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      pendingOrders.delete(key);
    }
  }
}

/**
 * [Antigravity-Comment]
 * 특정 종목·방향에 대해 현재 유효한 In-Flight 주문 락이 존재하는지 조회합니다.
 * @param {string} stockCode 종목 코드
 * @param {string} [side='BUY'] 주문 방향 ('BUY' | 'SELL')
 * @param {number} [nowMs=Date.now()] 기준 시각 (ms)
 * @returns {object|null} 활성 락 엔트리 또는 null
 */
export function isOrderLocked(stockCode, side = 'BUY', nowMs = Date.now()) {
  cleanupExpiredInFlightLocks(nowMs);
  const key = `${String(stockCode || '').trim().toUpperCase()}:${String(side || 'BUY').toUpperCase()}`;
  const entry = pendingOrders.get(key);
  return entry && entry.expiresAtMs > nowMs ? entry : null;
}

/**
 * [Antigravity-Comment]
 * 동일 종목·방향의 중복 주문을 차단하기 위한 배타적 In-Flight 락을 획득합니다.
 * - 브로커 주문 전송 직전에 호출하고, 응답 수신(성공/확실한 실패) 시 `releaseOrderLock`으로 해제해야 합니다.
 * - 부수효과: `pendingOrders` 맵에 락 엔트리 등록 (최소 TTL 5초 강제).
 * @param {string} stockCode 종목 코드
 * @param {string} [side='BUY'] 주문 방향 ('BUY' | 'SELL')
 * @param {object} [options]
 * @param {string} [options.botId=''] 주문을 시도하는 봇 ID
 * @param {number} [options.ttlMs=60000] 락 유효 시간 (ms, 최소 5,000ms)
 * @param {number} [options.nowMs=Date.now()] 기준 시각 (ms)
 * @param {string|null} [options.clientOrderId=null] 외부에서 지정한 멱등 주문 ID (미지정 시 자동 생성)
 * @returns {{ acquired: boolean, lockKey: string, clientOrderId?: string, entry?: object, existing?: object }}
 */
export function acquireOrderLock(
  stockCode,
  side = 'BUY',
  { botId = '', ttlMs = 60000, nowMs = Date.now(), clientOrderId = null } = {}
) {
  cleanupExpiredInFlightLocks(nowMs);
  const sym = String(stockCode || '').trim().toUpperCase();
  const normSide = String(side || 'BUY').toUpperCase();
  const lockKey = `${sym}:${normSide}`;
  const existing = pendingOrders.get(lockKey);
  if (existing && existing.expiresAtMs > nowMs) {
    return { acquired: false, lockKey, existing };
  }

  const cid = clientOrderId || `PTG_${normSide}_${sym}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const entry = {
    clientOrderId: cid,
    botId: String(botId || ''),
    stockCode: sym,
    side: normSide,
    acquiredAtMs: nowMs,
    // [Antigravity-Comment] 지나치게 짧은 TTL로 락이 조기 해제되는 것을 막기 위해 최소 5초 보장
    expiresAtMs: nowMs + Math.max(5000, Number(ttlMs || 60000)),
  };
  pendingOrders.set(lockKey, entry);
  return { acquired: true, lockKey, clientOrderId: cid, entry };
}

/**
 * [Antigravity-Comment]
 * 보유 중인 In-Flight 주문 락을 해제합니다.
 * - `clientOrderId`가 전달된 경우 소유자 ID가 일치할 때만 해제하여 타 요청이 락을 오해제하는 경쟁 상태를 방지합니다.
 * @param {string} stockCode 종목 코드
 * @param {string} [side='BUY'] 주문 방향
 * @param {string|null} [clientOrderId=null] 락 소유자 검증용 주문 ID
 * @returns {boolean} 실제 해제 여부
 */
export function releaseOrderLock(stockCode, side = 'BUY', clientOrderId = null) {
  const sym = String(stockCode || '').trim().toUpperCase();
  const normSide = String(side || 'BUY').toUpperCase();
  const lockKey = `${sym}:${normSide}`;
  const existing = pendingOrders.get(lockKey);
  if (!existing) return false;
  if (clientOrderId && existing.clientOrderId !== clientOrderId) return false;
  pendingOrders.delete(lockKey);
  return true;
}

/**
 * [Antigravity-Comment]
 * 브로커 타임아웃/네트워크 단절 등으로 실제 체결 여부가 불확실해진 종목을 대사 잠금(`RECONCILE_REQUIRED`) 상태로 격리합니다.
 * - 대사 잠금이 걸린 종목은 실계좌 대사(`reconcileLocalWithBroker`)가 완료되거나 만료 시간(`minutes`)이 지날 때까지 신규 매수가 차단됩니다.
 * - 부수효과: 인메모리 `reconcileLocks` 갱신, DB `symbol_cooldowns` UPSERT, `risk_guard_logs` 기록, 텔레그램/푸시 알림 발송.
 * @param {string} stockCode 종목 코드
 * @param {string} [reason] 격리 사유
 * @param {object} [options]
 * @param {number} [options.minutes=10] 격리 지속 시간 (분, 최소 1분)
 * @param {object} [options.db=getDb()] DB 핸들
 * @param {string} [options.botId=''] 관련 봇 ID
 * @param {number} [options.nowMs=Date.now()] 기준 시각 (ms)
 * @param {boolean} [options.notify=true] 경고 알림 발송 여부
 * @returns {{ stockCode: string, reason: string, expiresAtIso: string }|null}
 */
export function markSymbolReconcileRequired(
  stockCode,
  reason = '브로커 타임아웃/네트워크 단절로 체결 상태 미확정',
  { minutes = 10, db = getDb(), botId = '', nowMs = Date.now(), notify = true } = {}
) {
  const sym = String(stockCode || '').trim().toUpperCase();
  if (!sym) return null;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + Math.max(1, Number(minutes || 10)) * 60 * 1000;
  const expiresAtIso = new Date(expiresAtMs).toISOString();
  // [Antigravity-Comment] 후속 조회 시 일반 청산 쿨다운과 구분하기 위해 'RECONCILE_REQUIRED' 접두어 규약을 강제
  const fullReason = reason.startsWith('RECONCILE_REQUIRED') ? reason : `RECONCILE_REQUIRED: ${reason}`;

  reconcileLocks.set(sym, {
    stockCode: sym,
    reason: fullReason,
    lockedAtIso: nowIso,
    expiresAtMs,
    expiresAtIso,
  });

  if (db) {
    try {
      db.prepare(`
        INSERT INTO symbol_cooldowns (stock_code, reason, trigger_bot_id, expires_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (stock_code) DO UPDATE SET
          reason = EXCLUDED.reason,
          trigger_bot_id = EXCLUDED.trigger_bot_id,
          expires_at = EXCLUDED.expires_at,
          updated_at = EXCLUDED.updated_at
      `).run(sym, fullReason, String(botId || ''), expiresAtIso, nowIso);
    } catch (_) {}
    logRiskGuardEvent(db, {
      eventType: 'RECONCILE_MISMATCH',
      botId,
      stockCode: sym,
      side: 'BUY',
      ruleCode: 'RECONCILE_REQUIRED',
      reason: fullReason,
      payload: { expiresAtIso, minutes },
      nowIso,
    });
  }

  if (notify) {
    try {
      NotificationService.notifyRiskGuardAlert({
        eventType: 'RECONCILE_REQUIRED',
        title: `주문 타임아웃 체결 미확정 — 종목(${sym}) ${minutes}분 격리 잠금`,
        stockCode: sym,
        botId,
        ruleCode: 'RECONCILE_REQUIRED',
        reason: fullReason,
      });
    } catch (_) {}
  }

  return { stockCode: sym, reason: fullReason, expiresAtIso };
}

/**
 * [Antigravity-Comment]
 * 특정 종목의 대사 격리(`RECONCILE_REQUIRED`) 잠금을 메모리와 DB에서 해제합니다.
 * - 일반 손절/청산 쿨다운까지 실수로 삭제하지 않도록 DB의 `reason`이 `RECONCILE_REQUIRED`로 시작할 때만 삭제합니다.
 * @param {string} stockCode 종목 코드
 * @param {object} [options]
 * @param {object} [options.db=getDb()] DB 핸들
 * @returns {boolean} 메모리 또는 DB에서 실제로 해제되었는지 여부
 */
export function clearSymbolReconcileRequired(stockCode, { db = getDb() } = {}) {
  const sym = String(stockCode || '').trim().toUpperCase();
  if (!sym) return false;
  const hadMem = reconcileLocks.delete(sym);
  let hadDb = false;
  if (db) {
    try {
      const row = db.prepare('SELECT reason FROM symbol_cooldowns WHERE stock_code = ?').get(sym);
      if (row && String(row.reason || '').startsWith('RECONCILE_REQUIRED')) {
        db.prepare('DELETE FROM symbol_cooldowns WHERE stock_code = ?').run(sym);
        hadDb = true;
      }
    } catch (_) {}
  }
  return hadMem || hadDb;
}

/**
 * [Antigravity-Comment]
 * 해당 종목이 현재 `RECONCILE_REQUIRED` 대사 격리 상태인지 확인합니다.
 * - 1차로 메모리(`reconcileLocks`)를 확인하고, 프로세스 재시작 등으로 메모리에 없으면 2차로 DB(`symbol_cooldowns`)를 조회합니다.
 * - 만료된 항목은 발견 즉시 정리(lazy cleanup)합니다.
 * @param {string} stockCode 종목 코드
 * @param {object} [options]
 * @param {object} [options.db=getDb()] DB 핸들
 * @param {number} [options.nowMs=Date.now()] 기준 시각 (ms)
 * @returns {{ stockCode: string, reason: string, expiresAtMs: number, expiresAtIso: string }|null}
 */
export function isSymbolReconcileRequired(stockCode, { db = getDb(), nowMs = Date.now() } = {}) {
  const sym = String(stockCode || '').trim().toUpperCase();
  if (!sym) return null;

  const mem = reconcileLocks.get(sym);
  if (mem) {
    if (mem.expiresAtMs > nowMs) return mem;
    reconcileLocks.delete(sym);
  }

  if (db) {
    try {
      const row = db.prepare('SELECT * FROM symbol_cooldowns WHERE stock_code = ?').get(sym);
      if (row && String(row.reason || '').startsWith('RECONCILE_REQUIRED')) {
        const expMs = Date.parse(row.expires_at || '');
        if (Number.isFinite(expMs) && expMs > nowMs) {
          return {
            stockCode: sym,
            reason: row.reason,
            expiresAtMs: expMs,
            expiresAtIso: row.expires_at,
          };
        }
        // [Antigravity-Comment] 만료된 DB 잠금 행을 즉시 제거하여 테이블 비대화 방지
        db.prepare('DELETE FROM symbol_cooldowns WHERE stock_code = ?').run(sym);
      }
    } catch (_) {}
  }
  return null;
}

// ============================================================================
// [Antigravity-Comment] 1.2 손절 종목 재진입 쿨다운 & 일반 청산 최소 쿨다운 (DB 영속)
// ============================================================================
/**
 * [Antigravity-Comment]
 * 매도 청산 후 동일 종목 재매수를 일정 시간 제한하는 쿨다운을 `symbol_cooldowns` 테이블에 영속 등록합니다.
 * - 만료 시간 결정 우선순위:
 *   1) 명시적 `minutes` 파라미터가 주어진 경우 해당 분 적용 (0 이하이면 등록 생략)
 *   2) 손절(`isStopLoss === true` 또는 사유 문자열 패턴 매칭)인 경우:
 *      - `guard_stoploss_ban_same_day`가 true면 KST 당일 23:59:59까지 차단
 *      - 아니면 `guard_stoploss_cooldown_min`(기본 60분) 적용
 *   3) 일반 청산인 경우: `guard_normal_exit_cooldown_min`(기본 5분, 0이면 등록 생략) 적용
 * - 부수효과: `symbol_cooldowns` UPSERT 및 `risk_guard_logs`에 `COOLDOWN_SET` 기록.
 * @param {string} stockCode 종목 코드
 * @param {string} [reason='손절 청산 쿨다운'] 청산/쿨다운 사유
 * @param {string} [botId=''] 청산을 실행한 봇 ID
 * @param {number|null} [minutes=null] 강제 지정 쿨다운 시간(분)
 * @param {object} [options]
 * @param {boolean|null} [options.isStopLoss=null] 손절 여부 명시 (null이면 사유 문자열에서 자동 추론)
 * @param {object} [options.db=getDb()] DB 핸들
 * @param {number} [options.nowMs=Date.now()] 기준 시각 (ms)
 * @returns {{ stockCode: string, reason: string, triggerBotId: string, expiresAtIso: string, isStopLoss: boolean }|null}
 */
export function registerSymbolCooldown(
  stockCode,
  reason = '손절 청산 쿨다운',
  botId = '',
  minutes = null,
  { isStopLoss = null, db = getDb(), nowMs = Date.now() } = {}
) {
  const sym = String(stockCode || '').trim().toUpperCase();
  if (!sym || !db) return null;

  const settings = getGuardSettings(db);
  const nowDate = new Date(nowMs);
  const nowIso = nowDate.toISOString();
  // [Antigravity-Comment] 호출자가 손절 여부를 명시하지 않은 경우 사유 문자열 키워드로 손절 여부 추론
  const inferredStopLoss = isStopLoss !== null
    ? Boolean(isStopLoss)
    : /손절|stoploss|stop_loss|칼손절|loss/i.test(String(reason || ''));

  let expiresAtMs;
  if (minutes !== null && minutes !== undefined && Number.isFinite(Number(minutes))) {
    const m = Math.max(0, Number(minutes));
    if (m <= 0) return null;
    expiresAtMs = nowMs + m * 60 * 1000;
  } else if (inferredStopLoss) {
    if (settings.guard_stoploss_ban_same_day) {
      const todayKst = formatKstDate(nowDate);
      const endOfDayKst = new Date(`${todayKst}T23:59:59+09:00`);
      expiresAtMs = endOfDayKst.getTime();
    } else {
      expiresAtMs = nowMs + settings.guard_stoploss_cooldown_min * 60 * 1000;
    }
  } else {
    const normalMin = settings.guard_normal_exit_cooldown_min;
    if (normalMin <= 0) return null;
    expiresAtMs = nowMs + normalMin * 60 * 1000;
  }

  const expiresAtIso = new Date(expiresAtMs).toISOString();
  const normalizedReason = inferredStopLoss && !String(reason || '').startsWith('STOPLOSS')
    ? `STOPLOSS: ${reason}`
    : String(reason || 'EXIT_COOLDOWN');

  db.prepare(`
    INSERT INTO symbol_cooldowns (stock_code, reason, trigger_bot_id, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (stock_code) DO UPDATE SET
      reason = EXCLUDED.reason,
      trigger_bot_id = EXCLUDED.trigger_bot_id,
      expires_at = EXCLUDED.expires_at,
      updated_at = EXCLUDED.updated_at
  `).run(sym, normalizedReason, String(botId || ''), expiresAtIso, nowIso);

  logRiskGuardEvent(db, {
    eventType: 'COOLDOWN_SET',
    botId,
    stockCode: sym,
    side: 'BUY',
    ruleCode: inferredStopLoss ? 'STOPLOSS_COOLDOWN' : 'EXIT_COOLDOWN',
    reason: normalizedReason,
    payload: { expiresAtIso, isStopLoss: inferredStopLoss },
    nowIso,
  });

  return { stockCode: sym, reason: normalizedReason, triggerBotId: botId, expiresAtIso, isStopLoss: inferredStopLoss };
}

/**
 * [Antigravity-Comment]
 * 특정 종목에 현재 유효한 쿨다운(손절/일반 청산/대사 잠금)이 걸려 있는지 조회합니다.
 * - 만료 시간이 지났거나 파싱 불가한 레코드는 즉시 DB에서 삭제(lazy cleanup)하고 null을 반환합니다.
 * @param {string} stockCode 종목 코드
 * @param {object} [options]
 * @param {object} [options.db=getDb()] DB 핸들
 * @param {number} [options.nowMs=Date.now()] 기준 시각 (ms)
 * @returns {{ stockCode: string, reason: string, triggerBotId: string, expiresAt: string, remainingMin: number, isReconcile: boolean, isStopLoss: boolean }|null}
 */
export function getActiveSymbolCooldown(stockCode, { db = getDb(), nowMs = Date.now() } = {}) {
  const sym = String(stockCode || '').trim().toUpperCase();
  if (!sym || !db) return null;
  try {
    const row = db.prepare('SELECT * FROM symbol_cooldowns WHERE stock_code = ?').get(sym);
    if (!row) return null;
    const expMs = Date.parse(row.expires_at || '');
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      db.prepare('DELETE FROM symbol_cooldowns WHERE stock_code = ?').run(sym);
      return null;
    }
    const reasonStr = String(row.reason || '');
    const isReconcile = reasonStr.startsWith('RECONCILE_REQUIRED');
    const isStopLoss = !isReconcile && /stoploss|손절|칼손절/i.test(reasonStr);
    return {
      stockCode: sym,
      reason: reasonStr,
      triggerBotId: row.trigger_bot_id || '',
      expiresAt: row.expires_at,
      remainingMin: Math.max(1, Math.ceil((expMs - nowMs) / 60000)),
      isReconcile,
      isStopLoss,
    };
  } catch (_) {
    return null;
  }
}

/**
 * [Antigravity-Comment]
 * 관리자 수동 해제 또는 테스트 용도로 특정 종목의 쿨다운 및 대사 격리 잠금을 강제 삭제합니다.
 * - 부수효과: 인메모리 `reconcileLocks` 삭제 및 DB `symbol_cooldowns` 행 삭제.
 * @param {string} stockCode 종목 코드
 * @param {object} [options]
 * @param {object} [options.db=getDb()] DB 핸들
 * @returns {boolean} DB에서 실제 레코드가 삭제되었는지 여부
 */
export function deleteSymbolCooldown(stockCode, { db = getDb() } = {}) {
  const sym = String(stockCode || '').trim().toUpperCase();
  if (!sym) return false;
  reconcileLocks.delete(sym);
  if (!db) return false;
  try {
    const res = db.prepare('DELETE FROM symbol_cooldowns WHERE stock_code = ?').run(sym);
    return Number(res?.changes || 0) > 0;
  } catch (_) {
    return false;
  }
}

// ============================================================================
// [Antigravity-Comment] 1.3 비정상 시세(Bad Tick) & 주문 수치 무결성 검증
// ============================================================================
/**
 * [Antigravity-Comment]
 * 검증을 통과한 정상 시세 틱을 인메모리 캐시(`lastNormalTickCache`)에 기록합니다.
 * - 후속 주문에서 직전 10분 이내 정상 틱 대비 ±12% 이상 순간 급변(Bad Tick)을 판별하는 기준점으로 사용됩니다.
 * @param {string} stockCode 종목 코드
 * @param {number} price 정상 확인된 가격 (양수)
 * @param {number} [nowMs=Date.now()] 기록 시각 (ms)
 */
export function recordNormalTick(stockCode, price, nowMs = Date.now()) {
  const sym = String(stockCode || '').trim().toUpperCase();
  const p = Number(price);
  if (!sym || !Number.isFinite(p) || p <= 0) return;
  lastNormalTickCache.set(sym, { price: p, updatedAtMs: nowMs });
}

/**
 * [Antigravity-Comment]
 * 주문 실행 전 시세 데이터와 주문 수치(가격·수량·금액·환율·등락률·호가 스프레드·지연 여부)의 무결성을 6단계로 검증합니다.
 * - 매수(BUY)는 6개 항목 모두 검사하며, 매도(SELL)는 급변/스프레드/지연 시에도 탈출이 막히지 않도록 기본 수치(1~3번)만 검사합니다.
 * @param {object} params 검증 대상 주문 및 시세 정보
 * @returns {{ ok: boolean, ruleCode?: string, reason?: string }} 통과 여부 및 차단 사유
 */
function validateBadTickAndSanity({
  stockCode,
  stock = null,
  side = 'BUY',
  qty,
  price,
  orderBudgetKrw,
  exchangeRate = null,
  market = null,
  nowMs = Date.now(),
}) {
  const sym = String(stockCode || stock?.code || stock?.symbol || '').trim().toUpperCase();
  const isUs = isUsSymbol(sym, market || stock?.market);

  // 1) 가격 / 수량 / 금액 유한성 및 양수 검증 (0, 음수, NaN, Infinity 원천 차단)
  const numPrice = Number(price);
  if (!Number.isFinite(numPrice) || numPrice <= 0) {
    return { ok: false, ruleCode: 'BAD_TICK', reason: `비정상 체결 가격(${price}) — 0 이하 또는 NaN/Infinity 차단` };
  }
  if (qty !== undefined && qty !== null) {
    const numQty = Number(qty);
    if (!Number.isFinite(numQty) || numQty <= 0) {
      return { ok: false, ruleCode: 'BAD_TICK', reason: `비정상 주문 수량(${qty}) — 0 이하 또는 NaN/Infinity 차단` };
    }
  }
  if (side === 'BUY' && orderBudgetKrw !== undefined && orderBudgetKrw !== null) {
    const numBudget = Number(orderBudgetKrw);
    if (!Number.isFinite(numBudget) || numBudget <= 0) {
      return { ok: false, ruleCode: 'BAD_TICK', reason: `비정상 주문 금액(${orderBudgetKrw}) — 0 이하 또는 NaN/Infinity 차단` };
    }
  }

  // 2) 미국 주식 환율 정상 범위 검증 (900 ~ 2000 KRW/USD; API 오류로 0원이나 이상 환율이 들어올 때 원화 환산 왜곡 방지)
  if (isUs) {
    const fx = Number(exchangeRate ?? stock?.exchangeRate ?? 1345);
    if (!Number.isFinite(fx) || fx < 900 || fx > 2000) {
      return { ok: false, ruleCode: 'BAD_TICK', reason: `미국 주문 비정상 환율(${fx}원) — 정상 범위(900~2,000원) 이탈 차단` };
    }
  }

  // 3) 국내 주식 상하한가(±30%) 이탈 검증 (KIS/토스 가격제한폭을 벗어난 데이터 오류 차단)
  const rawChangePct = stock?.change_pct ?? stock?.changeRate ?? stock?.changePercent;
  if (!isUs && rawChangePct !== undefined && rawChangePct !== null) {
    const chg = Number(rawChangePct);
    if (!Number.isFinite(chg) || Math.abs(chg) > 30.0) {
      return { ok: false, ruleCode: 'BAD_TICK', reason: `국내 상하한가(±30%) 이탈 비정상 등락률(${chg}%) 차단` };
    }
  }

  // 4) 직전 정상 캐시 틱 대비 단일 틱 급변(±12% 이상 순간 점프) 검증 (신규 BUY 시 적용, 10분 이내 캐시만 비교)
  if (side === 'BUY' && sym) {
    const prev = lastNormalTickCache.get(sym);
    if (prev && prev.price > 0 && (nowMs - prev.updatedAtMs) <= 10 * 60 * 1000) {
      const jumpPct = Math.abs(((numPrice - prev.price) / prev.price) * 100);
      if (jumpPct >= 12.0) {
        return {
          ok: false,
          ruleCode: 'BAD_TICK',
          reason: `직전 정상 시세(${prev.price.toLocaleString()}원) 대비 단일 틱 ${jumpPct.toFixed(1)}% 급변(±12% 초과) — Bad Tick 의심 차단`,
        };
      }
    }
  }

  // 5) 호가 스프레드 과다(> 3%) 검증 (신규 BUY 시 적용 — 유동성 고갈 종목 시장가/최유리 추격 매수 방지)
  if (side === 'BUY' && stock) {
    const ask1 = Number(stock.askPrice1 ?? stock.ask_price_1 ?? 0);
    const bid1 = Number(stock.bidPrice1 ?? stock.bid_price_1 ?? 0);
    if (Number.isFinite(ask1) && Number.isFinite(bid1) && ask1 > 0 && bid1 > 0 && ask1 >= bid1) {
      const spreadPct = ((ask1 - bid1) / bid1) * 100;
      if (spreadPct > 3.0) {
        return {
          ok: false,
          ruleCode: 'BAD_TICK',
          reason: `호가 스프레드 비정상 확대(${spreadPct.toFixed(2)}% > 3.0%) 차단`,
        };
      }
    }
  }

  // 시각을 제공하는 브로커 시세는 원천 시각과 수신 시각 모두 검증한다.
  if (side === 'BUY' && stock && ['quoteTimestampMs', 'quoteTimestamp', 'timestamp', 'fetchedAt', 'tradeDate', 'tradingDate']
      .some(key => key in stock) && !freshQuote(stock, isUsSymbol(stockCode, market) ? 'US' : 'KR', nowMs)) {
    return { ok: false, ruleCode: 'BAD_TICK', reason: '시세 지연(Stale Quote), 시각 누락 또는 거래일 불일치' };
  }

  return { ok: true };
}

// ============================================================================
// [Antigravity-Comment] 1.5 일일 킬스위치 (Daily Kill-Switch) & 연속 주문 에러 감시
// ============================================================================
/**
 * [Antigravity-Comment]
 * 당일(KST 기준) 실전 매매의 주문 횟수, 실현손익, 미실현 평가손익, 기준 자본금, 손익률을 산출합니다.
 * - 가상 주문(`VORD_%`) 및 초기 잔고 동기화(`TOSS_SYNC_%`) 레코드는 일일 매수 횟수 집계에서 제외합니다.
 * - 기준 자본금(`baseBudgetKrw`)은 토스 총자산, `real_total_budget` 설정, 보유매수금+가용현금 중 최댓값으로 보수적으로 산정합니다.
 * @param {object} [db=getDb()] DB 핸들
 * @param {object} [options]
 * @param {object|null} [options.tossBal=null] 토스 실계좌 잔고 스냅샷 (미제공 시 DB 평균매수가 기준 추정)
 * @param {string} [options.nowIso] 기준 시각 UTC ISO
 * @returns {{ todayKst: string, todayRealOrderCount: number, dailyRealizedPnl: number, unrealizedPnl: number, dailyPnlKrw: number, baseBudgetKrw: number, dailyPnlPct: number, openPositionsCount: number }}
 */
export function computeDailyRealPnlAndCount(db = getDb(), { tossBal = null, nowIso = new Date().toISOString() } = {}) {
  const nowDate = new Date(nowIso);
  const todayKst = formatKstDate(Number.isNaN(nowDate.getTime()) ? new Date() : nowDate);
  const { startIso: todayStartUtcIso, endIso: todayEndUtcIso } = getKstDayRangeUtcIso(todayKst);

  if (!db) {
    return {
      todayKst,
      todayRealOrderCount: 0,
      dailyRealizedPnl: 0,
      unrealizedPnl: 0,
      dailyPnlKrw: 0,
      baseBudgetKrw: 0,
      dailyPnlPct: 0,
      openPositionsCount: 0,
    };
  }

  // [Antigravity-Comment] 금일(KST) 실전 매수 주문 횟수 (가상/동기화 주문번호 제외)
  const orderCountRow = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM trades
    WHERE trade_mode = 'REAL'
      AND buy_date >= ?
      AND buy_date < ?
      AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
      AND (buy_order_no NOT LIKE 'TOSS_SYNC_%' OR buy_order_no IS NULL)
  `).get(todayStartUtcIso, todayEndUtcIso);
  const todayRealOrderCount = Number(orderCountRow?.cnt || 0);

  // [Antigravity-Comment] 금일(KST) 청산 완료된 실전 거래의 실현손익 합계 (단위: 원)
  const realizedRow = db.prepare(`
    SELECT COALESCE(SUM(profit_krw), 0) AS realized_krw
    FROM trades
    WHERE trade_mode = 'REAL'
      AND status = 'CLOSED'
      AND sell_date >= ?
      AND sell_date < ?
      AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
  `).get(todayStartUtcIso, todayEndUtcIso);
  const dailyRealizedPnl = Math.round(Number(realizedRow?.realized_krw || 0));

  // [Antigravity-Comment] 현재 보유 중인 실전(OPEN) 포지션 조회 후 토스 실계좌 평가손익/현재가 기준 미실현 손익 합산
  const openPositions = db.prepare(`
    SELECT stock_code, qty, avg_buy_price, buy_amount, buy_fee
    FROM bot_positions
    WHERE trade_mode = 'REAL' AND status = 'OPEN'
  `).all();

  const holdingMap = new Map();
  if (Array.isArray(tossBal?.holdings)) {
    for (const h of tossBal.holdings) {
      const code = h?.stockCode || h?.symbol;
      if (code) holdingMap.set(String(code).toUpperCase(), h);
    }
  }

  let unrealizedPnl = 0;
  let totalOpenBuyAmt = 0;
  for (const pos of openPositions) {
    const qty = safeFinite(pos.qty, 0);
    const buyAmt = safeFinite(pos.buy_amount, 0);
    totalOpenBuyAmt += buyAmt;
    const h = holdingMap.get(String(pos.stock_code || '').toUpperCase());
    const curPrice = safeFinite(h?.currentPrice ?? pos.avg_buy_price, 0);
    let prevClose = safeFinite(h?.prevClose ?? h?.previousClose, 0);
    if (prevClose <= 0) {
      try {
        const cRow = db.prepare(`
          SELECT close FROM ohlcv_candles
          WHERE stock_code = ? AND candle_date < ?
          ORDER BY candle_date DESC
          LIMIT 1
        `).get(pos.stock_code, todayKst);
        prevClose = safeFinite(cRow?.close, 0);
      } catch (_) {}
    }
    // 전일 종가 대비 금일 변동분만 당일 미실현손익에 합산 (전일 종가 없으면 제외)
    if (prevClose > 0 && curPrice > 0 && qty > 0) {
      unrealizedPnl += Math.round((curPrice - prevClose) * qty);
    }
  }
  unrealizedPnl = Math.round(unrealizedPnl);

  const realBudgetSetting = safeFinite(readSystemSetting(db, 'real_total_budget', '0'), 0);
  const tossCashTotal = safeFinite(tossBal?.availableCash, 0) + safeFinite(
    tossBal?.availableUsdKrw ?? (safeFinite(tossBal?.availableUsd, 0) * safeFinite(tossBal?.usdRate, 1345)),
    0
  );
  // 분모는 real_total_budget 고정 (미설정 시에만 보유+현금 폴백)
  const baseBudgetKrw = Math.round(
    realBudgetSetting > 0
      ? realBudgetSetting
      : (totalOpenBuyAmt + tossCashTotal > 0 ? totalOpenBuyAmt + tossCashTotal : totalOpenBuyAmt)
  );
  const dailyPnlKrw = dailyRealizedPnl + unrealizedPnl;
  const dailyPnlPct = baseBudgetKrw > 0 ? parseFloat(((dailyPnlKrw / baseBudgetKrw) * 100).toFixed(2)) : 0;

  return {
    todayKst,
    todayRealOrderCount,
    dailyRealizedPnl,
    unrealizedPnl,
    dailyPnlKrw,
    baseBudgetKrw,
    dailyPnlPct,
    openPositionsCount: openPositions.length,
  };
}

/**
 * [Antigravity-Comment]
 * DB(`system_settings`)에서 일일 킬스위치의 현재 활성 여부, 발동 사유, 발동 시각을 조회합니다.
 * - `daily_kill_switch_active === 'true'` 또는 레거시 `kill_switch_triggered_date === 오늘(KST)`일 때 활성으로 판정합니다.
 * @param {object} [db=getDb()] DB 핸들
 * @param {string} [nowIso] 오늘 날짜 판정 기준 시각 UTC ISO
 * @returns {{ active: boolean, reason: string, activatedAt: string }}
 */
export function isKillSwitchActive(db = getDb(), nowIso = new Date().toISOString()) {
  if (!db) return { active: false, reason: '', activatedAt: '' };
  const flag = readSystemSetting(db, 'daily_kill_switch_active', 'false').toLowerCase() === 'true';
  const legacyDate = readSystemSetting(db, 'kill_switch_triggered_date', '').trim();
  const todayKst = formatKstDate(new Date(nowIso));
  const active = flag || (legacyDate !== '' && legacyDate === todayKst);
  const reason = active
    ? (readSystemSetting(db, 'daily_kill_switch_reason', '') || readSystemSetting(db, 'kill_switch_reason', '') || '일일 실전 킬스위치 발동 중')
    : '';
  const activatedAt = active ? readSystemSetting(db, 'daily_kill_switch_at', '') : '';
  return { active, reason, activatedAt };
}

/**
 * [Antigravity-Comment]
 * 일일 킬스위치를 발동시켜 이후 모든 신규 실전 매수(BUY)를 차단합니다. (기존 보유 포지션 매도 청산은 유지)
 * - 부수효과: `system_settings` 영속 저장, `risk_guard_logs` 기록, 메트릭 증가, 대시보드 이벤트 발행, 긴급 알림 발송.
 * @param {string} [reason='일일 실전 킬스위치 발동'] 발동 사유
 * @param {string} [source='MANUAL'] 발동 출처 ('MANUAL' | 'DAILY_LOSS_LIMIT' | 'CONSECUTIVE_ERRORS' 등)
 * @param {object} [options] 손익/자본금/포지션 수 컨텍스트
 * @returns {{ active: boolean, reason: string, activatedAt: string, source?: string, openPositionsCount?: number }}
 */
export function activateKillSwitch(
  reason = '일일 실전 킬스위치 발동',
  source = 'MANUAL',
  {
    db = getDb(),
    dailyPnlKrw = 0,
    dailyPnlPct = 0,
    baseCapitalKrw = 0,
    openPositionsCount = null,
    nowIso = new Date().toISOString(),
  } = {}
) {
  if (!db) return { active: true, reason, activatedAt: nowIso };
  const todayKst = formatKstDate(new Date(nowIso));
  const settings = getGuardSettings(db);
  const openCnt = openPositionsCount !== null
    ? openPositionsCount
    : Number(db.prepare("SELECT COUNT(*) AS cnt FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'").get()?.cnt || 0);

  upsertSystemSetting(db, 'daily_kill_switch_active', 'true', nowIso);
  upsertSystemSetting(db, 'daily_kill_switch_reason', reason, nowIso);
  upsertSystemSetting(db, 'daily_kill_switch_at', nowIso, nowIso);
  upsertSystemSetting(db, 'kill_switch_triggered_date', todayKst, nowIso);
  upsertSystemSetting(db, 'kill_switch_reason', reason, nowIso);

  logRiskGuardEvent(db, {
    eventType: 'KILL_SWITCH_ON',
    ruleCode: `KILL_SWITCH_${String(source || 'AUTO').toUpperCase()}`,
    reason,
    payload: { source, dailyPnlKrw, dailyPnlPct, baseCapitalKrw, openPositionsCount: openCnt },
    nowIso,
  });

  try {
    metricsCollector.incrementCounter('killSwitchTriggers', 1);
  } catch (_) {}

  try {
    dashboardEventBus.publish('kill_switch_updated', {
      active: true,
      reason,
      activatedAt: nowIso,
      source,
    });
  } catch (_) {}

  try {
    NotificationService.notifyKillSwitch({
      dailyPnlKrw,
      dailyPnlPct,
      limitPct: settings.guard_daily_loss_limit_pct,
      baseCapitalKrw,
      openPositionsCount: openCnt,
      source,
      reason,
    });
  } catch (_) {}

  return {
    active: true,
    reason,
    activatedAt: nowIso,
    source,
    openPositionsCount: openCnt,
  };
}

/**
 * [Antigravity-Comment]
 * 활성화된 일일 킬스위치를 해제하고 메모리 내 연속 주문 실패 카운터(`consecutiveOrderErrors`)를 0으로 초기화합니다.
 * - 부수효과: `system_settings` 초기화, `risk_guard_logs`에 `KILL_SWITCH_OFF` 기록, 대시보드 이벤트 발행.
 * @param {string} [source='MANUAL'] 해제 출처 ('MANUAL' | 'AUTO_NEXT_BUSINESS_DAY_0850' 등)
 * @param {object} [options]
 * @returns {{ active: boolean, reason: string, activatedAt: string, source?: string }}
 */
export function deactivateKillSwitch(source = 'MANUAL', { db = getDb(), nowIso = new Date().toISOString() } = {}) {
  consecutiveOrderErrors = 0;
  if (!db) return { active: false, reason: '', activatedAt: '' };

  upsertSystemSetting(db, 'daily_kill_switch_active', 'false', nowIso);
  upsertSystemSetting(db, 'daily_kill_switch_reason', '', nowIso);
  upsertSystemSetting(db, 'daily_kill_switch_at', '', nowIso);
  upsertSystemSetting(db, 'kill_switch_triggered_date', '', nowIso);
  upsertSystemSetting(db, 'kill_switch_reason', '', nowIso);

  logRiskGuardEvent(db, {
    eventType: 'KILL_SWITCH_OFF',
    ruleCode: `KILL_SWITCH_RESET_${String(source || 'MANUAL').toUpperCase()}`,
    reason: `킬스위치 해제 (${source})`,
    payload: { source },
    nowIso,
  });

  try {
    dashboardEventBus.publish('kill_switch_updated', {
      active: false,
      reason: '',
      activatedAt: '',
      source,
    });
  } catch (_) {}

  return { active: false, reason: '', activatedAt: '', source };
}

/**
 * [Antigravity-Comment]
 * 현재 당일 누적 실전 손익률을 평가하여 설정된 손실 한도(`guard_daily_loss_limit_pct`) 이하로 하락 시 킬스위치를 자동 발동합니다.
 * - `guard_auto_reset_next_day`가 활성화된 경우, 이전 날짜에 발동된 킬스위치를 평일 KST 08:50 이후 자동 해제합니다.
 * @param {object} [options] 손익/자본금 오버라이드 값 및 토스 잔고 스냅샷
 * @returns {object} 킬스위치 상태 및 당일 손익 요약 객체
 */
export function checkAndTriggerDailyKillSwitch({
  realTotalBudget = null,
  dailyRealizedPnl = null,
  unrealizedPnl = null,
  tossBal = null,
  db = getDb(),
  nowIso = new Date().toISOString(),
} = {}) {
  const settings = getGuardSettings(db);
  const nowDate = new Date(nowIso);
  const kst = getKstDateParts(nowDate);

  // 선택적 다음 영업일 KST 08:50 자동 리셋 (기본값 false: 수동 해제 권장)
  const currentKs = isKillSwitchActive(db, nowIso);
  if (currentKs.active && settings.guard_auto_reset_next_day && currentKs.activatedAt) {
    const activatedYmd = formatKstDate(new Date(currentKs.activatedAt));
    const isWeekday = !['Sat', 'Sun'].includes(kst.weekday);
    if (isWeekday && activatedYmd !== kst.ymd && kst.hhmm >= 850) {
      deactivateKillSwitch('AUTO_NEXT_BUSINESS_DAY_0850', { db, nowIso });
    }
  }

  const metrics = computeDailyRealPnlAndCount(db, { tossBal, nowIso });
  const baseBudget = realTotalBudget !== null && realTotalBudget !== undefined
    ? Number(realTotalBudget)
    : metrics.baseBudgetKrw;
  const realized = dailyRealizedPnl !== null && dailyRealizedPnl !== undefined
    ? Number(dailyRealizedPnl)
    : metrics.dailyRealizedPnl;
  const unrealized = unrealizedPnl !== null && unrealizedPnl !== undefined
    ? Number(unrealizedPnl)
    : metrics.unrealizedPnl;
  const totalPnlKrw = Math.round(realized + unrealized);
  const pnlPct = baseBudget > 0 ? parseFloat(((totalPnlKrw / baseBudget) * 100).toFixed(2)) : 0;

  const afterAutoReset = isKillSwitchActive(db, nowIso);
  if (afterAutoReset.active) {
    return {
      active: true,
      alreadyActive: true,
      newlyTriggered: false,
      reason: afterAutoReset.reason,
      activatedAt: afterAutoReset.activatedAt,
      limitPct: settings.guard_daily_loss_limit_pct,
      baseBudgetKrw: baseBudget,
      dailyRealizedPnl: realized,
      unrealizedPnl: unrealized,
      dailyPnlKrw: totalPnlKrw,
      dailyPnlPct: pnlPct,
      openPositionsCount: metrics.openPositionsCount,
    };
  }

  // [Antigravity-Comment] 기준 자본금이 존재하고 당일 손익률이 한도(음수) 이하일 때 킬스위치 신규 발동
  if (baseBudget > 0 && pnlPct <= settings.guard_daily_loss_limit_pct) {
    const reason = `당일 누적 실전 손익 ${totalPnlKrw.toLocaleString()}원 (${pnlPct.toFixed(2)}% ≤ 킬스위치 한도 ${settings.guard_daily_loss_limit_pct.toFixed(2)}%) — 신규 매수 전면 차단`;
    const activated = activateKillSwitch(reason, 'DAILY_LOSS_LIMIT', {
      db,
      dailyPnlKrw: totalPnlKrw,
      dailyPnlPct: pnlPct,
      baseCapitalKrw: baseBudget,
      openPositionsCount: metrics.openPositionsCount,
      nowIso,
    });
    return {
      ...activated,
      alreadyActive: false,
      newlyTriggered: true,
      limitPct: settings.guard_daily_loss_limit_pct,
      baseBudgetKrw: baseBudget,
      dailyRealizedPnl: realized,
      unrealizedPnl: unrealized,
      dailyPnlKrw: totalPnlKrw,
      dailyPnlPct: pnlPct,
    };
  }

  return {
    active: false,
    alreadyActive: false,
    newlyTriggered: false,
    reason: '',
    activatedAt: '',
    limitPct: settings.guard_daily_loss_limit_pct,
    baseBudgetKrw: baseBudget,
    dailyRealizedPnl: realized,
    unrealizedPnl: unrealized,
    dailyPnlKrw: totalPnlKrw,
    dailyPnlPct: pnlPct,
    openPositionsCount: metrics.openPositionsCount,
  };
}

/**
 * [Antigravity-Comment]
 * 실전 주문 성공 시 연속 주문 실패 카운터(`consecutiveOrderErrors`)를 0으로 초기화합니다.
 * @returns {number} 초기화된 카운터 값 (0)
 */
export function resetConsecutiveOrderErrors() {
  consecutiveOrderErrors = 0;
  return consecutiveOrderErrors;
}

/**
 * [Antigravity-Comment]
 * 브로커 실전 주문 API 실패를 기록하고, 연속 실패 횟수가 한도(`guard_max_consecutive_errors`)에 도달하면 킬스위치를 발동합니다.
 * - 한도 미만일 때는 경고 알림(`ORDER_ERROR`)만 발송합니다.
 * @param {string} [errorMsg='브로커 주문 오류'] 브로커 오류 메시지
 * @param {object} [options] 종목, 봇, 방향 메타정보
 * @returns {{ consecutiveErrors: number, killSwitchTriggered: boolean, reason?: string }}
 */
export function recordOrderError(
  errorMsg = '브로커 주문 오류',
  { db = getDb(), stockCode = '', botId = '', side = '', nowIso = new Date().toISOString() } = {}
) {
  consecutiveOrderErrors += 1;
  const settings = getGuardSettings(db);
  const limit = settings.guard_max_consecutive_errors;

  if (consecutiveOrderErrors >= limit) {
    const reason = `브로커 실전 주문 연속 ${consecutiveOrderErrors}회 실패(허용 한도 ${limit}회 도달): ${String(errorMsg || '').slice(0, 200)}`;
    const current = isKillSwitchActive(db, nowIso);
    if (!current.active) {
      activateKillSwitch(reason, 'CONSECUTIVE_ERRORS', { db, nowIso });
    }
    return {
      consecutiveErrors: consecutiveOrderErrors,
      killSwitchTriggered: true,
      reason,
    };
  }

  try {
    NotificationService.notifyRiskGuardAlert({
      eventType: 'ORDER_ERROR',
      title: `실전 주문 실패 감지 (${consecutiveOrderErrors}/${limit}회)`,
      stockCode,
      botId,
      ruleCode: 'CONSECUTIVE_ERROR',
      reason: String(errorMsg || '브로커 주문 오류'),
    });
  } catch (_) {}

  return {
    consecutiveErrors: consecutiveOrderErrors,
    killSwitchTriggered: false,
  };
}

// ============================================================================
// [Antigravity-Comment] 중앙 사전 주문 검증 게이트 (validatePreTradeOrder)
// ============================================================================
/**
 * [Antigravity-Comment]
 * 실전(Track B) 매수/매도 주문을 브로커 API로 전송하기 직전에 통과해야 하는 단일 관문 검증 함수입니다.
 * - 매도(SELL): In-Flight 락(규칙 1) 및 수치 무결성(규칙 2)만 검증하고 킬스위치·쿨다운은 우회(Position Stickiness)합니다.
 *   단, 실계좌 잔고 상 보유 수량이 이미 0주이면 `EXTERNAL_MANUAL_CLOSE`를 반환하여 불필요한 브로커 매도 호출을 생략합니다.
 * - 매수(BUY): 규칙 1~8(In-Flight 락, Bad Tick, 킬스위치, 대사 격리, 재진입 쿨다운, 1회 주문 상한, 일일 매수 횟수 상한, 실계좌 예수금·중복보유 대사)을 순차 검증합니다.
 * - 부수효과: 차단 시 `risk_guard_logs`에 `BLOCKED` 또는 `RECONCILE_MISMATCH` 기록, 통과 시 정상 틱 캐시(`recordNormalTick`) 갱신.
 * @param {object} [params] 주문 컨텍스트 및 잔고 정보
 * @returns {{ allowed: boolean, ruleCode: string, reason: string, adjustedBudgetKrw?: number }}
 */
export function validatePreTradeOrder({
  bot = null,
  stock = null,
  stockCode = null,
  side = 'BUY',
  qty = null,
  price = null,
  orderBudgetKrw = null,
  exchangeRate = null,
  market = null,
  brokerBalance = null,
  isManual = false,
  db = getDb(),
  nowMs = Date.now(),
  skipInFlightCheck = false,
  skipAlreadyHeldCheck = false,
} = {}) {
  const normSide = String(side || 'BUY').toUpperCase();
  const sym = String(stockCode || stock?.code || stock?.symbol || '').trim().toUpperCase();
  const botId = String(bot?.bot_id || '');
  const nowIso = new Date(nowMs).toISOString();
  const resolvedPrice = price !== null && price !== undefined
    ? Number(price)
    : Number(stock?.current_price ?? stock?.currentPrice ?? stock?.price ?? 0);
  const resolvedBudget = orderBudgetKrw !== null && orderBudgetKrw !== undefined
    ? Number(orderBudgetKrw)
    : (qty !== null && qty !== undefined && Number.isFinite(resolvedPrice) ? resolvedPrice * Number(qty) : 0);

  // [Antigravity-Comment] 차단 사유를 감사 로그에 영속화하고 표준 차단 응답을 생성하는 내부 헬퍼
  const block = (ruleCode, reason, extraPayload = {}) => {
    logRiskGuardEvent(db, {
      eventType: 'BLOCKED',
      botId,
      stockCode: sym,
      side: normSide,
      ruleCode,
      reason,
      payload: { qty, price: resolvedPrice, orderBudgetKrw: resolvedBudget, isManual, ...extraPayload },
      nowIso,
    });
    return { allowed: false, ruleCode, reason };
  };

  // [규칙 0] 매매 기본 모드(account_mode) 검증 — 가상매매(VIRTUAL) 설정 시 모든 실전 브로커 주문 차단
  if (getBrokerAccountMode() === 'VIRTUAL') {
    return block(
      'ACCOUNT_MODE_VIRTUAL',
      `[${sym || 'ORDER'} ${normSide}] 현재 매매 기본 모드가 가상매매(VIRTUAL)로 설정되어 실전 주문이 차단되었습니다.`
    );
  }

  // [규칙 1] In-Flight 이중 주문 락 검사 (BUY & SELL 공통 — 이미 주문 진행 중이면 차단)
  if (!skipInFlightCheck && sym) {
    const activeLock = isOrderLocked(sym, normSide, nowMs);
    if (activeLock) {
      return block(
        'IN_FLIGHT_LOCK',
        `[${sym} ${normSide}] 진행 중인 주문 락(ID: ${activeLock.clientOrderId}) 활성 — 이중 주문 차단`,
        { existingClientOrderId: activeLock.clientOrderId }
      );
    }
  }

  // [규칙 2] 비정상 시세(Bad Tick) 및 주문 수치 무결성 검증
  const sanity = validateBadTickAndSanity({
    stockCode: sym,
    stock,
    side: normSide,
    qty,
    price: resolvedPrice,
    orderBudgetKrw: resolvedBudget,
    exchangeRate,
    market,
    nowMs,
  });
  if (!sanity.ok) {
    return block(sanity.ruleCode, sanity.reason);
  }

  // [매도(SELL) 전용 경로] 킬스위치·쿨다운 무시(Position Stickiness: 위험 시에도 기존 포지션 청산은 허용), 단 실계좌 보유 수량 사전 대사 수행
  if (normSide === 'SELL') {
    if (brokerBalance && !brokerBalance.isMock && brokerBalance.holdingsVerified !== false && Array.isArray(brokerBalance.holdings) && sym) {
      const held = brokerBalance.holdings.find((h) => String(h?.stockCode || h?.symbol || '').toUpperCase() === sym);
      if (!held || Number(held.qty || 0) <= 0) {
        logRiskGuardEvent(db, {
          eventType: 'RECONCILE_MISMATCH',
          botId,
          stockCode: sym,
          side: 'SELL',
          ruleCode: 'EXTERNAL_MANUAL_CLOSE',
          reason: `토스 실계좌 [${sym}] 보유 수량 0 확인 — 외부/수동 청산 감지(브로커 매도 호출 생략)`,
          payload: { localQty: qty },
          nowIso,
        });
        return {
          allowed: false,
          ruleCode: 'EXTERNAL_MANUAL_CLOSE',
          reason: `토스 실계좌 [${sym}] 보유 수량 0 — 외부 수동 매도 완료로 판정하여 로컬 원장만 동기화합니다.`,
        };
      }
    }
    if (sym && Number.isFinite(resolvedPrice) && resolvedPrice > 0) {
      recordNormalTick(sym, resolvedPrice, nowMs);
    }
    return { allowed: true, ruleCode: 'PASS', reason: '매도 사전 검증 통과 (Position Stickiness 유지)' };
  }

  // ==========================================================================
  // [Antigravity-Comment] 이하 신규 실전 매수(BUY) 전용 방화벽 규칙 (규칙 3 ~ 8)
  // ==========================================================================
  const settings = getGuardSettings(db);

  if (!isManual && aiHealth.snapshot(nowMs).blocked) {
    return block('AI_OUTAGE', 'AI 분석 장기 장애로 신규 자동매수 보류');
  }

  // [규칙 3] 일일 킬스위치 발동 여부 검사
  const ks = isKillSwitchActive(db, nowIso);
  if (ks.active) {
    return block('DAILY_KILL_SWITCH', `일일 실전 킬스위치 발동 중 — 신규 매수 전면 차단 (${ks.reason})`);
  }

  // [규칙 4] 타임아웃 모호 상태 격리 (RECONCILE_REQUIRED) 검사
  if (sym) {
    const recLock = isSymbolReconcileRequired(sym, { db, nowMs });
    if (recLock) {
      return block('RECONCILE_REQUIRED', `[${sym}] 직전 주문 타임아웃 미확정 대사 잠금 중 (${recLock.reason})`);
    }
  }

  // [규칙 5] 손절/일반 청산 재진입 쿨다운 검사 (DB 영속)
  if (sym) {
    const cd = getActiveSymbolCooldown(sym, { db, nowMs });
    if (cd) {
      const code = cd.isReconcile ? 'RECONCILE_REQUIRED' : (cd.isStopLoss ? 'STOPLOSS_COOLDOWN' : 'EXIT_COOLDOWN');
      return block(
        code,
        `[${sym}] 재진입 쿨다운 활성 (잔여 약 ${cd.remainingMin}분, 사유: ${cd.reason})`,
        { expiresAt: cd.expiresAt }
      );
    }
  }

  // [규칙 6] 1회 최대 주문 금액 상한 (Fat-Finger Guard)
  // [Antigravity-Comment] 실전 총운용예산(`real_total_budget`)이 10만 원 이상 설정된 경우 총예산의 35%와 설정 상한 중 더 작은 값을 적용하여 단일 종목 과몰빵 방지
  const realTotalBudget = safeFinite(readSystemSetting(db, 'real_total_budget', '0'), 0);
  const maxSingleCap = realTotalBudget >= 100000
    ? Math.min(settings.guard_max_single_order_krw, Math.floor(realTotalBudget * 0.35))
    : settings.guard_max_single_order_krw;
  if (maxSingleCap > 0 && resolvedBudget > maxSingleCap) {
    return block(
      'MAX_SINGLE_ORDER',
      `1회 실전 주문 금액(${Math.round(resolvedBudget).toLocaleString()}원)이 상한(${maxSingleCap.toLocaleString()}원)을 초과하여 차단되었습니다.`,
      { maxSingleCap, realTotalBudget }
    );
  }

  // [규칙 7] 일일 최대 실전 매수 주문 횟수 상한
  const dailyMetrics = computeDailyRealPnlAndCount(db, { tossBal: brokerBalance, nowIso });
  if (dailyMetrics.todayRealOrderCount >= settings.guard_max_daily_real_orders) {
    return block(
      'MAX_DAILY_ORDERS',
      `금일 실전 매수 주문 횟수(${dailyMetrics.todayRealOrderCount}회)가 일일 한도(${settings.guard_max_daily_real_orders}회)에 도달하여 차단되었습니다.`,
      { todayRealOrderCount: dailyMetrics.todayRealOrderCount, limit: settings.guard_max_daily_real_orders }
    );
  }

  // [규칙 8] 로컬 DB ↔ 토스 실계좌 매수 전 사전 대사 (예수금 검증·충족 여부 및 예상 외 중복 보유 차단)
  if (brokerBalance && !brokerBalance.isMock) {
    const isUs = isUsSymbol(sym, market || stock?.market);
    // [Antigravity-Comment] 토스 API 부분 장애로 예수금 필드가 미검증(`*Verified === false`) 상태일 때 0원 오판/초과주문을 막기 위해 매수 보류
    const isCashVerifiedForMarket = isUs
      ? (brokerBalance.usdCashVerified !== false && (brokerBalance.cashVerified !== false || safeFinite(brokerBalance.availableUsd, 0) > 0))
      : (brokerBalance.krwCashVerified !== false && brokerBalance.cashVerified !== false);

    if (!isCashVerifiedForMarket) {
      return block(
        'BROKER_BALANCE_UNVERIFIED',
        `토스 실계좌 ${isUs ? '외화/원화' : '원화'} 주문가능 예수금 조회가 미검증(부분 장애/점검) 상태여서 신규 매수를 안전 보류합니다.`,
        {
          krwCashVerified: brokerBalance.krwCashVerified,
          usdCashVerified: brokerBalance.usdCashVerified,
          cashVerified: brokerBalance.cashVerified,
        }
      );
    }

    const fx = safeFinite(exchangeRate ?? stock?.exchangeRate ?? brokerBalance.usdRate, 1345);
    const availKrw = safeFinite(brokerBalance.availableCash, 0);
    const availUsd = safeFinite(brokerBalance.availableUsd, 0);
    // 취소 결과가 미확정인 주문은 다음 잔고 조회가 끝나기 전에 재사용하지 않는다.
    let reservedKrw = 0;
    if (db) {
      try {
        reservedKrw = Number(db.prepare(`
          SELECT COALESCE(SUM(requested_amount_krw), 0) AS reserved
          FROM order_intents WHERE side = 'BUY' AND status = 'TIMEOUT_UNKNOWN'
        `).get()?.reserved || 0);
      } catch {
        return block('ORDER_RESERVE_UNKNOWN', '미확정 매수 예약금 조회 실패');
      }
    }
    const buyingPower = isUs
      ? (availKrw + Math.floor(availUsd * fx))
      : availKrw;

    const totalPowerKrw = Math.max(0, buyingPower - reservedKrw);
    // [Antigravity-Comment] 원화/외화 환산 오차 50원 버퍼를 허용하되, 가용 예수금 미달 시 브로커 거부를 기다리지 않고 사전 차단
    if (resolvedBudget > 0 && totalPowerKrw + 50 < resolvedBudget) {
      return block(
        'BROKER_INSUFFICIENT_CASH',
        `토스 실계좌 가용 예수금(${Math.round(totalPowerKrw).toLocaleString()}원)이 주문 금액(${Math.round(resolvedBudget).toLocaleString()}원)에 미달하여 차단되었습니다.`,
        { availableCash: availKrw, availableUsd: availUsd, totalPowerKrw }
      );
    }

    if (!skipAlreadyHeldCheck && brokerBalance.holdingsVerified !== false && Array.isArray(brokerBalance.holdings) && sym) {
      const alreadyHeld = brokerBalance.holdings.find(
        (h) => String(h?.stockCode || h?.symbol || '').toUpperCase() === sym && Number(h?.qty || 0) > 0
      );
      if (alreadyHeld) {
        return block(
          'BROKER_ALREADY_HELD',
          `토스 실계좌에 이미 [${sym}] ${alreadyHeld.qty}주 보유 중 — 중복 매수 원천 차단`,
          { brokerQty: alreadyHeld.qty }
        );
      }
    }
  }

  if (sym && Number.isFinite(resolvedPrice) && resolvedPrice > 0) {
    recordNormalTick(sym, resolvedPrice, nowMs);
  }

  return {
    allowed: true,
    ruleCode: 'PASS',
    reason: '실전 주문 사전 안전 방화벽 통과',
    adjustedBudgetKrw: resolvedBudget,
  };
}

// ============================================================================
// [Antigravity-Comment] 1.4 주기적/수동 로컬 DB 원장 ↔ 토스 실계좌 대사 (reconcileLocalWithBroker)
// ============================================================================
/**
 * [Antigravity-Comment]
 * 로컬 DB의 실전 OPEN 포지션(`bot_positions`/`trades`)과 토스 실계좌 실제 보유 종목을 전수 대사하여 원장 정합성을 복구합니다.
 * - 주요 대사 시나리오:
 *   1) 로컬 OPEN이나 실계좌 보유 0주:
 *      - 최근 24시간 내 미반영 매도 의도(`LEDGER_SYNC_FAILED`/`CONFIRMED`)가 있으면 손익 복원(`LEDGER_SELL_RECOVERED`)
 *      - 매수 직후 결제/조회 반영 지연 유예시간(`settlementGraceMs`, 기본 120초) 이내이면 보류(수동 대사 시 유예 무시)
 *      - 그 외는 외부/수동 청산(`EXTERNAL_MANUAL_CLOSE`)으로 판정해 로컬 포지션 안전 종결
 *   2) 단일 포지션 수량 불일치: 실계좌 수량 기준으로 `bot_positions`·`trades` 동기화(`QTY_MISMATCH`)
 *   3) 다중 중복 포지션 수량 불일치: 중복 생성된 `TOSS_SYNC_` 행을 자동 정리(`DUPLICATE_TOSS_SYNC_CLEANUP`)
 *   4) 실계좌에만 존재하는 미등록 종목: `UNTRACKED_BROKER_HOLDING` 경고 기록
 * - 대사 완료 후 실계좌 상태가 확정되었으므로 모든 `RECONCILE_REQUIRED` 잠금을 해제합니다.
 * @param {object} [options] DB, 잔고 조회 함수, 유예시간, 콜백 등
 * @returns {Promise<object>} 대사 결과 및 탐지된 불일치 목록
 */
export async function reconcileLocalWithBroker({
  db = getDb(),
  tossBal = null,
  fetchBalanceFn = null,
  forceRefresh = true,
  settlementGraceMs = 120000,
  isManual = false,
  nowIso = new Date().toISOString(),
  onReconciled = null,
} = {}) {
  if (!db) return { success: false, message: 'DB 미초기화', mismatches: [] };

  let balance = tossBal;
  if (!balance && typeof fetchBalanceFn === 'function') {
    balance = await fetchBalanceFn({ forceRefresh });
  }
  // [Antigravity-Comment] 실계좌 보유목록 검증 실패 또는 Mock 상태일 때 대사를 강행하면 정상 포지션을 오삭제할 수 있으므로 즉시 보류
  if (!balance || balance.isMock || balance.holdingsVerified === false || !Array.isArray(balance.holdings)) {
    return {
      success: false,
      skipped: true,
      message: '토스 실계좌 잔고(보유목록) 미검증 또는 Mock 모드 — 대사 보류',
      mismatches: [],
      clearedReconcileLocks: [],
    };
  }

  const nowMs = Date.parse(nowIso) || Date.now();
  const brokerHoldingMap = new Map();
  for (const h of balance.holdings) {
    const code = String(h?.stockCode || h?.symbol || '').toUpperCase();
    if (code && Number(h.qty || 0) > 0) {
      brokerHoldingMap.set(code, h);
    }
  }

  const localOpen = db.prepare(`
    SELECT * FROM bot_positions
    WHERE trade_mode = 'REAL' AND status = 'OPEN'
    ORDER BY id ASC
  `).all();

  const localMap = new Map();
  const mismatches = [];

  for (const pos of localOpen) {
    const code = String(pos.stock_code || '').toUpperCase();
    if (!localMap.has(code)) localMap.set(code, []);
    localMap.get(code).push(pos);
    const bHold = brokerHoldingMap.get(code);

    if (!bHold) {
      // 매도 체결 후 원장 실패(LEDGER_SYNC_FAILED) 또는 타임아웃 대사(CONFIRMED) 의도가 있으면 120초 매수 유예보다 우선하여 실제 주문번호·손익 복원
      let matchedSellIntent = null;
      try {
        const sellIntentCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const sellCandidates = db.prepare(`
          SELECT * FROM order_intents
          WHERE symbol = ? AND side = 'SELL' AND status IN ('LEDGER_SYNC_FAILED', 'CONFIRMED')
            AND (broker_order_id IS NULL OR broker_order_id != 'EXTERNAL_MANUAL_CLOSE')
            AND (created_at >= ? OR updated_at >= ?)
          ORDER BY id DESC LIMIT 5
        `).all(code, sellIntentCutoffIso, sellIntentCutoffIso);
        for (const it of sellCandidates) {
          if (it.broker_order_id === 'EXTERNAL_MANUAL_CLOSE') continue;
          const keys = [it.broker_order_id, it.client_order_id].filter(Boolean);
          // [Antigravity-Comment] 이미 다른 거래 청산에 매핑된 주문번호가 아닌 미반영 매도 의도만 매칭
          const alreadyUsed = keys.length > 0
            ? db.prepare(`SELECT id FROM trades WHERE sell_order_no IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(...keys)
            : null;
          if (!alreadyUsed) {
            matchedSellIntent = it;
            break;
          }
        }
      } catch (_) {}

      const createdMs = pos.created_at ? Date.parse(pos.created_at) : 0;
      const withinGrace = !matchedSellIntent && !isManual && Number.isFinite(createdMs) && createdMs > 0 && (nowMs - createdMs) < settlementGraceMs;
      if (withinGrace) continue;

      const execTx = (fn) => (typeof db.transaction === 'function' ? db.transaction(fn)() : fn());

      if (matchedSellIntent && pos.trade_id) {
        const posQty = Number(pos.qty || matchedSellIntent.requested_qty || 0);
        const posBuyAmt = Number(pos.buy_amount || 0);
        const estSellAmt = Math.round(Number(matchedSellIntent.requested_amount_krw || posBuyAmt));
        const estSellPrice = posQty > 0 ? Math.round(estSellAmt / posQty) : Number(pos.avg_buy_price || 0);
        const { totalSellCosts } = calculateOrderSellCosts(estSellAmt, pos.stock_code, matchedSellIntent.market || null);
        const feeAndTax = totalSellCosts + Number(pos.buy_fee || 0);
        const profitKrw = (estSellAmt - posBuyAmt) - feeAndTax;
        const profitPct = posBuyAmt > 0 ? parseFloat(((profitKrw / posBuyAmt) * 100).toFixed(2)) : 0;
        const recoveredSellOrderNo = matchedSellIntent.broker_order_id || matchedSellIntent.client_order_id;
        execTx(() => {
          closeTradeAndPosition(db, {
            positionId: pos.id,
            tradeId: pos.trade_id,
            sellOrderNo: recoveredSellOrderNo,
            sellPrice: estSellPrice,
            sellQty: posQty,
            sellAmount: estSellAmt,
            sellDate: matchedSellIntent.updated_at || nowIso,
            feeAndTax,
            profitKrw,
            profitPct,
            sellReason: `[원장복원] 대사 중 매도 의도(${matchedSellIntent.client_order_id}) 체결 손익 복원`,
          });
          if (matchedSellIntent.status === 'LEDGER_SYNC_FAILED') {
            updateOrderIntentStatus(db, matchedSellIntent.client_order_id, {
              status: 'CONFIRMED',
              brokerOrderId: recoveredSellOrderNo,
              nowIso,
              rethrow: true,
            });
          }
        });

        const detail = `로컬 OPEN 포지션 [${code}] 미체결/원장실패 매도 의도(${matchedSellIntent.client_order_id}) 기반 손익(${profitKrw.toLocaleString()}원) 복원 완료`;
        mismatches.push({ type: 'LEDGER_SELL_RECOVERED', stockCode: code, botId: pos.bot_id, detail });
        logRiskGuardEvent(db, {
          eventType: 'RECONCILE_MISMATCH',
          botId: pos.bot_id,
          stockCode: code,
          side: 'SELL',
          ruleCode: 'LEDGER_SELL_RECOVERED',
          reason: detail,
          payload: { positionId: pos.id, clientOrderId: matchedSellIntent.client_order_id, profitKrw },
          nowIso,
        });
        continue;
      }

      // 로컬에는 OPEN이나 브로커 실계좌에 0주 -> EXTERNAL_MANUAL_CLOSE 안전 동기화 (손익은 보수적으로 0 처리)
      execTx(() => {
        closeTradeAndPosition(db, {
          positionId: pos.id,
          tradeId: pos.trade_id,
          sellOrderNo: `EXT_CLOSE_${Date.now()}`,
          sellPrice: Number(pos.avg_buy_price || 0),
          sellQty: Number(pos.qty || 0),
          sellAmount: Number(pos.buy_amount || 0),
          sellDate: nowIso,
          feeAndTax: Number(pos.buy_fee || 0),
          profitKrw: 0,
          profitPct: 0,
          sellReason: 'EXTERNAL_MANUAL_CLOSE',
        });
      });

      const detail = `로컬 OPEN 포지션 [${code}]이 토스 실계좌에 존재하지 않음 -> EXTERNAL_MANUAL_CLOSE 안전 동기화 완료`;
      mismatches.push({ type: 'EXTERNAL_MANUAL_CLOSE', stockCode: code, botId: pos.bot_id, detail });
      logRiskGuardEvent(db, {
        eventType: 'RECONCILE_MISMATCH',
        botId: pos.bot_id,
        stockCode: code,
        side: 'SELL',
        ruleCode: 'EXTERNAL_MANUAL_CLOSE',
        reason: detail,
        payload: { positionId: pos.id, localQty: pos.qty, brokerQty: 0 },
        nowIso,
      });
      NotificationService.notifyRiskGuardAlert({
        eventType: 'EXTERNAL_MANUAL_CLOSE',
        title: `외부 수동 청산 감지 및 로컬 원장 동기화 (${code})`,
        stockCode: code,
        botId: pos.bot_id,
        ruleCode: 'EXTERNAL_MANUAL_CLOSE',
        reason: detail,
      });
    }
  }

  // [Antigravity-Comment] 로컬과 브로커 양쪽에 모두 존재하는 종목의 수량/중복 행 정합성 검사 및 보정
  for (const [code, posList] of localMap.entries()) {
    const bHold = brokerHoldingMap.get(code);
    if (!bHold) continue;
    const totalLocalQty = posList.reduce((acc, p) => acc + Number(p.qty || 0), 0);
    if (posList.length === 1 && totalLocalQty > Number(bHold.qty)) {
      const recover = () => recoverPartialSell(db, posList[0], bHold.qty, balance.usdRate);
      if (db.transaction ? db.transaction(recover)() : runTransaction(recover)) continue;
    }
    if (posList.length === 1 && Math.abs(Number(bHold.qty) - totalLocalQty) > 0.0001) {
      const pos = posList[0];
      const detail = `[${code}] 수량 불일치 감지 (로컬 ${pos.qty}주 vs 토스 실계좌 ${bHold.qty}주) -> 토스 실계좌 수량 기준으로 보정`;
      const safeAvg = Number(bHold.avgBuyPrice) > 0 ? Number(bHold.avgBuyPrice) : Number(pos.avg_buy_price || 0);
      const newBuyAmt = Math.max(1, Math.round(safeAvg * Number(bHold.qty)));
      const runQtySync = () => {
        db.prepare('UPDATE bot_positions SET qty = ?, avg_buy_price = ?, buy_amount = ? WHERE id = ?')
          .run(Number(bHold.qty), safeAvg, newBuyAmt, pos.id);
        if (pos.trade_id) {
          db.prepare("UPDATE trades SET bot_id = COALESCE(?, bot_id), buy_qty = ?, buy_price = ?, buy_amount = ? WHERE id = ? AND status = 'HOLDING'")
            .run(pos.bot_id || null, Number(bHold.qty), safeAvg, newBuyAmt, pos.trade_id);
        }
      };
      if (typeof db.transaction === 'function') db.transaction(runQtySync)();
      else runQtySync();
      mismatches.push({ type: 'QTY_MISMATCH', stockCode: code, botId: pos.bot_id, detail });
      logRiskGuardEvent(db, {
        eventType: 'RECONCILE_MISMATCH',
        botId: pos.bot_id,
        stockCode: code,
        ruleCode: 'QTY_MISMATCH',
        reason: detail,
        payload: { localQty: pos.qty, brokerQty: bHold.qty },
        nowIso,
      });
    } else if (posList.length === 1 && posList[0]?.trade_id) {
      // [Antigravity-Comment] 수량이 일치하더라도 bot_positions와 trades 간 필드 불일치(bot_id 등)가 있으면 묵시적으로 동기화
      const pos = posList[0];
      try {
        db.prepare("UPDATE trades SET bot_id = COALESCE(?, bot_id), buy_qty = ?, buy_price = ?, buy_amount = ? WHERE id = ? AND status = 'HOLDING' AND (buy_qty != ? OR buy_price != ? OR buy_amount != ? OR bot_id != ?)")
          .run(
            pos.bot_id || null,
            Number(pos.qty || 0),
            Number(pos.avg_buy_price || 0),
            Number(pos.buy_amount || 0),
            pos.trade_id,
            Number(pos.qty || 0),
            Number(pos.avg_buy_price || 0),
            Number(pos.buy_amount || 0),
            pos.bot_id || ''
          );
      } catch (_) {}
    } else if (posList.length > 1 && Math.abs(Number(bHold.qty) - totalLocalQty) > 0.0001) {
      // [Antigravity-Comment] 동일 종목에 여러 OPEN 행이 존재할 때: 실주문 행을 우선 보존하고 TOSS_SYNC 중복 행부터 정리
      let remainingLocalQty = totalLocalQty;
      const syncRows = posList.filter((p) => String(p.order_no || '').startsWith('TOSS_SYNC_'));
      const realRows = posList.filter((p) => !String(p.order_no || '').startsWith('TOSS_SYNC_'));
      const candidatesToClose = realRows.length > 0 ? syncRows : syncRows.slice(1);
      const closedIds = [];

      const runDupCleanup = () => {
        for (const dupPos of candidatesToClose) {
          if (remainingLocalQty <= Number(bHold.qty) + 0.0001) break;
          closeTradeAndPosition(db, {
            positionId: dupPos.id,
            tradeId: dupPos.trade_id,
            sellOrderNo: `DUP_CLEANUP_${Date.now()}_${dupPos.id}`,
            sellPrice: Number(dupPos.avg_buy_price || 0),
            sellQty: Number(dupPos.qty || 0),
            sellAmount: Number(dupPos.buy_amount || 0),
            sellDate: nowIso,
            feeAndTax: Number(dupPos.buy_fee || 0),
            profitKrw: 0,
            profitPct: 0,
            sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
          });
          remainingLocalQty -= Number(dupPos.qty || 0);
          closedIds.push(dupPos.id);
        }
      };
      if (typeof db.transaction === 'function') db.transaction(runDupCleanup)();
      else runDupCleanup();

      if (closedIds.length > 0) {
        const detail = `[${code}] 중복 OPEN TOSS_SYNC 포지션 ${closedIds.length}건 자동 정리 완료 (실계좌 ${bHold.qty}주 정합성 복구)`;
        mismatches.push({ type: 'DUPLICATE_TOSS_SYNC_CLEANUP', stockCode: code, botId: posList[0].bot_id, detail });
        logRiskGuardEvent(db, {
          eventType: 'RECONCILE_MISMATCH',
          botId: posList[0].bot_id,
          stockCode: code,
          ruleCode: 'DUPLICATE_TOSS_SYNC_CLEANUP',
          reason: detail,
          payload: { closedPositionIds: closedIds, brokerQty: bHold.qty },
          nowIso,
        });
      } else {
        const detail = `[${code}] 중복 OPEN 포지션(${posList.length}건, 합산 ${totalLocalQty}주) vs 토스 실계좌 ${bHold.qty}주 수량 불일치 감지`;
        mismatches.push({ type: 'DUPLICATE_QTY_MISMATCH', stockCode: code, botId: posList[0].bot_id, detail });
        logRiskGuardEvent(db, {
          eventType: 'RECONCILE_MISMATCH',
          botId: posList[0].bot_id,
          stockCode: code,
          ruleCode: 'DUPLICATE_QTY_MISMATCH',
          reason: detail,
          payload: { positionIds: posList.map((p) => p.id), totalLocalQty, brokerQty: bHold.qty },
          nowIso,
        });
      }
    }
  }

  // [Antigravity-Comment] 토스 실계좌에는 보유 중이나 로컬 DB에 등록되지 않은 미추적 보유 종목 탐지
  for (const [code, bHold] of brokerHoldingMap.entries()) {
    if (!localMap.has(code)) {
      const detail = `토스 실계좌 보유 종목 [${code}] (${bHold.qty}주)이 로컬 DB bot_positions에 미등록 상태`;
      mismatches.push({ type: 'UNTRACKED_BROKER_HOLDING', stockCode: code, detail });
      logRiskGuardEvent(db, {
        eventType: 'RECONCILE_MISMATCH',
        stockCode: code,
        ruleCode: 'UNTRACKED_BROKER_HOLDING',
        reason: detail,
        payload: { brokerQty: bHold.qty, avgBuyPrice: bHold.avgBuyPrice },
        nowIso,
      });
    }
  }

  // 강제 잔고 갱신으로 실계좌 상태가 확정되었으므로 RECONCILE_REQUIRED 잠금 해제
  const clearedReconcileLocks = [];
  for (const sym of Array.from(reconcileLocks.keys())) {
    clearSymbolReconcileRequired(sym, { db });
    clearedReconcileLocks.push(sym);
  }
  try {
    const dbRecRows = db.prepare("SELECT stock_code FROM symbol_cooldowns WHERE reason LIKE 'RECONCILE_REQUIRED%'").all();
    for (const r of dbRecRows) {
      clearSymbolReconcileRequired(r.stock_code, { db });
      if (!clearedReconcileLocks.includes(r.stock_code)) clearedReconcileLocks.push(r.stock_code);
    }
  } catch (_) {}

  // 실계좌 보유·로컬 원장이 모두 대사된 시점에 잔류 LEDGER_SYNC_FAILED 매수 인텐트 영구 차단 해소
  // (단, 브로커에 보유 중이나 로컬 미등록 상태는 원장 복원이 필요하므로 차단을 유지)
  const clearedLedgerSyncIntents = [];
  try {
    const failedBuyIntents = db.prepare(`
      SELECT client_order_id, bot_id, symbol, created_at, updated_at
      FROM order_intents
      WHERE side = 'BUY' AND status = 'LEDGER_SYNC_FAILED'
    `).all();
    for (const it of failedBuyIntents) {
      const sym = String(it.symbol || '').trim();
      const inLocal = localMap.has(sym);
      const inBroker = brokerHoldingMap.has(sym);
      const refMs = Date.parse(it.updated_at || it.created_at || '');
      const agedEnough = !Number.isFinite(refMs) || (nowMs - refMs) >= 120000;
      if (inLocal || (!inBroker && agedEnough)) {
        updateOrderIntentStatus(db, it.client_order_id, {
          status: 'CONFIRMED',
          errorMsg: inLocal
            ? '실계좌 대사: 로컬 포지션 동기화 확인으로 원장 미동기화 잠금 해소'
            : '실계좌 대사: 브로커 미보유 확인으로 원장 미동기화 잠금 해소',
          nowIso,
        });
        clearedLedgerSyncIntents.push({ clientOrderId: it.client_order_id, symbol: sym });
        logRiskGuardEvent(db, {
          eventType: 'RECONCILE_CLEARED',
          botId: it.bot_id,
          stockCode: sym,
          ruleCode: 'LEDGER_SYNC_FAILED_CLEARED',
          reason: `[${sym}] 실계좌 대사 후 잔류 LEDGER_SYNC_FAILED 매수 잠금 해제`,
          payload: { clientOrderId: it.client_order_id, inLocal, inBroker },
          nowIso,
        });
      }
    }
  } catch (_) {}

  if (mismatches.length > 0 && typeof onReconciled === 'function') {
    try {
      await onReconciled(db, balance, mismatches);
    } catch (_) {}
  }

  return {
    success: true,
    reconciledAt: nowIso,
    brokerHoldingsCount: brokerHoldingMap.size,
    localOpenCount: localOpen.length,
    mismatches,
    clearedReconcileLocks,
    clearedLedgerSyncIntents,
    message: mismatches.length > 0
      ? `실계좌 원장 대사 완료: 불일치 ${mismatches.length}건 탐지 및 동기화`
      : `실계좌 원장 대사 완료: 불일치 0건 (보유 ${brokerHoldingMap.size}종목 일치)`,
  };
}

// ============================================================================
// [Antigravity-Comment] 방화벽 종합 상태 조회 (GET /api/risk-guard/status)
// ============================================================================
/**
 * [Antigravity-Comment]
 * 대시보드/모니터링 UI가 방화벽의 현재 전체 상태를 한 번에 조회할 수 있도록 종합 스냅샷을 반환합니다.
 * - 포함 항목: 방화벽 설정, 킬스위치 상태·손익, 당일 실전 주문 횟수, 연속 에러 수, 활성 In-Flight 락, 활성 쿨다운/대사 잠금, 최근 감사 로그 20건.
 * - 조회 시 만료된 In-Flight 락과 만료된 DB 쿨다운 행을 함께 정리합니다.
 * @param {object} [options] DB 핸들, 토스 잔고 스냅샷, 기준 시각
 * @returns {object} 방화벽 종합 상태 객체
 */
export function getRiskGuardStatus({ db = getDb(), tossBal = null, nowIso = new Date().toISOString() } = {}) {
  const nowMs = Date.parse(nowIso) || Date.now();
  cleanupExpiredInFlightLocks(nowMs);

  const settings = getGuardSettings(db);
  const ks = isKillSwitchActive(db, nowIso);
  const metrics = computeDailyRealPnlAndCount(db, { tossBal, nowIso });

  // 활성 쿨다운 및 대사 잠금 종목 조회 (만료 항목 자동 정리)
  const activeCooldowns = [];
  if (db) {
    try {
      const rows = db.prepare('SELECT * FROM symbol_cooldowns ORDER BY expires_at ASC').all();
      for (const r of rows) {
        const expMs = Date.parse(r.expires_at || '');
        if (!Number.isFinite(expMs) || expMs <= nowMs) {
          db.prepare('DELETE FROM symbol_cooldowns WHERE stock_code = ?').run(r.stock_code);
          continue;
        }
        const reasonStr = String(r.reason || '');
        activeCooldowns.push({
          stockCode: r.stock_code,
          reason: reasonStr,
          triggerBotId: r.trigger_bot_id || '',
          expiresAt: r.expires_at,
          remainingMin: Math.max(1, Math.ceil((expMs - nowMs) / 60000)),
          type: reasonStr.startsWith('RECONCILE_REQUIRED')
            ? 'RECONCILE_REQUIRED'
            : (/stoploss|손절|칼손절/i.test(reasonStr) ? 'STOPLOSS_COOLDOWN' : 'EXIT_COOLDOWN'),
        });
      }
    } catch (_) {}
  }

  // 최근 차단/감사 로그 20건 조회
  let recentLogs = [];
  if (db) {
    try {
      recentLogs = db.prepare(`
        SELECT id, event_type, bot_id, stock_code, side, rule_code, reason, payload_json, created_at
        FROM risk_guard_logs
        ORDER BY id DESC
        LIMIT 20
      `).all();
    } catch (_) {}
  }

  const activeInFlightLocks = Array.from(pendingOrders.values()).map((e) => ({
    stockCode: e.stockCode,
    side: e.side,
    botId: e.botId,
    clientOrderId: e.clientOrderId,
    expiresAt: new Date(e.expiresAtMs).toISOString(),
  }));

  return {
    settings,
    killSwitch: {
      active: ks.active,
      reason: ks.reason,
      activatedAt: ks.activatedAt,
      limitPct: settings.guard_daily_loss_limit_pct,
      dailyRealizedPnl: metrics.dailyRealizedPnl,
      unrealizedPnl: metrics.unrealizedPnl,
      dailyPnlKrw: metrics.dailyPnlKrw,
      dailyPnlPct: metrics.dailyPnlPct,
      baseBudgetKrw: metrics.baseBudgetKrw,
      openPositionsCount: metrics.openPositionsCount,
    },
    todayRealOrderCount: metrics.todayRealOrderCount,
    maxDailyRealOrders: settings.guard_max_daily_real_orders,
    consecutiveOrderErrors,
    maxConsecutiveErrors: settings.guard_max_consecutive_errors,
    activeInFlightLocks,
    activeCooldowns,
    recentLogs,
    checkedAt: nowIso,
  };
}
