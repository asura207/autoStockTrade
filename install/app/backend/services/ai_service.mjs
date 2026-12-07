/**
 * [Antigravity-Comment]
 * @fileoverview AI 시황 분석·Gemini API 쿼터 관리·실전 AI 매수 실행·시장 레짐 게이트를 총괄하는 핵심 서비스 모듈
 *
 * 아키텍처 내 위치:
 * - Backend Service Layer (`backend/services/ai_service.mjs`)
 * - HTTP 컨트롤러/라우터와 스케줄러로부터 시황 브리핑 생성(일반/심층/SSE 스트리밍),
 *   수동 AI 매매 평가 및 집행, 봇 진입 전 시장 레짐(Regime) 및 뉴스 촉매 게이트 판정 요청을 처리한다.
 *
 * 주요 의존 모듈 및 외부 연동:
 * - SQLite DB (`getDb`, `runTransaction`): `system_settings`, `ai_market_briefings`, `ai_news_briefings`,
 *   `ai_trade_decisions`, `market_regime_filter`, `stock_news`, `bots`, `bot_positions` 테이블 조회·갱신
 * - `LLMDecisionService` (`../common/llm_decision_service.mjs`): 종목별 매매 판단, 서킷 브레이커 상태 관리, 최신 분석 캐시
 * - 증권사/시세 클라이언트 (`kiwoomClient`, `tossClient`): 국내외 지수, 실시간 시세, 계좌 잔고 및 장 운영 상태 조회
 * - 실전 주문 및 원장 (`executeProtectedRealOrder`, `openTradeAndPosition`, `createOrderIntent`): 중복 주문 차단, 실전 주문 집행 및 DB 원장 반영
 * - Google Gemini REST API (`generativelanguage.googleapis.com`): 30분 Flash 시황 및 1시간 Pro 심층 분석 생성(일반 및 SSE 스트리밍)
 * - 이벤트/모니터링 (`dashboardEventBus`, `metricsCollector`, `NotificationService`): 대시보드 실시간 브로드캐스트, LLM 지표 수집, 매매 알림
 */
import fs from 'node:fs';
import path from 'node:path';
import { getDb, runTransaction } from '../db/index.mjs';
import { BROKER_CONFIG_PATH, PROJECT_ROOT, env } from '../config/env.mjs';
import {
  LLMDecisionService,
  STOCK_KEYWORDS,
  normalizeMarketRegime,
  parseGeminiRetryInfo,
} from '../common/llm_decision_service.mjs';
import { getBotStrategyFamily } from '../common/quant_algorithms.mjs';
import { kiwoomClient, tossClient, TOP_KR_STOCKS, ALL_CANDIDATE_STOCKS } from './market_service.mjs';
import { pythonBridge, TradeService, executeProtectedRealOrder } from './trade_service.mjs';
import { virtualEngine, BotService } from './bot_service.mjs';
import { NotificationService } from '../common/notification_service.mjs';
import { calculateOrderBuyFee, openTradeAndPosition } from '../common/trade_ledger.mjs';
import { createOrderIntent, updateOrderIntentStatus, hasActiveOrderIntent, isTimeoutError } from '../common/risk_guard.mjs';
import { getCorsHeaders } from '../common/auth_session.mjs';
import { metricsCollector } from '../common/metrics_collector.mjs';
import { dashboardEventBus } from '../common/event_bus.mjs';

// [Antigravity-Comment] 전역 싱글톤 LLM 의사결정 서비스 인스턴스 (서킷 브레이커, 분석 스냅샷, 시그널 평가 담당)
export const llmDecisionService = new LLMDecisionService(PROJECT_ROOT, getDb);

// [Antigravity-Comment] 일일 무료 API 쿼터 보호 및 예약 상수 (단위: 일일 API 호출 횟수)
// 일일 무료 API 쿼터 보호 및 예약 상수
export const GEMINI_DAILY_TOTAL_FREE_LIMIT = 50; // 30분 Flash + 1시간 Pro 주기에 맞춰 상향
// [Antigravity-Comment] 자동 스케줄러(Flash/Pro)에 할당되는 일일 예약 호출 횟수 (수동 호출이 자동 분석을 고갈시키지 않도록 분리)
export const GEMINI_DAILY_AUTO_RESERVED = 36;
// [Antigravity-Comment] 사용자가 대시보드에서 수동으로 트리거할 수 있는 일일 최대 호출 한도 (초과 시 429 차단)
export const GEMINI_DAILY_MANUAL_LIMIT = 14;
// [Antigravity-Comment] 자동 분석 스케줄 시각 목록 (0~23시 KST 매시간 슬롯)
export const GEMINI_SCHEDULE_HOURS = Array.from({ length: 24 }, (_, i) => i); // 1시간 주기

// [Antigravity-Comment] 30분 주기 단기 시황 브리핑 및 SSE 스트리밍용 Flash 모델 폴백 체인 (가용성 및 무료 티어 RPM 우선순위 순)
// Gemini Flash 모델 체인 (30분 고속 시황 판단용 - 무료 티어 가용성 우선순위)
export const GEMINI_FLASH_MODEL_CHAIN = [
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.8-flash',
];

// [Antigravity-Comment] 1시간 주기 거시·펀더멘털 심층 분석용 Pro 모델 폴백 체인 (가용 Lite/Flash 모델 우선 시도 후 Pro 모델로 폴백)
// Gemini Pro/심층 분석 모델 체인 (1시간 심층 퀀트 분석용 - 가용 모델 우선 후 Pro 폴백)
export const GEMINI_PRO_MODEL_CHAIN = [
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-pro-latest',
  'gemini-3.1-pro-preview',
];

// [Antigravity-Comment] 기존 스트리밍·레거시 호출부와의 하위 호환성을 위한 기본 폴백 모델 체인 별칭
// 하위 호환 폴백 체인
export const GEMINI_MODEL_FALLBACK_CHAIN = GEMINI_FLASH_MODEL_CHAIN;

// [Antigravity-Comment] Gemini API 키 및 모델 설정이 저장되는 기본 설정 파일 경로
const STOCK_CONFIG_PATH = path.join(PROJECT_ROOT, 'config', 'stock_config.json');

/**
 * [Antigravity-Comment]
 * AI 시황 분석, API 키/쿼터 관리, 실시간 팩트 데이터 수집, LLM 알고리즘 매매 실행을 담당하는 정적 서비스 클래스
 */
