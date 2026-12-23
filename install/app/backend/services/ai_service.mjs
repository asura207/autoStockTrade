/**
 * backend/services/ai_service.mjs — AI 시황·쿼터·실전매수·레짐 게이트 Facade
 */
import fs from "node:fs";
import path from "node:path";
import { getDb, runTransaction } from "../db/index.mjs";
import { BROKER_CONFIG_PATH, PROJECT_ROOT, env } from "../config/env.mjs";
import {
  LLMDecisionService,
  STOCK_KEYWORDS,
  normalizeMarketRegime,
  parseGeminiRetryInfo,
} from "../common/llm_decision_service.mjs";
import { kiwoomClient, tossClient, TOP_KR_STOCKS, ALL_CANDIDATE_STOCKS } from "./market_service.mjs";
import { pythonBridge, TradeService, executeProtectedRealOrder } from "./trade_service.mjs";
import { virtualEngine, BotService } from "./bot_service.mjs";
import { NotificationService } from "../common/notification_service.mjs";
import { calculateOrderBuyFee, openTradeAndPosition } from "../common/trade_ledger.mjs";
import { createOrderIntent, updateOrderIntentStatus, hasActiveOrderIntent, isTimeoutError } from "../common/risk_guard.mjs";
import { metricsCollector } from "../common/metrics_collector.mjs";
import { dashboardEventBus } from "../common/event_bus.mjs";
import { collectRealTimeFactDataImpl } from "./ai/fact_collector.mjs";
import {
  buildAnalysisPromptImpl,
  buildFallbackMarkdownReportImpl,
  insertBriefingRowsImpl,
  insertBriefingRecordImpl,
  extendCachedBriefingImpl,
  generateAiMarketAnalysisImpl,
  generateAiDeepAnalysisImpl,
  buildDeepAnalysisPromptImpl,
  buildFallbackDeepMarkdownReportImpl,
  generateAiMarketAnalysisStreamImpl,
} from "./ai/briefing_generator.mjs";
import { executeAiRealBuyWithIntent } from "./ai/ai_real_buy_executor.mjs";
import {
  evaluateStockNewsCatalyst,
  evaluateRegimeGateForNewEntry,
} from "./ai/regime_gate.mjs";

import {
  llmDecisionService,
  GEMINI_DAILY_TOTAL_FREE_LIMIT,
  GEMINI_DAILY_AUTO_RESERVED,
  GEMINI_DAILY_MANUAL_LIMIT,
  GEMINI_SCHEDULE_HOURS,
  GEMINI_FLASH_MODEL_CHAIN,
  GEMINI_PRO_MODEL_CHAIN,
  GEMINI_MODEL_FALLBACK_CHAIN,
} from "./ai/constants.mjs";

export {
  llmDecisionService,
  GEMINI_DAILY_TOTAL_FREE_LIMIT,
  GEMINI_DAILY_AUTO_RESERVED,
  GEMINI_DAILY_MANUAL_LIMIT,
  GEMINI_SCHEDULE_HOURS,
  GEMINI_FLASH_MODEL_CHAIN,
  GEMINI_PRO_MODEL_CHAIN,
  GEMINI_MODEL_FALLBACK_CHAIN,
  normalizeMarketRegime,
  executeAiRealBuyWithIntent,
  evaluateStockNewsCatalyst,
  evaluateRegimeGateForNewEntry,
};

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


  static async collectRealTimeFactData(db = getDb()) {
    return collectRealTimeFactDataImpl.call(this, db);
  }
  static buildAnalysisPrompt(fact) {
    return buildAnalysisPromptImpl.call(this, fact);
  }
  static buildFallbackMarkdownReport(fact) {
    return buildFallbackMarkdownReportImpl.call(this, fact);
  }
  static insertBriefingRows(db, params) {
    return insertBriefingRowsImpl.call(this, db, params);
  }
  static insertBriefingRecord(db, params) {
    return insertBriefingRecordImpl.call(this, db, params);
  }
  static extendCachedBriefing(db, params = {}) {
    return extendCachedBriefingImpl.call(this, db, params);
  }
  static async generateAiMarketAnalysis(params = {}) {
    return generateAiMarketAnalysisImpl.call(this, params);
  }
  static async generateAiDeepAnalysis(params = {}) {
    return generateAiDeepAnalysisImpl.call(this, params);
  }
  static buildDeepAnalysisPrompt(fact) {
    return buildDeepAnalysisPromptImpl.call(this, fact);
  }
  static buildFallbackDeepMarkdownReport(fact) {
    return buildFallbackDeepMarkdownReportImpl.call(this, fact);
  }
  static async generateAiMarketAnalysisStream(req, res) {
    return generateAiMarketAnalysisStreamImpl.call(this, req, res);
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
              automatic: true,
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
                    stock: { ...stock, ...priceInfo },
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
                    stock: { ...stock, ...priceInfo },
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
                const krRealTradingRow = db.prepare("SELECT value FROM system_settings WHERE key = 'kr_real_trading_enabled'").get();
                if (krRealTradingRow && String(krRealTradingRow.value).toLowerCase() === 'false') {
                  throw new Error('미국장 전용 실전 운용 설정(kr_real_trading_enabled=false)으로 국내 주식은 분석만 수행하며 실전 매수는 보류됩니다.');
                }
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
                  stock: { ...stock, ...priceInfo },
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

AiService.evaluateStockNewsCatalyst = evaluateStockNewsCatalyst;
AiService.evaluateRegimeGateForNewEntry = evaluateRegimeGateForNewEntry;