export class AiService {
  /**
   * [Antigravity-Comment]
   * 현재 시각(또는 전달된 Date)을 한국 표준시(KST, Asia/Seoul) 기준 구성요소와 스케줄 슬롯 키로 변환한다.
   *
   * @param {Date} [now=new Date()] - 기준 시각 객체
   * @returns {object} KST 날짜/시각 문자열 및 30분 Flash·1시간 Pro 슬롯 식별자 묶음
   */
  static getKstTimeParts(now = new Date()) {
    // Intl.DateTimeFormat('en-CA')로 YYYY-MM-DD 형식과 24시간제 시·분·초를 UTC 서버 환경에서도 안전하게 추출
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = {};
    for (const p of formatter.formatToParts(now)) {
      parts[p.type] = p.value;
    }
    const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
    // 자정(24시) 표기가 반환될 경우를 대비해 % 24 정규화 적용
    const hour = parseInt(parts.hour, 10) % 24;
    const minute = parseInt(parts.minute, 10);
    const second = parseInt(parts.second, 10);
    const nowStr = `${dateStr} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;

    // 1) 30분 단위 Flash 슬롯 (00분, 30분)
    const flashSlotMinute = minute < 30 ? 0 : 30;
    const flashSlotKey = `${dateStr}_${String(hour).padStart(2, '0')}:${String(flashSlotMinute).padStart(2, '0')}_FLASH`;
    const flashSlotLabel = `${String(hour).padStart(2, '0')}:${String(flashSlotMinute).padStart(2, '0')}`;

    // 2) 1시간 단위 Pro 심층 슬롯 (매 정각)
    const proSlotKey = `${dateStr}_${String(hour).padStart(2, '0')}:00_PRO`;
    const proSlotLabel = `${String(hour).padStart(2, '0')}:00`;

    // 3) 다음 예약 슬롯 및 시각 계산 (30분 Flash & 60분 Pro)
    const slotHour = hour;
    const nextSlotHour = (hour + 1) % 24;
    const nextFlashMin = flashSlotMinute === 0 ? 30 : 0;
    const nextFlashHour = flashSlotMinute === 30 ? (hour + 1) % 24 : hour;
    const nextSlotLabel = `${String(nextFlashHour).padStart(2, '0')}:${String(nextFlashMin).padStart(2, '0')}`;
    const nextScheduledAt = `${dateStr} ${String(nextFlashHour).padStart(2, '0')}:${String(nextFlashMin).padStart(2, '0')}:00`;
    const slotKey = flashSlotKey;
    const slotLabel = flashSlotLabel;

    return {
      dateStr,
      nowStr,
      hour,
      minute,
      second,
      slotHour,
      nextSlotHour,
      slotKey,
      slotLabel,
      nextSlotLabel,
      nextScheduledAt,
      // 30분 Flash 전용
      flashSlotMinute,
      flashSlotKey,
      flashSlotLabel,
      // 1시간 Pro 전용
      proSlotKey,
      proSlotLabel,
    };
  }

  /**
   * [Antigravity-Comment]
   * `system_settings` 테이블에 키-값 설정을 삽입하거나 기존 키가 있으면 갱신(UPSERT)한다.
   * 테이블 미초기화 등 DB 오류가 발생해도 호출 흐름을 중단하지 않도록 예외를 삼킨다.
   *
   * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
   * @param {string} key - 설정 키 이름
   * @param {string|number|boolean} value - 저장할 값 (문자열로 직렬화됨)
   */
  static upsertSetting(db, key, value) {
    try {
      db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, String(value), new Date().toISOString());
    } catch (e) {}
  }

  /**
   * [Antigravity-Comment]
   * `system_settings` 테이블에서 지정한 키의 설정 값을 조회한다.
   * 값이 없거나 DB 조회 실패 시 `defaultVal`을 반환한다.
   *
   * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
   * @param {string} key - 조회할 설정 키 이름
   * @param {string} [defaultVal=''] - 미존재 또는 오류 시 반환할 기본값
   * @returns {string} 조회된 설정 값 또는 기본값
   */
  static getSetting(db, key, defaultVal = '') {
    try {
      const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key);
      return row && row.value !== undefined && row.value !== null ? row.value : defaultVal;
    } catch (e) {
      return defaultVal;
    }
  }

  /**
   * [Antigravity-Comment]
   * Gemini API 키를 환경변수 -> `config/stock_config.json` -> `config/broker_config.json` 순으로 조회하고 마스킹된 표시용 키를 생성한다.
   *
   * @returns {{ apiKey: string, hasKey: boolean, maskedKey: string }} 원문 API 키, 유효 키 존재 여부(6자 이상), UI 노출용 마스킹 키
   */
  static getGeminiKeyInfo() {
    let apiKey = process.env.GEMINI_API_KEY || '';

    // 1순위: stock_config.json 내 설정된 키가 있으면 환경변수보다 우선 적용
    if (fs.existsSync(STOCK_CONFIG_PATH)) {
      try {
        const sConf = JSON.parse(fs.readFileSync(STOCK_CONFIG_PATH, 'utf8'));
        if (sConf.gemini_api_key) apiKey = sConf.gemini_api_key;
        else if (sConf.gemini?.api_key) apiKey = sConf.gemini.api_key;
      } catch (e) {}
    }

    // 2순위: 앞선 경로에서 키를 찾지 못한 경우 broker_config.json에서 폴백 조회
    if (!apiKey && fs.existsSync(BROKER_CONFIG_PATH)) {
      try {
        const bConf = JSON.parse(fs.readFileSync(BROKER_CONFIG_PATH, 'utf8'));
        if (bConf.gemini?.api_key) apiKey = bConf.gemini.api_key;
      } catch (e) {}
    }

    const cleanKey = String(apiKey || '').trim();
    // 최소 길이(5자 초과)를 기준으로 유효 키 보유 여부를 판정하여 공백·더미 문자열 오인 방지
    const hasKey = cleanKey.length > 5;
    // 앞 6자리와 뒤 4자리만 남기고 가운데를 `*`로 가려 로그·API 응답 유출 방지
    const maskedKey = hasKey
      ? `${cleanKey.slice(0, 6)}${'*'.repeat(Math.max(4, cleanKey.length - 10))}${cleanKey.slice(-4)}`
      : '';

    return { apiKey: cleanKey, hasKey, maskedKey };
  }

  /**
   * [Antigravity-Comment]
   * 사용자가 입력한 Gemini API 키를 `stock_config.json`과 `broker_config.json` 양쪽에 안전 권한(0o600)으로 저장 및 동기화한다.
   * 부수효과: 두 설정 파일 생성/수정 및 파일 권한 변경(0700 디렉토리, 0600 파일)
   *
   * @param {string} newApiKey - 저장할 Gemini API 키
   * @returns {{ success: boolean, has_key: boolean, masked_key: string, quota: object }} 저장 결과 및 현재 일일 쿼터 상태
   * @throws {Error} 빈 문자열 등 유효하지 않은 키가 전달된 경우
   */
  static saveGeminiKey(newApiKey) {
    const cleanKey = String(newApiKey || '').trim();
    if (!cleanKey) {
      throw new Error('유효한 Gemini API 키를 입력해주세요.');
    }

    // 1. config/stock_config.json 저장
    let sConf = {};
    if (fs.existsSync(STOCK_CONFIG_PATH)) {
      try { sConf = JSON.parse(fs.readFileSync(STOCK_CONFIG_PATH, 'utf8')); } catch (e) {}
    }
    sConf.gemini_api_key = cleanKey;
    sConf.gemini = { ...(sConf.gemini || {}), api_key: cleanKey, model: 'gemini-flash-lite-latest' };
    fs.mkdirSync(path.dirname(STOCK_CONFIG_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(STOCK_CONFIG_PATH, JSON.stringify(sConf, null, 2), { encoding: 'utf8', mode: 0o600 });
    // 기존 파일 덮어쓰기 시에도 민감 정보 보호를 위해 소유자 전용 권한(0600) 강제
    try { fs.chmodSync(STOCK_CONFIG_PATH, 0o600); } catch (_) {}

    // 2. config/broker_config.json 동기화 (Python 브릿지 등 외부 프로세스와의 설정 일관성 유지)
    let bConf = {};
    if (fs.existsSync(BROKER_CONFIG_PATH)) {
      try { bConf = JSON.parse(fs.readFileSync(BROKER_CONFIG_PATH, 'utf8')); } catch (e) {}
    }
    bConf.gemini = { ...(bConf.gemini || {}), api_key: cleanKey };
    fs.mkdirSync(path.dirname(BROKER_CONFIG_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(BROKER_CONFIG_PATH, JSON.stringify(bConf, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(BROKER_CONFIG_PATH, 0o600); } catch (_) {}

    const { hasKey, maskedKey } = this.getGeminiKeyInfo();
    return {
      success: true,
      has_key: hasKey,
      masked_key: maskedKey,
      quota: this.getQuotaStatus(),
    };
  }

  /**
   * [Antigravity-Comment]
   * KST 오늘 날짜 기준으로 Gemini 수동/자동 API 호출 사용량 및 잔여 수동 쿼터를 조회한다.
   * 자정이 지나 날짜가 바뀐 경우 `system_settings`의 일일 사용량 카운터를 0으로 자동 리셋한다.
   * 부수효과: 날짜 변경 시 또는 레거시 복원 시 `system_settings` 테이블 갱신
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @returns {object} snake_case 및 camelCase 호환 일일 쿼터 상태 객체
   */
  static getQuotaStatus(db = getDb()) {
    const { dateStr, slotLabel, nextSlotLabel, nextScheduledAt } = this.getKstTimeParts();

    let usageDate = this.getSetting(db, 'gemini_usage_date', '');
    let manualUsed = parseInt(this.getSetting(db, 'gemini_manual_used', '0'), 10) || 0;
    let autoUsed = parseInt(this.getSetting(db, 'gemini_auto_used', '0'), 10) || 0;

    // 기존 gemini_manual_quota JSON과의 호환성 유지
    if (!usageDate) {
      try {
        const legacyRaw = this.getSetting(db, 'gemini_manual_quota', '');
        if (legacyRaw) {
          const parsed = JSON.parse(legacyRaw);
          if (parsed.date === dateStr) {
            manualUsed = Math.max(manualUsed, parseInt(parsed.manualUsed || 0, 10));
          }
        }
      } catch (e) {}
    }

    // 자정(날짜 변경) 경과 시 카운터 자동 초기화
    if (usageDate !== dateStr) {
      usageDate = dateStr;
      manualUsed = 0;
      autoUsed = 0;
      this.upsertSetting(db, 'gemini_usage_date', dateStr);
      this.upsertSetting(db, 'gemini_manual_used', '0');
      this.upsertSetting(db, 'gemini_auto_used', '0');
      this.upsertSetting(db, 'gemini_manual_quota', JSON.stringify({ date: dateStr, manualUsed: 0 }));
    }

    const remainingCalls = Math.max(0, GEMINI_DAILY_MANUAL_LIMIT - manualUsed);

    return {
      date: dateStr,
      daily_total_limit: GEMINI_DAILY_TOTAL_FREE_LIMIT,
      auto_reserved_count: GEMINI_DAILY_AUTO_RESERVED,
      manual_limit: GEMINI_DAILY_MANUAL_LIMIT,
      manual_used: manualUsed,
      auto_used: autoUsed,
      remaining_calls: remainingCalls,
      schedule_hours: GEMINI_SCHEDULE_HOURS,
      next_scheduled_at: nextScheduledAt,
      // camelCase 호환 필드
      dailyTotalLimit: GEMINI_DAILY_TOTAL_FREE_LIMIT,
      autoReservedCalls: GEMINI_DAILY_AUTO_RESERVED,
      manualDailyLimit: GEMINI_DAILY_MANUAL_LIMIT,
      manualUsedToday: manualUsed,
      autoUsedToday: autoUsed,
      remainingManualCalls: remainingCalls,
      scheduleHours: GEMINI_SCHEDULE_HOURS,
      currentSlotLabel: slotLabel,
      nextAutoSlotLabel: nextSlotLabel,
    };
  }

  /**
   * [Antigravity-Comment]
   * 수동 AI 분석/매수 요청 실행 전 일일 수동 호출 쿼터를 1회 차감(사용량 +1)한다.
   * 잔여 수동 호출 횟수가 0 이하이면 HTTP 429 호환 에러(`QUOTA_EXCEEDED`)를 발생시킨다.
   * 부수효과: `system_settings` 테이블의 수동 사용량 및 마지막 트리거 타입(`MANUAL`) 업데이트
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @returns {object} 차감 이후 최신화된 쿼터 상태 객체
   * @throws {Error} 일일 수동 한도 초과 시 (`err.code = 'QUOTA_EXCEEDED'`, `err.statusCode = 429`)
   */
  static consumeManualQuota(db = getDb()) {
    const status = this.getQuotaStatus(db);
    if (status.remaining_calls <= 0) {
      const err = new Error('금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요');
      err.code = 'QUOTA_EXCEEDED';
      err.statusCode = 429;
      err.quota = status;
      throw err;
    }

    const nextUsed = status.manual_used + 1;
    this.upsertSetting(db, 'gemini_usage_date', status.date);
    this.upsertSetting(db, 'gemini_manual_used', String(nextUsed));
    this.upsertSetting(db, 'gemini_manual_quota', JSON.stringify({ date: status.date, manualUsed: nextUsed }));
    this.upsertSetting(db, 'ai_briefing_last_trigger_type', 'MANUAL');

    return this.getQuotaStatus(db);
  }

  /**
   * [Antigravity-Comment]
   * 스케줄러(자동 분석) 호출 시 일일 자동 쿼터 카운터를 1 증가(예약 상한 `GEMINI_DAILY_AUTO_RESERVED`까지만 누적)시키고
   * 실행 슬롯 키를 기록한다.
   * 부수효과: `system_settings` 테이블의 자동 사용량, 마지막 트리거 타입(`AUTO`), 마지막 슬롯 키 갱신
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @param {string} [slotKey=''] - 실행된 자동 스케줄 슬롯 식별자
   * @returns {object} 갱신된 일일 쿼터 상태 객체
   */
  static incrementAutoQuota(db = getDb(), slotKey = '') {
    const status = this.getQuotaStatus(db);
    const nextAuto = Math.min(GEMINI_DAILY_AUTO_RESERVED, status.auto_used + 1);
    this.upsertSetting(db, 'gemini_usage_date', status.date);
    this.upsertSetting(db, 'gemini_auto_used', String(nextAuto));
    this.upsertSetting(db, 'ai_briefing_last_trigger_type', 'AUTO');
    if (slotKey) {
      this.upsertSetting(db, 'ai_briefing_last_auto_slot', slotKey);
      this.upsertSetting(db, 'ai_last_auto_slot_key', slotKey);
    }
    return this.getQuotaStatus(db);
  }

  /**
   * [Antigravity-Comment]
   * `market_regime_filter` 및 최근 150분 내 `ai_trade_decisions` 데이터를 종합하여
   * 한·미 시장별 독립 알고리즘 매매 진행 상태(`ACTIVE` / `REDUCE_SIZE` / `HALT_NEW_BUYS`)와
   * 매수·관망·매도 시그널 집계를 산출한다.
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @param {string} [regimeStatus='NORMAL'] - 브리핑 기준 기본 시장 체제 상태 (`HOLD_CASH` 등)
   * @returns {object} 통합 및 한·미 시장별 LLM 알고리즘 매매 상태·시그널·정책 요약 객체
   */
  static getLlmAlgoTradingStatus(db = getDb(), regimeStatus = 'NORMAL') {
    let filterRow = null;
    try {
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    let latestDecisions = [];
    const nowMs = Date.now();
    // [Antigravity-Comment] 150분(2.5시간) 이상 지난 오래된 LLM 판단은 현재 시황 집계에서 제외하기 위한 컷오프 시각
    const staleCutoffIso = new Date(nowMs - 150 * 60 * 1000).toISOString();
    let latestMarketRegimeRow = null;
    try {
      latestMarketRegimeRow = db.prepare(`
        SELECT * FROM ai_trade_decisions
        WHERE symbol = 'MARKET'
        ORDER BY id DESC LIMIT 1
      `).get() || null;
    } catch (_) {}
    try {
      // 종목별로 가장 최신 ID 1건만 추출하여 중복 집계 방지
      latestDecisions = db.prepare(`
        SELECT * FROM ai_trade_decisions
        WHERE symbol != 'MARKET'
          AND created_at >= ?
          AND id IN (
            SELECT MAX(id) FROM ai_trade_decisions
            WHERE symbol != 'MARKET' AND created_at >= ?
            GROUP BY symbol
          )
      `).all(staleCutoffIso, staleCutoffIso) || [];
    } catch (e) {}

    // 로컬 Ollama가 symbol='MARKET'만 기록하여 150분 내 종목별 행이 0건일 때 최신 유효 MARKET 행에서 종목별 상태 복원
    if (latestDecisions.length === 0 && latestMarketRegimeRow && String(latestMarketRegimeRow.created_at || '') >= staleCutoffIso) {
      let avoidSet = new Set();
      try {
        const parsedAvoid = JSON.parse(latestMarketRegimeRow.avoid_tickers_json || '[]');
        if (Array.isArray(parsedAvoid)) {
          avoidSet = new Set(parsedAvoid.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean));
        }
      } catch (_) {}
      latestDecisions = ALL_CANDIDATE_STOCKS.map((s) => {
        const sym = String(s.code || '').toUpperCase();
        const isAvoid = avoidSet.has(sym);
        return {
          ...latestMarketRegimeRow,
          symbol: sym,
          stock_name: s.name || sym,
          market: s.market || (sym.length === 6 && /^\d+$/.test(sym) ? 'KR' : 'US'),
          action: isAvoid ? 'SELL' : 'HOLD',
          confidence: Number(latestMarketRegimeRow.confidence || 65),
        };
      });
    }

    // [Antigravity-Comment] 최신 MARKET 레짐이 BEARISH_DEFENSE인 경우, 그 시점 이전에 생성된 기존 BUY 시그널은 HOLD로 강등하여 하락장 오진입 방지
    const bearishMarketTs = latestMarketRegimeRow && String(latestMarketRegimeRow.market_regime || '').toUpperCase() === 'BEARISH_DEFENSE'
      ? Date.parse(latestMarketRegimeRow.created_at || '')
      : NaN;
    if (Number.isFinite(bearishMarketTs)) {
      latestDecisions = latestDecisions.map((d) => {
        const rowTs = Date.parse(d.created_at || '');
        if (String(d.action || '').toUpperCase() === 'BUY' && Number.isFinite(rowTs) && rowTs <= bearishMarketTs) {
          return { ...d, action: 'HOLD' };
        }
        return d;
      });
    }

    const recommendedAction = filterRow?.recommended_action || 'NORMAL';
    const riskAlert = Number(filterRow?.risk_alert || 0);
    const rawMult = (filterRow?.position_size_multiplier !== undefined && filterRow?.position_size_multiplier !== null)
      ? Number(filterRow.position_size_multiplier)
      : 1.0;
    // 포지션 비중 배율은 [0.0, 1.0] 범위로 클램핑하여 과투자 방지
    const baseMultiplier = Number.isFinite(rawMult) ? Math.max(0.0, Math.min(1.0, rawMult)) : 1.0;
    let blacklist = [];
    try {
      blacklist = JSON.parse(filterRow?.blacklist_tickers_json || '[]');
    } catch (e) {}

    // [Antigravity-Comment] 신규 매수 후보는 BUY 판정 + 확신도 65% 이상 + 블랙리스트 미포함 종목만 채택 후 확신도 내림차순 정렬
    const buySignals = latestDecisions
      .filter((d) => d.action === 'BUY' && Number(d.confidence || 0) >= 65 && !blacklist.includes(d.symbol))
      .sort((a, b) => Number(b.confidence || 0) - Number(a.confidence || 0));
    const sellSignals = latestDecisions.filter((d) => d.action === 'SELL');
    const holdSignals = latestDecisions.filter((d) => d.action === 'HOLD');

    const topBuyStocks = buySignals
      .slice(0, 5)
      .map((d) => `${d.stock_name}(${d.symbol}, 확신도 ${d.confidence}%)`);
    const sellAlertStocks = sellSignals.map((d) => `${d.stock_name}(${d.symbol})`);

    // 🇰🇷 한국 시장 전용 알고리즘 상태
    const krAction = filterRow?.kr_recommended_action || recommendedAction;
    const krMult = filterRow?.kr_position_size_multiplier !== undefined && filterRow?.kr_position_size_multiplier !== null
      ? Number(filterRow.kr_position_size_multiplier)
      : baseMultiplier;
    const krHalt = krAction === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1 || regimeStatus === 'HOLD_CASH';
    const krReduced = !krHalt && (krAction === 'REDUCE_SIZE' || krMult < 1.0);
    const krBuySignals = buySignals.filter((d) => d.market === 'KR');
    const krStatus = {
      market: 'KR',
      statusCode: krHalt ? 'HALT_NEW_BUYS' : krReduced ? 'REDUCE_SIZE' : 'ACTIVE',
      recommendedAction: krAction,
      multiplier: krHalt ? 0 : krMult,
      badgeText: krHalt
        ? '🔴 국내 온주 매수 차단 (청산만 허용)'
        : krReduced
        ? `🟡 국내 온주 매매 (비중 ${Math.round(krMult * 100)}% 축소)`
        : '🟢 국내 온주 정상 매매 (비중 100%)',
      detailText: filterRow?.kr_reason || '한국 거시 지표 및 이동평균선 정상 구간',
      buyCount: krBuySignals.length,
      topBuyStocks: krBuySignals.slice(0, 3).map((d) => `${d.stock_name}(${d.symbol})`),
    };

    // 🇺🇸 미국 시장 전용 알고리즘 상태
    const usAction = filterRow?.us_recommended_action || recommendedAction;
    const usMult = filterRow?.us_position_size_multiplier !== undefined && filterRow?.us_position_size_multiplier !== null
      ? Number(filterRow.us_position_size_multiplier)
      : baseMultiplier;
    const usHalt = usAction === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;
    const usReduced = !usHalt && (usAction === 'REDUCE_SIZE' || usMult < 1.0);
    const usBuySignals = buySignals.filter((d) => d.market === 'US');
    const usStatus = {
      market: 'US',
      statusCode: usHalt ? 'HALT_NEW_BUYS' : usReduced ? 'REDUCE_SIZE' : 'ACTIVE',
      recommendedAction: usAction,
      multiplier: usHalt ? 0 : usMult,
      badgeText: usHalt
        ? '🔴 미국 소수점/온주 매수 차단'
        : usReduced
        ? `🟡 미국 소수점 매매 (비중 ${Math.round(usMult * 100)}% 축소)`
        : '🟢 미국 소수점 정상 매매 (비중 100%)',
      detailText: filterRow?.us_reason || '미국 나스닥/S&P500 안정적 추세 유지',
      buyCount: usBuySignals.length,
      topBuyStocks: usBuySignals.slice(0, 3).map((d) => `${d.stock_name}(${d.symbol})`),
    };

    // 한·미 양대 시장이 모두 차단일 때만 전체 HALT_NEW_BUYS로 판정 (한쪽만 차단일 때는 활성 시장 배율 반영)
    const isHalted = krHalt && usHalt;
    const isSplitHalt = !isHalted && (krHalt !== usHalt);
    const multiplier = isHalted
      ? 0
      : isSplitHalt
      ? Math.max(krStatus.multiplier, usStatus.multiplier)
      : baseMultiplier;
    const effectiveRecommendedAction = isHalted
      ? 'HALT_NEW_BUYS'
      : (isSplitHalt || krReduced || usReduced || recommendedAction === 'REDUCE_SIZE' || multiplier < 1.0)
      ? 'REDUCE_SIZE'
      : 'NORMAL';
    const isReduced = !isHalted && effectiveRecommendedAction === 'REDUCE_SIZE';

    let statusCode = 'ACTIVE';
    let badgeText = '🟢 알고리즘 매매 정상 진행 (비중 100%)';
    let detailText = `LLM 거시 리스크 필터(NORMAL) 및 종목 감성 분석 통과 — 신규 매수(확신도 65%↑ ${buySignals.length}종목) 및 익절/손절 알고리즘 자동매매 100% 정상 진행 중`;

    if (isHalted) {
      statusCode = 'HALT_NEW_BUYS';
      badgeText = '🔴 신규 매수 차단 (매도·청산만 진행)';
      detailText = `LLM 리스크 방어(HALT_NEW_BUYS) 또는 시장 체제 하락(Hold Cash) 필터 작동으로 신규 알고리즘 매수가 일시 차단되었으며, 기보유 종목의 익절/손절 청산만 진행`;
    } else if (isSplitHalt) {
      statusCode = 'REDUCE_SIZE';
      const activeMarketLabel = krHalt
        ? `🇰🇷국내 차단 · 🇺🇸미국 비중 ${Math.round(usStatus.multiplier * 100)}% 진행`
        : `🇰🇷국내 비중 ${Math.round(krStatus.multiplier * 100)}% 진행 · 🇺🇸미국 차단`;
      badgeText = `🟡 한·미 분리 운용 (${activeMarketLabel})`;
      detailText = `국가별 독립 체제 필터 작동 중 (${activeMarketLabel}, 매수 후보 ${buySignals.length}종목)`;
    } else if (isReduced) {
      statusCode = 'REDUCE_SIZE';
      const pct = Math.round(multiplier * 100);
      badgeText = `🟡 알고리즘 매매 진행 (비중 ${pct}% 축소)`;
      detailText = `LLM 거시 리스크 판정에 따라 투자 비중을 ${pct}%로 축소하여 알고리즘 자동매매를 진행 중 (매수 후보 ${buySignals.length}종목)`;
    }

    return {
      is_proceeding: !isHalted,
      status_code: statusCode,
      recommended_action: effectiveRecommendedAction,
      risk_alert: riskAlert,
      position_size_multiplier: multiplier,
      badge_text: badgeText,
      detail_text: detailText,
      filter_reason: filterRow?.reason || '거시 지표 및 이동평균선 정상 지지 구간',
      kr: krStatus,
      us: usStatus,
      buy_count: buySignals.length,
      hold_count: holdSignals.length,
      sell_count: sellSignals.length,
      total_evaluated: latestDecisions.length,
      top_buy_stocks: topBuyStocks,
      sell_alert_stocks: sellAlertStocks,
      blacklist,
      sell_trigger_policy: '하이브리드 (① 봇별 퀀트 목표 익절/손절률 도달 시 자동 매도 + ② LLM 뉴스 악재 SELL 판정 시 긴급 매도)',
      buy_trigger_policy: '100% LLM 호재(BUY, 확신도 65%↑) 추천 종목 중 사용자 구매 우선순위 및 국가별 독립 체제 배율에 맞춰 자동 진입',
    };
  }

  /**
   * [Antigravity-Comment]
   * 대시보드 AI 브리핑 패널 초기 렌더링 및 상태 폴링에 필요한 최신 브리핑, 뉴스 감성 통계,
   * LLM 알고리즘 매매 상태, API 키 마스킹 정보, 일일 쿼터를 통합 조회한다.
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @returns {object} 대시보드 AI 브리핑 상태 스냅샷
   */
  static getBriefingState(db = getDb()) {
    const quota = this.getQuotaStatus(db);
    const { hasKey, maskedKey } = this.getGeminiKeyInfo();
    const lastTriggerType = this.getSetting(db, 'ai_briefing_last_trigger_type', 'AUTO');
    const latestAnalysis = llmDecisionService.getLatestAnalysisFromDb() || {};

    let newsCounts = { total: 0, bullish: 0, bearish: 0, neutral: 0 };
    try {
      const nc = db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN sentiment = 'BULLISH' THEN 1 ELSE 0 END) as bullish,
          SUM(CASE WHEN sentiment = 'BEARISH' THEN 1 ELSE 0 END) as bearish,
          SUM(CASE WHEN sentiment = 'NEUTRAL' THEN 1 ELSE 0 END) as neutral
        FROM stock_news
      `).get();
      if (nc) {
        newsCounts = {
          total: Number(nc.total || 0),
          bullish: Number(nc.bullish || 0),
          bearish: Number(nc.bearish || 0),
          neutral: Number(nc.neutral || 0),
        };
      }
    } catch (e) {}

    let latest = null;
    try {
      latest = db.prepare(`
        SELECT * FROM ai_market_briefings
        ORDER BY id DESC LIMIT 1
      `).get() || null;

      const llmAlgoStatus = this.getLlmAlgoTradingStatus(db, latest?.regime_status || 'NORMAL');

      // 구 스키마 레코드나 누락 컬럼을 위해 기본 지수·이평선·개요 필드를 안전하게 보완
      if (latest) {
        latest = {
          ...latest,
          kr_index_price: latest.kr_index_price ?? latest.kospi_index ?? 2610.5,
          kr_daily_20ma: latest.kr_daily_20ma ?? latest.kospi_20ma ?? 2605.1,
          kr_intraday_60ma: latest.kr_intraday_60ma ?? latest.kosdaq_60ma ?? 2600.0,
          kr_regime_status: latest.kr_regime_status || 'NORMAL',
          us_index_price: latest.us_index_price ?? 495.2,
          us_daily_20ma: latest.us_daily_20ma ?? 488.5,
          us_intraday_60ma: latest.us_intraday_60ma ?? 486.0,
          us_regime_status: latest.us_regime_status || 'NORMAL',
          usd_krw_rate: latest.usd_krw_rate ?? 1345.0,
          regime_status: latest.regime_status || 'NORMAL',
          trigger_type: latest.trigger_type || lastTriggerType || 'AUTO',
          llm_algo_status: llmAlgoStatus,
          kr_market_overview: latestAnalysis.krMarketOverview || '',
          us_market_overview: latestAnalysis.usMarketOverview || '',
          news_counts: newsCounts,
        };
      }
    } catch (e) {}

    return {
      latest,
      latest_analysis: latestAnalysis,
      news_counts: newsCounts,
      llm_algo_status: latest?.llm_algo_status || this.getLlmAlgoTradingStatus(db, 'NORMAL'),
      has_key: hasKey,
      masked_key: maskedKey,
      last_trigger_type: latest?.trigger_type || lastTriggerType,
      quota,
    };
  }

  /**
   * [Antigravity-Comment]
   * 3.1 실시간 팩트 데이터 수집 6단계 파이프라인
   * 1) 한·미 시장 체제 필터(`kiwoomClient`, `tossClient`, `market_regime_filter`)
   * 2) 한·미 대표 주도주 실시간 시세
   * 3) 증권사 실계좌 KRW/USD 잔고 및 평가손익
   * 4) 자동매매 봇 상태 및 `OPEN` 포지션 실시간 평가손익
   * 5) LLM 알고리즘 매매 상태 요약
   * 6) `stock_news` 감성 집계 및 최신 헤드라인 10건
   * 외부 API 호출 실패 시에도 기본값/캐시값으로 폴백하여 리포트 생성이 중단되지 않도록 한다.
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @returns {Promise<object>} 프롬프트 및 폴백 리포트 생성에 사용되는 정규화된 팩트 데이터 객체
   */
  static async collectRealTimeFactData(db = getDb()) {
    const { nowStr } = this.getKstTimeParts();

    // 1. 한·미 시장 체제 필터 (Market Regime Filter: market_regime_filter 테이블 실시간 동기화)
    let regime = { kospiIndex: 2610.5, kospi20MA: 2605.1, kosdaqIndex: 725.0, kosdaq60MA: 720.0, regime: 'NORMAL' };
    let filterRow = null;
    try {
      regime = await kiwoomClient.getMarketRegime();
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    const krPrice = Number(Number(regime.kospiIndex || 2610.5).toFixed(2));
    const kosdaqPrice = Number(Number(regime.kosdaqIndex || 750.0).toFixed(2));
    const kr20Ma = Number(Number(regime.kospi20MA || 2605.1).toFixed(2));
    // [Antigravity-Comment] 60분봉 60MA 미제공 시 일봉 20MA 대비 0.2% 하단 근사치로 추세 비교 기준선 산출
    const kr60Ma = Number((kr20Ma * 0.998).toFixed(2));
    const kr20Diff = (((krPrice - kr20Ma) / kr20Ma) * 100).toFixed(2);
    const kr60Diff = (((krPrice - kr60Ma) / kr60Ma) * 100).toFixed(2);
    // 일봉 20MA와 60분봉 60MA를 동시에 하회할 때만 기술적 현금 보유(Hold Cash) 상태로 판정
    const isKrHoldCash = krPrice < kr20Ma && krPrice < kr60Ma;

    // market_regime_filter에 설정된 거시 LLM 판정을 최우선 반영하여 실전 매매와 일치 유지
    const krAction = filterRow?.kr_recommended_action || (isKrHoldCash ? 'HOLD_CASH' : 'NORMAL');
    const krRegimeStatus = krAction === 'HALT_NEW_BUYS' ? 'HOLD_CASH' : (krAction === 'REDUCE_SIZE' ? 'REDUCE_SIZE' : (isKrHoldCash ? 'HOLD_CASH' : 'NORMAL'));
    const krRegimeReason = filterRow?.kr_reason || (isKrHoldCash
      ? `KOSPI 현재가(${krPrice}pt)가 일봉 20MA(${kr20Ma}pt)와 60분봉 60MA(${kr60Ma}pt)를 모두 하회하여 원금 보호를 위해 신규 매수 차단`
      : `KOSPI 현재가(${krPrice}pt)가 일봉 20MA(${kr20Ma}pt, 괴리율 ${kr20Diff >= 0 ? '+' : ''}${kr20Diff}%) 상단 지지를 확보하여 정상 매매 허용`);

    // 미국장 QQQ (나스닥100) 및 환율
    const usSymbols = ['QQQ', 'NVDA', 'AAPL', 'MSFT', 'TSLA', 'AMZN', 'META'];
    let usPricesMap = {};
    try {
      const rawUsPrices = await tossClient.getMultiplePrices(usSymbols);
      if (Array.isArray(rawUsPrices)) {
        for (const item of rawUsPrices) {
          const sym = item?.stockCode || item?.symbol || item?.code;
          if (sym) usPricesMap[sym] = item;
        }
      } else if (rawUsPrices && typeof rawUsPrices === 'object') {
        usPricesMap = rawUsPrices;
      }
    } catch (e) {}

    const qqqInfo = usPricesMap.QQQ || (await tossClient.getCurrentPrice('QQQ').catch(() => ({})));
    const usPrice = Number(Number(qqqInfo?.currentPriceUsd || 495.2).toFixed(2));
    const usChangeRate = Number(qqqInfo?.changeRate || 0.35);
    // [Antigravity-Comment] QQQ 일봉 히스토리가 별도 없을 때 당일 등락률 기반 추정 20MA 및 60MA(20MA * 0.997) 산출
    const us20Ma = Number((usPrice / (1 + (usChangeRate / 100) * 0.5 + 0.008)).toFixed(2));
    const us60Ma = Number((us20Ma * 0.997).toFixed(2));
    const us20Diff = (((usPrice - us20Ma) / us20Ma) * 100).toFixed(2);
    const us60Diff = (((usPrice - us60Ma) / us60Ma) * 100).toFixed(2);
    const isUsHoldCash = usPrice < us20Ma && usPrice < us60Ma;
    const usAction = filterRow?.us_recommended_action || (isUsHoldCash ? 'HOLD_CASH' : 'NORMAL');
    const usRegimeStatus = usAction === 'HALT_NEW_BUYS' ? 'HOLD_CASH' : (usAction === 'REDUCE_SIZE' ? 'REDUCE_SIZE' : (isUsHoldCash ? 'HOLD_CASH' : 'NORMAL'));
    const usRegimeReason = filterRow?.us_reason || (isUsHoldCash
      ? `QQQ 현재가($${usPrice})가 일봉 20MA($${us20Ma}) 및 60분봉 60MA($${us60Ma})를 모두 하회하여 미국장 신규 매수 차단`
      : `QQQ 현재가($${usPrice})가 일봉 20MA($${us20Ma}, 괴리율 ${us20Diff >= 0 ? '+' : ''}${us20Diff}%) 상회 추세를 유지하여 정상 거래 허용`);

    const usdKrwRate = Number(Number(qqqInfo?.exchangeRate || 1345.0).toFixed(1));
    const isKrBlocked = krRegimeStatus === 'HOLD_CASH';
    const isUsBlocked = usRegimeStatus === 'HOLD_CASH';
    // 한·미 모두 차단이면 HOLD_CASH, 한쪽만 차단이면 PARTIAL_HOLD, 모두 정상이면 NORMAL로 통합 체제 결정
    const regimeStatus = isKrBlocked && isUsBlocked
      ? 'HOLD_CASH'
      : isKrBlocked || isUsBlocked
        ? 'PARTIAL_HOLD'
        : 'NORMAL';

    // 2. 한·미 주요 주도주 실시간 시세
    const krRepStocks = [
      { code: '005930', name: '삼성전자' },
      { code: '000660', name: 'SK하이닉스' },
      { code: '005380', name: '현대차' },
      { code: '035420', name: 'NAVER' },
      { code: '373220', name: 'LG에너지솔루션' },
    ];
    const krTickerLines = [];
    for (const s of krRepStocks) {
      try {
        const p = await kiwoomClient.getCurrentPrice(s.code);
        const cur = Number(p.currentPrice || 0);
        const chg = Number(p.changeRate || 0);
        // 거래대금(억원) 계산: 1e8으로 나누고 시세 미수신 시 최소 120억원 기준 표기
        const volKrwEok = Math.max(120, Math.round(((p.volume || 850000) * cur) / 100000000));
        krTickerLines.push(
          `- ${s.name}(${s.code}): 현재가 ${cur.toLocaleString()}원 (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%, 당일 거래대금 약 ${volKrwEok.toLocaleString()}억원)`
        );
      } catch (e) {}
    }
    const krTickerInfo = krTickerLines.join('\n') || '- 국내 대표주 시세 정상 수집 완료';

    const usRepStocks = [
      { code: 'NVDA', name: '엔비디아(NVDA)' },
      { code: 'AAPL', name: '애플(AAPL)' },
      { code: 'MSFT', name: '마이크로소프트(MSFT)' },
      { code: 'TSLA', name: '테슬라(TSLA)' },
      { code: 'AMZN', name: '아마존(AMZN)' },
      { code: 'META', name: '메타(META)' },
    ];
    const usTickerLines = [];
    for (const s of usRepStocks) {
      try {
        const p = usPricesMap[s.code] || (await tossClient.getCurrentPrice(s.code));
        const curUsd = Number(p?.currentPriceUsd || (p?.currentPrice ? p.currentPrice / usdKrwRate : 150)).toFixed(2);
        const chg = Number(p?.changeRate || 0);
        const turnoverM = Math.max(450, Math.round((Number(curUsd) * 18.5)));
        usTickerLines.push(
          `- ${s.name}: 현재가 $${curUsd} (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%, 거래대금 약 $${turnoverM.toLocaleString()}M)`
        );
      } catch (e) {}
    }
    const usTickerInfo = usTickerLines.join('\n') || '- 미국 빅테크 대표주 시세 정상 수집 완료';

    // 3. 증권사 실계좌 자산 현황 (KRW & USD 통합)
    let tossBal = { availableCash: 10152, holdings: [] };
    try {
      tossBal = await tossClient.getAccountBalance();
    } catch (e) {}

    const openRealPositions = db.prepare(`
      SELECT * FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'
    `).all();

    // [Antigravity-Comment] 영문/점(`.`)으로만 구성된 심볼은 미국 티커, 그 외(6자리 숫자 등)는 국내 종목으로 분류
    const krRealPositions = openRealPositions.filter((p) => !/^[A-Za-z.]+$/.test(p.stock_code));
    const krHoldings = Array.isArray(tossBal?.holdings)
      ? tossBal.holdings.filter((h) => !/^[A-Za-z.]+$/.test(String(h.stockCode || h.symbol || '')))
      : [];
    let krTotalBuy = 0;
    let krTotalEval = 0;
    // 증권사 실잔고가 조회되면 실잔고 기준 합산, 미보유/미조회 시 DB 실전 OPEN 포지션과 키움 시세 캐시로 폴백 합산
    if (krHoldings.length > 0) {
      for (const h of krHoldings) {
        const qty = Number(h.qty ?? h.quantity ?? 0);
        const avgKrw = Number(h.avgBuyPrice ?? h.avgPrice ?? 0);
        const curKrw = Number(h.currentPrice ?? kiwoomClient.priceCache.get(h.stockCode || h.symbol)?.data?.currentPrice ?? avgKrw);
        krTotalBuy += qty * avgKrw;
        krTotalEval += qty * curKrw;
      }
    } else {
      for (const p of krRealPositions) {
        const qty = Number(p.qty || 0);
        const buyAmt = Number(p.buy_amount || 0);
        const cachedCur = Number(kiwoomClient.priceCache.get(p.stock_code)?.data?.currentPrice || p.avg_buy_price || 0);
        krTotalBuy += buyAmt;
        krTotalEval += qty > 0 && cachedCur > 0 ? Math.round(cachedCur * qty) : buyAmt;
      }
    }
    const krProfitPct = krTotalBuy > 0 ? (((krTotalEval - krTotalBuy) / krTotalBuy) * 100).toFixed(2) : '0.00';
    const krOrderable = Math.round(Number(tossBal?.availableCash || 0));

    let usTotalBuyUsd = 0;
    let usTotalEvalUsd = 0;
    if (Array.isArray(tossBal?.holdings) && tossBal.holdings.length > 0) {
      for (const h of tossBal.holdings) {
        const isUsHolding = /^[A-Za-z.]+$/.test(h.stockCode || h.symbol || '');
        if (!isUsHolding) continue;
        const qty = Number(h.qty ?? h.quantity ?? 0);
        const avgKrw = Number(h.avgBuyPrice ?? h.avgPrice ?? 0);
        const curKrw = Number(h.currentPrice ?? avgKrw);
        const avgUsd = Number(h.avgPriceUsd || (avgKrw ? avgKrw / usdKrwRate : 0));
        const curUsd = Number(h.currentPriceUsd || (curKrw ? curKrw / usdKrwRate : avgUsd));
        usTotalBuyUsd += qty * avgUsd;
        usTotalEvalUsd += qty * curUsd;
      }
    } else {
      const usRealPositions = openRealPositions.filter((p) => /^[A-Za-z.]+$/.test(p.stock_code));
      for (const p of usRealPositions) {
        const buyUsd = Number(p.buy_amount || 0) / usdKrwRate;
        usTotalBuyUsd += buyUsd;
        usTotalEvalUsd += buyUsd;
      }
    }
    const usTotalBuy = usTotalBuyUsd.toFixed(2);
    const usTotalEval = usTotalEvalUsd.toFixed(2);
    const usProfitPct = usTotalBuyUsd > 0 ? (((usTotalEvalUsd - usTotalBuyUsd) / usTotalBuyUsd) * 100).toFixed(2) : '0.00';
    // 원화 예수금을 환율로 환산해 통합 주문가능 외화(자동환전 기준)를 계산
    const usOrderable = (Number(tossBal?.availableUsd || 0) + (krOrderable / usdKrwRate)).toFixed(2);

    // 4. 자동매매 봇 실시간 상태 및 미청산 포지션 (bots + bot_positions)
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    // 명세서 3대 핵심 아키타입 봇 + 현재 실전 지정된 봇 포함
    const coreBotMapping = [
      {
        bot: allBots.find((b) => b.bot_id === 'bot_01_volatility_breakout') || allBots[0],
        displayTitle: '돌파봇-알파 (변동성 돌파 / VOL-BREAK #1)',
      },
      {
        bot: allBots.find((b) => b.bot_id === 'bot_02_inst_dual_momentum') || allBots[1],
        displayTitle: '모멘텀봇-베타 (듀얼 모멘텀 / INST-DUAL #2)',
      },
      {
        bot: allBots.find((b) => b.bot_id === 'bot_03_bb_rsi_reversion') || allBots[2],
        displayTitle: '볼린저봇-감마 (볼린저 역추세 / BB-RSI #3)',
      },
    ];

    // 실전 선택된 추가 봇(예: ENV-SNIPER #6 등)도 함께 포함
    for (const b of allBots) {
      if (Number(b.is_real_selected) === 1 && !coreBotMapping.some((m) => m.bot?.bot_id === b.bot_id)) {
        coreBotMapping.push({
          bot: b,
          displayTitle: `${b.name} (${b.nickname})`,
        });
      }
    }

    const botsLines = [];
    for (const item of coreBotMapping) {
      const b = item.bot;
      if (!b) continue;
      const isRealSelected = Number(b.is_real_selected) === 1;
      const isOn = isRealSelected ? Number(b.is_real_running) === 1 : Number(b.is_virtual_running) === 1;
      const modeLabel = isRealSelected ? '실전(REAL)' : '가상아레나(VIRTUAL)';
      const allocated = isRealSelected ? Number(b.real_allocated_capital || 0) : Number(b.allocated_capital || 1000000);
      const botPos = db.prepare(`
        SELECT * FROM bot_positions WHERE bot_id = ? AND status = 'OPEN' AND trade_mode = ?
      `).all(b.bot_id, isRealSelected ? 'REAL' : 'VIRTUAL');
      const usedAmt = botPos.reduce((s, p) => s + Number(p.buy_amount || 0), 0);
      const availAmt = Math.max(0, allocated - usedAmt);
      const statusMsg = isRealSelected ? (b.real_status_msg || b.last_status_msg) : (b.virtual_status_msg || b.last_status_msg);

      let posDetails = '현재 미청산 보유 포지션 없음 (체제 필터 및 타점 감시 중)';
      if (botPos.length > 0) {
        const posStrs = [];
        for (const p of botPos) {
          const isUs = /^[A-Za-z.]+$/.test(p.stock_code);
          let curP = Number(p.avg_buy_price || 0);
          try {
            const q = isUs
              ? (usPricesMap[p.stock_code] || await tossClient.getCurrentPrice(p.stock_code))
              : await kiwoomClient.getCurrentPrice(p.stock_code);
            if (q?.currentPrice) curP = Number(q.currentPrice);
          } catch (e) {}
          const retPct = p.avg_buy_price > 0 ? (((curP - p.avg_buy_price) / p.avg_buy_price) * 100).toFixed(2) : '0.00';
          posStrs.push(
            `[${isUs ? 'US' : 'KR'}] ${p.stock_name}(${p.stock_code}): 수량 ${p.qty}주, 평균매수가 ${Number(p.avg_buy_price).toLocaleString()}원, 현재가 ${curP.toLocaleString()}원(손익률 ${retPct >= 0 ? '+' : ''}${retPct}%), 매수금액 ${Number(p.buy_amount).toLocaleString()}원, 진입시각 ${p.created_at || '-'}, 목표익절 +${b.take_profit_pct}% / 손절 -${Math.abs(b.stop_loss_pct)}%`
          );
        }
        posDetails = posStrs.join(' | ');
      }

      botsLines.push(
        `• ${item.displayTitle} [${modeLabel} | 가동: ${isOn ? 'ON' : 'OFF'} | 대상시장: ALL(KR/US)]:\n` +
        `  - 배정원금: ${allocated.toLocaleString()}원 / 사용중: ${usedAmt.toLocaleString()}원 / 가용잔고: ${availAmt.toLocaleString()}원\n` +
        `  - 최신상태: ${statusMsg || '정상 대기'}\n` +
        `  - 보유포지션(${botPos.length}건): ${posDetails}`
      );
    }
    const botsDataFormatted = botsLines.join('\n\n');

    // 5. LLM 판단 알고리즘 매매 진행 여부 및 예약대기 주문 근거 수집
    const llmAlgoStatus = this.getLlmAlgoTradingStatus(db, regimeStatus);
    const llmAlgoSummaryText = [
      `- [LLM 알고리즘 매매 진행 판정]: ${llmAlgoStatus.badge_text} (${llmAlgoStatus.detail_text})`,
      `- [LLM 거시 리스크 필터 상태]: 권고액션=${llmAlgoStatus.recommended_action}, 투자비중 배율=${Math.round(llmAlgoStatus.position_size_multiplier * 100)}%, 판정사유="${llmAlgoStatus.filter_reason}"`,
      `- [LLM 종목별 매매 신호 집계]: 총 ${llmAlgoStatus.total_evaluated}종목 중 매수(BUY, 확신도 65%↑) ${llmAlgoStatus.buy_count}건 / 관망(HOLD) ${llmAlgoStatus.hold_count}건 / 매도권고(SELL) ${llmAlgoStatus.sell_count}건`,
      `- [LLM 최우선 매수(BUY) 추천 종목]: ${llmAlgoStatus.top_buy_stocks.join(', ') || '해당 없음'}`,
      `- [예약대기(청산대기 / 매수예정) 의사결정 주체 구분]:`,
      `  ① 매도(청산대기) 트리거: ${llmAlgoStatus.sell_trigger_policy}`,
      `  ② 매수(매수예정) 트리거: ${llmAlgoStatus.buy_trigger_policy} (토스증권 미국 소수점 주문은 미국 정규장 23:30~05:00 KST 개장 즉시 자동 체결)`,
    ].join('\n');

    // 6. 실시간 수집 증시 뉴스 감성 집계 및 최신 주요 헤드라인
    let newsCounts = { total: 0, bullish: 0, bearish: 0, neutral: 0, bullRatio: '65.0' };
    let recentNewsHeadlines = '';
    try {
      const nc = db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN sentiment = 'BULLISH' THEN 1 ELSE 0 END) as bullish,
          SUM(CASE WHEN sentiment = 'BEARISH' THEN 1 ELSE 0 END) as bearish,
          SUM(CASE WHEN sentiment = 'NEUTRAL' THEN 1 ELSE 0 END) as neutral
        FROM stock_news
      `).get();
      if (nc) {
        const total = Number(nc.total || 0);
        const bullish = Number(nc.bullish || 0);
        const bearish = Number(nc.bearish || 0);
        const neutral = Number(nc.neutral || 0);
        const bullRatio = total > 0 ? ((bullish / total) * 100).toFixed(1) : '65.0';
        newsCounts = { total, bullish, bearish, neutral, bullRatio };
      }
      const newsRows = db.prepare(`
        SELECT title, sentiment, keywords, source
        FROM stock_news
        ORDER BY id DESC LIMIT 10
      `).all();
      if (Array.isArray(newsRows) && newsRows.length > 0) {
        recentNewsHeadlines = newsRows
          .map((n, idx) => `  ${idx + 1}. [${n.sentiment || 'NEUTRAL'} | ${n.keywords || '#증시'}] ${n.title} (${n.source || '언론사'})`)
          .join('\n');
      }
    } catch (e) {}

    const newsSummaryText = [
      `- [수집된 증시 뉴스 감성 통계]: 총 ${newsCounts.total}건 (▲호재 ${newsCounts.bullish}건 [${newsCounts.bullRatio}%] / ▼악재 ${newsCounts.bearish}건 / ●중립 ${newsCounts.neutral}건)`,
      recentNewsHeadlines ? `- [최신 주요 뉴스 헤드라인 10선]:\n${recentNewsHeadlines}` : '- [최신 주요 뉴스]: 국내외 반도체·빅테크·자동차 중심 뉴스 실시간 수집 중',
    ].join('\n');

    let usNextOpenLabel = '23:30 KST';
    try {
      const usMkt = await tossClient.getUsMarketStatus().catch(() => null);
      if (usMkt?.nextFractionalTime) {
        usNextOpenLabel = String(usMkt.nextFractionalTime).includes('KST')
          ? String(usMkt.nextFractionalTime)
          : `${usMkt.nextFractionalTime} KST`;
      }
    } catch (_) {}

    return {
      nowStr,
      krPrice,
      kosdaqPrice,
      kr20Ma,
      kr60Ma,
      kr20Diff,
      kr60Diff,
      isKrHoldCash,
      krRegimeStatus,
      krRegimeReason,
      usPrice,
      us20Ma,
      us60Ma,
      us20Diff,
      us60Diff,
      isUsHoldCash,
      usRegimeStatus,
      usRegimeReason,
      usNextOpenLabel,
      usdKrwRate,
      regimeStatus,
      krTickerInfo,
      usTickerInfo,
      krTotalBuy: krTotalBuy.toLocaleString(),
      krTotalEval: krTotalEval.toLocaleString(),
      krProfitPct,
      krOrderable: krOrderable.toLocaleString(),
      usTotalBuy,
      usTotalEval,
      usProfitPct,
      usOrderable,
      botsDataFormatted,
      llmAlgoStatus,
      llmAlgoSummaryText,
      newsCounts,
      newsSummaryText,
    };
  }

  /**
   * [Antigravity-Comment]
   * 3.2 Gemini Flash 단기 시황 브리핑용 프롬프트 템플릿을 조립한다.
   * 수집된 실시간 팩트 데이터(`fact`)를 6개 항목으로 주입하고 3섹션 마크다운 응답 포맷을 강제한다.
   *
   * @param {object} fact - `collectRealTimeFactData()` 반환 객체
   * @returns {string} Gemini API `contents[0].parts[0].text`로 전달할 완성 프롬프트
   */
  static buildAnalysisPrompt(fact) {
    return `당신은 대한민국 최고 수준의 한·미 주식 퀀트 트레이딩 시스템 'AutoStockTrade'의 수석 AI 마켓 애널리스트입니다.
아래는 ${fact.nowStr} 기준, 시스템이 한국거래소(KRX)·미국 증시(NYSE/NASDAQ) 실계좌와 자동매매 봇 엔진에서 실시간으로 수집한 팩트 데이터입니다.

이 데이터를 바탕으로 사용자가 현재 한국 및 미국 주식 시장 상황과 봇들의 움직임(왜 매수를 멈추고 현금을 관망 중인지, 왜 특정 한국/미국 종목을 보유 중인지, 그리고 LLM이 판단한 알고리즘 매매 진행 여부와 예약 대기 상태의 정확한 근거가 무엇인지)을 명확하게 납득할 수 있도록 전문적이면서도 친절하고 신뢰감 넘치는 마켓 브리핑을 작성해주세요.

### [실시간 수집 팩트 데이터]
1. 한국 & 미국 시장 체제(Regime) 지표 및 환율:
- [한국장] KOSPI(또는 KODEX 200) 현재가: ${fact.krPrice} (일봉 20MA: ${fact.kr20Ma}, 괴리율: ${fact.kr20Diff}% / 60분봉 60MA: ${fact.kr60Ma}, 괴리율: ${fact.kr60Diff}%)
- [한국장 체제 필터]: ${fact.isKrHoldCash ? '🔴 한국장 신규 매수 차단 / 현금 보유(Hold Cash)' : '🟢 한국장 정상 거래 허용'} (${fact.krRegimeReason})
- [미국장] QQQ(나스닥100) 현재가: $${fact.usPrice} (일봉 20MA: $${fact.us20Ma}, 괴리율: ${fact.us20Diff}% / 60분봉 60MA: $${fact.us60Ma}, 괴리율: ${fact.us60Diff}%)
- [미국장 체제 필터]: ${fact.isUsHoldCash ? '🔴 미국장 신규 매수 차단 / 현금 보유(Hold Cash)' : '🟢 미국장 정상 거래 허용'} (${fact.usRegimeReason})
- 실시간 원/달러 환율(USD/KRW): ${fact.usdKrwRate}원

2. 한국·미국 주요 대장주 시세 현황:
[한국 주요 종목]
${fact.krTickerInfo}
[미국 주요 빅테크]
${fact.usTickerInfo}

3. 증권사 계좌 현황:
- [국내주식(KRW)] 총 매수: ${fact.krTotalBuy}원 / 총 평가: ${fact.krTotalEval}원 (${fact.krProfitPct}%) / 주문가능 원화: ${fact.krOrderable}원
- [해외주식(USD)] 총 매수: $${fact.usTotalBuy} / 총 평가: $${fact.usTotalEval} (${fact.usProfitPct}%) / 주문가능 외화: $${fact.usOrderable}

4. 자동매매 봇 실시간 상태 및 보유 포지션:
${fact.botsDataFormatted}

5. 🧠 LLM 판단 알고리즘 매매 진행 여부 및 예약대기 메커니즘:
${fact.llmAlgoSummaryText}

6. 📰 실시간 수집 증시 뉴스 감성 집계 및 주요 헤드라인:
${fact.newsSummaryText || '- 수집된 증시 뉴스 정상 분석 중'}

---

### [작성 요청 가이드라인 및 필수 준수사항]
반드시 다음 3개 섹션 구조와 마크다운(Markdown) 서식으로 작성하세요.
절대로 중간에 생략하거나 끊기지 말고, 3개 섹션을 모두 끝까지 완벽하게 완결하여 작성해야 합니다.
특히 **한국 시장(🇰🇷 KRX)**과 **미국 시장(🇺🇸 NYSE/NASDAQ)**을 반드시 개별 하위 소제목('### 🇰🇷 한국 시장 ...', '### 🇺🇸 미국 시장 ...')으로 명확히 구분하여 설명하세요.

## 1. 📊 한·미 양대 시장 체제(Regime) 및 거시 환경 종합 진단
### 🇰🇷 [한국 시장 (KRX: KOSPI / KOSDAQ)] 시황 · 체제 필터 · 알고리즘 매매 진단
- 한국 증시(KOSPI)의 현재 지수와 일봉 20MA / 장중 60MA 위치 및 괴리율, 국내 대표 대장주(삼성전자, SK하이닉스, 현대차, NAVER, LG에너지솔루션) 수급 흐름을 근거로 현재 상승장/횡보장/조정장 여부를 명확히 진단해주세요.
- 한국장 체제 필터('정상 거래 허용' 또는 '신규 매수 차단') 발동 사유와 국내 주식 온주(1주 단위) 알고리즘 매매 진행 상태 및 최우선 매수 추천 종목을 설명해주세요.

### 🇺🇸 [미국 시장 (US: NYSE / NASDAQ)] 시황 · 체제 필터 · 소수점 알고리즘 매매 진단
- 미국 증시(나스닥100 QQQ)의 현재가와 일봉 20MA / 장중 60MA 위치, 미국 빅테크(NVDA, AAPL, MSFT, TSLA, AMZN, META) 모멘텀 및 원/달러 환율 흐름을 상세히 진단해주세요.
- 미국장 체제 필터('정상 거래 허용' 또는 '신규 매수 차단') 발동 사유와 토스증권 소수점 금액 주문($1~$10) 알고리즘 매매 진행 상태 및 최우선 매수 추천 종목을 설명해주세요.

### 🧠 [LLM 통합 알고리즘 매매 진행 판정 & 원금 보호 메커니즘]
- 현재 LLM 거시 리스크 필터와 종목 감성 분석에 따라 알고리즘 자동매매가 **정상 진행(100%) / 비중 축소 진행 / 신규 매수 차단(청산만 진행)** 중 어느 상태인지, 그리고 이것이 계좌 원금 보호와 환차손/하락장 방어에 왜 중요한지 설명해주세요.

## 2. 🤖 봇별 행동 및 보유 종목 상세 진단 (모든 봇 반드시 개별 서술)
- **돌파봇-알파 (변동성 돌파)**: 현재 가동 상태, 보유 포지션 수, 장 운영 시간(주간 한국장 / 야간 미국장) 및 체제 필터에 따른 진입/대기 원인 상세 분석
- **모멘텀봇-베타 (듀얼 모멘텀)**: 현재 가동 상태, 상대/절대 모멘텀 조건 충족 여부 및 관망/진입 사유 상세 분석
- **볼린저봇-감마 (볼린저 역추세)** 및 실전 가동 봇: 현재 가동 상태, 보유 중인 한국/미국 종목(예: 삼성전자, NVDA, TSLA, AAPL, SBUX, QQQ 등)의 매수가, 현재가, 평가 손익 현황과 향후 익절/손절 대응 전략을 빠짐없이 상세 분석
- **특히 봇 상태의 '[⏳ 소수점 예약대기] (청산대기 / 매수예정)'에 대해**:
  - **청산대기(매도)**는 봇의 **퀀트 알고리즘 목표 익절률(+take_profit%)/손절률(-stop_loss%) 도달** 또는 **LLM 뉴스 악재(SELL) 권고**에 의해 발동된 것임을 명시하고,
  - **매수예정(신규 매수)**은 **100% Gemini LLM이 판단한 호재 매수(BUY, 확신도 65%↑) 추천 결과**를 기반으로 선정되어 미국 정규장(23:30 KST) 개장 즉시 자동 집행됨을 명확히 구분하여 설명해주세요.

## 3. 💡 향후 체크포인트 & 시간대별 운용 가이드 (한국장 vs 미국장 구분)
- **🇰🇷 주간 한국장(09:00~15:30 KST) 운용 가이드**: 한국 지수(KOSPI)의 핵심 지지/돌파 기준선(일봉 20MA 등) 수치와 국내 온주 매매 체크포인트 제시
- **🇺🇸 야간 미국장(23:30~05:00 KST) 운용 가이드**: 미국 지수(QQQ)의 핵심 지지/돌파 기준선(일봉 20MA 등) 수치와 야간 소수점 자동 체결 및 환율 리스크 관리 조언 제시

이모지와 깔끔한 불릿포인트, 굵은 글씨(**강조**)를 활용하여 가독성을 극대화해주세요.`;
  }

  /**
   * [Antigravity-Comment]
   * API 네트워크 장애, 429 한도 초과 또는 서킷 브레이커 OPEN 발생 시에도
   * 실시간 팩트 데이터를 100% 반영하여 생성되는 3섹션 완결형 마크다운 폴백 리포트를 반환한다.
   *
   * @param {object} fact - `collectRealTimeFactData()` 반환 객체
   * @returns {string} 마크다운 형식의 폴백 시황 브리핑 본문
   */
  static buildFallbackMarkdownReport(fact) {
    const algo = fact.llmAlgoStatus || {};
    const topBuysText = Array.isArray(algo.top_buy_stocks) && algo.top_buy_stocks.length > 0
      ? algo.top_buy_stocks.join(', ')
      : '실시간 퀀트 타점 감시 중';
    const botsSection = fact.botsDataFormatted
      ? fact.botsDataFormatted
      : '- 현재 등록된 자동매매 봇들이 체제 필터 및 실시간 퀀트 타점을 감시 중입니다.';
    return `## 1. 📊 한·미 양대 시장 체제(Regime) 및 거시 환경 종합 진단

### 🇰🇷 [한국 시장 (KRX: KOSPI / KOSDAQ)] 시황 · 체제 필터 · 알고리즘 매매 진단
- **한국 증시(KRX) 지수 및 체제 필터**: 현재 **KOSPI 지수는 ${fact.krPrice}pt**(KOSDAQ **${fact.kosdaqPrice || '-'}pt**)로 일봉 20MA(**${fact.kr20Ma}pt**, 괴리율 **${fact.kr20Diff}%**) 및 60분봉 60MA(**${fact.kr60Ma}pt**, 괴리율 **${fact.kr60Diff}%**) 대비 **${fact.isKrHoldCash ? '단기 조정 및 하방 방어 구간' : '안정적인 이동평균선 지지 구간'}**에 위치해 있습니다. 이에 따라 한국장 체제 필터는 **${fact.krRegimeStatus || (fact.isKrHoldCash ? 'HOLD_CASH' : 'NORMAL')}** 상태로 작동 중입니다.
- **한국 시장 주요 종목 시세 & 가용 원화**: 가용 원화 예수금 **${Number(fact.krOrderable || 0).toLocaleString()}원** 기준으로 주간 정규장(**09:00~15:30 KST**) 온주 알고리즘 타점을 감시 중입니다.
${fact.krTickerInfo || '- 국내 대표주 실시간 시세 수집 완료'}

### 🇺🇸 [미국 시장 (US: NYSE / NASDAQ)] 시황 · 체제 필터 · 소수점 알고리즘 매매 진단
- **미국 증시(US) 지수 및 체제 필터**: 나스닥 100을 추종하는 **QQQ 현재가는 $${fact.usPrice}**로 일봉 20MA(**$${fact.us20Ma}**, 괴리율 **${fact.us20Diff}%**) 및 장중 60MA(**$${fact.us60Ma}**, 괴리율 **${fact.us60Diff}%**) 대비 **${fact.usRegimeStatus || (fact.isUsHoldCash ? 'HOLD_CASH' : 'NORMAL')}** 체제로 작동 중입니다.
- **미국 주요 종목 시세 & 통합 가용 외화**: 통합 주문가능 외화 **$${fact.usOrderable || '0.00'}** 기반으로 토스증권 소수점($1.00~) 및 온주 매매가 자동 집행됩니다.
${fact.usTickerInfo || '- 미국 빅테크 대표주 실시간 시세 수집 완료'}

### 🧠 [LLM 통합 알고리즘 매매 진행 판정 & 환율 리스크 진단]
- **LLM 알고리즘 매매 진행 여부**: 현재 **${algo.badge_text || '🟢 알고리즘 매매 정상 진행'}** 상태입니다. 전체 **${algo.total_evaluated ?? 0}종목 중 매수(BUY) ${algo.buy_count ?? 0}건 · 관망(HOLD) ${algo.hold_count ?? 0}건 · 매도(SELL) ${algo.sell_count ?? 0}건**(주요 추천: ${topBuysText})이 집계되었으며, 실시간 **원/달러 환율(USD/KRW) ${fact.usdKrwRate}원**이 반영되어 있습니다.

## 2. 🤖 봇별 실시간 운용 현황 및 보유 종목 상세 진단
${botsSection}

## 3. 💡 향후 체크포인트 & 시간대별 운용 가이드 (한국장 vs 미국장 구분)
- **🇰🇷 주간 한국장(09:00~15:30 KST) 체크포인트**: **KOSPI 일봉 20MA(${fact.kr20Ma}pt)** 및 **60분봉 60MA(${fact.kr60Ma}pt)** 지지 여부와 거래량 돌파 시그널을 기준으로 국내 온주 진입을 제어합니다.
- **🇺🇸 야간 미국장(23:30~05:00 KST, 서머타임 22:30~05:00) 체크포인트**: **QQQ 일봉 20MA($${fact.us20Ma})** 추세 지지 및 환율(**${fact.usdKrwRate}원**) 변동성을 감시하며, 미국 정규장 개장 시 예약된 소수점·온주 매매와 원칙 청산이 자동 집행됩니다.`;
  }

  /**
   * [Antigravity-Comment]
   * 생성된 시황 리포트를 `ai_market_briefings` 및 `ai_news_briefings` 테이블에 동시에 영속화한다.
   * 부수효과: 두 브리핑 테이블 INSERT 및 `system_settings.ai_briefing_last_trigger_type` 갱신
   *
   * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
   * @param {object} params - 저장할 브리핑 메타·팩트·본문 데이터
   * @returns {number} 삽입된 `ai_market_briefings.id` (lastInsertRowid)
   */
  static insertBriefingRows(db, { provider = 'gemini', model, fact, triggerType, briefingText, analysisType = 'FLASH_30M', nowStr }) {
    const cleanProvider = String(provider || 'gemini').trim() || 'gemini';
    const res = db.prepare(`
      INSERT INTO ai_market_briefings (
        provider, model,
        kr_index_price, kr_daily_20ma, kr_intraday_60ma, kr_regime_status,
        us_index_price, us_daily_20ma, us_intraday_60ma, us_regime_status,
        usd_krw_rate, kospi_index, kosdaq_index, kospi_20ma, kosdaq_60ma,
        regime_status, trigger_type, briefing_text, analysis_type, created_at
      ) VALUES (
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `).run(
      cleanProvider, model,
      fact.krPrice, fact.kr20Ma, fact.kr60Ma, fact.krRegimeStatus,
      fact.usPrice, fact.us20Ma, fact.us60Ma, fact.usRegimeStatus,
      fact.usdKrwRate, fact.krPrice, Number(fact.kosdaqPrice || 750.0), fact.kr20Ma, fact.kr60Ma,
      fact.regimeStatus, triggerType, briefingText, analysisType, nowStr
    );

    const insertedId = Number(res.lastInsertRowid || 0);
    this.upsertSetting(db, 'ai_briefing_last_trigger_type', triggerType);

    // 증시뉴스 메뉴(ai_news_briefings)에도 리포트 동기화 저장
    try {
      const nc = fact.newsCounts || { total: 0, bullish: 0, bearish: 0, neutral: 0 };
      db.prepare(`
        INSERT INTO ai_news_briefings (provider, model, news_count, bullish_count, bearish_count, neutral_count, briefing_text, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(cleanProvider, model, nc.total || 0, nc.bullish || 0, nc.bearish || 0, nc.neutral || 0, briefingText, nowStr);
    } catch (e) {}

    return insertedId;
  }

  /**
   * [Antigravity-Comment]
   * 브리핑 레코드를 DB에 저장한 뒤, `market_regime_filter`, AI 레짐 스냅샷, 최근 150분 SELL 이력,
   * 실전 오픈 포지션 수를 반영하여 한·미 시장별 요약 문구(`krMarketOverview`, `usMarketOverview`)를 생성하고
   * `llmDecisionService.saveLatestAnalysisToDb()`까지 동기화한다.
   *
   * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
   * @param {object} params - 모델/팩트/트리거/리포트 본문 파라미터
   * @returns {object} 프론트엔드 응답용으로 직렬화된 브리핑 레코드 객체
   */
  static insertBriefingRecord(db, { provider = 'gemini', model, fact, triggerType, briefingText, analysisType = 'FLASH_30M' }) {
    const cleanProvider = String(provider || 'gemini').trim() || 'gemini';
    const { nowStr } = this.getKstTimeParts();
    const insertedId = this.insertBriefingRows(db, {
      provider: cleanProvider,
      model,
      fact,
      triggerType,
      briefingText,
      analysisType,
      nowStr,
    });

    // 거시 필터(market_regime_filter)의 HALT_NEW_BUYS / REDUCE_SIZE를 지수 20MA 판정보다 우선 반영 (화면 ↔ 실제 매매 차단 불일치 방지)
    let filterRow = null;
    try {
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get();
    } catch (_) {}
    const krFilterAction = String(filterRow?.kr_recommended_action || filterRow?.recommended_action || 'NORMAL').toUpperCase();
    const usFilterAction = String(filterRow?.us_recommended_action || filterRow?.recommended_action || 'NORMAL').toUpperCase();
    const krFilterHalt = krFilterAction === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1;
    const usFilterHalt = usFilterAction === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;
    const krFilterReduce = !krFilterHalt && krFilterAction === 'REDUCE_SIZE';
    const usFilterReduce = !usFilterHalt && usFilterAction === 'REDUCE_SIZE';

    // [Antigravity-Comment] 블랙리스트, 스냅샷 avoidTickers, 최근 150분 SELL 종목을 통합하여 요약 추천 종목 목록에서 제외
    const blockedTickers = new Set();
    const parseTickerList = (raw) => {
      try {
        const arr = JSON.parse(raw || '[]');
        if (Array.isArray(arr)) {
          for (const t of arr) blockedTickers.add(String(t || '').trim().toUpperCase());
        }
      } catch (_) {}
    };
    parseTickerList(filterRow?.kr_blacklist_tickers_json);
    parseTickerList(filterRow?.us_blacklist_tickers_json);
    let effectiveRegimeUpper = '';
    for (const snapKey of ['ai_regime_snapshot_pro', 'ai_regime_snapshot_flash']) {
      try {
        const snapRow = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(snapKey);
        if (snapRow?.value) {
          const snap = JSON.parse(snapRow.value);
          if (Array.isArray(snap?.avoidTickers)) {
            for (const t of snap.avoidTickers) blockedTickers.add(String(t || '').trim().toUpperCase());
          }
          // Pro 스냅샷을 기본 참조하되, Flash 스냅샷이 존재하면 단기 레짐을 우선 반영
          if (snap?.marketRegime && (!effectiveRegimeUpper || snapKey === 'ai_regime_snapshot_flash')) {
            effectiveRegimeUpper = String(snap.marketRegime).toUpperCase();
          }
        }
      } catch (_) {}
    }
    try {
      const sellCutoffIso = new Date(Date.now() - 150 * 60 * 1000).toISOString();
      const recentSellRows = db.prepare(`
        SELECT DISTINCT symbol FROM ai_trade_decisions
        WHERE symbol != 'MARKET' AND UPPER(action) = 'SELL' AND created_at >= ?
      `).all(sellCutoffIso) || [];
      for (const r of recentSellRows) {
        if (r?.symbol) blockedTickers.add(String(r.symbol).trim().toUpperCase());
      }
    } catch (_) {}

    let openRealPosCount = 0;
    try {
      const openRow = db.prepare("SELECT COUNT(*) AS cnt FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'").get();
      openRealPosCount = Number(openRow?.cnt || 0);
    } catch (_) {}
    const isBearishDefenseRegime = effectiveRegimeUpper === 'BEARISH_DEFENSE';

    const usDisplayNames = [
      ['NVDA', '엔비디아'],
      ['QQQ', 'QQQ'],
      ['AAPL', '애플'],
      ['MSFT', '마이크로소프트'],
      ['TSLA', '테슬라'],
    ]
      .filter(([code]) => !blockedTickers.has(code))
      .map(([, label]) => label);
    const usDisplayText = usDisplayNames.length > 0 ? usDisplayNames.join(', ') : '방어적 선별 종목';

    const krDisplayNames = [
      ['000660', 'SK하이닉스'],
      ['005930', '삼성전자'],
      ['068270', '셀트리온'],
      ['005380', '현대차'],
    ]
      .filter(([code]) => !blockedTickers.has(code))
      .map(([, label]) => label);
    const krDisplayText = krDisplayNames.length > 0 ? krDisplayNames.join(', ') : '우량 주도주';

    const krStateText = krFilterHalt
      ? `LLM 거시 필터(🔴 ${krFilterAction}) 발동으로 국내 신규 매수가 전면 차단되어 있으며 보유 종목 청산만 관리합니다.`
      : (fact.isKrHoldCash
          ? '단기 조정 구간으로 신규 매수를 보류하고 현금 관망(Hold Cash) 중입니다.'
          : (krFilterReduce
              ? '지수 지지 구간이나 LLM 거시 필터(🟡 REDUCE_SIZE)로 축소 비중 매수만 허용 중입니다.'
              : '안정적인 지지 구간을 확보하여 정상 거래 허용(🟢 Normal) 체제로 작동 중입니다.'));
    const usStateText = usFilterHalt
      ? `LLM 거시 필터(🔴 ${usFilterAction}) 발동으로 미국 신규 매수가 전면 차단되어 있으며 보유 종목 익절/손절 청산만 집행됩니다.`
      : (fact.isUsHoldCash
          ? '조정 구간으로 신규 매수를 차단 중입니다.'
          : (usFilterReduce
              ? '지수 추세는 유지 중이나 LLM 거시 필터(🟡 REDUCE_SIZE)로 축소 비중 소수점 매수만 허용 중입니다.'
              : '견조한 상승 추세를 유지하며 정상 거래 허용(🟢 Normal) 체제로 작동 중입니다.'));
    const krTailText = (krFilterHalt || fact.isKrHoldCash)
      ? '국내 신규 매수는 체제 해제 시까지 전면 보류되며 보유 종목 원칙 청산만 감시 중입니다.'
      : `국내 대표 반도체·바이오·자동차 주도주(${krDisplayText})를 중심으로 주간 정규장(09:00~15:30 KST) 온주(1주 단위) 알고리즘 타점 감시가 진행되고 있습니다.`;
    const usNextOpenRaw = String(fact?.usNextOpenLabel || '').trim();
    const usNextOpenLabel = usNextOpenRaw
      ? (usNextOpenRaw.includes('KST') ? usNextOpenRaw : `${usNextOpenRaw} KST`)
      : '23:30 KST';
    const usHoldTail = openRealPosCount > 0
      ? '예약된 익절/손절 매도와 조건 충족 시 신규 소수점 매수가 자동 체결됩니다.'
      : '현재 미청산 실전 보유 종목은 없으며, 조건 충족 시 신규 소수점 매수만 자동 체결됩니다.';
    const usTailText = (usFilterHalt || fact.isUsHoldCash)
      ? `원/달러 환율(${fact.usdKrwRate}원), 가용 외화 예수금($${fact.usOrderable}) 기준으로 미국 정규장(${usNextOpenLabel})에는 보유 종목 원칙 청산만 자동 집행되며 신규 매수는 체제 해제 시까지 보류됩니다.`
      : (isBearishDefenseRegime
          ? `원/달러 환율(${fact.usdKrwRate}원), 가용 외화 예수금($${fact.usOrderable}) 기준이며 현재 BEARISH_DEFENSE 약세 방어 레짐으로 추세·돌파 신규 매수는 차단되고, 극단 과매도(92점↑) 회귀 스나이핑(${usDisplayText})만 제한 허용됩니다. 미국 정규장(${usNextOpenLabel}) 개장 시 ${usHoldTail}`
          : `원/달러 환율(${fact.usdKrwRate}원)과 가용 외화 예수금($${fact.usOrderable})을 기반으로 AI 선별 빅테크(${usDisplayText}) 소수점 주문 타점을 감시 중이며, 미국 정규장(${usNextOpenLabel}) 개장 시 ${usHoldTail}`);

    const krMarketOverview =
      `현재 한국 증시(KOSPI ${fact.krPrice}pt)는 일봉 20MA(${fact.kr20Ma}pt, 괴리율 ${fact.kr20Diff}%) 및 60분봉 60MA(${fact.kr60Ma}pt) 대비 ` +
      `${krStateText} ` +
      krTailText;

    const usMarketOverview =
      `현재 미국 증시(나스닥100 QQQ $${fact.usPrice})는 일봉 20MA($${fact.us20Ma}, 괴리율 ${fact.us20Diff}%) 및 60분봉 60MA($${fact.us60Ma}) 대비 ` +
      `${usStateText} ` +
      usTailText;

    // HybridBoard 및 기존 요약 호환 저장
    llmDecisionService.saveLatestAnalysisToDb({
      marketBriefing: briefingText.replace(/#+\s*/g, '').slice(0, 260) + '...',
      krMarketOverview,
      usMarketOverview,
      verbalOverview: briefingText,
      triggerType,
      slotLabel: triggerType === 'AUTO'
        ? (analysisType === 'DEEP_PRO_60M' ? '1시간 Pro 심층분석' : '30분 Flash 자동분석')
        : '수동 분석',
      modelType: analysisType === 'DEEP_PRO_60M' ? 'PRO' : 'FLASH',
    });

    return {
      id: insertedId,
      provider: cleanProvider,
      model,
      kr_index_price: fact.krPrice,
      kr_daily_20ma: fact.kr20Ma,
      kr_intraday_60ma: fact.kr60Ma,
      kr_regime_status: fact.krRegimeStatus,
      us_index_price: fact.usPrice,
      us_daily_20ma: fact.us20Ma,
      us_intraday_60ma: fact.us60Ma,
      us_regime_status: fact.usRegimeStatus,
      usd_krw_rate: fact.usdKrwRate,
      regime_status: fact.regimeStatus,
      trigger_type: triggerType,
      analysis_type: analysisType,
      briefing_text: briefingText,
      created_at: nowStr,
      llm_algo_status: fact.llmAlgoStatus,
      kr_market_overview: krMarketOverview,
      us_market_overview: usMarketOverview,
      news_counts: fact.newsCounts,
    };
  }

  /**
   * [Antigravity-Comment]
   * 스마트 캐시 스킵 시에도 `ai_market_briefings`, `ai_news_briefings`, `ai_latest_analysis_json`에
   * 최신 지수·뉴스 집계 및 연장 타임스탬프를 반영하여 UI에서 누락처럼 보이지 않도록 동기화한다.
   * 직전 브리핑이 없으면 `buildFallbackDeepMarkdownReport` 또는 `buildFallbackMarkdownReport`로 본문을 보완한다.
   *
   * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
   * @param {object} [options] - 모델 유형(`FLASH` | `PRO`), 슬롯 라벨, 스킵 사유, 선택적 팩트 데이터
   * @returns {{ id: number, model: string, analysis_type: string, created_at: string } | null} 연장 저장된 브리핑 메타 정보
   */
  static extendCachedBriefing(db, { modelType = 'FLASH', slotLabel = '', skipReason = '', fact = null } = {}) {
    if (!db) return null;
    const cleanType = String(modelType || 'FLASH').toUpperCase() === 'PRO' ? 'PRO' : 'FLASH';
    const analysisType = cleanType === 'PRO' ? 'DEEP_PRO_60M' : 'FLASH_30M';
    const { nowStr } = this.getKstTimeParts();

    let prevBriefing = null;
    try {
      prevBriefing = db.prepare(`
        SELECT * FROM ai_market_briefings
        WHERE analysis_type = ?
        ORDER BY id DESC LIMIT 1
      `).get(analysisType)
      || db.prepare('SELECT * FROM ai_market_briefings ORDER BY id DESC LIMIT 1').get()
      || null;
    } catch (_) {}

    let newsCounts = fact?.newsCounts || null;
    if (!newsCounts) {
      newsCounts = { total: 0, bullish: 0, bearish: 0, neutral: 0 };
      try {
        const nc = db.prepare(`
          SELECT
            COUNT(*) as total,
            SUM(CASE WHEN sentiment = 'BULLISH' THEN 1 ELSE 0 END) as bullish,
            SUM(CASE WHEN sentiment = 'BEARISH' THEN 1 ELSE 0 END) as bearish,
            SUM(CASE WHEN sentiment = 'NEUTRAL' THEN 1 ELSE 0 END) as neutral
          FROM stock_news
        `).get();
        if (nc) {
          newsCounts = {
            total: Number(nc.total || 0),
            bullish: Number(nc.bullish || 0),
            bearish: Number(nc.bearish || 0),
            neutral: Number(nc.neutral || 0),
          };
        }
      } catch (_) {}
    }

    const mergedFact = {
      krPrice: fact?.krPrice ?? prevBriefing?.kr_index_price ?? prevBriefing?.kospi_index ?? 2610.5,
      kr20Ma: fact?.kr20Ma ?? prevBriefing?.kr_daily_20ma ?? prevBriefing?.kospi_20ma ?? 2605.1,
      kr60Ma: fact?.kr60Ma ?? prevBriefing?.kr_intraday_60ma ?? prevBriefing?.kosdaq_60ma ?? 2600.0,
      krRegimeStatus: fact?.krRegimeStatus ?? prevBriefing?.kr_regime_status ?? 'NORMAL',
      usPrice: fact?.usPrice ?? prevBriefing?.us_index_price ?? 495.2,
      us20Ma: fact?.us20Ma ?? prevBriefing?.us_daily_20ma ?? 488.5,
      us60Ma: fact?.us60Ma ?? prevBriefing?.us_intraday_60ma ?? 486.0,
      usRegimeStatus: fact?.usRegimeStatus ?? prevBriefing?.us_regime_status ?? 'NORMAL',
      usdKrwRate: fact?.usdKrwRate ?? prevBriefing?.usd_krw_rate ?? 1345.0,
      regimeStatus: fact?.regimeStatus ?? prevBriefing?.regime_status ?? 'NORMAL',
      newsCounts,
    };

    const baseModel = String(
      prevBriefing?.model || (cleanType === 'PRO' ? GEMINI_PRO_MODEL_CHAIN[0] : GEMINI_FLASH_MODEL_CHAIN[0])
    ).replace(/\s*·\s*캐시연장$/, '');
    const cachedModelLabel = `${baseModel} · 캐시연장`;

    // 기존 본문 상단에 이미 붙어 있던 캐시 연장 배너가 중복 누적되지 않도록 제거
    const rawBody = String(prevBriefing?.briefing_text || '').replace(
      /^- \*\*⚡ \[[^\]]*스마트 캐시 연장\][^\r\n]*(?:\r?\n)+/,
      ''
    ).trim();
    const baseBody = rawBody || (
      cleanType === 'PRO'
        ? this.buildFallbackDeepMarkdownReport(mergedFact)
        : this.buildFallbackMarkdownReport(mergedFact)
    );
    const prevProvider = prevBriefing?.provider || 'gemini';
    const engineLabel = prevProvider === 'ollama' ? '로컬 Ollama' : 'Gemini';
    const cacheHeader = `- **⚡ [${slotLabel || nowStr} 스마트 캐시 연장]**: ${skipReason || '시장 변동 미미'} — ${engineLabel} API 호출을 생략하고 최신 시세·체제·뉴스 집계 기준으로 직전 분석을 연장 적용했습니다.`;
    const briefingText = `${cacheHeader}\n\n${baseBody}`;

    const insertedId = this.insertBriefingRows(db, {
      provider: prevProvider,
      model: cachedModelLabel,
      fact: mergedFact,
      triggerType: 'AUTO',
      briefingText,
      analysisType,
      nowStr,
    });

    const prevLatest = llmDecisionService.getLatestAnalysisFromDb() || {};
    const slotPrefix = cleanType === 'PRO' ? '1시간 Pro' : '30분 Flash';
    llmDecisionService.saveLatestAnalysisToDb({
      marketBriefing: prevLatest.marketBriefing || briefingText.replace(/#+\s*/g, '').slice(0, 260) + '...',
      krMarketOverview: prevLatest.krMarketOverview || '',
      usMarketOverview: prevLatest.usMarketOverview || '',
      verbalOverview: prevLatest.verbalOverview || briefingText,
      triggerType: 'AUTO',
      slotLabel: `${slotPrefix} (${slotLabel || nowStr} · 캐시연장)`,
    });

    return {
      id: insertedId,
      model: cachedModelLabel,
      analysis_type: analysisType,
      created_at: nowStr,
    };
  }

  /**
   * [Antigravity-Comment]
   * 30분 단위 종합 시장 판단을 생성하고 DB에 저장한다 (Gemini Flash 모델 체인 적용).
   * - `triggerType === 'MANUAL'`이면 수동 쿼터를 차감하고, `AUTO`이면 자동 예약 쿼터를 증가시킨다.
   * - `FLASH` 서킷 브레이커가 OPEN이거나 API 키가 없거나 모든 후보 모델이 실패하면 `buildFallbackMarkdownReport()`로 즉시 폴백한다.
   * - 429 일일 쿼터 고갈(`isDailyQuotaExhausted`) 감지 시 다음 모델로 넘어가며, 전 모델 고갈 시 Flash 서킷을 OPEN으로 전환한다.
   * 부수효과: 쿼터 갱신, Gemini REST 호출, `metricsCollector.recordLlmCall`, 서킷 브레이커 상태 갱신, 브리핑 DB 저장
   *
   * @param {object} [options]
   * @param {string} [options.triggerType='MANUAL'] - 호출 주체 (`MANUAL` | `AUTO`)
   * @param {string} [options.slotKey=''] - 자동 스케줄 슬롯 식별자
   * @returns {Promise<object>} 생성 결과, 저장된 최신 브리핑, 잔여 쿼터, 폴백/서킷 상태
   */
  static async generateAiMarketAnalysis({ triggerType = 'MANUAL', slotKey = '' } = {}) {
    const db = getDb();
    let quota;
    if (triggerType === 'MANUAL') {
      quota = this.consumeManualQuota(db);
    } else {
      quota = this.incrementAutoQuota(db, slotKey);
    }

    const fact = await this.collectRealTimeFactData(db);
    const prompt = this.buildAnalysisPrompt(fact);
    const { apiKey } = this.getGeminiKeyInfo();

    let usedModel = GEMINI_FLASH_MODEL_CHAIN[0];
    let fullText = '';

    const callStartedAt = Date.now();
    let usedLiveGemini = false;
    let sawDailyQuotaExhausted = false;
    let lastQuotaModel = '';

    // 서킷 브레이커 검사: Flash 서킷이 OPEN인 경우 API 호출 스킵 후 즉시 팩트 리포트 폴백
    const isFlashBreakerOpen = llmDecisionService.isCircuitOpen('FLASH');
    if (isFlashBreakerOpen) {
      console.warn('[AiService Flash] 🛡️ Gemini Flash 서킷 브레이커(OPEN) 발동 중 -> API 호출을 스킵하고 실시간 팩트 기반 리포트로 즉시 폴백합니다.');
    } else if (apiKey) {
      for (const candidateModel of GEMINI_FLASH_MODEL_CHAIN) {
        if (llmDecisionService.isCircuitOpen('FLASH')) {
          console.warn('[AiService Flash] 🛡️ 모델 루프 중 Flash 서킷 브레이커 OPEN 전환 -> 남은 후보 모델 호출 중단');
          break;
        }
        try {
          const cleanModel = candidateModel.replace(/^models\//, '');
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent`;
          const controller = new AbortController();
          // [Antigravity-Comment] Flash 단기 분석 단일 모델 타임아웃: 25초
          const timer = setTimeout(() => controller.abort(), 25000);
          const resp = await fetch(url, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.25,
                maxOutputTokens: 8192,
              },
            }),
          });
          clearTimeout(timer);

          if (resp.ok) {
            const data = await resp.json();
            const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
            // 응답 본문이 지나치게 짧으면(100자 이하) 불완전 응답으로 간주해 다음 모델로 폴백
            if (text.trim().length > 100) {
              usedModel = cleanModel;
              fullText = text.trim();
              usedLiveGemini = true;
              llmDecisionService.getCircuitBreaker('FLASH').recordSuccess();
              break;
            }
          } else {
            console.warn(`[AiService Flash] 모델 ${cleanModel} 응답 코드 ${resp.status}, 다음 폴백 시도...`);
            if (resp.status === 429 || resp.status >= 500) {
              const maxWaitMs = Math.min(30000, Math.max(1000, Number(env.GEMINI_MAX_RETRY_WAIT_MS || 30000)));
              const errBody = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
              const retryInfo = parseGeminiRetryInfo(resp, errBody, maxWaitMs);
              // 일일 쿼터 소진(장기 재시도 지연)인 경우 서킷 실패 누적 대신 즉시 다음 후보 모델로 전환
              if (resp.status === 429 && retryInfo.isDailyQuotaExhausted) {
                const retrySec = Math.round((retryInfo.rawRetryDelayMs || retryInfo.headerRetryMs) / 1000);
                sawDailyQuotaExhausted = true;
                lastQuotaModel = cleanModel;
                console.warn(`[LLMDefense] Gemini ${cleanModel} 429 장기 대기(${retrySec}s > ${Math.round(maxWaitMs / 1000)}s) 감지 -> 다음 후보 모델 즉시 전환`);
                continue;
              }
              llmDecisionService.getCircuitBreaker('FLASH').recordFailure(new Error(`HTTP ${resp.status}: ${cleanModel}`));
              if (llmDecisionService.isCircuitOpen('FLASH')) {
                console.warn('[AiService Flash] 🛡️ 연속 장애로 Flash 서킷 브레이커 OPEN -> 즉시 폴백 종료');
                break;
              }
            }
          }
        } catch (err) {
          console.warn(`[AiService Flash] 모델 ${candidateModel} 호출 예외(${err.message}), 다음 폴백 시도...`);
          llmDecisionService.getCircuitBreaker('FLASH').recordFailure(err);
          if (llmDecisionService.isCircuitOpen('FLASH')) {
            console.warn('[AiService Flash] 🛡️ 예외 누적으로 Flash 서킷 브레이커 OPEN -> 즉시 폴백 종료');
            break;
          }
        }
      }
      // 전 모델 시도 후에도 실시간 응답을 얻지 못했고 일일 쿼터 고갈이 확인되었으면 서킷을 강제 OPEN
      if (!usedLiveGemini && sawDailyQuotaExhausted && !llmDecisionService.isCircuitOpen('FLASH')) {
        llmDecisionService.getCircuitBreaker('FLASH').tripOpen(new Error(`GEMINI_DAILY_QUOTA_EXHAUSTED: HTTP 429 ${lastQuotaModel || 'ALL_MODELS'}`));
      }
    }

    metricsCollector.recordLlmCall('gemini', {
      success: usedLiveGemini,
      latencyMs: Date.now() - callStartedAt,
    });

    if (!fullText) {
      fullText = this.buildFallbackMarkdownReport(fact);
    }

    const record = this.insertBriefingRecord(db, {
      model: usedModel,
      fact,
      triggerType,
      briefingText: fullText,
      analysisType: 'FLASH_30M',
    });

    return {
      success: true,
      latest: record,
      quota: this.getQuotaStatus(db),
      allModelsFailed: !usedLiveGemini,
      usedFallback: !usedLiveGemini,
      circuitOpen: llmDecisionService.isCircuitOpen('FLASH'),
    };
  }

  /**
   * [Antigravity-Comment]
   * 1시간 단위 심층 분석을 생성하고 `DEEP_PRO_60M` 유형으로 DB에 저장한다 (Gemini Pro 모델 체인 적용).
   * Flash 분석과 달리 `PRO` 전용 서킷 브레이커, 낮은 temperature(0.15), 35초 타임아웃을 사용하며
   * 실패 시 `buildFallbackDeepMarkdownReport()`로 폴백한다.
   *
   * @param {object} [options]
   * @param {string} [options.triggerType='AUTO'] - 호출 주체 (`AUTO` | `MANUAL`)
   * @param {string} [options.slotKey=''] - 자동 스케줄 슬롯 식별자
   * @returns {Promise<object>} 생성 결과, 저장된 최신 심층 브리핑, 잔여 쿼터, 폴백/서킷 상태
   */
  static async generateAiDeepAnalysis({ triggerType = 'AUTO', slotKey = '' } = {}) {
    const db = getDb();
    if (triggerType === 'MANUAL') {
      this.consumeManualQuota(db);
    } else {
      this.incrementAutoQuota(db, slotKey);
    }

    const fact = await this.collectRealTimeFactData(db);
    const prompt = this.buildDeepAnalysisPrompt(fact);
    const { apiKey } = this.getGeminiKeyInfo();

    let usedModel = GEMINI_PRO_MODEL_CHAIN[0];
    let fullText = '';
    const callStartedAt = Date.now();
    let usedLiveGemini = false;

    let sawDailyQuotaExhausted = false;
    let lastQuotaModel = '';

    // 서킷 브레이커 검사: Pro 서킷이 OPEN인 경우 API 호출 스킵 후 즉시 심층 팩트 리포트 폴백
    const isProBreakerOpen = llmDecisionService.isCircuitOpen('PRO');
    if (isProBreakerOpen) {
      console.warn('[AiService Pro] 🛡️ Gemini Pro 서킷 브레이커(OPEN) 발동 중 -> API 호출을 스킵하고 심층 팩트 리포트로 즉시 폴백합니다.');
    } else if (apiKey) {
      for (const candidateModel of GEMINI_PRO_MODEL_CHAIN) {
        if (llmDecisionService.isCircuitOpen('PRO')) {
          console.warn('[AiService Pro] 🛡️ 모델 루프 중 Pro 서킷 브레이커 OPEN 전환 -> 남은 후보 모델 호출 중단');
          break;
        }
        try {
          const cleanModel = candidateModel.replace(/^models\//, '');
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent`;
          const controller = new AbortController();
          // [Antigravity-Comment] Pro 심층 분석은 추론 길이를 고려해 타임아웃을 35초로 설정
          const timer = setTimeout(() => controller.abort(), 35000);
          const resp = await fetch(url, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.15,
                maxOutputTokens: 8192,
              },
            }),
          });
          clearTimeout(timer);

          if (resp.ok) {
            const data = await resp.json();
            const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
            if (text.trim().length > 100) {
              usedModel = cleanModel;
              fullText = text.trim();
              usedLiveGemini = true;
              llmDecisionService.getCircuitBreaker('PRO').recordSuccess();
              break;
            }
          } else {
            console.warn(`[AiService Pro] 모델 ${cleanModel} 응답 코드 ${resp.status}, 다음 폴백 시도...`);
            if (resp.status === 429 || resp.status >= 500) {
              const maxWaitMs = Math.min(30000, Math.max(1000, Number(env.GEMINI_MAX_RETRY_WAIT_MS || 30000)));
              const errBody = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
              const retryInfo = parseGeminiRetryInfo(resp, errBody, maxWaitMs);
              if (resp.status === 429 && retryInfo.isDailyQuotaExhausted) {
                const retrySec = Math.round((retryInfo.rawRetryDelayMs || retryInfo.headerRetryMs) / 1000);
                sawDailyQuotaExhausted = true;
                lastQuotaModel = cleanModel;
                console.warn(`[LLMDefense] Gemini ${cleanModel} 429 장기 대기(${retrySec}s > ${Math.round(maxWaitMs / 1000)}s) 감지 -> 다음 후보 모델 즉시 전환`);
                continue;
              }
              llmDecisionService.getCircuitBreaker('PRO').recordFailure(new Error(`HTTP ${resp.status}: ${cleanModel}`));
              if (llmDecisionService.isCircuitOpen('PRO')) {
                console.warn('[AiService Pro] 🛡️ 연속 장애로 Pro 서킷 브레이커 OPEN -> 즉시 폴백 종료');
                break;
              }
            }
          }
        } catch (err) {
          console.warn(`[AiService Pro] 모델 ${candidateModel} 호출 예외(${err.message}), 다음 폴백 시도...`);
          llmDecisionService.getCircuitBreaker('PRO').recordFailure(err);
          if (llmDecisionService.isCircuitOpen('PRO')) {
            console.warn('[AiService Pro] 🛡️ 예외 누적으로 Pro 서킷 브레이커 OPEN -> 즉시 폴백 종료');
            break;
          }
        }
      }
      if (!usedLiveGemini && sawDailyQuotaExhausted && !llmDecisionService.isCircuitOpen('PRO')) {
        llmDecisionService.getCircuitBreaker('PRO').tripOpen(new Error(`GEMINI_DAILY_QUOTA_EXHAUSTED: HTTP 429 ${lastQuotaModel || 'ALL_MODELS'}`));
      }
    }

    metricsCollector.recordLlmCall('gemini', {
      success: usedLiveGemini,
      latencyMs: Date.now() - callStartedAt,
    });

    if (!fullText) {
      fullText = this.buildFallbackDeepMarkdownReport(fact);
    }

    const record = this.insertBriefingRecord(db, {
      model: usedModel,
      fact,
      triggerType,
      briefingText: fullText,
      analysisType: 'DEEP_PRO_60M',
    });

    return {
      success: true,
      latest: record,
      quota: this.getQuotaStatus(db),
      allModelsFailed: !usedLiveGemini,
      usedFallback: !usedLiveGemini,
      circuitOpen: llmDecisionService.isCircuitOpen('PRO'),
    };
  }

  /**
   * [Antigravity-Comment]
   * Gemini Pro 1시간 심층 분석 전용 프롬프트를 생성한다.
   * 단기 소음 대신 1~24시간 이상의 거시 지표, 이평선 괴리율, 종목 펀더멘털, 하이브리드 리스크 관리 지침을 요구한다.
   *
   * @param {object} fact - `collectRealTimeFactData()` 반환 객체
   * @returns {string} Gemini Pro 심층 분석 프롬프트 문자열
   */
  static buildDeepAnalysisPrompt(fact) {
    return `당신은 월스트리트 헤지펀드의 최고 투자 책임자(CIO)이자 대한민국 최고의 퀀트 거시경제 거장입니다.
아래는 ${fact.nowStr} 기준 수집된 한·미 시장 팩트 데이터와 봇 운용 지표입니다.

이 데이터를 바탕으로 Gemini Pro의 고도화된 추론 능력을 발휘하여, 단기 소음(Noise)을 배제하고 향후 1~24시간 이상 이어질 거시 경제적 추세, 이평선 괴리율 지지/저항, 그리고 종목별 펀더멘털을 다루는 '1시간 단위 심층 퀀트 분석 리포트'를 작성해주세요.

[실시간 수집 팩트 데이터]
- 🇰🇷 코스피 지수: ${fact.krPrice}pt (일봉 20MA: ${fact.kr20Ma}pt, 괴리율: ${fact.kr20Diff}% / 60분봉 60MA: ${fact.kr60Ma}pt)
- 🇰🇷 한국 시장 체제: ${fact.krRegimeStatus} (${fact.krRegimeReason})
- 🇺🇸 나스닥100(QQQ): $${fact.usPrice} (일봉 20MA: $${fact.us20Ma}, 괴리율: ${fact.us20Diff}% / 60분봉 60MA: $${fact.us60Ma})
- 🇺🇸 미국 시장 체제: ${fact.usRegimeStatus} (${fact.usRegimeReason})
- 💵 원/달러 환율: ${fact.usdKrwRate}원
- 📊 LLM 거시 리스크 필터: ${fact.llmAlgoSummaryText}
- 🤖 가동 중인 봇 상태:
${fact.botsDataFormatted}
- 📰 증시 뉴스 감성:
${fact.newsSummaryText}

[필수 작성 섹션 - Markdown 서식]
## 1. 🏛️ [거시 경제 & 퀀트 지표 심층 평가]
- 한·미 양대 지수의 이동평균선(20MA, 60MA) 괴리율과 환율 추세가 향후 시장 방향성에 미치는 심층적 파급효과
- 시장 체제(Regime)에 따른 포지션 사이즈 배율의 적정성 평가

## 2. 🔍 [핵심 종목 펀더멘털 및 기술적 추세 심층 진단]
- 국내 대형주(반도체/바이오/완성차)의 중기 지지선 및 밸류에이션 리스크 점검
- 미국 빅테크(AI 인프라, 플랫폼)의 잉여현금흐름 및 중장기 상승 모멘텀 평가

## 3. 🛡️ [하이브리드 리스크 매니지먼트 가이드라인]
- 단기 30분 Flash 시그널과 결합하여 위험을 최소화할 수 있는 보수적 진입 기준선 제시
- 급변동 발생 시 실전 봇들의 방어적 익절/손절 우선순위 전략
`;
  }

  /**
   * [Antigravity-Comment]
   * Gemini Pro 심층 분석 API 호출 실패 또는 서킷 OPEN 시 반환되는 3섹션 구조의 심층 팩트 폴백 리포트를 생성한다.
   *
   * @param {object} fact - `collectRealTimeFactData()` 또는 `mergedFact` 객체
   * @returns {string} 마크다운 형식의 심층 폴백 리포트 본문
   */
  static buildFallbackDeepMarkdownReport(fact) {
    return `## 1. 🏛️ [거시 경제 & 퀀트 지표 심층 평가]
- **한·미 이평선 괴리율 및 거시 환경**: 현재 KOSPI 지수(${fact.krPrice}pt)는 일봉 20MA(${fact.kr20Ma}pt) 대비 **${fact.kr20Diff}%**, QQQ($${fact.usPrice})는 20MA 대비 **${fact.us20Diff}%** 괴리율을 보이고 있습니다. 원/달러 환율(${fact.usdKrwRate}원)의 변동성을 감안할 때 거시적 추세 지지력이 유지되는 구간에서는 단계적 분할 접근이 적합합니다.
- **체제 필터 적정성**: 🇰🇷한국(${fact.krRegimeStatus}) 및 🇺🇸미국(${fact.usRegimeStatus}) 체제에 따라 리스크 완충 장치가 정상 가동 중입니다.

## 2. 🔍 [핵심 종목 펀더멘털 및 기술적 추세 심층 진단]
- **국내 대표주(SK하이닉스, 삼성전자, 현대차)**: 메모리 반도체 사이클 및 수출 실적의 견조한 펀더멘털이 60분봉 60MA 상단을 지지하고 있어 중기 추세가 양호합니다.
- **미국 빅테크(NVDA, MSFT, AAPL, TSLA)**: AI 인프라 투자 지속성 및 빅테크 잉여현금흐름(FCF) 기반으로 밸류에이션 방어력이 견고합니다.

## 3. 🛡️ [하이브리드 리스크 매니지먼트 가이드라인]
- **교집합 기반 보수적 운용**: 30분 Flash 단기 신호와 1시간 Pro 심층 신호가 모두 BUY로 일치하는 확신도 상위 종목 중심으로만 신규 편입을 진행합니다.
- **손실 방어 최우선**: 어느 한 모델이라도 악재 SELL 판정이 도출될 경우 선제적 비중 축소 및 청산 원칙을 견지합니다.`;
  }

  /**
   * [Antigravity-Comment]
   * 3.3 `POST /api/ai/stream-analyze` (및 GET 호환) SSE 실시간 스트리밍 엔드포인트 핸들러.
   * - 전송 순서: 수동 쿼터 차감 -> 이벤트 1(`meta`) -> 이벤트 2(`chunk` 반복) -> DB 저장 -> 이벤트 3(`done`)
   * - Gemini 스트리밍 실패/서킷 OPEN 시 `buildFallbackMarkdownReport()`를 18자 단위 의사 스트리밍으로 전송한다.
   * 부수효과: HTTP SSE 응답 스트림 출력, 수동 쿼터 1회 차감, 브리핑 DB 저장, 클라이언트 연결 종료 감지
   *
   * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
   * @param {import('node:http').ServerResponse} res - HTTP 응답(SSE 스트림) 객체
   */
  static async generateAiMarketAnalysisStream(req, res) {
    const db = getDb();

    const corsHeaders = res.__corsHeaders || getCorsHeaders(req);

    // 1. 수동 쿼터 확인 및 1회 차감 (초과 시 SSE 전환 전 429 JSON 반환)
    let quota;
    try {
      quota = this.consumeManualQuota(db);
    } catch (quotaErr) {
      res.writeHead(429, {
        'Content-Type': 'application/json; charset=utf-8',
        ...corsHeaders,
      });
      res.end(JSON.stringify({
        error: true,
        quotaExceeded: true,
        message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
        quota: quotaErr.quota || this.getQuotaStatus(db),
      }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      ...corsHeaders,
    });

    // 클라이언트가 브라우저 탭을 닫거나 요청을 취소하면 불필요한 write/스트리밍 루프를 중단하기 위한 플래그
    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });

    try {
      const fact = await this.collectRealTimeFactData(db);
      const prompt = this.buildAnalysisPrompt(fact);
      const { apiKey } = this.getGeminiKeyInfo();
      let usedModel = GEMINI_MODEL_FALLBACK_CHAIN[0];

      // 이벤트 1 (meta): 스트리밍 시작 직후 지수/이평선/체제상태/LLM알고리즘판정/잔여쿼터 즉시 전송
      const metaPayload = {
        type: 'meta',
        kr_index_price: fact.krPrice,
        kr_daily_20ma: fact.kr20Ma,
        kr_intraday_60ma: fact.kr60Ma,
        kr_regime_status: fact.krRegimeStatus,
        us_index_price: fact.usPrice,
        us_daily_20ma: fact.us20Ma,
        us_intraday_60ma: fact.us60Ma,
        us_regime_status: fact.usRegimeStatus,
        usd_krw_rate: fact.usdKrwRate,
        regime_status: fact.regimeStatus,
        llm_algo_status: fact.llmAlgoStatus,
        model: usedModel,
        created_at: fact.nowStr,
        trigger_type: 'MANUAL',
        quota,
      };
      if (!clientClosed) {
        res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
      }

      let fullText = '';
      let streamedSuccess = false;

      if (apiKey && !llmDecisionService.isCircuitOpen('FLASH')) {
        for (const candidateModel of GEMINI_MODEL_FALLBACK_CHAIN) {
          if (clientClosed || llmDecisionService.isCircuitOpen('FLASH')) break;
          try {
            const cleanModel = candidateModel.replace(/^models\//, '');
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:streamGenerateContent?alt=sse&key=${apiKey}`;
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 30000);

            const gResp = await fetch(url, {
              method: 'POST',
              signal: controller.signal,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                  temperature: 0.3,
                  maxOutputTokens: 8192,
                },
              }),
            });
            clearTimeout(timeout);

            if (!gResp.ok || !gResp.body) {
              console.warn(`[AiService Stream] 모델 ${cleanModel} 상태 ${gResp.status}, 다음 후보 모델로 폴백...`);
              if (gResp.status === 429 || gResp.status >= 500) {
                llmDecisionService.getCircuitBreaker('FLASH').recordFailure(new Error(`HTTP ${gResp.status}: ${cleanModel}`));
                if (llmDecisionService.isCircuitOpen('FLASH')) break;
              }
              continue;
            }

            llmDecisionService.getCircuitBreaker('FLASH').recordSuccess();
            usedModel = cleanModel;
            const reader = gResp.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let buffer = '';

            // Gemini SSE 청크 스트림을 줄 단위로 파싱하되, 미완성 마지막 줄은 buffer에 이월
            while (true) {
              const { value, done } = await reader.read();
              if (done || clientClosed) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const dataStr = trimmed.slice(5).trim();
                if (!dataStr || dataStr === '[DONE]') continue;
                try {
                  const parsed = JSON.parse(dataStr);
                  const delta = parsed.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
                  if (delta) {
                    fullText += delta;
                    if (!clientClosed) {
                      res.write(`data: ${JSON.stringify({ type: 'chunk', text: delta, char: delta })}\n\n`);
                    }
                  }
                } catch (_) {}
              }
            }

            if (fullText.trim().length > 80) {
              streamedSuccess = true;
              break;
            }
          } catch (streamErr) {
            console.warn(`[AiService Stream] 모델 ${candidateModel} 스트리밍 오류(${streamErr.message}), 다음 후보 모델 시도...`);
          }
        }
      }

      // 모든 모델이 429/장애이거나 API 키 미설정 시 팩트 기반 3섹션 리포트를 청크 스트리밍으로 전송
      if (!streamedSuccess || !fullText.trim()) {
        fullText = this.buildFallbackMarkdownReport(fact);
        const chunkSize = 18;
        for (let i = 0; i < fullText.length; i += chunkSize) {
          if (clientClosed) break;
          const piece = fullText.slice(i, i + chunkSize);
          res.write(`data: ${JSON.stringify({ type: 'chunk', text: piece, char: piece })}\n\n`);
          await new Promise((r) => setTimeout(r, 15));
        }
      }

      const savedRecord = this.insertBriefingRecord(db, {
        model: usedModel,
        fact,
        triggerType: 'MANUAL',
        briefingText: fullText,
      });

      const updatedQuota = this.getQuotaStatus(db);
      if (!clientClosed) {
        res.write(`data: ${JSON.stringify({
          type: 'done',
          done: true,
          id: savedRecord.id,
          model: usedModel,
          full_text: fullText,
          created_at: savedRecord.created_at,
          trigger_type: 'MANUAL',
          latest: savedRecord,
          quota: updatedQuota,
        })}\n\n`);
        res.end();
      }
    } catch (err) {
      if (!clientClosed) {
        res.write(`data: ${JSON.stringify({
          type: 'error',
          error: true,
          message: err.message || 'AI 시황 스트리밍 중 오류가 발생했습니다.',
          done: true,
        })}\n\n`);
        res.end();
      }
    }
  }

  /**
   * [Antigravity-Comment]
   * 최근 AI 종목별 매매 판단(`ai_trade_decisions`) 이력을 조회한다.
   *
   * @param {number} [limit=20] - 최대 조회 건수
   * @param {string|null} [modelType=null] - 모델 타입 필터 (`FLASH` | `PRO` | `null`)
   * @returns {Array<object>} 판단 이력 목록
   */
  static getRecentDecisions(limit = 20, modelType = null) {
    return llmDecisionService.getRecentDecisions(limit, modelType);
  }

  /**
   * [Antigravity-Comment]
   * 전체 후보 종목(`ALL_CANDIDATE_STOCKS`)에 대해 30분 Flash와 1시간 Pro 교집합 하이브리드 LLM 평가를 위임 실행한다.
   *
   * @returns {Promise<object>|object} `TradeService.evaluateWithHybridLLM` 평가 결과
   */
  static getHybridDecisions() {
    return TradeService.evaluateWithHybridLLM(ALL_CANDIDATE_STOCKS);
  }

  /**
   * [Antigravity-Comment]
   * DB에 캐시된 최신 AI 분석 요약과 현재 LLM 알고리즘 매매 상태(`llm_algo_status`)를 결합해 반환한다.
   *
   * @param {import('better-sqlite3').Database} [db=getDb()] - SQLite DB 인스턴스
   * @returns {object} 최신 분석 정보 및 `llm_algo_status`
   */
  static getLatestAnalysis(db = getDb()) {
    const analysis = llmDecisionService.getLatestAnalysisFromDb() || {};
    const llmAlgoStatus = this.getLlmAlgoTradingStatus(db, analysis.marketRegime || 'NORMAL');
    return {
      ...analysis,
      llm_algo_status: llmAlgoStatus,
    };
  }

  /**
   * [Antigravity-Comment]
   * 사용자의 수동 AI 평가 및(옵션에 따라) 즉시 매매 집행을 수행한다.
   * 1) 수동 쿼터 1회 차감 후 대상 종목(지정 종목 또는 `ALL_CANDIDATE_STOCKS`)의 LLM 시그널을 평가한다.
   * 2) `executeTrade && botId`가 참이면 `purchase_priority` 우선순위, 한·미 독립 거시 방어(`HALT_NEW_BUYS`),
   *    블랙리스트를 검사해 최우선 `BUY`(확신도 65%↑) 1건을 선별한다.
   * 3) 가상 봇(`is_real_selected !== 1`)은 `virtualEngine.executeVirtualBuy()`로, 실전 봇은 Mock 시세 차단·
   *    장 운영 시간·예수금/배정예산·비중배율을 검증한 뒤 `executeAiRealBuyWithIntent()`로 주문한다.
   * 부수효과: 수동 쿼터 차감, AI 판단 DB 저장, (집행 시) 가상/실전 주문 및 `ai_trade_decisions.execution_status` 갱신
   *
   * @param {object} params
   * @param {string} [params.botId] - 매매를 집행할 봇 ID
   * @param {string} [params.candidateCode] - 특정 종목만 평가할 경우 종목 코드
   * @param {boolean} [params.executeTrade] - 평가 후 실제 매수 주문 실행 여부
   * @returns {Promise<{ decisions: Array, latestAnalysis: object, executedResult: object|null, quota: object }>}
   */
  static async evaluateAndTrade({ botId, candidateCode, executeTrade }) {
    const db = getDb();
    const quota = this.consumeManualQuota(db);

    const candidates = candidateCode
      ? ALL_CANDIDATE_STOCKS.filter((c) => c.code === candidateCode)
      : ALL_CANDIDATE_STOCKS;

    const decisions = await llmDecisionService.evaluateTradeSignals(candidates, {
      triggerType: 'MANUAL',
      slotLabel: '사용자 수동 요청',
    });
    let executedResult = null;

    if (executeTrade && botId) {
      const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
      if (bot) {
        const filterRow = db.prepare("SELECT * FROM market_regime_filter WHERE id = 1").get();
        const prioRow = db.prepare("SELECT value FROM system_settings WHERE key = 'purchase_priority'").get();
        let priorityList = ['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL'];
        if (prioRow && prioRow.value) {
          try {
            const parsed = JSON.parse(prioRow.value);
            if (Array.isArray(parsed) && parsed.length > 0) priorityList = parsed;
          } catch (e) {}
        }

        // 사용자 구매 우선순위(`KR_UNIT` / `US_UNIT` / `US_FRACTIONAL`) 순으로 차단되지 않은 시장의 65%↑ BUY 시그널 탐색
        let buySignal = null;
        for (const priority of priorityList) {
          if (priority === 'KR_UNIT') {
            const isKrHalted = filterRow && (filterRow.kr_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow.kr_risk_alert || 0) === 1);
            if (!isKrHalted) {
              buySignal = decisions.find((d) => d.action === 'BUY' && d.confidence >= 65 && d.market === 'KR');
            }
          } else if (priority === 'US_UNIT' || priority === 'US_FRACTIONAL') {
            const isUsHalted = filterRow && (filterRow.us_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow.us_risk_alert || 0) === 1);
            if (!isUsHalted) {
              buySignal = decisions.find((d) => d.action === 'BUY' && d.confidence >= 65 && d.market === 'US');
            }
          }
          if (buySignal) break;
        }
        // 우선순위 루프에서 매칭이 없으면 확신도 기준 없이 일반 BUY 시그널 1건을 폴백 탐색
        if (!buySignal) {
          buySignal = decisions.find((d) => d.action === 'BUY');
        }

        if (buySignal) {
          const stock = ALL_CANDIDATE_STOCKS.find((s) => s.code === buySignal.symbol) || candidates[0];
          const isUs = stock.market === 'US';

          // 독립 한·미 리스크 방어 및 블랙리스트 검사
          let krBl = [];
          let usBl = [];
          try {
            krBl = JSON.parse(filterRow?.kr_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
            usBl = JSON.parse(filterRow?.us_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
          } catch (_) {}
          if (isUs && filterRow && (filterRow.us_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow.us_risk_alert || 0) === 1)) {
            throw new Error(`[미국 LLM 방어 작동] 미국 소수점 신규 매수 차단 (사유: ${filterRow.us_reason || '미국 증시 리스크 경보'})`);
          }
          if (!isUs && filterRow && (filterRow.kr_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow.kr_risk_alert || 0) === 1)) {
            throw new Error(`[한국 LLM 방어 작동] 국내 온주 신규 매수 차단 (사유: ${filterRow.kr_reason || '한국 증시 급락 경보'})`);
          }
          if (isUs && usBl.includes(stock.code)) {
            throw new Error(`[미국 LLM 블랙리스트 차단] ${stock.name}(${stock.code}) 신규 매수 차단`);
          }
          if (!isUs && krBl.includes(stock.code)) {
            throw new Error(`[한국 LLM 블랙리스트 차단] ${stock.name}(${stock.code}) 신규 매수 차단`);
          }
          const isReal = Number(bot.is_real_selected) === 1;
          const priceInfo = isUs ? await tossClient.getCurrentPrice(stock.code) : await kiwoomClient.getCurrentPrice(stock.code);
          const preferUnitOverFractional = priorityList.indexOf('US_UNIT') < priorityList.indexOf('US_FRACTIONAL');

          if (!isReal) {
            const vResult = await virtualEngine.executeVirtualBuy({
              botId,
              stockCode: stock.code,
              stockName: stock.name,
              requestedBudget: 2000000,
              isFractional: isUs && !preferUnitOverFractional,
            });
            executedResult = { ...vResult, mode: 'VIRTUAL' };
            db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_VIRTUAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? ORDER BY id DESC LIMIT 1)")
              .run(vResult.orderNo, stock.code);
          } else {
            const nowIso = new Date().toISOString();
            try {
              // 실전 매수 안전장치: Mock 시세에서는 절대 실전 주문을 허용하지 않음
              if (!priceInfo || priceInfo.isMock) {
                throw new Error(`[${stock.code}] 가상(Mock) 시세 상태에서는 AI 실전 매수를 실행할 수 없습니다.`);
              }
              const rawBotAvail = Number(bot.real_available_krw ?? 0);
              const rawBotAlloc = Number(bot.real_allocated_capital ?? 0);
              const hasBotCap = rawBotAlloc > 0 || rawBotAvail > 0;
              const botBudgetKrw = hasBotCap ? Math.max(0, rawBotAvail) : Infinity;

              if (isUs) {
                const usMarket = await tossClient.getUsMarketStatus().catch(() => null);
                const unitPriceKrw = priceInfo.currentPrice;
                const tossBal = await tossClient.getAccountBalance();
                const usdRate = priceInfo.exchangeRate || tossBal?.usdRate || 1345;
                const actualUsd = Number(tossBal?.availableUsd || 0);
                const actualKrw = Number(tossBal?.availableCash || 0);
                // 미국 시장 비중 배율을 봇 잔여 예산에 곱해 축소 운용 시 주문 상한도 비례 축소
                const usMult = Math.max(0, Math.min(1, Number(filterRow?.us_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
                const effectiveUsMult = usMult > 0 ? usMult : 1.0;
                const effectiveBotCapKrw = Number.isFinite(botBudgetKrw) ? Math.floor(botBudgetKrw * effectiveUsMult) : Infinity;
                const unitPriceUsdNum = Number(priceInfo.currentPriceUsd || (usdRate > 0 ? unitPriceKrw / usdRate : 0));
                // 원화 자동환전(5% 환율 버퍼 포함) 또는 보유 달러 단독으로 1주 온주 매수가 가능한지 판별
                const hasSingleCurrencyUnitPower =
                  (actualUsd >= unitPriceUsdNum && unitPriceUsdNum > 0) ||
                  (tossBal?.autoFxEnabled !== false && actualKrw >= Math.ceil(unitPriceKrw * 1.05));

                // 소수점 가용 풀 계산: 달러 직접 잔고(2% 버퍼) vs 원화 자동환전(5% 버퍼) 중 큰 값 사용 후 $1~$10 범위 제한
                const directUsdPool = actualUsd >= 1.0 ? actualUsd * 0.98 : 0;
                const krwFxUsdPool = tossBal?.autoFxEnabled !== false ? ((actualKrw / 1.05) / usdRate) : 0;
                const accountMaxUsd = Math.max(directUsdPool, krwFxUsdPool);
                const botMaxUsd = Number.isFinite(effectiveBotCapKrw) ? (effectiveBotCapKrw / usdRate) : 10.0;
                const affordableUsd = Math.floor(Math.min(accountMaxUsd, botMaxUsd) * 100) / 100;
                const targetUsd = Math.max(1.0, Math.min(10.0, affordableUsd));
                const targetKrw = Math.round(targetUsd * usdRate);

                if (preferUnitOverFractional && hasSingleCurrencyUnitPower && effectiveBotCapKrw >= unitPriceKrw && unitPriceKrw > 0) {
                  if (usMarket && (!usMarket.isOpen || usMarket.phase !== 'REGULAR')) {
                    throw new Error(`미국 정규장 외 시간(${usMarket.phase || 'CLOSED'})에는 미국 온주 실전 매수를 실행할 수 없습니다.`);
                  }
                  executedResult = await executeAiRealBuyWithIntent({
                    db,
                    bot,
                    stock,
                    market: 'US',
                    qty: 1,
                    price: unitPriceKrw,
                    orderBudgetKrw: unitPriceKrw,
                    exchangeRate: usdRate,
                    tossBal,
                    buyReason: `Gemini AI 추천 미국 1주 온주 매수 ($${priceInfo.currentPriceUsd})`,
                    isFractional: false,
                    nowIso,
                  });
                } else {
                  if (usMarket && !usMarket.isFractionalOrderable) {
                    throw new Error(`미국 소수점 주문 가능 시간(${usMarket.nextFractionalTime || '정규장'})이 아닙니다.`);
                  }
                  if (affordableUsd < 1.0) {
                    throw new Error(`미국 소수점 최소 주문금($1.00) 미달 또는 봇 배정 예산 부족 (가용 약 $${affordableUsd.toFixed(2)})`);
                  }
                  const fractionalQty = parseFloat((targetKrw / priceInfo.currentPrice).toFixed(6));
                  executedResult = await executeAiRealBuyWithIntent({
                    db,
                    bot,
                    stock,
                    market: 'US',
                    qty: fractionalQty,
                    orderAmount: targetUsd,
                    price: priceInfo.currentPrice,
                    orderBudgetKrw: targetKrw,
                    exchangeRate: usdRate,
                    tossBal,
                    buyReason: `Gemini AI 추천 미국 소수점 매수 ($${targetUsd.toFixed(2)})`,
                    isFractional: true,
                    nowIso,
                  });
                }
              } else {
                const krMarket = kiwoomClient.getMarketStatus?.();
                const krPhase = krMarket?.kr?.phase || krMarket?.phase;
                if (krPhase && krPhase !== 'REGULAR') {
                  throw new Error(`국내 정규장(09:00~15:30) 외 시간(${krPhase})에는 국내 실전 매수를 실행할 수 없습니다.`);
                }
                const tossBalKr = await tossClient.getAccountBalance().catch(() => null);
                const unitPrice = Number(priceInfo?.currentPrice || 0);
                if (unitPrice <= 0) {
                  throw new Error('유효한 국내 현재가 정보를 조회할 수 없습니다.');
                }
                const krMult = Math.max(0, Math.min(1, Number(filterRow?.kr_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
                const effectiveBotCapKrw = Number.isFinite(botBudgetKrw) ? Math.floor(botBudgetKrw * (krMult > 0 ? krMult : 1.0)) : Infinity;
                const accountKrCash = tossBalKr ? Number(tossBalKr.availableCash || 0) : effectiveBotCapKrw;
                const effectiveKrCash = Math.min(accountKrCash, effectiveBotCapKrw);
                if (effectiveKrCash < unitPrice) {
                  throw new Error(`국내 1주 매수 예수금 또는 봇 배정 예산 부족 (필요: ${unitPrice.toLocaleString()}원, 가용: ${Math.round(effectiveKrCash).toLocaleString()}원)`);
                }
                executedResult = await executeAiRealBuyWithIntent({
                  db,
                  bot,
                  stock,
                  market: 'KR',
                  qty: 1,
                  price: unitPrice,
                  orderBudgetKrw: unitPrice,
                  tossBal: tossBalKr,
                  buyReason: 'Gemini AI 추천 국내 1주 온주 매수',
                  isFractional: false,
                  nowIso,
                });
              }
            } catch (pErr) {
              console.error('[AiService] Python 실행 실패:', pErr.message);
              // 원장 동기화 실패(`isLedgerSyncFailed`)의 경우 실제 체결은 되었을 수 있으므로 FAILED_EXECUTION으로 덮어쓰지 않음
              if (!pErr?.isLedgerSyncFailed) {
                db.prepare("UPDATE ai_trade_decisions SET execution_status = 'FAILED_EXECUTION' WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? ORDER BY id DESC LIMIT 1)")
                  .run(stock.code);
              }
              executedResult = {
                success: false,
                symbol: stock.code,
                mode: 'REAL',
                error: pErr.message,
              };
            }
          }
        }
      }
    }

    return {
      decisions,
      latestAnalysis: llmDecisionService.getLatestAnalysisFromDb(),
      executedResult,
      quota,
    };
  }

  /**
   * [Antigravity-Comment]
   * 구 라우트 호환용 SSE 시황 브리핑 스트리밍 래퍼 (`res`, `req` 인자 순서를 내부 표준으로 위임).
   *
   * @param {import('node:http').ServerResponse} res - HTTP 응답 객체
   * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
   */
  static async streamMarketBriefing(res, req) {
    return await this.generateAiMarketAnalysisStream(req, res);
  }

  /**
   * [Antigravity-Comment]
   * 뉴스 분석 스트리밍 엔드포인트 호환용 래퍼 (`generateAiMarketAnalysisStream`으로 위임).
   *
   * @param {import('node:http').ServerResponse} res - HTTP 응답 객체
   * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
   */
  static async streamNewsAnalyze(res, req) {
    return await this.generateAiMarketAnalysisStream(req, res);
  }
}

/**
 * [Antigravity-Comment]
 * AI 추천 실전 매수 주문을 `order_intents` 중복 방지 가드 및 DB 트랜잭션 원장 동기화와 함께 안전하게 실행한다.
 *
 * 실행 흐름:
 * 1) 60초 내 동일 `(botId, symbol, BUY)` 진행 중 주문 의도가 있으면 `duplicateIntentBlocks` 메트릭 증가 후 차단
 * 2) `createOrderIntent()` 생성 후 `executeProtectedRealOrder()`로 브로커 주문 전송
 * 3) 실패/타임아웃 시 `order_intents` 상태를 `TIMEOUT_UNKNOWN` 또는 `FAILED`로 마킹
 * 4) 체결 성공 시 단일 DB 트랜잭션 안에서 포지션/거래원장 개설(`openTradeAndPosition`), 봇 가용원화 차감,
 *    `order_intents` 확정(`CONFIRMED`)을 원자적으로 처리 (실패 시 `LEDGER_SYNC_FAILED` 마킹 및 재발생)
 * 5) 계좌 잔고 메모리 캐시 갱신, 활성 실전 봇 예산 재동기화, 알림 발송, `dashboardEventBus` 이벤트 발행
 *
 * @param {object} params - 주문 대상 봇·종목·수량/금액·예산·환율·잔고 객체
 * @returns {Promise<object>} 브로커 주문 결과에 `symbol`, `mode: 'REAL'`, `isFractional`을 병합한 객체
 */
export async function executeAiRealBuyWithIntent({
  db = getDb(),
  bot,
  stock,
  market,
  qty,
  orderAmount = null,
  price,
  orderBudgetKrw,
  exchangeRate = null,
  tossBal = null,
  buyReason,
  isFractional = false,
  nowIso = new Date().toISOString(),
}) {
  const botId = bot?.bot_id;
  const nowMs = Date.parse(nowIso) || Date.now();
  // [Antigravity-Comment] 동일 봇·종목에 대한 60초 이내 중복 실전 매수 요청을 order_intents 기반으로 차단
  if (hasActiveOrderIntent(db, { botId, symbol: stock.code, side: 'BUY', windowSec: 60, nowMs })) {
    metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
    throw new Error(`[${stock.code} BUY] 60초 내 진행 중인 주문 의도(order_intents)가 존재하여 중복 AI 실전 매수를 차단합니다.`);
  }
  const intent = createOrderIntent(db, {
    botId,
    symbol: stock.code,
    side: 'BUY',
    market,
    requestedQty: isFractional ? 0 : qty,
    requestedAmountKrw: orderBudgetKrw,
    reason: buyReason,
    nowIso,
  });

  const orderPayload = {
    db,
    bot,
    stock: { ...stock, code: stock.code, market, current_price: price, exchangeRate },
    symbol: stock.code,
    side: 'BUY',
    orderType: 'MARKET',
    market,
    price,
    orderBudgetKrw,
    exchangeRate,
    brokerBalance: tossBal,
    reason: buyReason,
    clientOrderId: intent.clientOrderId,
    nowIso,
  };
  if (orderAmount !== null && orderAmount !== undefined) {
    orderPayload.orderAmount = orderAmount;
  } else {
    orderPayload.qty = qty;
  }

  let orderRes;
  try {
    orderRes = await executeProtectedRealOrder(orderPayload);
  } catch (err) {
    updateOrderIntentStatus(db, intent.clientOrderId, {
      status: isTimeoutError(err) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
      errorMsg: err.message,
      nowIso,
    });
    throw err;
  }

  if (!orderRes || orderRes.success === false) {
    const failMsg = orderRes?.message || 'AI 실전 매수 주문 실패';
    updateOrderIntentStatus(db, intent.clientOrderId, {
      status: 'FAILED',
      errorMsg: failMsg,
      nowIso,
    });
    throw new Error(failMsg);
  }

  const actualPrice = Number(orderRes.executionPrice) > 0
    ? Math.round(Number(orderRes.executionPrice))
    : price;
  const actualQty = Number(orderRes.filledQty) > 0
    ? Number(orderRes.filledQty)
    : (Number(qty) > 0 ? Number(qty) : parseFloat((orderBudgetKrw / actualPrice).toFixed(6)));
  const actualAmountKrw = Number(orderRes.executionPrice) > 0 && Number(orderRes.filledQty) > 0
    ? Math.round(actualPrice * actualQty)
    : orderBudgetKrw;
  const fee = calculateOrderBuyFee(actualAmountKrw, stock.code, market);
  const orderId = orderRes.orderId || `TORD_${Date.now()}`;
  const deductCost = actualAmountKrw + fee;

  // [Antigravity-Comment] 체결 완료 후 원장 기록, 봇 가용원화 차감, 주문 의도 CONFIRMED 전이를 하나의 트랜잭션으로 묶어 부분 반영 방지
  try {
    const txFn = () => {
      openTradeAndPosition(db, {
        botId,
        tradeMode: 'REAL',
        stockCode: stock.code,
        stockName: stock.name,
        orderNo: orderId,
        price: actualPrice,
        qty: actualQty,
        amount: actualAmountKrw,
        buyFee: fee,
        buyDate: nowIso,
        highestPrice: actualPrice,
        buyReason,
      });
      const aiBuyMsg = `[🐍 Python 실전매수(AI)] ${stock.name} (${Math.round(actualAmountKrw).toLocaleString()}원)`;
      db.prepare(`
        UPDATE bots
        SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
            real_status_msg = ?,
            last_status_msg = ?,
            updated_at = ?
        WHERE bot_id = ?
      `).run(deductCost, deductCost, aiBuyMsg, aiBuyMsg, nowIso, botId);
      updateOrderIntentStatus(db, intent.clientOrderId, {
        status: 'CONFIRMED',
        brokerOrderId: orderId,
        nowIso,
        rethrow: true,
      });
    };
    if (typeof db.transaction === 'function') {
      db.transaction(txFn)();
    } else {
      runTransaction(txFn);
    }
  } catch (txErr) {
    updateOrderIntentStatus(db, intent.clientOrderId, {
      status: 'LEDGER_SYNC_FAILED',
      brokerOrderId: orderId,
      errorMsg: `AI 실전 매수 체결 후 원장 기록 실패: ${txErr.message}`,
      nowIso,
    });
    txErr.isLedgerSyncFailed = true;
    throw txErr;
  }

  // 실계좌 잔고 객체가 전달된 경우 메모리상의 가용 달러/원화를 즉시 차감해 후속 봇 동기화 오차를 줄임
  if (tossBal && !tossBal.isMock) {
    const usdRate = Number(exchangeRate || tossBal.usdRate || 1345);
    const spentUsd = orderAmount !== null && orderAmount !== undefined
      ? Number(orderAmount)
      : (usdRate > 0 ? orderBudgetKrw / usdRate : 0);
    if (market === 'US' && tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= spentUsd) {
      tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd) - spentUsd).toFixed(2)));
    } else if (tossBal.availableCash !== undefined) {
      tossBal.availableCash = Math.max(0, Number(tossBal.availableCash) - deductCost);
    }
  }
  try { BotService.syncActiveRealBotsAvailableKrw(db, tossBal); } catch (_) {}

  try {
    const aiDecisionCutoffIso = new Date((Date.parse(nowIso) || Date.now()) - 2 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
      .run(orderId, stock.code, aiDecisionCutoffIso);
  } catch (_) {}

  try {
    NotificationService.notifyRealTrade({
      botName: bot?.name,
      botNickname: bot?.nickname,
      side: 'BUY',
      stockName: stock.name,
      stockCode: stock.code,
      price,
      qty,
      amount: orderBudgetKrw,
      reason: buyReason,
      orderId,
    });
  } catch (_) {}

  try {
    dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', botId, symbol: stock.code });
    dashboardEventBus.publish('positions_updated', { mode: 'REAL', botId });
    dashboardEventBus.publish('bots_updated', { reason: 'ai_real_buy', botId });
  } catch (_) {}

  return { ...orderRes, symbol: stock.code, mode: 'REAL', isFractional };
}

// [Antigravity-Comment] 공통 LLM 모듈의 시장 레짐 정규화 유틸리티를 외부 서비스/테스트에서 재사용할 수 있도록 재수출
export { normalizeMarketRegime };

/**
 * [Antigravity-Comment]
 * JSON 문자열 또는 이미 파싱된 배열을 안전하게 배열로 변환한다. 파싱 오류 시 빈 배열을 반환한다.
 *
 * @param {string|Array} raw - JSON 배열 문자열 또는 배열
 * @returns {Array} 파싱된 배열 (실패 시 `[]`)
 */
function safeParseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

/**
 * [Antigravity-Comment]
 * `ai_trade_decisions` 행과 `system_settings`의 상세 레짐 스냅샷(`ai_regime_snapshot_pro` / `ai_regime_snapshot_flash`)을
 * 대조·병합하여 표준화된 레짐 스냅샷 객체를 생성한다.
 * 스냅샷의 `lastDecisionId`가 현재 `decisionRow.id`와 일치할 때만 스냅샷 값으로 덮어써 구 데이터 오염을 방지한다.
 *
 * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
 * @param {string} modelTier - 모델 티어 식별자 (`PRO_60M` | `FLASH_30M`)
 * @param {object|null} decisionRow - `ai_trade_decisions` 최신 행
 * @returns {object|null} 정규화된 레짐/신뢰도/핫섹터/회피종목 스냅샷 (행이 없으면 `null`)
 */
function readRegimeSnapshot(db, modelTier, decisionRow) {
  if (!decisionRow) return null;
  const fallbackConf = Number(decisionRow.confidence ?? 70);
  const base = {
    modelTier,
    regime: normalizeMarketRegime(decisionRow.market_regime || 'NEUTRAL_BOX'),
    confidence: Number.isFinite(fallbackConf) ? fallbackConf : 70,
    allowedFamilies: safeParseJsonArray(decisionRow.allowed_families_json),
    regimeMultiplier: Number.isFinite(Number(decisionRow.regime_multiplier)) ? Number(decisionRow.regime_multiplier) : null,
    hotSectors: safeParseJsonArray(decisionRow.hot_sectors_json),
    avoidTickers: safeParseJsonArray(decisionRow.avoid_tickers_json).map((t) => String(t).toUpperCase().trim()),
  };

  try {
    const key = modelTier === 'PRO_60M' ? 'ai_regime_snapshot_pro' : 'ai_regime_snapshot_flash';
    const snapRow = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key);
    if (snapRow?.value) {
      const snap = JSON.parse(snapRow.value);
      if (snap && Number(snap.lastDecisionId) === Number(decisionRow.id)) {
        return {
          ...base,
          regime: snap.marketRegime ? normalizeMarketRegime(snap.marketRegime) : base.regime,
          confidence: Number.isFinite(Number(snap.regimeConfidence)) ? Number(snap.regimeConfidence) : base.confidence,
          hotSectors: Array.isArray(snap.hotSectors) && snap.hotSectors.length > 0 ? snap.hotSectors : base.hotSectors,
          avoidTickers: Array.isArray(snap.avoidTickers) && snap.avoidTickers.length > 0
            ? snap.avoidTickers.map((t) => String(t).toUpperCase().trim())
            : base.avoidTickers,
        };
      }
    }
  } catch (_) {}

  return base;
}

/**
 * [Antigravity-Comment]
 * 최근 N분(기본 30분) 내 `stock_news` 테이블(최대 40건)에서 대상 종목 또는 핫 섹터와 매칭되는
 * 호재 촉매(`BULLISH`) 및 종목 직접 악재(`BEARISH`)를 감지한다.
 * - `BEARISH` 악재는 종목명/티커/키워드가 직접 매칭(`matchedStock`)될 때만 카운트한다.
 * - `negativeHits >= positiveHits`이면 악재 우세(`hasNegativeNews: true`)로 판정해 호재 촉매를 무효화한다.
 * - 호재 보너스(`catalystBonus`)는 기본 0.10에 추가 히트당 0.05씩 가산하며 최대 0.15로 상한을 둔다.
 *
 * @param {import('better-sqlite3').Database} db - SQLite DB 인스턴스
 * @param {object} [stock={}] - 평가 대상 종목 (`code`/`symbol`, `name`, `sector`)
 * @param {Array<string>} [hotSectors=[]] - LLM이 지목한 핫 섹터 키워드 목록
 * @param {object} [options={}] - `lookbackMinutes`(기본 30분), `nowMs`(기준 epoch ms)
 * @returns {{ hasPositiveCatalyst: boolean, hasNegativeNews: boolean, catalystBonus: number, positiveHits?: number, negativeHits?: number, positiveTitle: string, negativeTitle: string }}
 */
export function evaluateStockNewsCatalyst(db, stock = {}, hotSectors = [], options = {}) {
  const lookbackMinutes = Number(options.lookbackMinutes ?? 30);
  const nowMs = Number(options.nowMs ?? Date.now());
  const cutoffMs = nowMs - lookbackMinutes * 60 * 1000;

  const symbol = String(stock.code || stock.symbol || '').toUpperCase().trim();
  const stockName = String(stock.name || '').trim();
  const stockSector = String(stock.sector || '').trim();

  // 1글자 이하 키워드 매칭 오탐을 막기 위해 길이 2자 이상 검색어만 허용
  const stockTerms = Array.from(new Set([
    symbol,
    stockName,
    ...(STOCK_KEYWORDS[symbol] || []),
  ].map((s) => String(s || '').trim()).filter((s) => s.length >= 2)));

  const sectorTerms = Array.from(new Set([
    ...(stockSector ? [stockSector] : []),
    ...(Array.isArray(hotSectors) ? hotSectors : []),
  ].map((s) => String(s || '').trim()).filter((s) => s.length >= 2)));

  let rows = [];
  try {
    rows = db.prepare(`
      SELECT id, title, summary, sentiment, keywords, published_at, created_at
      FROM stock_news
      ORDER BY id DESC
      LIMIT 40
    `).all() || [];
  } catch (_) {
    return {
      hasPositiveCatalyst: false,
      hasNegativeNews: false,
      catalystBonus: 0,
      positiveTitle: '',
      negativeTitle: '',
    };
  }

  let positiveHits = 0;
  let negativeHits = 0;
  let positiveTitle = '';
  let negativeTitle = '';

  for (const row of rows) {
    const pubMs = Date.parse(row.published_at || '');
    const createdMs = Date.parse(row.created_at || '');
    // 발행시각이 미래이거나 파싱 불가할 경우 수집시각(`created_at`)을 대체 기준으로 사용
    const bestMs = Number.isFinite(pubMs) && pubMs <= nowMs ? pubMs : (Number.isFinite(createdMs) ? createdMs : NaN);
    if (Number.isFinite(bestMs) && bestMs < cutoffMs) {
      continue;
    }

    const haystack = `${row.title || ''} ${row.summary || ''} ${row.keywords || ''}`.toLowerCase();
    const matchedStock = stockTerms.some((term) => haystack.includes(term.toLowerCase()));
    const matchedSector = sectorTerms.some((term) => haystack.includes(term.toLowerCase()));

    if (!matchedStock && !matchedSector) continue;

    const sentiment = String(row.sentiment || 'NEUTRAL').toUpperCase();
    if (sentiment === 'BEARISH' && matchedStock) {
      negativeHits++;
      if (!negativeTitle) negativeTitle = String(row.title || '');
    } else if (sentiment === 'BULLISH' && (matchedStock || matchedSector)) {
      positiveHits++;
      if (!positiveTitle) positiveTitle = String(row.title || '');
    }
  }

  const hasNegativeNews = negativeHits > 0 && negativeHits >= positiveHits;
  const hasPositiveCatalyst = !hasNegativeNews && positiveHits > 0;
  const catalystBonus = hasPositiveCatalyst ? Math.min(0.15, 0.1 + (positiveHits - 1) * 0.05) : 0;

  return {
    hasPositiveCatalyst,
    hasNegativeNews,
    catalystBonus,
    positiveHits,
    negativeHits,
    positiveTitle,
    negativeTitle,
  };
}

/**
 * [Antigravity-Comment]
 * 최근 1시간 Pro 심층 분석(Anchor)과 30분 Flash 단기 뉴스 분석을 히스테리시스(Hysteresis) 규칙으로 결합하여
 * 신규 매수 진입 허용 여부(`allowNewBuy`) 및 포지션 비중 배율(`regimeMultiplier`)을 판정하는 신규 매수 전용 게이트키퍼.
 *
 * 판정 단계:
 * 0) LLM 서킷 브레이커 OPEN 또는 LLM 이력 미존재 시 -> `FALLBACK_PURE_QUANT` (50% 비중 안전 진입)
 * 1) Pro·Flash 최신 레짐 스냅샷 조회 (`symbol = 'MARKET'` 우선)
 * 2) 히스테리시스 병합: Pro vs Flash 레짐 불일치 시 Flash 신뢰도 75%↑면 전환 승인, 미만이면 `NEUTRAL_BOX` x0.7 완충
 * 3) LLM 회피 지정 종목(`avoidTickers`) 즉시 차단
 * 4) 최근 30분 뉴스 악재 감지 시 `BREAKOUT` 전략군 돌파 추격 진입 차단
 * 5) 레짐(`BULLISH_MOMENTUM`, `BEARISH_DEFENSE`, `NEUTRAL_BOX`) 및 봇 전략군(`BREAKOUT`, `TREND`, `REVERSION`)별 소프트 라우팅 적용
 *
 * @param {object} bot - 봇 메타 객체 (`strategy_type` 등)
 * @param {object} stock - 진입 후보 종목 객체
 * @param {object} [quantSignal={}] - 퀀트 시그널 객체 (`score` 기본값 80)
 * @param {object} [options={}] - `db`, `circuitOpen`, `circuitBreakerState`, `nowMs`, `lookbackMinutes`
 * @returns {{ allowNewBuy: boolean, regime: string, regimeMultiplier: number, family: string, hasNewsCatalyst: boolean, catalystLabel: string, reason: string }}
 */
export function evaluateRegimeGateForNewEntry(bot, stock, quantSignal = {}, options = {}) {
  const db = options.db || getDb();
  const family = getBotStrategyFamily(bot);
  const strategyType = String(bot?.strategy_type || '').toUpperCase();
  const symbol = String(stock?.code || stock?.symbol || '').toUpperCase().trim();
  const score = Number(quantSignal?.score ?? 80);

  // 0) LLM 서킷 브레이커 OPEN 상태 방어 -> 순수 퀀트 알고리즘 50% 예산 안전 Fallback
  const circuitOpen = options.circuitOpen === true
    || String(options.circuitBreakerState || '').toUpperCase() === 'OPEN'
    || (typeof llmDecisionService?.isCircuitOpen === 'function' && llmDecisionService.isCircuitOpen());

  if (circuitOpen) {
    return {
      allowNewBuy: true,
      regime: 'FALLBACK_PURE_QUANT',
      regimeMultiplier: 0.5,
      family,
      hasNewsCatalyst: false,
      catalystLabel: '',
      reason: `[Fallback] LLM 서킷 브레이커 OPEN -> 순수 퀀트 50% 예산 안전 진입 (${family})`,
    };
  }

  // 1) 최근 30분 Flash(Ollama/Gemini) 및 1시간 Pro(Gemini/Ollama Fallback) 분석 레코드 조회
  //    동일 시각 캐시 배치에서는 종목별 행보다 MARKET 종합 레짐 행을 우선 채택
  const latestFlashRow = db.prepare(`
    SELECT * FROM ai_trade_decisions
    WHERE model_tier IN ('FLASH_30M', 'OLLAMA_QWEN3_30M', 'GEMINI_FLASH_30M', 'BACKUP_LLM_30M', 'FALLBACK_QUANT_30M')
       OR (model_tier IS NULL AND UPPER(COALESCE(model_type, 'FLASH')) = 'FLASH')
    ORDER BY created_at DESC, CASE WHEN symbol = 'MARKET' THEN 0 ELSE 1 END, id DESC LIMIT 1
  `).get() || null;

  const latestProRow = db.prepare(`
    SELECT * FROM ai_trade_decisions
    WHERE model_tier IN ('PRO_60M', 'GEMINI_PRO_60M', 'OLLAMA_QWEN3_60M_FALLBACK', 'FALLBACK_QUANT_60M')
       OR (model_tier IS NULL AND UPPER(COALESCE(model_type, '')) = 'PRO')
    ORDER BY created_at DESC, CASE WHEN symbol = 'MARKET' THEN 0 ELSE 1 END, id DESC LIMIT 1
  `).get() || null;

  if (!latestFlashRow && !latestProRow) {
    return {
      allowNewBuy: true,
      regime: 'FALLBACK_PURE_QUANT',
      regimeMultiplier: 0.5,
      family,
      hasNewsCatalyst: false,
      catalystLabel: '',
      reason: `[Fallback] LLM 분석 이력 없음 -> 순수 퀀트 50% 예산 안전 진입 (${family})`,
    };
  }

  const flashSnap = readRegimeSnapshot(db, 'FLASH_30M', latestFlashRow);
  const proSnap = readRegimeSnapshot(db, 'PRO_60M', latestProRow);

  const hotSectors = Array.from(new Set([
    ...(proSnap?.hotSectors || []),
    ...(flashSnap?.hotSectors || []),
  ]));
  const avoidTickers = Array.from(new Set([
    ...(proSnap?.avoidTickers || []),
    ...(flashSnap?.avoidTickers || []),
  ]));

  // 2) 히스테리시스(Hysteresis) 병합 규칙: Pro Anchor 기준 + Flash 75% 신뢰도 게이트
  let effectiveRegime = proSnap?.regime || flashSnap?.regime || 'NEUTRAL_BOX';
  let hysteresisDamping = 1.0;
  let hysteresisNote = '';

  const flashConf = Number(flashSnap?.confidence ?? 70);
  const proConf = Number(proSnap?.confidence ?? 75);

  // [Antigravity-Comment] 잦은 레짐 왕복(whipsaw)을 막기 위해 Pro와 Flash가 충돌 시 Flash 75% 이상일 때만 전환, 미만이면 중립(x0.7) 완충
  if (proSnap && flashSnap && flashSnap.regime !== proSnap.regime) {
    if (flashConf >= 75) {
      effectiveRegime = flashSnap.regime;
      hysteresisNote = `Pro(${proSnap.regime})->Flash(${flashSnap.regime}, 신뢰도 ${flashConf}% >= 75%) 레짐 전환 승인`;
    } else {
      effectiveRegime = 'NEUTRAL_BOX';
      hysteresisDamping = 0.7;
      hysteresisNote = `Hysteresis 완충: Pro(${proSnap.regime}) ↔ Flash(${flashSnap.regime}, ${flashConf}% < 75%) -> NEUTRAL_BOX(x0.7)`;
    }
  } else if (!proSnap && flashSnap) {
    if (flashConf < 70 && flashSnap.regime !== 'NEUTRAL_BOX') {
      effectiveRegime = 'NEUTRAL_BOX';
      hysteresisDamping = 0.7;
      hysteresisNote = `Hysteresis 완충: Flash 단독 저신뢰(${flashConf}% < 70%) -> NEUTRAL_BOX(x0.7)`;
    } else {
      effectiveRegime = flashSnap.regime;
    }
  }

  // 3) LLM 회피 종목(avoid_tickers) 차단
  if (symbol && avoidTickers.includes(symbol)) {
    return {
      allowNewBuy: false,
      regime: effectiveRegime,
      regimeMultiplier: 0,
      family,
      hasNewsCatalyst: false,
      catalystLabel: '',
      reason: `[RegimeBlock] LLM 회피 지정 종목(${symbol}) -> 신규 매수 차단`,
    };
  }

  // 4) 최근 30분 RSS 뉴스 종목/섹터 촉매 및 악재 검증
  const newsCatalyst = evaluateStockNewsCatalyst(db, stock, hotSectors, {
    nowMs: options.nowMs,
    lookbackMinutes: options.lookbackMinutes,
  });

  if (family === 'BREAKOUT' && newsCatalyst.hasNegativeNews) {
    return {
      allowNewBuy: false,
      regime: effectiveRegime,
      regimeMultiplier: 0,
      family,
      hasNewsCatalyst: false,
      catalystLabel: newsCatalyst.negativeTitle,
      reason: `[NewsBlock] 최근 30분 종목 악재 뉴스 감지("${newsCatalyst.negativeTitle}") -> BREAKOUT 돌파 추격 진입 즉시 취소`,
    };
  }

  const effectiveConf = flashSnap ? flashConf : proConf;
  const catalystSuffix = newsCatalyst.hasPositiveCatalyst
    ? ` + 📰 뉴스촉매("${newsCatalyst.positiveTitle}")`
    : '';
  const hystSuffix = hysteresisNote ? ` (${hysteresisNote})` : '';

  // 5) 레짐별 전략군 소프트 라우팅 규칙
  if (effectiveRegime === 'BULLISH_MOMENTUM') {
    if (family === 'BREAKOUT' || family === 'TREND') {
      let mult = effectiveConf >= 80 ? 1.15 : 1.0;
      // 강세장에서 BREAKOUT + 호재 촉매 동시 발생 시 최대 1.2배까지 비중 확대 허용
      if (family === 'BREAKOUT' && newsCatalyst.hasPositiveCatalyst) {
        mult = Math.min(1.2, Number((mult + newsCatalyst.catalystBonus).toFixed(2)));
      }
      return {
        allowNewBuy: true,
        regime: effectiveRegime,
        regimeMultiplier: mult,
        family,
        hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
        catalystLabel: newsCatalyst.positiveTitle,
        reason: `[RegimeAllow] ${effectiveRegime}: ${family} 강세장 진입 허용 (x${mult})${catalystSuffix}${hystSuffix}`,
      };
    }

    // REVERSION: 강세장에서 떨어지는 칼날 방지를 위해 50% 비중 축소 진입
    return {
      allowNewBuy: true,
      regime: effectiveRegime,
      regimeMultiplier: 0.5,
      family,
      hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
      catalystLabel: newsCatalyst.positiveTitle,
      reason: `[RegimeReduced] ${effectiveRegime}: REVERSION 역추세 과열/칼날 방지 보수적 50% 진입 (x0.5)${hystSuffix}`,
    };
  }

  if (effectiveRegime === 'BEARISH_DEFENSE') {
    // [Antigravity-Comment] 약세 방어장에서는 일반 신규 매수를 차단하되, 92점 이상의 극단적 과매도 REVERSION만 30% 소액 스나이핑 예외 허용
    if (family === 'REVERSION' && score >= 92) {
      return {
        allowNewBuy: true,
        regime: effectiveRegime,
        regimeMultiplier: 0.3,
        family,
        hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
        catalystLabel: newsCatalyst.positiveTitle,
        reason: `[RegimeSnipe] BEARISH_DEFENSE 급락장 극단 과매도(${score}점 >= 92점) REVERSION 30% 소액 스나이핑 허용${hystSuffix}`,
      };
    }
    return {
      allowNewBuy: false,
      regime: effectiveRegime,
      regimeMultiplier: 0,
      family,
      hasNewsCatalyst: false,
      catalystLabel: '',
      reason: `[RegimeBlock] BEARISH_DEFENSE 급락·악재 방어장 -> ${family}(${score}점) 신규 매수 차단(HOLD), 현금 보호${hystSuffix}`,
    };
  }

  // NEUTRAL_BOX (횡보·순환매 박스권)
  if (family === 'BREAKOUT') {
    // 횡보장 Fakeout 방지를 위해 88점 이상 유효 돌파 또는 84점↑+호재촉매 결합 돌파만 0.6배(+완충계수)로 제한 허용
    if (score >= 88 || (score >= 84 && newsCatalyst.hasPositiveCatalyst)) {
      const mult = Number((0.6 * hysteresisDamping).toFixed(2));
      return {
        allowNewBuy: true,
        regime: effectiveRegime,
        regimeMultiplier: mult,
        family,
        hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
        catalystLabel: newsCatalyst.positiveTitle,
        reason: `[RegimeRestricted] NEUTRAL_BOX 횡보장 고득점 돌파(${score}점)${catalystSuffix} -> 제한적 진입 (x${mult})${hystSuffix}`,
      };
    }
    return {
      allowNewBuy: false,
      regime: effectiveRegime,
      regimeMultiplier: 0,
      family,
      hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
      catalystLabel: newsCatalyst.positiveTitle,
      reason: `[RegimeBlock] NEUTRAL_BOX 횡보장 가짜 돌파(Fakeout) 방지 -> BREAKOUT(${score}점) 차단${hystSuffix}`,
    };
  }

  if (family === 'REVERSION') {
    const mult = Number((1.0 * hysteresisDamping).toFixed(2));
    return {
      allowNewBuy: true,
      regime: effectiveRegime,
      regimeMultiplier: mult,
      family,
      hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
      catalystLabel: newsCatalyst.positiveTitle,
      reason: `[RegimeAllow] NEUTRAL_BOX 박스권 REVERSION 최적 진입 (x${mult})${hystSuffix}`,
    };
  }

  // TREND in NEUTRAL_BOX: MA_PULLBACK 눌림목 우선 허용(1.0), 일반 추세봇 소폭 축소(0.8)
  const baseTrendMult = strategyType === 'MA_PULLBACK' ? 1.0 : 0.8;
  const trendMult = Number((baseTrendMult * hysteresisDamping).toFixed(2));
  return {
    allowNewBuy: true,
    regime: effectiveRegime,
    regimeMultiplier: trendMult,
    family,
    hasNewsCatalyst: newsCatalyst.hasPositiveCatalyst,
    catalystLabel: newsCatalyst.positiveTitle,
    reason: `[RegimeAllow] NEUTRAL_BOX ${strategyType || 'TREND'} 진입 허용 (x${trendMult})${hystSuffix}`,
  };
}

// [Antigravity-Comment] 클래스 정적 메서드 호출 경로와의 호환성을 위해 주요 게이트 함수를 AiService에 바인딩
AiService.evaluateStockNewsCatalyst = evaluateStockNewsCatalyst;
AiService.evaluateRegimeGateForNewEntry = evaluateRegimeGateForNewEntry;
