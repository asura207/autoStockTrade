/**
 * [Antigravity-Comment]
 * @fileoverview 듀얼 트랙 자율 트레이딩 스케줄러 및 실전/가상 매매 오케스트레이션 서비스
 *
 * [아키텍처 내 위치]
 * - 백엔드 코어 서비스 계층(`backend/services/`)의 최상위 실행 엔진(Orchestrator)입니다.
 * - 서버 기동 시 `schedulerService.start()`로 활성화되며, 두 개의 비동기 타이머 루프를 독립 운영합니다.
 *   1) 7초 주기 트레이딩 루프(`runCycle`): 시세 수집 -> Track A(11대 가상 퀀트 아레나) -> 주간 로테이션 체크
 *      -> Track B(실전 선택 봇 주문/청산) -> 자산 스냅샷/백업/Watchdog/10분 원장 대사
 *   2) 10초 주기 AI 스케줄 감시 루프(`aiScheduleTimer`): 자정 로그 로테이션, 30분 Flash(KST :00/:30),
 *      60분 Pro(KST :00) LLM 시황·레짐 분석 슬롯 도래 여부 점검 및 다중 폴백 실행
 *
 * [주요 의존 모듈 및 외부 연동]
 * - DB / 트랜잭션: `backend/db/index.mjs` (`getDb`, `runTransaction`), `pg_sync.mjs` (PG->SQLite 백업)
 * - 증권사/시세 브로커: `market_service.mjs` (`kiwoomClient` 국내 시세·장상태, `tossClient` 해외 시세·토스 실계좌)
 * - 실전 주문 실행·안전장치: `trade_service.mjs` (`pythonBridge`, `executeProtectedRealOrder`),
 *   `pre_trade_guard.mjs` (일일 킬스위치·종목 쿨다운·원장 대사), `risk_guard.mjs` (Order Intent 멱등성·타임아웃 복구),
 *   `trade_ledger.mjs` (매수/매도 원장 원자적 개설·청산 및 수수료/세금 계산)
 * - 퀀트·AI 판단: `quant_algorithms.mjs` (순수 알고리즘 진입/청산·동적 사이징),
 *   `ai_service.mjs` / `llm_decision_service.mjs` (Ollama 로컬 -> Gemini Flash/Pro -> Backup LLM -> 3순위 순수 퀀트 폴백)
 * - 모니터링·알림: `notification_service.mjs`, `metrics_collector.mjs`, `event_bus.mjs`, `log_rotator.mjs`
 */
import path from 'node:path';
import { PROJECT_ROOT, env, getBrokerAccountMode } from '../config/env.mjs';
import { getDb, runTransaction, safeNum } from '../db/index.mjs';
import { syncPgToSqliteBackup } from '../db/pg_sync.mjs';
import {
  DEFAULT_RETENTION_DAYS,
  formatLocalYyyymmdd,
  msUntilNextLocalMidnight,
  rotateAndCleanupLogs,
} from '../common/log_rotator.mjs';
import { reopenActiveDailyLogger } from '../common/daily_logger.mjs';
import { MarketService, kiwoomClient, tossClient, TOP_KR_STOCKS, TOP_US_STOCKS, ALL_CANDIDATE_STOCKS } from './market_service.mjs';
import {
  virtualEngine,
  BotService,
  rotateWeeklyTopBotsByFamily,
  syncActiveRealBotsAvailableKrw,
} from './bot_service.mjs';
import { TradeService, pythonBridge, executeProtectedRealOrder } from './trade_service.mjs';
import {
  checkAndTriggerDailyKillSwitch,
  registerSymbolCooldown,
  reconcileLocalWithBroker,
  resetPreTradeGuardMemoryForTest,
} from '../common/pre_trade_guard.mjs';
import {
  evaluatePureQuantAlgorithm,
  evaluatePureQuantExit,
  calculateDynamicPositionSize,
  getBotStrategyFamily,
  computeMarketBreadth,
  validateUsExtendedLiquidity,
} from '../common/quant_algorithms.mjs';
import {
  getUsMarketSessionStatus,
  calculateUsLimitPrice,
  loadUs23hSettings,
} from '../common/market_session.mjs';
import { enrichStockWithIndicators } from '../common/indicator_calculator.mjs';
import { AiService, llmDecisionService, evaluateRegimeGateForNewEntry } from './ai_service.mjs';
import {
  syncInvestorFlows,
  refreshIntradayProvisional,
  getKstParts,
  isKrRegularSession,
  INTRADAY_REFRESH_INTERVAL_MS,
  BACKFILL_TARGET_TRADING_DAYS,
} from './investor_flow_service.mjs';
import { callLocalOllamaNewsAnalyzer, callOpenAICompatibleAnalyzer } from '../common/llm_decision_service.mjs';
import { NotificationService } from '../common/notification_service.mjs';
import { metricsCollector } from '../common/metrics_collector.mjs';
import { dashboardEventBus } from '../common/event_bus.mjs';
import { syncOverseasDividends, isDividendSyncInProgress } from './dividend_service.mjs';
import {
  evaluateDailyKillSwitch,
  getKillSwitchStatus,
  resetKillSwitch,
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  reconcileTimeoutOrderIntents,
  isTimeoutError,
} from '../common/risk_guard.mjs';
import {
  isUsSymbol,
  calculateOrderBuyFee,
  calculateOrderSellCosts,
  openTradeAndPosition,
  closeTradeAndPosition,
} from '../common/trade_ledger.mjs';

// [Antigravity-Comment] 하위 모듈·테스트에서 risk_guard의 킬스위치 및 OrderIntent 유틸을 scheduler_service 경유로 참조할 수 있도록 재노출
export {
  evaluateDailyKillSwitch,
  getKillSwitchStatus,
  resetKillSwitch,
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  reconcileTimeoutOrderIntents,
};

/**
 * [Antigravity-Comment]
 * 주입된 `db` 인스턴스(테스트용 SQLite mock 포함)가 자체 `.transaction()` 메서드를 제공하면 이를 사용하고,
 * 그렇지 않으면 공용 `runTransaction(fn)`으로 원자적 DB 트랜잭션을 실행하는 헬퍼입니다.
 * @param {object|null} db - DB 핸들 또는 null
 * @param {Function} fn - 트랜잭션 내부에서 동기 실행할 작업 콜백
 * @returns {*} 콜백 반환값
 */
function withDbTransaction(db, fn) {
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
function markRecentRealExecution(botId, nowMs = Date.now()) {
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
function shouldPreserveRecentRealExecMsg(realBot, nowMs = Date.now()) {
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
function updateRealBotIdleStatus(db, realBot, statusMsg, nowIso, { force = false, lastStatusMsg = null } = {}) {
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
function getRealOrderCooldown(key, nowMs = Date.now()) {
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
function setRealOrderCooldown(key, durationMs, reason, nowMs = Date.now()) {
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
// [Antigravity-Comment] 5분 주기 월별/일별 자산 평가 스냅샷 기록 서비스
import { AssetSnapshotService } from './asset_snapshot_service.mjs';

/**
 * [Antigravity-Comment]
 * 듀얼 트랙 자율 매매 스케줄러 클래스입니다.
 * - 7초 간격 트레이딩 틱(`runCycle`)으로 가상 11봇 경쟁 아레나(Track A)와 실전 선택 봇 매매(Track B)를 구동합니다.
 * - 10초 간격 스케줄 점검(`aiScheduleTimer`)으로 30분 Flash / 60분 Pro AI 시황 분석과 일별 로그 로테이션을 관리합니다.
 * - 각 주기는 동시 실행 방어 락 플래그(`isTickRunning`, `isFlashRunning`, `isProRunning` 등)로 중첩 실행을 차단합니다.
 */
export class SchedulerService {
  /**
   * [Antigravity-Comment]
   * 타이머 핸들, 주기 설정(기본 7000ms), 동시 실행 락, 스마트 캐싱 스냅샷, 실패 쿨다운 타임스탬프를 초기화합니다.
   */
  constructor() {
    this.timer = null;
    this.aiScheduleTimer = null;
    // [Antigravity-Comment] 트레이딩 메인 틱 주기 (7,000ms = 7초). 너무 짧으면 시세/브로커 API 부하 증가, 길면 손절 반응 지연
    this.intervalMs = 7000;
    this.lastLlmAnalysisTime = 0;
    // 30분 Flash 주기 (매시 00분, 30분 KST)
    this.lastFlashSlotKey = '';
    this.isFlashAnalyzing = false;
    this.isFlashRunning = false; // 3.2 30분 루프 동시 실행 방어 락
    this.lastFlashFailureMs = 0;
    this.lastFlashFactCheck = null; // 스마트 캐싱용 팩트 스냅샷

    // 60분 Pro 심층 주기 (매시 00분 정각 KST)
    this.lastProSlotKey = '';
    this.isProAnalyzing = false;
    this.isProRunning = false; // 3.2 60분 루프 동시 실행 방어 락
    this.lastProFailureMs = 0;
    this.lastProFactCheck = null; // 스마트 캐싱용 팩트 스냅샷

    // 3.2 7초 트레이딩 주기 동시 실행 방어 락 및 타이머 보호
    this.isTickRunning = false;
    this.isRunningCycle = false;
    this.lastAutoSlotKey = '';
    this.isLlmAnalyzing = false;
    this.lastScheduledAiFailureMs = 0;
    // [Antigravity-Comment] 하이브리드 LLM 판단 조회 실패 시 직전 유효 결과를 반환하기 위한 메모리 폴백 캐시
    this.cachedHybridDecisions = [];
    // [Antigravity-Comment] 3순위 순수 퀀트 안전 모드 폴백 시 직전 7초 틱에서 수집한 시세 스냅샷을 재사용
    this.lastCandidateQuotes = [];
    this.isWeeklyRotating = false;
    this.isWeeklyDividendSyncing = false;
    // [Antigravity-Comment] 외인·기관 수급 동기화 상태 (ka10060/ka10063)
    this.isInvestorFlowSyncing = false;
    this.lastInvestorFlowSyncDate = '';
    this.lastInvestorFlowDailyAttemptMs = 0;
    this.lastIntradayInvestorRefreshMs = 0;
    this.investorBackfillTriggered = false;
    this.logRotationTimer = null;
    this.lastLogRotationDate = formatLocalYyyymmdd();
    this.newsService = null;
  }

  /**
   * [Antigravity-Comment]
   * AI 시황 분석 직전에 최신 속보를 선행 수집할 수 있도록 NewsService 인스턴스를 주입합니다.
   * @param {object|null} newsService - `fetchAndSaveNews` 메서드를 가진 뉴스 서비스
   */
  setNewsService(newsService) {
    this.newsService = newsService || null;
  }

  /**
   * [Antigravity-Comment]
   * Flash/Pro LLM 분석 호출 직전 최신 뉴스를 DB에 동기화합니다.
   * - `minIntervalMs: 60000`으로 1분 이내 중복 크롤링을 억제합니다.
   * - 뉴스 수집이 실패하더라도 분석 파이프라인 자체가 중단되지 않도록 경고만 남기고 null을 반환합니다.
   * @param {string} [contextLabel='LLM'] - 로그 식별용 컨텍스트 라벨
   * @returns {Promise<object|null>} 뉴스 수집 결과 또는 null
   */
  async syncNewsBeforeAnalysis(contextLabel = 'LLM') {
    if (!this.newsService || typeof this.newsService.fetchAndSaveNews !== 'function') {
      return null;
    }
    try {
      return await this.newsService.fetchAndSaveNews({ minIntervalMs: 60000 });
    } catch (err) {
      console.warn(`[SchedulerService] ${contextLabel} 분석 전 뉴스 사전 갱신 실패:`, err.message);
      return null;
    }
  }

  /**
   * [Antigravity-Comment]
   * 일별 로그 분할(yyyyMMdd) 및 보관 기간(기본 7일) 경과 로그 삭제를 수행하고,
   * 분할이 일어났을 경우 현재 프로세스의 데일리 로거 파일 스트림을 재오픈합니다.
   * @param {object} [options] - `{ silentIfNoop: 변경 없을 때 콘솔 로그 생략 여부 }`
   * @returns {object|null} 로테이션 결과(`todayStr`, `rotated`, `deleted`) 또는 오류 시 null
   */
  runDailyLogRotation({ silentIfNoop = false } = {}) {
    try {
      const logsDir = path.join(PROJECT_ROOT, 'logs');
      const result = rotateAndCleanupLogs({
        logsDir,
        retentionDays: DEFAULT_RETENTION_DAYS,
        onReopenCurrentProcess: () => reopenActiveDailyLogger(),
      });
      if (result.todayStr) {
        this.lastLogRotationDate = result.todayStr;
      }
      if (!silentIfNoop || result.rotated.length > 0 || result.deleted.length > 0) {
        console.log(
          `[LogRotator] 일자별 로그 관리 완료 (${result.todayStr}): 분할=${result.rotated.length}건, 7일 경과 삭제=${result.deleted.length}건`
        );
      }
      return result;
    } catch (err) {
      console.error('[LogRotator] 로그 분할/정리 오류:', err.message);
      return null;
    }
  }

  /**
   * [Antigravity-Comment]
   * 다음 로컬 자정(00:00)까지의 남은 밀리초를 계산해 단발성 `setTimeout`을 예약합니다.
   * 실행 후 재귀적으로 다음 자정 타이머를 다시 예약하며, `.unref()`를 호출해 프로세스 정상 종료를 방해하지 않습니다.
   */
  scheduleNextMidnightLogRotation() {
    if (this.logRotationTimer) {
      clearTimeout(this.logRotationTimer);
      this.logRotationTimer = null;
    }
    const delayMs = msUntilNextLocalMidnight(Date.now());
    this.logRotationTimer = setTimeout(() => {
      this.logRotationTimer = null;
      this.runDailyLogRotation({ silentIfNoop: false });
      this.scheduleNextMidnightLogRotation();
    }, delayMs);
    if (typeof this.logRotationTimer.unref === 'function') {
      this.logRotationTimer.unref();
    }
  }

  /**
   * [Antigravity-Comment]
   * 스케줄러의 모든 백그라운드 루프를 시작합니다. (이미 기동 중이면 멱등하게 무시)
   * 1) 기동 즉시 로그 로테이션 점검 및 자정 타이머 예약
   * 2) 30분 Flash / 60분 Pro 슬롯 초기 점검
   * 3) 7초 주기 트레이딩 틱(`runCycle`) 및 10초 주기 AI/로그 점검 타이머 등록
   */
  start() {
    if (this.timer || this.aiScheduleTimer) return;
    console.log('[SchedulerService] 듀얼 트랙 스케줄러 시작 (7초 거래주기, ⚡30분 Gemini Flash 시황 & 🏛️60분 Gemini Pro 심층분석)');

    // 자정(00:00) 로그 일별 분할(yyyyMMdd) 및 7일 경과 로그 정리 스케줄 시작
    this.runDailyLogRotation({ silentIfNoop: true });
    this.scheduleNextMidnightLogRotation();
    
    // 시작 시 즉시 30분 Flash 및 60분 Pro 최신 분석 상태 점검 및 실행
    this.checkAndRunScheduledLlmAnalysis().catch((err) => {
      console.warn('[SchedulerService] 초기 스케줄 분석 점검 오류:', err?.message || err);
    });
    
    // 7초 주기 자율 트레이딩 엔진
    this.timer = setInterval(() => this.runCycle(), this.intervalMs);
    
    // 10초 간격으로 30분 Flash / 60분 Pro 슬롯, 일자 변경 로그 로테이션 및 매주 금요일 19:00 해외 배당 자동 동기화 체크
    this.aiScheduleTimer = setInterval(() => {
      if (formatLocalYyyymmdd() !== this.lastLogRotationDate) {
        this.runDailyLogRotation({ silentIfNoop: false });
        this.scheduleNextMidnightLogRotation();
      }
      this.checkAndRunScheduledLlmAnalysis().catch((err) => {
        console.warn('[SchedulerService] 정기 스케줄 분석 점검 오류:', err?.message || err);
      });
      this.checkWeeklyDividendSync().catch((err) => {
        console.warn('[SchedulerService] 주간 배당 자동 동기화 점검 오류:', err?.message || err);
      });
    }, 10000);

    // 기동 직후 PENDING / TIMEOUT_UNKNOWN / LEDGER_SYNC_FAILED 전수 대사 스윕 1회 수행
    this.runStartupOrderIntentSweep().catch((err) => {
      console.warn('[SchedulerService] 기동 직후 주문 인텐트 대사 스윕 오류:', err?.message || err);
    });

    // 시작 시 수급 DB가 비어 있거나 미백필 종목이 있으면 60일 백필을 백그라운드로 시작 (서버 기동은 막지 않는다)
    this.triggerInvestorFlowBackfillIfNeeded();
  }

  /**
   * 기동 직후 고아 PENDING / TIMEOUT_UNKNOWN / LEDGER_SYNC_FAILED 인텐트를 전수 대사하고 로그·알림을 남깁니다.
   */
  async runStartupOrderIntentSweep(options = {}) {
    const db = options.db || getDb();
    if (!db) return { checked: 0, confirmed: 0, failed: 0, ledgerSyncFailedCount: 0 };
    const nowIso = new Date().toISOString();
    let tossBal = null;
    try {
      tossBal = typeof options.fetchBalanceFn === 'function'
        ? await options.fetchBalanceFn()
        : await tossClient.getAccountBalance({ forceRefresh: false }).catch(() => null);
    } catch (_) {}

    const orderStatusFn = typeof options.orderStatusFn === 'function'
      ? options.orderStatusFn
      : async (intent) => {
          try {
            return await pythonBridge.getOrderStatus({
              orderId: intent.broker_order_id || '',
              clientOrderId: intent.client_order_id || '',
            });
          } catch (_) {
            return null;
          }
        };

    const rec = await reconcileTimeoutOrderIntents(db, {
      tossBal,
      orderStatusFn,
      nowIso,
      pendingGraceMs: options.pendingGraceMs ?? 60 * 1000,
    });
    let ledgerSyncFailedCount = 0;
    try {
      const row = db.prepare("SELECT COUNT(*) AS c FROM order_intents WHERE status = 'LEDGER_SYNC_FAILED'").get();
      ledgerSyncFailedCount = Number(row?.c || 0);
    } catch (_) {}

    if (rec.checked > 0 || ledgerSyncFailedCount > 0) {
      const msg = `[StartupSweep] 주문 인텐트 기동 대사 완료: 점검 ${rec.checked}건 (확정 ${rec.confirmed}, 실패 ${rec.failed}, 미확정유지 ${rec.stillUnknown || 0}, PENDING승격 ${rec.pendingSwept || 0}), 원장미동기화(LEDGER_SYNC_FAILED) ${ledgerSyncFailedCount}건`;
      console.warn(`[SchedulerService] ${msg}`);
      NotificationService.broadcast(`⚠️ <b>[autoStockTrader]</b> ${msg}`).catch(() => {});
    }
    return { ...rec, ledgerSyncFailedCount };
  }

  /**
   * [Antigravity-Comment]
   * bot_02의 `min_inst_streak` 설정값을 DB에서 읽는다. 없으면 기본값 3을 쓴다.
   * - 장중 잠정치 갱신 대상(확정 streak == minStreak - 1)을 정하는 데 쓴다.
   */
  getBot02MinStreak() {
    try {
      const db = getDb();
      if (!db) return 3;
      const row = db.prepare("SELECT config_json FROM bots WHERE bot_id = 'bot_02_inst_dual_momentum'").get();
      const cfg = row?.config_json ? JSON.parse(row.config_json) : {};
      const v = Number(cfg.min_inst_streak);
      return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 3;
    } catch (e) {
      return 3;
    }
  }

  /**
   * [Antigravity-Comment]
   * 수급 DB(`investor_daily_flows`)가 비어 있으면 60일 백필을 백그라운드로 시작한다.
   * - 서버 기동을 막지 않기 위해 동기화 자체는 await하지 않고, 완료/실패를 로그로만 남긴다.
   * - 토큰이 없으면(앱키 미설정) syncInvestorFlows가 NO_CLIENT로 즉시 반환하고, bot_02는 차단 상태로 남는다.
   */
  triggerInvestorFlowBackfillIfNeeded() {
    if (this.investorBackfillTriggered || this.isInvestorFlowSyncing) return;
    this.investorBackfillTriggered = true;
    try {
      const db = getDb();
      if (!db) {
        this.investorBackfillTriggered = false;
        return;
      }
      const allCodes = TOP_KR_STOCKS.map((s) => s.code);
      const existingRows = db.prepare('SELECT DISTINCT stock_code FROM investor_daily_flows').all();
      const existingSet = new Set(existingRows.map((r) => String(r.stock_code)));
      const missingCodes = allCodes.filter((c) => !existingSet.has(c));
      if (missingCodes.length === 0) return;

      this.isInvestorFlowSyncing = true;
      console.log(`[InvestorFlow] 수급 미백필 ${missingCodes.length}종목 감지 — 60일 백필 시작 (백그라운드)`);
      syncInvestorFlows({
        codes: missingCodes,
        kiwoomClient,
        backfillDays: BACKFILL_TARGET_TRADING_DAYS,
      })
        .then((res) => {
          console.log(`[InvestorFlow] 60일 백필 완료: 동기화 ${res.synced}종목, 실패 ${res.failed}종목, 저장 ${res.rowsSaved}행`);
          if (res.failed > 0 && res.reason !== 'NO_CLIENT') {
            this.investorBackfillTriggered = false;
          }
        })
        .catch((err) => {
          console.warn('[InvestorFlow] 60일 백필 오류:', err?.message || err);
          this.investorBackfillTriggered = false;
        })
        .finally(() => {
          this.isInvestorFlowSyncing = false;
        });
    } catch (e) {
      console.warn('[InvestorFlow] 백필 시작 점검 오류:', e?.message || e);
      this.investorBackfillTriggered = false;
      this.isInvestorFlowSyncing = false;
    }
  }

  async checkAndRunInvestorFlowSync(options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const { weekday, hour, minute, dateStr } = getKstParts(nowMs);
    const mins = hour * 60 + minute;
    // 1) 장 마감 후 일일 동기화 (부분 실패 시 실패 종목만 5분 쿨다운 후 당일 재시도 허용)
    const DAILY_SYNC_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
    if (weekday !== 'Sat' && weekday !== 'Sun' && mins >= 16 * 60 + 10 && mins < 17 * 60) {
      if (this._dailyInvestorSyncRetryDate !== dateStr) {
        this._dailyInvestorSyncRetryDate = dateStr;
        this._dailyInvestorFailedSymbols = [];
      }
      const hasPendingRetries = Array.isArray(this._dailyInvestorFailedSymbols) && this._dailyInvestorFailedSymbols.length > 0;
      const canRetryDaily = nowMs - this.lastInvestorFlowDailyAttemptMs >= DAILY_SYNC_RETRY_COOLDOWN_MS;
      if ((this.lastInvestorFlowSyncDate !== dateStr || hasPendingRetries) && !this.isInvestorFlowSyncing && canRetryDaily) {
        const targetCodes = hasPendingRetries
          ? [...this._dailyInvestorFailedSymbols]
          : TOP_KR_STOCKS.map((s) => s.code);
        this.lastInvestorFlowSyncDate = dateStr;
        this.lastInvestorFlowDailyAttemptMs = nowMs;
        this.isInvestorFlowSyncing = true;
        syncInvestorFlows({
          codes: targetCodes,
          kiwoomClient: options.kiwoomClient || kiwoomClient,
          nowMs,
          dbOverride: options.dbOverride,
        })
          .then((res) => {
            console.log(`[InvestorFlow] 일일 수급 동기화 완료 (${dateStr}): 동기화 ${res.synced}종목, 실패 ${res.failed}종목, 저장 ${res.rowsSaved}행`);
            if (res.reason === 'NO_CLIENT') {
              this._dailyInvestorFailedSymbols = [];
            } else if (Array.isArray(res.failedSymbols) && res.failedSymbols.length > 0) {
              this._dailyInvestorFailedSymbols = res.failedSymbols;
              if (res.synced === 0) this.lastInvestorFlowSyncDate = '';
            } else if (res.synced === 0) {
              this.lastInvestorFlowSyncDate = '';
            } else {
              this._dailyInvestorFailedSymbols = [];
            }
          })
          .catch((err) => {
            console.warn('[InvestorFlow] 일일 수급 동기화 오류:', err?.message || err);
            this.lastInvestorFlowSyncDate = '';
          })
          .finally(() => {
            this.isInvestorFlowSyncing = false;
          });
        return { triggered: true, kind: 'daily', targetCount: targetCodes.length };
      }
    }
    // 2) 장중 잠정치 갱신 (15분 간격, 실패 시 lastIntradayInvestorRefreshMs 롤백하여 다음 사이클 재시도)
    if (isKrRegularSession(nowMs) && !this.isInvestorFlowSyncing && nowMs - this.lastIntradayInvestorRefreshMs >= INTRADAY_REFRESH_INTERVAL_MS) {
      const prevRefreshMs = this.lastIntradayInvestorRefreshMs;
      this.lastIntradayInvestorRefreshMs = nowMs;
      refreshIntradayProvisional({
        codes: TOP_KR_STOCKS.map((s) => s.code),
        kiwoomClient: options.kiwoomClient || kiwoomClient,
        nowMs,
        minStreak: this.getBot02MinStreak(),
        dbOverride: options.dbOverride,
      })
        .then((res) => {
          if (res.refreshed > 0) {
            console.log(`[InvestorFlow] 장중 잠정치 갱신 완료: ${res.refreshed}종목 (대상 외 ${res.skipped}종목 스킵)`);
          }
        })
        .catch((err) => {
          console.warn('[InvestorFlow] 장중 잠정치 갱신 오류 (타임스탬프 롤백):', err?.message || err);
          this.lastIntradayInvestorRefreshMs = prevRefreshMs;
        });
      return { triggered: true, kind: 'intraday' };
    }
    return { triggered: false };
  }

  /**
   * [Antigravity-Comment]
   * 매주 금요일 19:00 KST(19:00~19:59) 해외 주식 배당·매수원가 자동 동기화 배치 래퍼입니다.
   */
  async checkWeeklyDividendSync() {
    if (this.isWeeklyDividendSyncing || isDividendSyncInProgress()) return;
    this.isWeeklyDividendSyncing = true;
    try {
      await checkAndRunWeeklyDividendSync(async (syncRes) => {
        console.log(
          `[SchedulerService] 💵 [매주 금요일 19:00 배당 자동 동기화] 완료 [${syncRes.startDate}~${syncRes.endDate}]: ` +
          `배당 신규 ${syncRes.insertedCount}건, 갱신 ${syncRes.updatedCount}건, 매수원가 ${syncRes.purchaseSyncedCount || 0}건`
        );
        NotificationService.broadcast(
          `<b>💵 [autoStockTrader] 매주 금요일 19:00 해외 주식 배당 자동 동기화 완료</b>\n` +
          `• 조회 구간: ${syncRes.startDate} ~ ${syncRes.endDate}\n` +
          `• 배당 이력: 신규 ${syncRes.insertedCount}건 / 갱신 ${syncRes.updatedCount}건\n` +
          `• 티커별 매수원가·회수율: ${syncRes.purchaseSyncedCount || 0}건 반영`
        ).catch(() => {});
      });
    } finally {
      this.isWeeklyDividendSyncing = false;
    }
  }

  /**
   * [Antigravity-Comment]
   * 모든 인터벌·타임아웃 타이머를 해제하고 동시 실행 락 플래그를 안전하게 초기화하여 스케줄러를 정지합니다.
   */
  stop() {
    this._stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.aiScheduleTimer) {
      clearInterval(this.aiScheduleTimer);
      this.aiScheduleTimer = null;
    }
    if (this.logRotationTimer) {
      clearTimeout(this.logRotationTimer);
      this.logRotationTimer = null;
    }
    this.isTickRunning = false;
    this.isRunningCycle = false;
    this.isFlashRunning = false;
    this.isProRunning = false;
    this.isWeeklyDividendSyncing = false;
    this.isWeeklyRotating = false;
    this.isInvestorFlowSyncing = false;
    console.log('[SchedulerService] 스케줄러 정지');
  }

  /**
   * [Antigravity-Comment]
   * [스마트 캐싱 및 호출 스킵 조건 검사 (Smart Caching)]
   * - 직전 팩트 스냅샷이 없거나 최대 캐시 유효시간(FLASH 60분, PRO 120분)이 지났으면 반드시 새 LLM 분석을 실행합니다.
   * - 시장 지표(KOSPI / QQQ 지수) 변동률이 임계치(0.3%) 미만이고,
   *   신규 수집된 뉴스 수가 3건 미만이며, 시장 체제(Regime)에 변화가 없다면
   *   불필요한 API 호출을 스킵하고 직전 LLM 판단 결과를 재사용(TTL 캐시 연장)합니다.
   * @param {object} params - `{ modelType: 'FLASH'|'PRO', currentFact, newsCount, nowMs }`
   * @returns {{ shouldSkip: boolean, reason: string, maxIndexDiffPct?: number, newNewsCount?: number }}
   */
  shouldSkipLLMCall({ modelType = 'FLASH', currentFact, newsCount = 0, nowMs = Date.now() }) {
    const lastCheck = modelType === 'PRO' ? this.lastProFactCheck : this.lastFlashFactCheck;
    if (!lastCheck || !lastCheck.timestamp) {
      return { shouldSkip: false, reason: 'INITIAL_SNAPSHOT_REQUIRED' };
    }

    // 0) 최대 캐시 유효시간 경과 시 정기 갱신 강제 (FLASH: 60분, PRO: 120분)
    const maxCacheAgeMs = modelType === 'PRO' ? 2 * 60 * 60 * 1000 : 60 * 60 * 1000;
    const elapsedMs = Math.max(0, nowMs - lastCheck.timestamp);
    if (elapsedMs >= maxCacheAgeMs) {
      const elapsedMin = Math.round(elapsedMs / 60000);
      return {
        shouldSkip: false,
        reason: `캐시 유효시간 만료 (${elapsedMin}분 경과) -> 정기 분석 갱신`,
        maxIndexDiffPct: 0,
        newNewsCount: Math.max(0, newsCount - (lastCheck.newsCount || 0)),
      };
    }

    // 1) 한국/미국 지수 가격 변동률 계산
    const krDiffPct = lastCheck.krPrice > 0
      ? Math.abs((currentFact.krPrice - lastCheck.krPrice) / lastCheck.krPrice) * 100
      : 0;
    const usDiffPct = lastCheck.usPrice > 0
      ? Math.abs((currentFact.usPrice - lastCheck.usPrice) / lastCheck.usPrice) * 100
      : 0;
    const maxIndexDiffPct = Math.max(krDiffPct, usDiffPct);

    // 2) 신규 뉴스 증가량 (직전 실제 LLM 분석 시점 대비 누적 증가분)
    const newNewsCount = Math.max(0, newsCount - (lastCheck.newsCount || 0));

    // 3) 체제(Regime) 상태 변경 여부
    const regimeChanged = currentFact.krRegimeStatus !== lastCheck.krRegimeStatus ||
                          currentFact.usRegimeStatus !== lastCheck.usRegimeStatus;

    // 4) 임계치: 지수 0.3% 이상 변동 OR 신규 뉴스 3건 이상 OR 시장 체제 변경
    const hasMeaningfulChange = maxIndexDiffPct >= 0.3 || newNewsCount >= 3 || regimeChanged;

    if (!hasMeaningfulChange) {
      return {
        shouldSkip: true,
        reason: `지수 변동폭(${maxIndexDiffPct.toFixed(2)}% < 0.3%) 및 신규 뉴스(${newNewsCount}건 < 3건) 미미 (체제유지: ${currentFact.krRegimeStatus})`,
        maxIndexDiffPct,
        newNewsCount,
      };
    }

    return {
      shouldSkip: false,
      reason: `유의미한 시장 변동 포착 (지수변동: ${maxIndexDiffPct.toFixed(2)}%, 신규뉴스: ${newNewsCount}건, 체제변경: ${regimeChanged})`,
      maxIndexDiffPct,
      newNewsCount,
    };
  }

  /**
   * [Antigravity-Comment]
   * 스마트 캐시 재사용 처리: API 호출을 생략하는 대신 TTL 내 직전 `ai_trade_decisions` 행을
   * `execution_status = 'CACHED'`로 복제 삽입하고, 레짐 스냅샷·브리핑·슬롯 키 타임스탬프를 현재 시각으로 연장 동기화합니다.
   * - TTL 기준: PRO 150분, FLASH 90분
   * - MARKET 행보다 이전의 오래된 종목별 행이나, `BEARISH_DEFENSE` 상태에서 과거 BUY 시그널이 재주입되지 않도록 필터링합니다.
   * @param {object} params - `{ modelType, slotKey, slotLabel, skipReason, currentFact }`
   */
  async applyCachedDecisions({ modelType = 'FLASH', slotKey = '', slotLabel = '', skipReason = '', currentFact = null }) {
    const db = getDb();
    if (!db) return;
    const nowIso = new Date().toISOString();
    console.log(`[SchedulerService] ⚡ [${modelType} 스마트 캐시 재사용] ${skipReason} -> Gemini API 호출 스킵 및 직전 분석 연장 적용`);

    const nowMs = Date.parse(nowIso) || Date.now();
    const ttlMs = modelType === 'PRO' ? 150 * 60 * 1000 : 90 * 60 * 1000;
    const ttlCutoffIso = new Date(nowMs - ttlMs).toISOString();

    const latestMarketRow = db.prepare(`
      SELECT * FROM ai_trade_decisions
      WHERE model_type = ? AND symbol = 'MARKET'
      ORDER BY id DESC LIMIT 1
    `).get(modelType) || null;
    const latestMarketTs = latestMarketRow?.created_at ? Date.parse(latestMarketRow.created_at) : NaN;
    const isMarketBearish = String(latestMarketRow?.market_regime || '').toUpperCase() === 'BEARISH_DEFENSE';

    const rawLatestRows = db.prepare(`
      SELECT * FROM ai_trade_decisions
      WHERE model_type = ?
        AND created_at >= ?
        AND id IN (
          SELECT MAX(id) FROM ai_trade_decisions
          WHERE model_type = ? AND created_at >= ?
          GROUP BY symbol
        )
    `).all(modelType, ttlCutoffIso, modelType, ttlCutoffIso);

    // Ollama 30분 분석(MARKET 단독) 이후 오래된 종목별 행(특히 만료 BUY)이 현재 시각으로 부활하지 않도록 필터링
    const latestRows = rawLatestRows.filter((row) => {
      if (row.symbol === 'MARKET') return true;
      const rowTs = Date.parse(row.created_at || '');
      if (Number.isFinite(latestMarketTs) && Number.isFinite(rowTs) && rowTs < latestMarketTs) {
        return false;
      }
      if (isMarketBearish && String(row.action || '').toUpperCase() === 'BUY') {
        return false;
      }
      return true;
    });
    if (latestMarketRow && !latestRows.some((r) => r.symbol === 'MARKET')) {
      latestRows.push(latestMarketRow);
    }

    const fallbackTier = modelType === 'PRO' ? 'GEMINI_PRO_60M' : 'GEMINI_FLASH_30M';
    if (latestRows.length > 0) {
      const stmt = db.prepare(`
        INSERT INTO ai_trade_decisions (
          symbol, stock_name, market, action, confidence, sentiment_score,
          reasoning, related_news, suggested_order_type, executed_by, execution_status,
          model_type, model_tier, market_regime, allowed_families_json, regime_multiplier,
          hot_sectors_json, avoid_tickers_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CACHED', ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let lastInsertedId = null;
      let marketInsertedId = null;
      for (const row of latestRows) {
        const safeSymbol = (row.symbol && String(row.symbol).trim()) || 'MARKET';
        const safeStockName = (row.stock_name && String(row.stock_name).trim()) || '한·미 시장종합';
        const res = stmt.run(
          safeSymbol,
          safeStockName,
          row.market || 'GLOBAL',
          row.action || 'HOLD',
          Math.round(Number(row.confidence ?? 50)) || 0,
          row.sentiment_score ?? 0,
          row.reasoning || '스마트 캐시 연장 분석 결과',
          row.related_news || '',
          row.suggested_order_type || 'REGIME_ANALYSIS',
          row.executed_by || 'CACHE',
          modelType,
          row.model_tier || fallbackTier,
          row.market_regime || 'NEUTRAL_BOX',
          row.allowed_families_json || '["BREAKOUT","TREND","REVERSION"]',
          row.regime_multiplier ?? 1.0,
          row.hot_sectors_json || '[]',
          row.avoid_tickers_json || '[]',
          nowIso
        );
        if (res?.lastInsertRowid) {
          lastInsertedId = Number(res.lastInsertRowid);
          if (safeSymbol === 'MARKET') marketInsertedId = Number(res.lastInsertRowid);
        }
      }

      // [Antigravity-Comment] Soft Regime Gate가 참조하는 system_settings 스냅샷의 lastDecisionId도 최신 CACHED 행 ID로 갱신
      const snapDecisionId = marketInsertedId || lastInsertedId;
      if (snapDecisionId) {
        const snapKey = modelType === 'PRO' ? 'ai_regime_snapshot_pro' : 'ai_regime_snapshot_flash';
        try {
          const snapRow = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(snapKey);
          if (snapRow?.value) {
            const snap = JSON.parse(snapRow.value);
            snap.lastDecisionId = snapDecisionId;
            snap.updatedAt = nowIso;
            db.prepare(`
              INSERT INTO system_settings (key, value, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(snapKey, JSON.stringify(snap), nowIso);
          }
        } catch (_) {}
      }
    }

    // 뉴스/시황 화면(ai_market_briefings, ai_news_briefings, ai_latest_analysis_json)도 캐시 연장 반영
    try {
      AiService.extendCachedBriefing(db, {
        modelType,
        slotLabel,
        skipReason,
        fact: currentFact,
      });
    } catch (briefErr) {
      console.warn('[SchedulerService] 스마트 캐시 브리핑 연장 기록 오류:', briefErr.message);
    }

    if (modelType === 'FLASH') {
      this.lastFlashSlotKey = slotKey;
      this.lastAutoSlotKey = slotKey;
      try {
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES ('ai_flash_last_auto_slot', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(slotKey, nowIso);
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES ('ai_briefing_last_auto_slot', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(slotKey, nowIso);
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES ('ai_last_auto_slot_key', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(slotKey, nowIso);
      } catch (e) {}
    } else {
      this.lastProSlotKey = slotKey;
      try {
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES ('ai_pro_last_auto_slot', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(slotKey, nowIso);
      } catch (e) {}
    }
  }

  /**
   * [Antigravity-Comment]
   * 현재 KST 시각 기준 30분 Flash 슬롯 키와 60분 Pro 슬롯 키를 계산해 각 자동 분석 실행 여부를 점검합니다.
   */
  async checkAndRunScheduledLlmAnalysis() {
    const db = getDb();
    if (!db) return;

    const { flashSlotKey, flashSlotLabel, proSlotKey, proSlotLabel } = AiService.getKstTimeParts();

    // 1) 30분 Flash 자동 분석 점검 (실시간 속보 뉴스 및 단기 시그널 갱신)
    await this.checkAndRunScheduledFlashAnalysis(db, flashSlotKey, flashSlotLabel);

    // 2) 60분 Pro 심층 분석 점검 (거시 경제/지표 심층 퀀트 분석 갱신)
    await this.checkAndRunScheduledProAnalysis(db, proSlotKey, proSlotLabel);
  }

  /**
   * [Antigravity-Comment]
   * 30분 Flash 슬롯 변경 여부를 확인해 필요 시 `refreshFlashDecisions`를 트리거합니다.
   * - 동시 실행 중이거나 직전 실패 후 3분(180,000ms) 쿨다운 이내면 건너뜁니다.
   * - 서버 재시작 직후 메모리(`lastFlashSlotKey`)가 비어 있으면 DB `system_settings`에서 마지막 실행 슬롯을 복구해 중복 호출을 방지합니다.
   * @param {object} db - DB 핸들
   * @param {string} flashSlotKey - 현재 KST 30분 슬롯 식별자
   * @param {string} flashSlotLabel - 표시용 슬롯 라벨
   */
  async checkAndRunScheduledFlashAnalysis(db, flashSlotKey, flashSlotLabel) {
    if (this.isFlashAnalyzing || this.isFlashRunning) return;
    if (this.lastFlashFailureMs > 0 && Date.now() - this.lastFlashFailureMs < 180000) {
      return; // 3분 쿨다운
    }

    if (!this.lastFlashSlotKey) {
      try {
        const row = db.prepare("SELECT value FROM system_settings WHERE key = 'ai_flash_last_auto_slot'").get()
          || db.prepare("SELECT value FROM system_settings WHERE key = 'ai_briefing_last_auto_slot'").get();
        if (row && row.value) {
          this.lastFlashSlotKey = row.value;
        }
      } catch (e) {}
    }

    if (this.lastFlashSlotKey !== flashSlotKey) {
      await this.refreshFlashDecisions({ triggerType: 'AUTO', slotKey: flashSlotKey, slotLabel: flashSlotLabel });
    }
  }

  /**
   * [Antigravity-Comment]
   * 60분 Pro 슬롯 변경 여부를 확인해 필요 시 `refreshProAnalysis`를 트리거합니다.
   * - 동시 실행 중이거나 직전 실패 후 5분(300,000ms) 쿨다운 이내면 건너뜁니다.
   * - 서버 재시작 시 DB `ai_pro_last_auto_slot`에서 마지막 슬롯 키를 복구합니다.
   * @param {object} db - DB 핸들
   * @param {string} proSlotKey - 현재 KST 60분 슬롯 식별자
   * @param {string} proSlotLabel - 표시용 슬롯 라벨
   */
  async checkAndRunScheduledProAnalysis(db, proSlotKey, proSlotLabel) {
    if (this.isProAnalyzing || this.isProRunning) return;
    if (this.lastProFailureMs > 0 && Date.now() - this.lastProFailureMs < 300000) {
      return; // 5분 쿨다운
    }

    if (!this.lastProSlotKey) {
      try {
        const row = db.prepare("SELECT value FROM system_settings WHERE key = 'ai_pro_last_auto_slot'").get();
        if (row && row.value) {
          this.lastProSlotKey = row.value;
        }
      } catch (e) {}
    }

    if (this.lastProSlotKey !== proSlotKey) {
      await this.refreshProAnalysis({ triggerType: 'AUTO', slotKey: proSlotKey, slotLabel: proSlotLabel });
    }
  }

  /**
   * [Antigravity-Comment]
   * [30분 단위 종합 시장 판단 - Ollama 우선 / Gemini Flash 백업 / 3순위 순수 퀀트 안전모드]
   * 실행 계층(Fallback Chain):
   * - 0단계: `triggerType === 'AUTO'`인 경우 스마트 캐싱(`shouldSkipLLMCall`) 통과 시 API 호출 없이 캐시 연장 후 종료
   * - 1순위: 로컬 Ollama(`USE_LOCAL_OLLAMA_NEWS === true`)로 30분 뉴스·레짐 종합 판단 실행
   * - 2순위: Gemini Flash(`AiService.generateAiMarketAnalysis` + `evaluateFlashSignals`) 실행
   * - 2.5순위: Gemini 실패/서킷 OPEN 시 OpenAI-Compatible 백업 프로바이더 호출
   * - 3순위: 모든 LLM 불가 시 순수 퀀트(`NEUTRAL_BOX`) 안전 모드 폴백 적용
   * 부수효과: DB(`ai_trade_decisions`, `ai_market_briefings`, `system_settings`), 팩트 스냅샷 갱신, `ai_updated` SSE 발행
   * @param {object} [params] - `{ triggerType: 'AUTO'|'MANUAL', slotKey, slotLabel }`
   */
  async refreshFlashDecisions({ triggerType = 'AUTO', slotKey = '', slotLabel = '' } = {}) {
    if (this.isFlashAnalyzing || this.isFlashRunning) return;
    this.isFlashAnalyzing = true;
    this.isFlashRunning = true;
    this.isLlmAnalyzing = true;
    try {
      const db = getDb();
      await this.syncNewsBeforeAnalysis('30분 Flash');
      const currentFact = await AiService.collectRealTimeFactData(db);
      const newsCount = currentFact.newsCounts?.total || 0;

      // 스마트 캐싱 조건 검사 (AUTO 모드 시 변동량이 미미하면 호출 스킵)
      if (triggerType === 'AUTO') {
        const skipCheck = this.shouldSkipLLMCall({
          modelType: 'FLASH',
          currentFact,
          newsCount,
        });

        if (skipCheck.shouldSkip) {
          await this.applyCachedDecisions({
            modelType: 'FLASH',
            slotKey,
            slotLabel,
            skipReason: skipCheck.reason,
            currentFact,
          });
          return;
        }
      }

      const recentNews = db ? llmDecisionService.loadRecentNewsFromDb(db, 20) : [];
      const marketSnapshot = llmDecisionService.buildMarketSnapshotFromDb(db, currentFact);

      let usedEngineLabel = 'Gemini Flash';
      let handledByOllama = false;

      // 1순위: 맥북 프로 로컬 Ollama(qwen3-news) 30분 한·미 뉴스 종합 판단 (API 비용 0 & 429 회피)
      if (env.USE_LOCAL_OLLAMA_NEWS === true) {
        console.log(`[SchedulerService] 🍎 [30분 Ollama 뉴스분석 (${slotLabel || '정기'})] 로컬 Ollama(${env.OLLAMA_NEWS_MODEL}) 1순위 호출 시작...`);
        try {
          const ollamaResult = await llmDecisionService.run30MinFlashMarketAnalysis({
            db,
            newsItems: recentNews,
            marketSnapshot,
            fact: currentFact,
            triggerType,
            slotLabel: `30분 Ollama (${slotLabel || '정기'})`,
            useLocalOllama: true,
            throwOnOllamaError: true,
            persistNewsBriefing: false,
          });

          const briefingText = llmDecisionService.formatOllamaMarketBriefing(ollamaResult, currentFact, recentNews);
          if (db) {
            AiService.insertBriefingRecord(db, {
              provider: 'ollama',
              model: ollamaResult.model || env.OLLAMA_NEWS_MODEL,
              fact: currentFact,
              triggerType,
              briefingText,
              analysisType: 'FLASH_30M',
            });
          }

          handledByOllama = true;
          usedEngineLabel = `Ollama(${ollamaResult.model || env.OLLAMA_NEWS_MODEL})`;
          console.log(`[SchedulerService] ✅ [30분 Ollama] 로컬 뉴스/레짐 분석 완료 (${ollamaResult.latencyMs}ms, regime=${ollamaResult.market_regime}, conf=${ollamaResult.confidence}%)`);
        } catch (ollamaErr) {
          console.warn(`[OllamaFallback] 로컬 맥북 연결 실패 -> Gemini Flash 백업 전환 (${ollamaErr?.message || ollamaErr})`);
        }
      }

      // 2순위: Ollama 비활성 또는 연결/타임아웃/파싱 실패 시 기존 Gemini Flash 백업 엔진 자동 전환
      if (!handledByOllama) {
        console.log(`[SchedulerService] ⚡ [30분 Flash 자동판단 (${slotLabel || '정기'})] 실시간 속보 뉴스 및 단기 시그널 분석 시작...`);
        let tier2Failed = false;
        let tier2ErrorMsg = '';
        try {
          // 1) 30분 마켓 브리핑 생성 (Gemini Flash)
          const marketRes = await AiService.generateAiMarketAnalysis({
            triggerType,
            slotKey,
          });

          // 2) 후보 종목별 Flash 단기 시그널 갱신
          await llmDecisionService.evaluateFlashSignals(ALL_CANDIDATE_STOCKS, {
            triggerType,
            slotLabel: `30분 Flash (${slotLabel})`,
            modelTier: 'GEMINI_FLASH_30M',
          });

          const flashEvalMeta = llmDecisionService.lastEvaluationMeta?.FLASH;
          if (marketRes?.allModelsFailed && (flashEvalMeta?.allModelsFailed || llmDecisionService.isCircuitOpen('FLASH'))) {
            tier2Failed = true;
            tier2ErrorMsg = flashEvalMeta?.reason || 'Gemini Flash 전체 모델 실패/서킷 OPEN';
          } else {
            usedEngineLabel = 'Gemini Flash';
          }
        } catch (geminiErr) {
          tier2Failed = true;
          tier2ErrorMsg = geminiErr?.message || String(geminiErr);
        }

        if (tier2Failed) {
          let handledByBackup = false;
          const backupConfigured =
            env.BACKUP_LLM_PROVIDER !== 'none' &&
            Boolean(env.BACKUP_LLM_API_KEY) &&
            Boolean(env.BACKUP_LLM_BASE_URL);

          // 2.5순위: OpenAI-Compatible 백업 프로바이더 (NVIDIA NIM / Groq / OpenRouter / Custom)
          if (backupConfigured) {
            try {
              const backupRes = await callOpenAICompatibleAnalyzer(recentNews, marketSnapshot);
              llmDecisionService.saveMarketAnalysisToDb(backupRes, {
                db,
                newsItems: recentNews,
                fact: currentFact,
                modelTier: 'BACKUP_LLM_30M',
                persistNewsBriefing: false,
              });
              if (db) {
                const backupBriefing = llmDecisionService.formatOllamaMarketBriefing(backupRes, currentFact, recentNews);
                AiService.insertBriefingRecord(db, {
                  provider: `backup_${env.BACKUP_LLM_PROVIDER}`,
                  model: backupRes.model || env.BACKUP_LLM_MODEL,
                  fact: currentFact,
                  triggerType,
                  briefingText: backupBriefing,
                  analysisType: 'FLASH_30M',
                });
              }
              handledByBackup = true;
              usedEngineLabel = `BackupLLM(${env.BACKUP_LLM_PROVIDER}/${backupRes.model || env.BACKUP_LLM_MODEL})`;
            } catch (backupErr) {
              console.warn(`[BackupLLMFallback] Tier 2.5 백업 LLM(${env.BACKUP_LLM_PROVIDER}) 호출 실패 -> 3순위 안전 모드 전환 (${backupErr?.message || backupErr})`);
            }
          }

          // 3순위: 캐시/순수 퀀트(NEUTRAL_BOX) 안전 모드 전환
          if (!handledByBackup) {
            console.warn(`[OllamaFallback] Gemini Flash 백업 호출도 실패 -> 3순위 캐시/순수 퀀트(NEUTRAL_BOX) 안전 모드 전환 (${tier2ErrorMsg})`);
            metricsCollector.recordLlmCall('tier3', { success: true, latencyMs: 0 });
            const safeFallback = llmDecisionService.applyTier3SafeModeFallback({
              db,
              newsItems: recentNews,
              fact: currentFact,
              candidates: ALL_CANDIDATE_STOCKS,
              quotes: this.lastCandidateQuotes,
              persistNewsBriefing: false,
            });
            if (db) {
              const safeBriefing = llmDecisionService.formatOllamaMarketBriefing(safeFallback, currentFact, recentNews);
              AiService.insertBriefingRecord(db, {
                provider: 'quant_fallback',
                model: safeFallback.model || 'pure-quant-neutral',
                fact: currentFact,
                triggerType,
                briefingText: safeBriefing,
                analysisType: 'FLASH_30M',
              });
            }
            usedEngineLabel = '3순위 안전모드(NEUTRAL_BOX)';
          }
        }
      }

      // [Antigravity-Comment] 다음 스마트 캐싱 비교를 위해 현재 지수/레짐/뉴스 수 스냅샷 저장
      this.lastLlmAnalysisTime = Date.now();
      this.lastFlashFailureMs = 0;
      this.lastFlashSlotKey = slotKey;
      this.lastAutoSlotKey = slotKey;
      this.lastFlashFactCheck = {
        krPrice: currentFact.krPrice,
        usPrice: currentFact.usPrice,
        krRegimeStatus: currentFact.krRegimeStatus,
        usRegimeStatus: currentFact.usRegimeStatus,
        newsCount,
        timestamp: Date.now(),
      };

      if (triggerType === 'AUTO' && slotKey && db) {
        const nowIso = new Date().toISOString();
        try {
          db.prepare(`
            INSERT INTO system_settings (key, value, updated_at)
            VALUES ('ai_flash_last_auto_slot', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(slotKey, nowIso);
          db.prepare(`
            INSERT INTO system_settings (key, value, updated_at)
            VALUES ('ai_briefing_last_auto_slot', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(slotKey, nowIso);
        } catch (e) {}
      }

      console.log(`[SchedulerService] ✅ [30분 Flash] ${usedEngineLabel} 실시간 시장 종합 판단 완료 (슬롯: ${slotKey})`);
      dashboardEventBus.publish('ai_updated', { tier: 'FLASH', engine: usedEngineLabel, slotKey });
    } catch (err) {
      this.lastFlashFailureMs = Date.now();
      console.warn('[SchedulerService] ⚠️ 30분 Flash 분석 갱신 오류 (재시도 대기):', err.message);
    } finally {
      this.isFlashAnalyzing = false;
      this.isFlashRunning = false;
      this.isLlmAnalyzing = false;
    }
  }

  /**
   * [Antigravity-Comment]
   * [1시간 단위 심층 분석 - Gemini Pro 우선 / Ollama 백업 / 3순위 순수 퀀트 안전모드]
   * 실행 계층(Fallback Chain):
   * - 0단계: `triggerType === 'AUTO'` 시 스마트 캐싱 검사 통과하면 API 호출 생략 및 캐시 연장
   * - 1순위: Gemini Pro 거시 심층 분석(`generateAiDeepAnalysis`) + 종목별 심층 평가(`evaluateProDeepAnalysis`)
   * - 2순위: Gemini Pro 실패/429 서킷 OPEN 시 로컬 Ollama 백업 실행 (`modelType = 'PRO'`)
   * - 3순위: 양쪽 LLM 모두 불가 시 순수 퀀트(`NEUTRAL_BOX`) 안전 모드 기록
   * @param {object} [params] - `{ triggerType: 'AUTO'|'MANUAL', slotKey, slotLabel }`
   */
  async refreshProAnalysis({ triggerType = 'AUTO', slotKey = '', slotLabel = '' } = {}) {
    if (this.isProAnalyzing || this.isProRunning) return;
    this.isProAnalyzing = true;
    this.isProRunning = true;
    try {
      const db = getDb();
      await this.syncNewsBeforeAnalysis('1시간 Pro');
      const currentFact = await AiService.collectRealTimeFactData(db);
      const newsCount = currentFact.newsCounts?.total || 0;

      // 스마트 캐싱 조건 검사 (AUTO 모드 시 변동량이 미미하면 호출 스킵)
      if (triggerType === 'AUTO') {
        const skipCheck = this.shouldSkipLLMCall({
          modelType: 'PRO',
          currentFact,
          newsCount,
        });

        if (skipCheck.shouldSkip) {
          await this.applyCachedDecisions({
            modelType: 'PRO',
            slotKey,
            slotLabel,
            skipReason: skipCheck.reason,
            currentFact,
          });
          return;
        }
      }

      console.log(`[SchedulerService] 🏛️ [1시간 Pro 심층분석 (${slotLabel || '정기'})] 거시 경제 및 종목 심층 퀀트 분석 시작...`);

      const recentNews = db ? llmDecisionService.loadRecentNewsFromDb(db, 20) : [];
      const marketSnapshot = llmDecisionService.buildMarketSnapshotFromDb(db, currentFact);
      let usedProEngineLabel = 'Gemini Pro';
      let proGeminiFailed = false;
      let proGeminiErrorMsg = '';

      // 1순위: Gemini Pro 1시간 심층 분석 (429 장기 대기 시 0초 스킵 + 서킷 브레이커 즉시 OPEN)
      try {
        const deepRes = await AiService.generateAiDeepAnalysis({
          triggerType,
          slotKey,
        });

        if (deepRes?.allModelsFailed || llmDecisionService.isCircuitOpen('PRO')) {
          proGeminiFailed = true;
          proGeminiErrorMsg = deepRes?.reason || 'Gemini Pro 서킷 브레이커 OPEN 또는 전체 모델 실패 (종목별 BUY 폴백 생략)';
        } else {
          await llmDecisionService.evaluateProDeepAnalysis(ALL_CANDIDATE_STOCKS, {
            triggerType,
            slotLabel: `1시간 Pro (${slotLabel})`,
            modelTier: 'GEMINI_PRO_60M',
          });

          const proEvalMeta = llmDecisionService.lastEvaluationMeta?.PRO;
          if (proEvalMeta?.allModelsFailed || llmDecisionService.isCircuitOpen('PRO')) {
            proGeminiFailed = true;
            proGeminiErrorMsg = proEvalMeta?.reason || 'Gemini Pro 429 한도 소진 또는 전체 모델 실패';
          }
        }
      } catch (proErr) {
        proGeminiFailed = true;
        proGeminiErrorMsg = proErr?.message || String(proErr);
      }

      // 2순위: Gemini Pro 실패/429 한도 소진 시 맥북 프로 로컬 Ollama(qwen3-news) 백업 전환
      if (proGeminiFailed) {
        let handledByOllamaBackup = false;
        if (env.USE_LOCAL_OLLAMA_NEWS === true) {
          console.warn(`[OllamaFallback] 1시간 Pro Gemini 실패(${proGeminiErrorMsg}) -> 맥북 로컬 Ollama(${env.OLLAMA_NEWS_MODEL}) 백업 전환`);
          const tOllama = Date.now();
          try {
            const ollamaRes = await callLocalOllamaNewsAnalyzer(recentNews, marketSnapshot);
            metricsCollector.recordLlmCall('ollama', {
              success: true,
              latencyMs: ollamaRes.latencyMs || (Date.now() - tOllama),
            });
            llmDecisionService.saveMarketAnalysisToDb(ollamaRes, {
              db,
              newsItems: recentNews,
              fact: currentFact,
              modelType: 'PRO',
              modelTier: 'OLLAMA_QWEN3_60M_FALLBACK',
              persistNewsBriefing: false,
            });
            if (db) {
              const ollamaBriefing = llmDecisionService.formatOllamaMarketBriefing(ollamaRes, currentFact, recentNews);
              AiService.insertBriefingRecord(db, {
                provider: 'ollama',
                model: ollamaRes.model || env.OLLAMA_NEWS_MODEL,
                fact: currentFact,
                triggerType,
                briefingText: ollamaBriefing,
                analysisType: 'DEEP_PRO_60M',
              });
            }
            handledByOllamaBackup = true;
            usedProEngineLabel = `Ollama(${ollamaRes.model || env.OLLAMA_NEWS_MODEL}) 60M 백업`;
          } catch (ollamaErr) {
            metricsCollector.recordLlmCall('ollama', { success: false, latencyMs: Date.now() - tOllama });
            console.warn(`[OllamaFallback] 1시간 Pro 로컬 Ollama 백업도 실패 -> 3순위 순수 퀀트 안전 모드 전환 (${ollamaErr?.message || ollamaErr})`);
          }
        }

        // 3순위: 양쪽 LLM 모두 불가 시 순수 퀀트(NEUTRAL_BOX) 안전 모드 유지
        if (!handledByOllamaBackup) {
          metricsCollector.recordLlmCall('tier3', { success: true, latencyMs: 0 });
          const safeProFallback = llmDecisionService.applyTier3SafeModeFallback({
            db,
            newsItems: recentNews,
            fact: currentFact,
            candidates: ALL_CANDIDATE_STOCKS,
            quotes: this.lastCandidateQuotes,
            modelType: 'PRO',
            persistNewsBriefing: false,
          });
          if (db) {
            const safeBriefing = llmDecisionService.formatOllamaMarketBriefing(safeProFallback, currentFact, recentNews);
            AiService.insertBriefingRecord(db, {
              provider: 'quant_fallback',
              model: safeProFallback.model || 'pure-quant-neutral',
              fact: currentFact,
              triggerType,
              briefingText: safeBriefing,
              analysisType: 'DEEP_PRO_60M',
            });
          }
          usedProEngineLabel = '3순위 안전모드(NEUTRAL_BOX)';
        }
      }

      // [Antigravity-Comment] 다음 스마트 캐싱 판단용 Pro 팩트 스냅샷 갱신
      this.lastProFailureMs = 0;
      this.lastProSlotKey = slotKey;
      this.lastProFactCheck = {
        krPrice: currentFact.krPrice,
        usPrice: currentFact.usPrice,
        krRegimeStatus: currentFact.krRegimeStatus,
        usRegimeStatus: currentFact.usRegimeStatus,
        newsCount,
        timestamp: Date.now(),
      };

      if (triggerType === 'AUTO' && slotKey && db) {
        const nowIso = new Date().toISOString();
        try {
          db.prepare(`
            INSERT INTO system_settings (key, value, updated_at)
            VALUES ('ai_pro_last_auto_slot', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(slotKey, nowIso);
        } catch (e) {}
      }

      console.log(`[SchedulerService] ✅ [1시간 Pro] ${usedProEngineLabel} 심층 퀀트 분석 완료 (슬롯: ${slotKey})`);
      dashboardEventBus.publish('ai_updated', { tier: 'PRO', engine: usedProEngineLabel, slotKey });
    } catch (err) {
      this.lastProFailureMs = Date.now();
      console.warn('[SchedulerService] ⚠️ 1시간 Pro 심층 분석 갱신 오류 (재시도 대기):', err.message);
    } finally {
      this.isProAnalyzing = false;
      this.isProRunning = false;
    }
  }

  /**
   * [Antigravity-Comment]
   * 하위 호환용 단일 리프레시 호출 엔트리포인트 (`refreshFlashDecisions`로 위임).
   * @param {object} [params={}] - 리프레시 파라미터
   */
  async refreshLlmDecisions(params = {}) {
    await this.refreshFlashDecisions(params);
  }

  /**
   * [Antigravity-Comment]
   * 30분 Flash와 1시간 Pro 최신 분석 결과를 교차 검증한 하이브리드 종목별 의사결정 목록을 조회합니다.
   * DB 조회 또는 평가 오류 발생 시 직전에 성공했던 메모리 캐시(`cachedHybridDecisions`)로 폴백합니다.
   * @param {object} db - DB 핸들
   * @returns {Array<object>} 종목별 하이브리드 LLM 판단 목록
   */
  getLatestHybridDecisions(db) {
    try {
      const hybrid = TradeService.evaluateWithHybridLLM(ALL_CANDIDATE_STOCKS, { db });
      if (Array.isArray(hybrid) && hybrid.length > 0) {
        this.cachedHybridDecisions = hybrid;
        return hybrid;
      }
    } catch (e) {
      console.warn('[SchedulerService] 하이브리드 의사결정 평가 오류:', e.message);
    }
    return this.cachedHybridDecisions || [];
  }

  /**
   * [Antigravity-Comment]
   * `getLatestHybridDecisions`의 하위 호환 별칭 메서드입니다.
   * @param {object} db - DB 핸들
   * @returns {Array<object>} 종목별 하이브리드 LLM 판단 목록
   */
  getLatestLlmDecisions(db) {
    return this.getLatestHybridDecisions(db);
  }

  /**
   * [Antigravity-Comment]
   * 기본 감시 유니버스(`ALL_CANDIDATE_STOCKS`) 외에 외부 동기화(`TOSS_SYNC_`) 등으로 이미 보유 중인
   * 미청산(`OPEN`) 종목들의 현재 시세와 기술적 지표를 `targetQuotes` 배열에 추가합니다.
   * 이렇게 보강된 시세 덕분에 후보군에서 빠진 보유 종목도 매 틱 청산/트레일링 스탑 감시가 가능합니다.
   * @param {object} db - DB 핸들
   * @param {Array<object>} [targetQuotes=[]] - 기존 후보 시세 배열 (부수효과: 누락 보유 종목 push)
   * @returns {Promise<Array<object>>} 보강된 시세 배열
   */
  async appendOpenPositionQuotes(db, targetQuotes = []) {
    try {
      const knownCodes = new Set(targetQuotes.map((q) => q?.code).filter(Boolean));
      const extraOpenStocks = db.prepare(
        "SELECT DISTINCT stock_code, stock_name FROM bot_positions WHERE status = 'OPEN'"
      ).all();
      for (const row of extraOpenStocks) {
        const code = String(row.stock_code || '').trim();
        if (!code || knownCodes.has(code)) continue;
        // [Antigravity-Comment] 숫자만으로 이루어지지 않은 종목코드는 미국(US) 심볼로 간주
        const isUs = !/^[0-9]+$/.test(code);
        const stockMeta = {
          code,
          name: row.stock_name || code,
          market: isUs ? 'US' : 'KR',
          isFractional: isUs,
        };
        const pInfo = isUs ? await tossClient.getCurrentPrice(code) : await kiwoomClient.getCurrentPrice(code);
        const enrichedQuote = await MarketService.buildEnrichedQuote(stockMeta, pInfo);
        targetQuotes.push(enrichedQuote);
        knownCodes.add(code);
      }
    } catch (_) {}
    return targetQuotes;
  }

  /**
   * [Antigravity-Comment]
   * 7초 주기 메인 트레이딩 사이클입니다.
   * 실행 순서:
   * 1) 동시 실행 방어 락 획득(`isRunningCycle`, `isTickRunning`) 및 모든 봇 가상 모드 상시 가동 보장
   * 2) 한·미 후보 종목 + 미청산 보유 종목 실시간 시세 및 기술적 지표 수집
   * 3) [Track A] 11대 봇 전체 순수 퀀트 가상 아레나 사이클(`runPureVirtualArenaCycle`) 실행
   * 4) 매주 월요일 08:30 KST 전략군별 주간 1위 자동 로테이션 점검(`checkAndRunWeeklyAutoRotation`)
   * 5) [Track B] 실전 선택 봇 또는 미청산 실전 포지션 존재 시 `runRealTradingCycle` 실행
   *    (모두 없으면 선택 해제 봇의 잔여 실전 상태 문구 정리)
   * 6) 5분 주기 자산 스냅샷·PG->SQLite 백업·Python 워커 Watchdog 감시, 10분 주기 토스 실계좌 원장 대사
   * 7) `finally`에서 틱 소요시간/연속 실패 메트릭 기록(5회 이상 연속 실패 시 경보) 및 락 해제
   */
  async runCycle() {
    if (this.isRunningCycle || this.isTickRunning) return;
    this.isRunningCycle = true;
    this.isTickRunning = true;
    const tickStartedAt = Date.now();
    let tickSuccess = true;
    let tickError = null;
    try {
      const db = getDb();
      if (!db) return;

      // 1. 가상 경쟁 모드는 11개 봇 전체 상시 가동 강제 유지
      db.prepare(`UPDATE bots SET is_virtual_running = 1, is_running = 1 WHERE is_virtual_running != 1 OR is_running != 1`).run();

      const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
      if (allBots.length === 0) return;

      const marketStatus = kiwoomClient.getMarketStatus();
      const regimeInfo = await kiwoomClient.getMarketRegime();

      // 시세 캐시 맵 구축 (국내 및 해외)
      const rawCandidateQuotes = [];
      const usCandidateStocks = ALL_CANDIDATE_STOCKS.filter((s) => s.market === 'US');
      if (usCandidateStocks.length > 0) {
        try {
          // [Antigravity-Comment] 미국 종목 시세를 배치 선조회하여 개별 getCurrentPrice 호출 시 캐시 적중률 향상
          await tossClient.getMultiplePrices(usCandidateStocks.map((s) => s.code));
        } catch (e) {
          console.warn('[SchedulerService] 미국 종목 배치 시세 선조회 경고:', e?.message || e);
        }
      }

      for (const stock of ALL_CANDIDATE_STOCKS) {
        try {
          const isUs = stock.market === 'US';
          const pInfo = isUs ? await tossClient.getCurrentPrice(stock.code) : await kiwoomClient.getCurrentPrice(stock.code);
          const enrichedQuote = await MarketService.buildEnrichedQuote(stock, pInfo);
          rawCandidateQuotes.push(enrichedQuote);
        } catch (e) {
          console.warn(`[SchedulerService] 시세/지표 조회 실패 스킵 (${stock.code}):`, e?.message || e);
        }
      }

      // ALL_CANDIDATE_STOCKS 외에 TOSS_SYNC 등으로 편입된 미청산 실전/가상 보유 종목도 시세 및 기술적 청산 지표를 생성
      await this.appendOpenPositionQuotes(db, rawCandidateQuotes);

      const candidateQuotes = rawCandidateQuotes;
      this.lastCandidateQuotes = candidateQuotes;

      // ===========================================================================
      // [TRACK A] 11대 퀀트 봇 상시 가상 경쟁 아레나 (Always-On | 순수 알고리즘 | LLM 미사용)
      // ===========================================================================
      for (const bot of allBots) {
        await this.runPureVirtualArenaCycle(db, bot, candidateQuotes);
      }

      // 매주 월요일 08:30 KST 자동 전략군별 주간 1위 로테이션 체크 및 무중단 교체
      let currentAllBots = allBots;
      if (!this.isWeeklyRotating) {
        this.isWeeklyRotating = true;
        try {
          const rotCheck = await checkAndRunWeeklyAutoRotation(candidateQuotes, (rotRes) => {
            const summaryLines = (rotRes.winners || [])
              .map((w) => `• [${w.strategy_family}] ${w.nickname || w.name}: 주간 ${w.weekly_return_pct >= 0 ? '+' : ''}${w.weekly_return_pct}% (비중 ${w.ratio}%)`)
              .join('\n');
            NotificationService.broadcast(
              `<b>🏆 [autoStockTrader] 매주 월요일 08:30 전략군별 주간 1위 자동 로테이션 완료</b>\n` +
              `${summaryLines}\n` +
              `🛡️ 탈락 봇 미청산 포지션: ${rotRes.stickinessCount || 0}건 끝까지 책임 청산 감시`
            ).catch(() => {});
          }, { db });
          if (rotCheck?.executed) {
            currentAllBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
          }
        } catch (rotErr) {
          console.warn('[SchedulerService] 주간 자동 로테이션 체크 오류:', rotErr.message);
        } finally {
          this.isWeeklyRotating = false;
        }
      }

      // 외인·기관 수급 동기화 체크 (장 마감 후 일일 동기화 + 장중 잠정치 갱신, 백그라운드 실행이라 틱을 막지 않음)
      this.checkAndRunInvestorFlowSync().catch((err) => {
        console.warn('[SchedulerService] 수급 동기화 체크 오류:', err?.message || err);
      });

      // ===========================================================================
      // [TRACK B] 실전 거래 (사용자가 선택한 1~3개 봇 중 실전 가동 ON인 봇만 실행)
      // 다중 LLM(Flash 30분 + Pro 1시간) 하이브리드 교차검증 ⨉ Python Core Executor ⨉ 구매 우선순위 100% 연동
      // ===========================================================================
      // 30분 Flash 및 60분 Pro 도래 시 자동 AI 분석 실행
      this.checkAndRunScheduledLlmAnalysis().catch(() => {});

      // 30분 Flash + 1시간 Pro 최신 결과를 종합한 하이브리드 최종 의사결정 도출
      const latestHybridDecisions = this.getLatestHybridDecisions(db);

      const activeRealBots = currentAllBots.filter(
        (b) => Number(b.is_real_selected) === 1 && Number(b.is_real_running) === 1
      );
      const hasSelectedRealBots = currentAllBots.some(
        (b) => Number(b.is_real_selected) === 1
      );
      const hasOpenRealPos = db.prepare(
        "SELECT 1 FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' LIMIT 1"
      ).get();

      if (activeRealBots.length > 0 || hasSelectedRealBots || hasOpenRealPos) {
        await this.runRealTradingCycle(db, activeRealBots, candidateQuotes, marketStatus, regimeInfo, latestHybridDecisions, currentAllBots);
      } else {
        const hasStaleDeselectedMsg = currentAllBots.some(
          (b) => Number(b.is_real_selected) === 0 && b.real_status_msg && String(b.real_status_msg).trim() !== ''
        );
        if (hasStaleDeselectedMsg) {
          BotService.reconcileDeselectedStickiness(db);
        }
      }

      // 월별 자산 평가 스냅샷 자동 갱신 (5분 주기), PG->SQLite 페일오버 백업 및 Python 워커 Watchdog 감시
      const nowTs = Date.now();
      if (!this.lastAssetSnapshotMs || nowTs - this.lastAssetSnapshotMs > 5 * 60 * 1000) {
        this.lastAssetSnapshotMs = nowTs;
        AssetSnapshotService.recordOrUpdateCurrentSnapshot().catch(() => {});
        if (process.env.AUTOSTOCK_TEST_MODE !== '1') {
          syncPgToSqliteBackup().catch((e) => console.warn('[SchedulerService] PG->SQLite 페일오버 백업 경고:', e.message));
          const workerHealth = metricsCollector.checkPythonWorkerHealth();
          if (workerHealth.pidFileExists && !workerHealth.alive) {
            NotificationService.notifyWatchdogAlert({
              alertKey: 'python_worker_down',
              title: 'Python 거시 필터 워커(llm_filter_worker.py) 중단 감지',
              detail: `PID(${workerHealth.pid ?? 'unknown'}) 프로세스가 응답하지 않습니다. ./start_services.sh 또는 워커 재기동이 필요합니다.`,
            });
          }
        }
      }

      // 1.4 로컬 DB 원장 ↔ 토스 실계좌 주기적 대사 (기동 직후 1회 및 매 10분마다, 락 플래그 적용)
      if (
        process.env.AUTOSTOCK_TEST_MODE !== '1' &&
        !this.isReconcilingBroker &&
        (!this.lastBrokerReconcileMs || nowTs - this.lastBrokerReconcileMs >= 10 * 60 * 1000)
      ) {
        this.isReconcilingBroker = true;
        this.lastBrokerReconcileMs = nowTs;
        reconcileLocalWithBroker({
          db,
          fetchBalanceFn: (opts) => tossClient.getAccountBalance(opts),
          forceRefresh: true,
          onReconciled: (d, bal) => syncActiveRealBotsAvailableKrw(d, bal),
        })
          .then((res) => {
            if (res?.mismatches?.length > 0) {
              console.warn(`[SchedulerService] 🔄 10분 원장 대사 불일치 탐지: ${res.message}`);
            }
          })
          .catch((e) => console.warn('[SchedulerService] 원장 대사 경고:', e.message))
          .finally(() => {
            this.isReconcilingBroker = false;
          });
      }
    } catch (err) {
      tickSuccess = false;
      tickError = err;
      console.error('[SchedulerService] Error in runCycle:', err);
    } finally {
      const consecutiveFailures = metricsCollector.recordTick({
        durationMs: Date.now() - tickStartedAt,
        success: tickSuccess,
        error: tickError,
      });
      if (!tickSuccess && consecutiveFailures >= 5) {
        NotificationService.notifyWatchdogAlert({
          alertKey: 'scheduler_tick_failures',
          title: `7초 트레이딩 스케줄러 연속 ${consecutiveFailures}회 오류`,
          detail: tickError?.message || '원인 미상 스케줄러 예외 누적',
        });
      }
      this.isRunningCycle = false;
      this.isTickRunning = false;
    }
  }

  // ---------------------------------------------------------------------------
  // [TRACK A: 내부 실행 함수] 가상 아레나 순수 퀀트 봇 사이클
  // ---------------------------------------------------------------------------
  /**
   * [Antigravity-Comment]
   * 단일 봇의 가상 경쟁 아레나(Track A) 1틱 사이클을 수행합니다.
   * - 1단계(청산): 보유 중인 `VIRTUAL` OPEN 포지션을 `evaluatePureQuantExit`로 평가하여 최고가/트레일링 상태 갱신 및 익절·손절 매도 실행
   * - 2단계(진입): 보유 종목이 3개 미만일 때 `market_regime_filter`의 한·미 시장 차단/블랙리스트/비중 배수를 반영하고,
   *   `evaluatePureQuantAlgorithm` 점수가 가장 높은 종목을 `calculateDynamicPositionSize` 크기(최소 10,000원 이상)로 가상 매수합니다.
   * - 개별 봇 오류가 다른 봇 루프에 전파되지 않도록 try/catch로 격리합니다.
   * @param {object} db - DB 핸들
   * @param {object} bot - 봇 레코드
   * @param {Array<object>} candidateQuotes - 지표가 보강된 시세 목록
   */
  async runPureVirtualArenaCycle(db, bot, candidateQuotes) {
    try {
      const nowMs = Date.now();
      const nowIso = new Date().toISOString();

      // 2.1 system_settings의 virtual_fast_cycle_mode 확인
      // '0' (기본값): 정밀 전략 검증 모드 (무작위 진입/초단기 청산 비활성화, 순수 퀀트 수식 및 고유 익절/손절만 적용)
      // '1': 고속 순환/데모 모드 (Math.random < 0.65 탐색 진입 및 25초/75초 강제 청산 허용)
      const fastCycleSetting = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_fast_cycle_mode'").get();
      const isFastCycleMode = fastCycleSetting?.value === '1' || fastCycleSetting?.value === 'true';

      // 1) 보유 가상 포지션 동적 청산 검사 (전략별 기술적 청산 + 트레일링 스탑 + 고정 익손절)
      const vPositions = db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'").all(bot.bot_id);

      for (const pos of vPositions) {
        const quote = candidateQuotes.find((c) => c.code === pos.stock_code);
        if (!quote || quote.isMock) continue;

        // 정통 퀀트 청산 및 트레일링 스탑 통합 판정 (ATR 적응형 손절 활성화)
        const exitEval = evaluatePureQuantExit(bot, pos, quote, { fastCycleEnabled: isFastCycleMode, adaptiveAtrStop: true });

        // 최고가 및 트레일링 스탑 활성화 상태 DB 갱신
        if (exitEval.highestPrice > (pos.highest_price || 0) || (exitEval.trailingActive ? 1 : 0) !== (pos.trailing_active || 0)) {
          db.prepare("UPDATE bot_positions SET highest_price = ?, trailing_active = ? WHERE id = ?")
            .run(exitEval.highestPrice, exitEval.trailingActive ? 1 : 0, pos.id);
        }

        if (exitEval.shouldExit) {
          await virtualEngine.executeVirtualSell({ positionId: pos.id, reason: exitEval.reason || exitEval.exitReason });
          dashboardEventBus.publish('trade_executed', { mode: 'VIRTUAL', side: 'SELL', botId: bot.bot_id, symbol: pos.stock_code });
          dashboardEventBus.publish('positions_updated', { mode: 'VIRTUAL', botId: bot.bot_id });
        }
      }

      // 2) 신규 가상 포지션 진입 판정 (최대 3개 종목 분산 보유)
      const currentOpenCount = Number(
        db.prepare("SELECT COUNT(*) as cnt FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'").get(bot.bot_id)?.cnt || 0
      );
      if (currentOpenCount >= 3) return;

      // 0.001초 로컬 DB LLM 거시 시장 체제 판정서 조회 (한국 KR과 미국 US 분리 평가)
      const filterRow = db.prepare("SELECT * FROM market_regime_filter WHERE id = 1").get();
      const krAction = filterRow?.kr_recommended_action || filterRow?.recommended_action || 'NORMAL';
      const krMult = Math.max(0.0, Math.min(1.0, Number(filterRow?.kr_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
      const krHalt = krAction === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1;

      const usAction = filterRow?.us_recommended_action || filterRow?.recommended_action || 'NORMAL';
      const usMult = Math.max(0.0, Math.min(1.0, Number(filterRow?.us_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
      const usHalt = usAction === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;

      if (krHalt && usHalt) {
        return; // 양대 시장 모두 전면 차단 시 신규 가상 매수 스킵
      }

      let krBlacklist = [];
      let usBlacklist = [];
      try {
        krBlacklist = JSON.parse(filterRow?.kr_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
        usBlacklist = JSON.parse(filterRow?.us_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
      } catch (e) {}

      const heldCodes = db.prepare("SELECT stock_code FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'").all(bot.bot_id).map((p) => p.stock_code);
      const pool = candidateQuotes.filter((c) => {
        if (!c || c.isMock || c.isSyntheticCandles) return false;
        if (heldCodes.includes(c.code)) return false;
        if (c.market === 'KR' && (krHalt || krBlacklist.includes(c.code))) return false;
        if (c.market === 'US' && (usHalt || usBlacklist.includes(c.code))) return false;
        return true;
      });
      if (pool.length === 0) return;

      let bestStock = null;
      let bestSignal = null;
      // [Antigravity-Comment] 전체 후보 종목의 20일선 상회 비율(시장 브레드스)을 산출해 약세장 돌파/추세 헛신호 차단 및 비중 축소에 반영
      const marketBreadth = computeMarketBreadth(candidateQuotes);

      for (const stock of pool) {
        const sig = evaluatePureQuantAlgorithm(bot, stock, { marketBreadth });
        if (sig.shouldBuy && (!bestSignal || sig.score > bestSignal.score)) {
          bestStock = stock;
          bestSignal = sig;
        }
      }

      // 2.1 정밀 전략 검증 모드(fastCycle = false)에서는 무작위 진입을 비활성화하고,
      // 오직 evaluatePureQuantAlgorithm(bot, stock)의 순수 퀀트 수식 시그널로만 매매
      if (isFastCycleMode && !bestStock && currentOpenCount === 0 && Math.random() < 0.65) {
        bestStock = pool[Math.floor(Math.random() * pool.length)];
        bestSignal = {
          shouldBuy: true,
          score: 75,
          reason: `[순수알고리즘] ${bot.nickname} 상시 시뮬레이션 탐색 진입`
        };
      }

      if (bestStock && bestSignal) {
        const virtualKrw = Number(bot.virtual_krw || 0);
        const stockMarket = bestStock?.market === 'US' ? 'US' : 'KR';
        const marketMult = stockMarket === 'US' ? (usMult > 0 ? usMult : 1.0) : (krMult > 0 ? krMult : 1.0);
        const breadthSizingMult = (marketBreadth !== null && marketBreadth < 0.35) ? 0.5 : 1.0;
        const multiplier = marketMult * breadthSizingMult;
        
        // 정통 변동성(ATR) 댐퍼 및 알고리즘 점수 가중치(15%~40%) 동적 포지션 사이징
        const baseInvest = calculateDynamicPositionSize(bot, bestSignal.score, bestStock, virtualKrw);
        const investAmount = Math.floor(Math.min(virtualKrw, baseInvest) * multiplier);

        // [Antigravity-Comment] 미국 정규장 개장 직후 10분(09:30~09:39 ET) 시가 갭/스프레드 노이즈 방어: 신규 매수만 유예 (매도는 정상 허용)
        if (stockMarket === 'US' && getUsMarketSessionStatus(new Date()).isOpeningNoiseWindow) {
          return;
        }

        // [Antigravity-Comment] 가상 거래 최소 주문 금액 10,000원 하한선 적용
        if (investAmount >= 10000) {
          await virtualEngine.executeVirtualBuy({
            botId: bot.bot_id,
            stockCode: bestStock.code,
            stockName: bestStock.name,
            requestedBudget: investAmount,
            isFractional: bestStock.isFractional,
            buyReason: bestSignal.reason,
          });

          db.prepare(`
            UPDATE bots
            SET virtual_status_msg = ?,
                last_status_msg = CASE WHEN is_real_selected = 1 THEN last_status_msg ELSE ? END,
                updated_at = ?
            WHERE bot_id = ?
          `).run(
            `[⚡가상매수] ${bestStock.name} (이유: ${bestSignal.reason})`,
            `[⚡가상매수] ${bestStock.name} (순수 알고리즘 체결)`,
            nowIso,
            bot.bot_id
          );
          dashboardEventBus.publish('trade_executed', { mode: 'VIRTUAL', side: 'BUY', botId: bot.bot_id, symbol: bestStock.code });
          dashboardEventBus.publish('positions_updated', { mode: 'VIRTUAL', botId: bot.bot_id });
        }
      }
    } catch (vErr) {
      // Ignore individual bot virtual loop errors to prevent interrupting others
    }
  }

  // ---------------------------------------------------------------------------
  // 토스 실계좌 보유 주식(Holdings) ↔ 로컬 DB(bot_positions) 자동 동기화
  // ---------------------------------------------------------------------------
  /**
   * [Antigravity-Comment]
   * 토스 실계좌의 실제 보유 종목(`tossBal.holdings`)과 로컬 DB `bot_positions(trade_mode='REAL', status='OPEN')`를 양방향 동기화합니다.
   * - 안전 조건: `tossBal`이 Mock이거나 `holdingsVerified === false`이면 부분 장애로 인한 오청산/오편입을 막기 위해 즉시 반환합니다.
   * - 1단계(고스트 포지션 정리): 실계좌에 없는 DB OPEN 포지션을 CLOSED 처리합니다.
   *   - 단, 체결 직후 정산/조회 지연으로 인한 오삭제를 막기 위해 기본 120초(`settlementGraceMs`) 유예를 둡니다.
   *   - 예외적으로 24시간 내 미반영 매도 의도(`LEDGER_SYNC_FAILED`/`CONFIRMED`)가 있으면 유예보다 우선하여 원래 주문번호·손익을 복원합니다.
   *   - 선택 해제된 봇의 마지막 포지션이 닫히면 할당 자본과 상태 문구를 초기화하고, 가용금을 재계산합니다.
   * - 2단계(실계좌 -> DB 동기화 및 복구):
   *   - 이미 DB에 있으면 중복 `TOSS_SYNC_` 행을 정리하고 수량·단가 변경 시에만 원가를 갱신합니다(환율 변동 왜곡 방지).
   *   - DB에 없지만 24시간 내 `CONFIRMED`/`LEDGER_SYNC_FAILED` 매수 의도가 있으면 원 봇(`bot_id`)으로 복원합니다.
   *   - 직전 120초 내 청산 이력이 있으면 브로커 잔고 캐시 지연에 의한 고스트 재편입을 차단합니다.
   *   - 위 경우가 모두 아닌 신규/외부 보유 종목은 현재 보유 포지션 수가 가장 적은 실전 선택 봇에 `TOSS_SYNC_`로 편입합니다.
   * @param {object} db - DB 핸들
   * @param {Array<object>} activeRealBots - 실전 가동 중인 봇 목록
   * @param {object} tossBal - 토스 계좌 잔고/보유 스냅샷
   * @param {string} nowIso - 현재 ISO-8601 시각
   * @param {Array<object>|null} [allBots=null] - 전체 봇 목록
   * @param {object} [options={}] - `{ forceGhostCleanup: 유예 무시 강제 정리, settlementGraceMs: 체결 유예시간(기본 120000ms) }`
   */
  syncRealHoldingsWithDb(db, activeRealBots, tossBal, nowIso, allBots = null, options = {}) {
    if (!tossBal || tossBal.isMock || tossBal.holdingsVerified === false || !Array.isArray(tossBal.holdings)) {
      return;
    }

    const forceGhostCleanup = Boolean(options?.forceGhostCleanup);
    const settlementGraceMs = Number(options?.settlementGraceMs ?? 120000);
    const nowMs = Date.parse(nowIso) || Date.now();
    const openRealPositions = db.prepare("SELECT * FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'").all();
    const heldSymbolsInToss = new Set(tossBal.holdings.filter((h) => Number(h.qty) > 0).map((h) => h.stockCode));

    // 1) 토스 실계좌에서 이미 전량 매도되어 잔고가 0인 DB 포지션은 CLOSED 정리 (체결 유예 120초 보호, 단 확정/실패 매도 의도 존재 시 즉시 복원)
    let closedGhostRealPos = false;
    for (const pos of openRealPositions) {
      if (!heldSymbolsInToss.has(pos.stock_code)) {
        // 매도 체결 후 DB 기록 실패(LEDGER_SYNC_FAILED) 또는 타임아웃 대사(CONFIRMED) 의도가 남아 있으면 120초 매수 유예보다 우선하여 원 주문번호·손익 복원
        let failedSellIntent = null;
        try {
          const sellIntentCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
          const sellCandidates = db.prepare(`
            SELECT * FROM order_intents
            WHERE symbol = ? AND side = 'SELL' AND status IN ('LEDGER_SYNC_FAILED', 'CONFIRMED')
              AND (broker_order_id IS NULL OR broker_order_id != 'EXTERNAL_MANUAL_CLOSE')
              AND (created_at >= ? OR updated_at >= ?)
            ORDER BY id DESC LIMIT 5
          `).all(pos.stock_code, sellIntentCutoffIso, sellIntentCutoffIso);
          for (const it of sellCandidates) {
            if (it.broker_order_id === 'EXTERNAL_MANUAL_CLOSE') continue;
            const keys = [it.broker_order_id, it.client_order_id].filter(Boolean);
            const alreadyUsed = keys.length > 0
              ? db.prepare(`SELECT id FROM trades WHERE sell_order_no IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(...keys)
              : null;
            if (!alreadyUsed) {
              failedSellIntent = it;
              break;
            }
          }
        } catch (_) {}

        if (!failedSellIntent && !forceGhostCleanup && pos.created_at) {
          const rawTs = String(pos.created_at);
          // [Antigravity-Comment] SQLite `YYYY-MM-DD HH:MM:SS` 형식과 ISO-8601 `T...Z` 형식을 모두 UTC로 일관 파싱
          const createdMs = rawTs.includes('T')
            ? Date.parse(rawTs)
            : Date.parse(`${rawTs.replace(' ', 'T')}Z`);
          if (Number.isFinite(createdMs) && createdMs > 0 && (nowMs - createdMs) < settlementGraceMs) {
            continue;
          }
        }

        closedGhostRealPos = true;

        if (failedSellIntent && pos.trade_id) {
          const posQty = Number(pos.qty || failedSellIntent.requested_qty || 0);
          const posBuyAmt = Number(pos.buy_amount || 0);
          const estSellAmt = Math.round(Number(failedSellIntent.requested_amount_krw || posBuyAmt));
          const estSellPrice = posQty > 0 ? Math.round(estSellAmt / posQty) : Number(pos.avg_buy_price || 0);
          const { totalSellCosts } = calculateOrderSellCosts(estSellAmt, pos.stock_code, failedSellIntent.market || null);
          const feeAndTax = totalSellCosts + Number(pos.buy_fee || 0);
          const profitKrw = (estSellAmt - posBuyAmt) - feeAndTax;
          const profitPct = posBuyAmt > 0 ? parseFloat(((profitKrw / posBuyAmt) * 100).toFixed(2)) : 0;
          const recoveredSellOrderNo = failedSellIntent.broker_order_id || failedSellIntent.client_order_id;
          const recoveryTag = failedSellIntent.status === 'LEDGER_SYNC_FAILED' ? '매도 체결 후 동기화 재복원' : '타임아웃 매도 체결 확인 후 손익 복원';
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: recoveredSellOrderNo,
              sellPrice: estSellPrice,
              sellQty: posQty,
              sellAmount: estSellAmt,
              sellDate: failedSellIntent.updated_at || nowIso,
              feeAndTax,
              profitKrw,
              profitPct,
              sellReason: `[원장복원] ${recoveryTag} (${failedSellIntent.client_order_id})`,
            });
            if (failedSellIntent.status === 'LEDGER_SYNC_FAILED') {
              updateOrderIntentStatus(db, failedSellIntent.client_order_id, {
                status: 'CONFIRMED',
                brokerOrderId: recoveredSellOrderNo,
                nowIso,
                rethrow: true,
              });
            }
          });
        } else {
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: `TOSS_SYNC_CLOSE_${Date.now()}_${pos.id}`,
              sellPrice: Number(pos.avg_buy_price || 0),
              sellQty: Number(pos.qty || 0),
              sellAmount: Math.round(Number(pos.buy_amount || (Number(pos.avg_buy_price || 0) * Number(pos.qty || 0)))),
              sellDate: nowIso,
              feeAndTax: Number(pos.buy_fee || 0),
              profitKrw: 0,
              profitPct: 0,
              sellReason: '[토스잔고동기화] 계좌 보유 미존재(외부/직접 청산)',
            });
          });
        }
        const ownerRow = db.prepare('SELECT is_real_selected FROM bots WHERE bot_id = ?').get(pos.bot_id);
        if (ownerRow && Number(ownerRow.is_real_selected) === 0) {
          const remRow = db.prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(buy_amount), 0) AS amt FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'"
          ).get(pos.bot_id);
          if (!remRow || Number(remRow.cnt) === 0) {
            db.prepare(`
              UPDATE bots
              SET real_allocated_capital = 0,
                  real_available_krw = 0,
                  allocated_capital = 0,
                  allocation_ratio = 0,
                  real_status_msg = '가상 아레나 전용 (실전 미선택)',
                  last_status_msg = CASE
                    WHEN last_status_msg LIKE '[🐍 Python 실전%'
                      OR last_status_msg LIKE '%청산 대기%'
                      OR last_status_msg LIKE '%주간 로테이션%'
                    THEN '가상 아레나 전용 (실전 미선택)'
                    ELSE last_status_msg
                  END,
                  updated_at = ?
              WHERE bot_id = ?
            `).run(nowIso, pos.bot_id);
          } else {
            const remAmt = Math.round(Number(remRow.amt || 0));
            db.prepare(
              "UPDATE bots SET real_allocated_capital = ?, allocated_capital = ?, real_status_msg = '청산 대기 중 (보유 포지션 자동 관리)', updated_at = ? WHERE bot_id = ?"
            ).run(remAmt, remAmt, nowIso, pos.bot_id);
          }
          try {
            dashboardEventBus.publish('bots_updated', { reason: 'ghost_real_pos_closed', botId: pos.bot_id });
          } catch (_) {}
        }
      }
    }
    if (closedGhostRealPos) {
      try {
        syncActiveRealBotsAvailableKrw(db, tossBal);
      } catch (_) {}
    }

    // 활성 실전 봇이 없으면 실전 선택(is_real_selected = 1) 봇으로만 제한 (가상 전용 봇 오귀속 방지)
    const assignmentPool = activeRealBots.length > 0
      ? activeRealBots
      : (Array.isArray(allBots) && allBots.length > 0
          ? allBots.filter((b) => Number(b.is_real_selected) === 1)
          : db.prepare('SELECT * FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC').all());
    // assignmentPool이 비어도 타임아웃 대사 복원(원 주문 봇 귀속)은 수행하고, TOSS_SYNC 신규 편입만 건너뜀

    // 2) 토스 실계좌에 보유 중이나 DB(bot_positions)에 OPEN으로 등록되지 않은 종목을 실전 봇에 자동 매핑
    for (const holding of tossBal.holdings) {
      const qty = Number(holding.qty || 0);
      if (qty <= 0) continue;

      const existingList = db.prepare(
        "SELECT * FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' AND stock_code = ? ORDER BY id ASC"
      ).all(holding.stockCode);
      if (existingList.length > 0) {
        const realRows = existingList.filter((p) => !String(p.order_no || '').startsWith('TOSS_SYNC_'));
        const primary = realRows[0] || existingList[0];

        // 정상 실주문 포지션은 환율 변동에 따른 avg_buy_price/buy_amount 왜곡을 막기 위해 수량 불일치 또는 TOSS_SYNC 행만 단가·금액 갱신
        const isPrimaryTossSync = String(primary.order_no || '').startsWith('TOSS_SYNC_');
        const qtyChanged = Math.abs(Number(primary.qty || 0) - qty) > 0.000001;
        const priceBroken = !primary.avg_buy_price || Number(primary.avg_buy_price) <= 0;
        const shouldRefreshCostBasis = isPrimaryTossSync || qtyChanged || priceBroken;
        const safeAvgPrice = Number(holding.avgBuyPrice) > 0
          ? Number(holding.avgBuyPrice)
          : Number(primary.avg_buy_price || 0);
        const resolvedAvgPrice = shouldRefreshCostBasis && safeAvgPrice > 0
          ? safeAvgPrice
          : Number(primary.avg_buy_price || safeAvgPrice || 0);
        const buyAmt = shouldRefreshCostBasis && resolvedAvgPrice > 0
          ? Math.max(1, Math.round(resolvedAvgPrice * qty))
          : Number(primary.buy_amount || Math.max(1, Math.round(resolvedAvgPrice * qty)));
        const nextHighest = Math.max(Number(primary.highest_price || 0), resolvedAvgPrice);

        withDbTransaction(db, () => {
          for (const dup of existingList) {
            if (dup.id === primary.id) continue;
            if (String(dup.order_no || '').startsWith('TOSS_SYNC_')) {
              closeTradeAndPosition(db, {
                positionId: dup.id,
                tradeId: dup.trade_id,
                sellOrderNo: `DUP_CLEANUP_${Date.now()}_${dup.id}`,
                sellPrice: Number(dup.avg_buy_price || 0),
                sellQty: Number(dup.qty || 0),
                sellAmount: Number(dup.buy_amount || 0),
                sellDate: nowIso,
                feeAndTax: Number(dup.buy_fee || 0),
                profitKrw: 0,
                profitPct: 0,
                sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
              });
            }
          }
          db.prepare("UPDATE bot_positions SET qty = ?, avg_buy_price = ?, buy_amount = ?, highest_price = ? WHERE id = ?")
            .run(qty, resolvedAvgPrice, buyAmt, nextHighest, primary.id);
          if (primary.trade_id) {
            db.prepare("UPDATE trades SET bot_id = COALESCE(?, bot_id), buy_price = ?, buy_qty = ?, buy_amount = ? WHERE id = ? AND status = 'HOLDING'")
              .run(primary.bot_id || null, resolvedAvgPrice, qty, buyAmt, primary.trade_id);
          }
        });
        continue;
      }

      const safeHoldingAvgPrice = Number(holding.avgBuyPrice || 0);

      // 타임아웃 대사(CONFIRMED) 또는 체결 후 원장 실패(LEDGER_SYNC_FAILED) 매수 의도가 있으면
      // 직전 120초 청산 유예(recentlyClosed)보다 우선하여 원 주문 봇(bot_id)·주문번호로 원장 복원
      let recoveredIntent = null;
      try {
        const intentCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const candidates = db.prepare(`
          SELECT * FROM order_intents
          WHERE symbol = ? AND side = 'BUY' AND status IN ('CONFIRMED', 'LEDGER_SYNC_FAILED') AND (created_at >= ? OR updated_at >= ?)
          ORDER BY id DESC LIMIT 5
        `).all(holding.stockCode, intentCutoffIso, intentCutoffIso);
        for (const it of candidates) {
          const keys = [it.broker_order_id, it.client_order_id].filter(Boolean);
          const already = keys.length > 0
            ? db.prepare(`SELECT id FROM bot_positions WHERE order_no IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(...keys)
            : null;
          const ownerExists = db.prepare('SELECT bot_id FROM bots WHERE bot_id = ?').get(it.bot_id);
          if (!already && ownerExists) {
            recoveredIntent = it;
            break;
          }
        }
      } catch (_) {}

      if (recoveredIntent && safeHoldingAvgPrice > 0) {
        const buyAmt = Math.max(1, Math.round(safeHoldingAvgPrice * qty));
        const recoveredOrderNo = recoveredIntent.broker_order_id || recoveredIntent.client_order_id;
        const fee = calculateOrderBuyFee(buyAmt, holding.stockCode);
        const recoveryPrefix = recoveredIntent.status === 'LEDGER_SYNC_FAILED' ? '[원장실패 복원]' : '[타임아웃 대사 복원]';
        withDbTransaction(db, () => {
          openTradeAndPosition(db, {
            botId: recoveredIntent.bot_id,
            tradeMode: 'REAL',
            stockCode: holding.stockCode,
            stockName: holding.stockName,
            orderNo: recoveredOrderNo,
            price: safeHoldingAvgPrice,
            qty,
            amount: buyAmt,
            buyFee: fee,
            buyDate: recoveredIntent.created_at || nowIso,
            highestPrice: safeHoldingAvgPrice,
            buyReason: recoveredIntent.reason
              ? `${recoveryPrefix} ${recoveredIntent.reason}`
              : `${recoveryPrefix} 주문(${recoveredIntent.client_order_id}) 실계좌 체결 확인 후 원장 복원`,
          });
          if (recoveredIntent.status === 'LEDGER_SYNC_FAILED') {
            updateOrderIntentStatus(db, recoveredIntent.client_order_id, {
              status: 'CONFIRMED',
              brokerOrderId: recoveredOrderNo,
              nowIso,
              rethrow: true,
            });
          }
          db.prepare(`
            UPDATE bots
            SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                updated_at = ?
            WHERE bot_id = ?
          `).run(buyAmt + fee, buyAmt + fee, nowIso, recoveredIntent.bot_id);
        });
        continue;
      }

      // 직전 청산(120초 이내) 직후 브로커 잔고 캐시/정산 지연으로 인한 고스트 TOSS_SYNC 부활 방지
      const recentClosedCutoffIso = new Date((Date.parse(nowIso) || Date.now()) - 120000).toISOString();
      const recentlyClosed = db.prepare(`
        SELECT id FROM bot_positions
        WHERE trade_mode = 'REAL' AND status = 'CLOSED' AND stock_code = ? AND closed_at >= ?
        ORDER BY id DESC LIMIT 1
      `).get(holding.stockCode, recentClosedCutoffIso);
      if (recentlyClosed) {
        continue;
      }

      if (safeHoldingAvgPrice <= 0) {
        continue;
      }
      const buyAmt = Math.max(1, Math.round(safeHoldingAvgPrice * qty));

      // 가장 보유 포지션 수가 적은 활성 실전 봇 선택
      if (assignmentPool.length === 0) continue;
      const botCounts = assignmentPool.map((b) => {
        const cnt = Number(
          db.prepare("SELECT COUNT(*) as cnt FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'").get(b.bot_id)?.cnt || 0
        );
        return { bot: b, cnt };
      }).sort((a, b) => a.cnt - b.cnt);

      const targetBot = botCounts[0].bot;
      const baseSyncOrderNo = `TOSS_SYNC_${holding.stockCode}`;
      const existingSyncOrder = db.prepare("SELECT id FROM bot_positions WHERE order_no = ?").get(baseSyncOrderNo);
      const syncOrderNo = existingSyncOrder ? `${baseSyncOrderNo}_${Date.now()}` : baseSyncOrderNo;
      const syncReason = '[토스잔고동기화] 실계좌 기존 보유 종목 자동 편입';

      // 기존 CLOSED 이력을 덮어쓰지 않고 항상 신규 원장(trades + bot_positions)으로 원자적 편입
      withDbTransaction(db, () => {
        openTradeAndPosition(db, {
          botId: targetBot.bot_id,
          tradeMode: 'REAL',
          stockCode: holding.stockCode,
          stockName: holding.stockName,
          orderNo: syncOrderNo,
          price: holding.avgBuyPrice,
          qty,
          amount: buyAmt,
          buyFee: 0,
          buyDate: nowIso,
          highestPrice: holding.avgBuyPrice,
          buyReason: syncReason,
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // [TRACK B: 내부 실행 함수] 실전 거래 사이클 (Soft Regime Routing + Position Stickiness)
  // ---------------------------------------------------------------------------
  /**
   * [Antigravity-Comment]
   * 실전 거래 사이클(Track B)의 사전 정합성 동기화 및 실행 오케스트레이션을 담당합니다.
   * 실행 순서:
   * - 0-a) 타임아웃 미확정 주문(`TIMEOUT_UNKNOWN`) 브로커 상태 대사
   * - 0-b) 토스 실계좌 보유 주식 ↔ 로컬 DB 동기화(`syncRealHoldingsWithDb`)
   * - 0-c) 실계좌 잔고 기준으로 활성 실전 봇의 운영원금·가용금 재계산(`syncDynamicRealBudget`)
   * - 최신 봇 상태를 DB에서 재조회한 뒤 `runRealTradingTrackWithSoftRouting`에 위임
   * @param {object} db - DB 핸들
   * @param {Array<object>} activeRealBots - 실전 가동 봇 목록
   * @param {Array<object>} candidateQuotes - 지표 포함 시세 배열
   * @param {object} marketStatus - 국내/해외 장 상태
   * @param {object} regimeInfo - 키움 시장 레짐 정보
   * @param {Array<object>} [latestLlmDecisions=[]] - 하이브리드 LLM 판단 목록
   * @param {Array<object>|null} [allBots=null] - 전체 봇 목록
   * @returns {Promise<object>} 청산/진입 실행 결과 요약
   */
  async runRealTradingCycle(
    db,
    activeRealBots,
    candidateQuotes,
    marketStatus,
    regimeInfo,
    latestLlmDecisions = [],
    allBots = null
  ) {
    const nowIso = new Date().toISOString();
    if (getBrokerAccountMode() === 'VIRTUAL') {
      const vModeMsg = '[🧪 가상매매 전용 모드] 환경설정 매매 기본 모드가 가상매매(VIRTUAL)로 설정되어 실전 주문이 보류 중입니다';
      for (const rb of activeRealBots || []) {
        updateRealBotIdleStatus(db, rb, vModeMsg, nowIso, { force: true });
      }
      return { exitCount: 0, exitEvents: [], entryCount: 0, entryEvents: [], skippedByAccountMode: true };
    }
    const tossBal = await tossClient.getAccountBalance();
    const usMarket = await tossClient.getUsMarketStatus();
    const resolvedAllBots = Array.isArray(allBots) && allBots.length > 0
      ? allBots
      : db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();

    // 0-a) 타임아웃 미확정 실전 주문(TIMEOUT_UNKNOWN)을 보유 잔고 동기화보다 선행 대사하여 TOSS_SYNC 임의 귀속 방지
    try {
      await reconcileTimeoutOrderIntents(db, {
        tossBal,
        orderStatusFn: process.env.AUTOSTOCK_TEST_MODE === '1'
          ? null
          : (intent) => pythonBridge.getOrderStatus({ clientOrderId: intent.client_order_id, orderId: intent.broker_order_id }),
        nowIso,
      });
    } catch (_) {}

    // 0-b) 토스 실계좌 보유 포지션과 로컬 DB 동기화 (소유 봇 bot_id는 절대 변경하지 않음)
    try {
      this.syncRealHoldingsWithDb(db, activeRealBots, tossBal, nowIso, resolvedAllBots);
    } catch (syncErr) {
      console.warn('[SchedulerService] 실계좌 포지션 동기화 오류:', syncErr.message);
    }

    // 0-c) 포지션 동기화·원장 복원 이후 토스 실시간 잔고 기준으로 동적 실전 운영원금 및 가용금 정합 재계산 (이중 차감 방지)
    try {
      BotService.syncDynamicRealBudget(db, tossBal);
    } catch (bErr) {}

    // 동기화 이후 최신 봇 상태 재조회 (alloc/available 금액 반영)
    const freshAllBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    const freshActiveRealBots = freshAllBots.filter(
      (b) => Number(b.is_real_selected) === 1 && Number(b.is_real_running) === 1
    );

    return await runRealTradingTrackWithSoftRouting({
      db,
      allBots: freshAllBots,
      activeRealBots: freshActiveRealBots,
      candidateQuotes,
      marketStatus,
      regimeInfo,
      tossBal,
      usMarket,
      latestHybridDecisions: latestLlmDecisions,
      nowIso,
    });
  }
}

/**
 * [Antigravity-Comment]
 * 사용자 설정 구매 우선순위(`priorityList`: 예 `['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']`)에 따라
 * 단일 실전 봇의 신규 매수 주문을 1건 집행하는 기본 실행기입니다.
 *
 * [핵심 처리 흐름]
 * 1) 전역 `API_429` 쿨다운 확인 (발동 시 즉시 대기 상태 기록 후 반환)
 * 2) `priorityList` 순회:
 *    - `KR_UNIT`: 국내 1주 단위 매수 (국내 슬롯·원화 검증·예산·국내 정규장 여부·60초 멱등성 의도 확인)
 *    - `US_UNIT`: 미국 1주 온주 매수 (달러/원화 자동환전 여력·미국 정규장 REGULAR 여부 확인)
 *    - `US_FRACTIONAL`: 미국 소수점($1.00 이상) 매수 (소액 계좌 데드락 방지 로직 + 소수점 거래 가능 시간 확인)
 * 3) 각 우선순위가 장외 시간, 예수금 부족, 주문 오류/거부로 실패하더라도 즉시 중단하지 않고
 *    하위 우선순위(예: 미국 장외 시 국내 주간장 `KR_UNIT`)로 폴백(Fallback)합니다.
 * 4) 주문 체결 성공 시 `withDbTransaction` 내에서 원장 개설(`openTradeAndPosition`), 봇 가용금 차감,
 *    `OrderIntent` CONFIRMED 확정 및 메모리 상 `tossBal` 가용금 차감을 수행합니다.
 *    (만약 브로커 체결 후 DB 트랜잭션이 실패하면 `LEDGER_SYNC_FAILED` 마킹 후 다음 동기화에서 자동 복원)
 * 5) 어떤 우선순위에서도 체결되지 않았으면 가장 우선순위가 높은 사유(에러 > 개장대기 > 사전스킵 > 예산부족 > 탐색중)로
 *    봇의 Idle 상태 메시지를 업데이트합니다.
 *
 * @param {object} params - 실행 컨텍스트 및 잔고·시장·후보군 정보
 * @returns {Promise<object|boolean>} 체결 시 `{ stockCode, regime, regimeMultiplier, orderBudgetKrw }`, 미체결 시 `false`
 */
/**
 * [Antigravity-Comment]
 * 현재 미국장 23시간 세션 상태(`usSession`)를 `usMarket` 응답 또는 `America/New_York` 시계 기준으로 일원화 산출합니다.
 * - `us_23h_trading_enabled === false`이면 정규장 외(`isExtended`) 모든 미국 주문을 차단합니다.
 */
function resolveUsSessionForTrading(usMarket, us23hSettings = {}, nowMs = Date.now()) {
  const enabled23h = us23hSettings.us_23h_trading_enabled !== false;
  const allowAtsBuy = Boolean(us23hSettings.us_allow_ats_only_buy ?? false);
  const extMult = Number(us23hSettings.us_extended_size_multiplier ?? 0.65);

  let sessionObj;
  if (usMarket && usMarket.usSession && typeof usMarket.usSession === 'object') {
    sessionObj = { ...usMarket.usSession };
  } else if (usMarket && usMarket.phase) {
    const phase = String(usMarket.phase).toUpperCase();
    if (phase === 'REGULAR' || phase === 'US_REGULAR') {
      const canFrac = usMarket.isFractionalOrderable !== undefined ? Boolean(usMarket.isFractionalOrderable) : true;
      sessionObj = {
        session: 'US_REGULAR',
        label: canFrac ? '미국 정규장(온주·소수점)' : '미국 정규장(마감 1시간 전·온주전용)',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: canFrac,
        orderType: 'LIMIT',
        isExtended: false,
        sizeMultiplier: 1.0,
      };
    } else if (phase === 'DAY_MARKET' || phase === 'US_DAY_MARKET') {
      sessionObj = {
        session: 'US_DAY_MARKET',
        label: '미국 데이마켓(통합)',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: extMult,
      };
    } else if (phase === 'PRE_MARKET' || phase === 'US_PRE_MARKET') {
      sessionObj = {
        session: 'US_PRE_MARKET',
        label: '미국 프리마켓',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: Number(us23hSettings.us_extended_size_multiplier ?? 0.75),
      };
    } else if (phase === 'AFTER_MARKET' || phase === 'US_AFTER_MARKET') {
      sessionObj = {
        session: 'US_AFTER_MARKET',
        label: '미국 애프터마켓',
        canBuyUnit: true,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: Number(us23hSettings.us_extended_size_multiplier ?? 0.7),
      };
    } else if (phase === 'US_ATS_ONLY' || phase === 'ATS_ONLY') {
      sessionObj = {
        session: 'US_ATS_ONLY',
        label: 'ATS 단독 구간(저유동성)',
        canBuyUnit: allowAtsBuy,
        canSellUnit: true,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: allowAtsBuy ? 0.5 : 0,
      };
    } else {
      sessionObj = {
        session: phase.startsWith('US_') ? phase : 'US_WEEKEND_CLOSED',
        label: usMarket.badge || '미국장 휴장/점검',
        canBuyUnit: false,
        canSellUnit: false,
        canTradeFractional: false,
        orderType: 'LIMIT',
        isExtended: true,
        sizeMultiplier: 0,
      };
    }
  } else {
    sessionObj = getUsMarketSessionStatus(new Date(nowMs), {
      allowAtsOnlyBuy: allowAtsBuy,
      extendedSizeMultiplier: extMult,
    });
  }

  if (!enabled23h && sessionObj.isExtended) {
    return {
      ...sessionObj,
      canBuyUnit: false,
      canSellUnit: false,
      canTradeFractional: false,
      sizeMultiplier: 0,
    };
  }
  return sessionObj;
}

async function executeDefaultPriorityRealBuy({
  db,
  realBot,
  entryCandidates,
  priorityList,
  remainingCap,
  krHalt,
  krMult,
  krHeldCount,
  MAX_KR_SLOTS,
  usHalt,
  usMult,
  usHeldCount,
  MAX_US_SLOTS,
  tossBal,
  marketStatus,
  usMarket,
  usSession = null,
  us23hSettings = null,
  defaultUsdRate,
  minFractionalKrw,
  pendingBotSellMsgs,
  reservedSymbolsInCycle,
  nowIso,
}) {
  let realExecuted = false;
  let executedDetail = null;
  let statusUpdatedInBuy = false;
  let forceIdleStatus = false;
  let deferredWaitStatus = null;
  let budgetShortageCandidate = null;
  let preCheckSkipMsg = null;
  let lastBuyErrorMsg = null;
  const nowMs = Date.parse(nowIso) || Date.now();
  // [Antigravity-Comment] 동일 봇에 장외 매도 대기 중인 포지션이 있으면 매수 대기 문구 앞에 접두사로 병기
  const sellPrefix = pendingBotSellMsgs.has(realBot.bot_id) ? `${pendingBotSellMsgs.get(realBot.bot_id)} | ` : '';

  if (getRealOrderCooldown('API_429', nowMs)) {
    updateRealBotIdleStatus(
      db,
      realBot,
      `[⏳ API 쿨다운 대기] ${sellPrefix}토스 API 요청 제한(429) 보호 쿨다운 대기 중`,
      nowIso
    );
    return false;
  }

  for (const priority of priorityList) {
    if (realExecuted) break;

    if (priority === 'KR_UNIT') {
      if (krHalt || krHeldCount >= MAX_KR_SLOTS) continue;
      const candidate = entryCandidates.find((c) => c.market === 'KR' && !reservedSymbolsInCycle.has(c.stock.code));
      if (!candidate) continue;

      const { stock, quantSig, gate } = candidate;
      if (stock.isMock || stock.isSyntheticCandles) continue;
      if (getRealOrderCooldown(`KR_BUYING_POWER:${stock.code}`, nowMs)) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 예수금부족 대기(5분 쿨다운)] ${sellPrefix}${stock.name} — 주문가능 원화 부족 보호 쿨다운 중`;
        }
        continue;
      }

      if (tossBal && !tossBal.isMock && tossBal.krwCashVerified === false) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 토스 잔고 점검 대기] ${sellPrefix}원화 주문가능 예수금 미검증(점검/부분장애) — 정상화 대기 중`;
        }
        continue;
      }

      // [Antigravity-Comment] 거시 시장 배수(krMult) × LLM 레짐 배수(gate.regimeMultiplier)로 봇 잔여 한도를 스케일링
      const effectiveKrMult = (krMult > 0 ? krMult : 1.0) * gate.regimeMultiplier;
      const krScaledRemaining = Math.floor(remainingCap * effectiveKrMult);
      const availableKrCash = Math.min(tossBal?.availableCash ?? krScaledRemaining, krScaledRemaining);
      if (availableKrCash <= 0) {
        if (!budgetShortageCandidate && Number(stock.current_price || 0) > 0) {
          budgetShortageCandidate = {
            market: 'KR',
            name: stock.name,
            neededKrw: Number(stock.current_price),
            availableKrw: 0,
          };
        }
        continue;
      }

      const priceInfo = (typeof stock.current_price === 'number' && stock.current_price > 0 && stock.isMock === false)
        ? { currentPrice: stock.current_price, isMock: false }
        : await kiwoomClient.getCurrentPrice(stock.code);
      if (!priceInfo || priceInfo.isMock) continue;
      const unitPrice = Number(priceInfo.currentPrice || stock.current_price || 0);

      if (availableKrCash < unitPrice && unitPrice > 0) {
        if (!budgetShortageCandidate) {
          budgetShortageCandidate = {
            market: 'KR',
            name: stock.name,
            neededKrw: unitPrice,
            availableKrw: availableKrCash,
          };
        }
        continue;
      }

      if (availableKrCash >= unitPrice && unitPrice > 0) {
        const krPhase = marketStatus?.kr?.phase || marketStatus?.phase;
        if (krPhase && krPhase !== 'REGULAR') {
          if (!deferredWaitStatus) {
            deferredWaitStatus = {
              msg: `[⏳ 국내장 개장대기] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} 1주 (${unitPrice.toLocaleString()}원) — 정규장(09:00) 자동 집행`,
            };
          }
          continue;
        }

        // [Antigravity-Comment] 동일 봇·종목·방향 60초 내 중복 주문 의도(OrderIntent) 차단
        if (hasActiveOrderIntent(db, { botId: realBot.bot_id, symbol: stock.code, side: 'BUY', windowSec: 60, nowMs })) {
          metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
          continue;
        }
        const execReason = `[${realBot.nickname}][${gate.regime} x${gate.regimeMultiplier}] ${quantSig.reason || stock.name + ' 퀀트 진입'} | ${gate.reason}`;
        const intent = createOrderIntent(db, {
          botId: realBot.bot_id,
          symbol: stock.code,
          side: 'BUY',
          market: 'KR',
          requestedQty: 1,
          requestedAmountKrw: unitPrice,
          reason: execReason,
          nowIso,
        });
        let orderRes;
        try {
          orderRes = await executeProtectedRealOrder({
            db,
            bot: realBot,
            stock,
            symbol: stock.code,
            side: 'BUY',
            orderType: 'MARKET',
            market: 'KR',
            qty: 1,
            price: unitPrice,
            orderBudgetKrw: unitPrice,
            brokerBalance: tossBal,
            reason: execReason,
            clientOrderId: intent.clientOrderId,
            nowIso,
          });
        } catch (krErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: isTimeoutError(krErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
            errorMsg: krErr.message,
            nowIso,
          });
          handleRealOrderFailureCooldown('KR', stock.code, krErr.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 오류 대기] ${sellPrefix}${stock.name} — ${String(krErr.message || 'KR 주문 오류').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] KR_UNIT 매수 실패 -> 하위 우선순위 Fallback 진행: ${krErr.message}`);
          continue;
        }

        if (!orderRes || orderRes.success === false) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes?.message || 'KR_UNIT 주문 거부',
            nowIso,
          });
          handleRealOrderFailureCooldown('KR', stock.code, orderRes?.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 거부 대기] ${sellPrefix}${stock.name} — ${String(orderRes?.message || 'KR 주문 거부').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] KR_UNIT 매수 거부(${orderRes?.message || '실패'}) -> 하위 우선순위 Fallback 진행`);
          continue;
        }
        reservedSymbolsInCycle.add(stock.code);
        const filledPrice = Number(orderRes.executionPrice) > 0 ? Math.round(Number(orderRes.executionPrice)) : unitPrice;
        const filledQty = Number(orderRes.filledQty) > 0 ? Math.max(1, Math.round(Number(orderRes.filledQty))) : 1;
        const filledAmt = filledPrice * filledQty;
        const fee = calculateOrderBuyFee(filledAmt, stock.code, 'KR');
        const orderId = orderRes.orderId || `TORD_${Date.now()}`;
        const botLogPrefix = gate.regime === 'FALLBACK_PURE_QUANT'
          ? '[🐍 Python 실전매수(Fallback 50%)]'
          : `[🐍 Python 실전매수(${gate.regime} x${gate.regimeMultiplier})]`;

        try {
          withDbTransaction(db, () => {
            openTradeAndPosition(db, {
              botId: realBot.bot_id,
              tradeMode: 'REAL',
              stockCode: stock.code,
              stockName: stock.name,
              orderNo: orderId,
              price: filledPrice,
              qty: filledQty,
              amount: filledAmt,
              buyFee: fee,
              buyDate: nowIso,
              highestPrice: filledPrice,
              buyReason: execReason,
            });

            const deductCost = filledAmt + fee;
            const buyStatusMsg = `${botLogPrefix} ${stock.name} (${filledPrice.toLocaleString()}원, ${quantSig.score}점)`;
            db.prepare(`
              UPDATE bots
              SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                  real_status_msg = ?,
                  last_status_msg = ?,
                  updated_at = ?
              WHERE bot_id = ?
            `).run(
              deductCost,
              deductCost,
              buyStatusMsg,
              `${botLogPrefix} 매수: ${stock.name}`,
              nowIso,
              realBot.bot_id
            );
            realBot.real_status_msg = buyStatusMsg;
            markRecentRealExecution(realBot.bot_id, nowMs);

            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'CONFIRMED',
              brokerOrderId: orderRes.orderId || intent.clientOrderId,
              nowIso,
              rethrow: true,
            });
          });
          try {
            const recentCutoffIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
            db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
              .run(orderId, stock.code, recentCutoffIso);
          } catch (_) {}
        } catch (txErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'LEDGER_SYNC_FAILED',
            brokerOrderId: orderId,
            errorMsg: `체결 후 원장 기록 실패: ${txErr.message}`,
            nowIso,
          });
          txErr.isLedgerSyncFailed = true;
          throw txErr;
        }

        if (tossBal && tossBal.availableCash !== undefined) {
          tossBal.availableCash = Math.max(0, Number(tossBal.availableCash || 0) - unitPrice - fee);
        }
        realExecuted = true;
        executedDetail = {
          stockCode: stock.code,
          regime: gate.regime,
          regimeMultiplier: gate.regimeMultiplier,
          orderBudgetKrw: unitPrice,
        };

        try {
          NotificationService.notifyRealTrade({
            botName: realBot.name,
            botNickname: realBot.nickname,
            side: 'BUY',
            stockName: stock.name,
            stockCode: stock.code,
            qty: 1,
            price: unitPrice,
            amount: unitPrice,
            reason: execReason,
            orderId,
          });
        } catch (_) {}
      }
    } else if (priority === 'US_UNIT') {
      if (usHalt || usHeldCount >= MAX_US_SLOTS) continue;
      if (getRealOrderCooldown('US_BUYING_POWER', nowMs)) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 재시도 보호 중`;
        }
        continue;
      }
      const candidate = entryCandidates.find((c) => c.market === 'US' && !reservedSymbolsInCycle.has(c.stock.code));
      if (!candidate) continue;

      const { stock, quantSig, gate } = candidate;
      if (stock.isMock || stock.isSyntheticCandles) continue;
      if (tossBal && !tossBal.isMock && tossBal.usdCashVerified === false && tossBal.krwCashVerified === false) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 토스 잔고 점검 대기] ${sellPrefix}외화/원화 주문가능 예수금 미검증(점검/부분장애) — 정상화 대기 중`;
        }
        continue;
      }
      const effectiveUsMult = (usMult > 0 ? usMult : 1.0) * gate.regimeMultiplier;
      const usScaledRemaining = Math.floor(remainingCap * effectiveUsMult);
      const actualUsd = tossBal?.availableUsd !== undefined ? Number(tossBal.availableUsd) : 0;
      const actualKrw = tossBal?.availableCash !== undefined ? Number(tossBal.availableCash) : 0;
      const accountPurchasingPowerKrw = tossBal ? (actualKrw + (actualUsd * defaultUsdRate)) : usScaledRemaining;
      const availableUsCash = Math.min(accountPurchasingPowerKrw, usScaledRemaining);
      if (availableUsCash <= 0) {
        if (!budgetShortageCandidate && Number(stock.current_price || 0) > 0) {
          budgetShortageCandidate = {
            market: 'US',
            name: stock.name,
            neededKrw: Number(stock.current_price),
            availableKrw: 0,
          };
        }
        continue;
      }

      const priceInfo = (typeof stock.current_price === 'number' && stock.current_price > 0 && stock.isMock === false)
        ? {
            currentPrice: stock.current_price,
            currentPriceUsd: stock.currentPriceUsd,
            exchangeRate: stock.exchangeRate || defaultUsdRate,
            isMock: false,
          }
        : await tossClient.getCurrentPrice(stock.code);
      if (!priceInfo || priceInfo.isMock) continue;
      const unitPriceKrw = Number(priceInfo.currentPrice || stock.current_price || 0);
      const unitPriceUsdNum = Number(priceInfo.currentPriceUsd || (unitPriceKrw / (priceInfo.exchangeRate || defaultUsdRate || 1345)));
      const unitPriceUsd = unitPriceUsdNum.toFixed(2);

      if (availableUsCash < unitPriceKrw && unitPriceKrw > 0) {
        if (!budgetShortageCandidate) {
          budgetShortageCandidate = {
            market: 'US',
            name: stock.name,
            neededKrw: unitPriceKrw,
            availableKrw: availableUsCash,
          };
        }
        continue;
      }

      if (availableUsCash >= unitPriceKrw && unitPriceKrw > 0) {
        if (tossBal && (tossBal.availableUsd !== undefined || tossBal.availableCash !== undefined)) {
          const hasUsdPower = actualUsd >= unitPriceUsdNum;
          // [Antigravity-Comment] 원화 자동환전 매수 시 환율 변동·수수료 버퍼 5% 가산 확인
          const hasAutoFxKrwPower = tossBal.autoFxEnabled !== false && actualKrw >= Math.ceil(unitPriceKrw * 1.05);
          if (!hasUsdPower && !hasAutoFxKrwPower) {
            if (!budgetShortageCandidate) {
              budgetShortageCandidate = {
                market: 'US',
                name: stock.name,
                neededKrw: unitPriceKrw,
                availableKrw: availableUsCash,
              };
            }
            continue;
          }
        }

        const resolvedUs23h = us23hSettings || loadUs23hSettings(db);
        const resolvedUsSession = usSession || resolveUsSessionForTrading(usMarket, resolvedUs23h, nowMs);
        if (!resolvedUsSession.canBuyUnit || resolvedUsSession.isOpeningNoiseWindow) {
          if (!deferredWaitStatus) {
            deferredWaitStatus = {
              msg: resolvedUsSession.isOpeningNoiseWindow
                ? `[⏳ 미국 개장 노이즈 유예] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} 1주 ($${unitPriceUsd}) — 개장 직후 10분(09:30~09:40 ET) 경과 후 자동 체결`
                : `[⏳ 미국장 개장대기] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} 1주 ($${unitPriceUsd}) — ${resolvedUsSession.label || resolvedUsSession.session} (주문 허용 구간 대기)`,
            };
          }
          continue;
        }

        if (hasActiveOrderIntent(db, { botId: realBot.bot_id, symbol: stock.code, side: 'BUY', windowSec: 60, nowMs })) {
          metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
          continue;
        }
        const useExtendedLimit = Boolean(resolvedUsSession.isExtended);
        const limitBufferPct = Number(resolvedUs23h.us_extended_limit_buffer_pct ?? 0.35);
        const usLimitPrice = useExtendedLimit
          ? calculateUsLimitPrice(
              'BUY',
              {
                ...stock,
                ...priceInfo,
                currentPriceUsd: unitPriceUsdNum,
              },
              limitBufferPct
            )
          : null;
        const usOrderType = useExtendedLimit ? 'LIMIT' : 'MARKET';
        const execReason = `[${realBot.nickname}][${gate.regime} x${gate.regimeMultiplier}][${resolvedUsSession.session}] ${quantSig.reason || stock.name + ' 퀀트 진입'} | ${gate.reason}`;
        const intent = createOrderIntent(db, {
          botId: realBot.bot_id,
          symbol: stock.code,
          side: 'BUY',
          market: 'US',
          requestedQty: 1,
          requestedAmountKrw: unitPriceKrw,
          reason: execReason,
          nowIso,
        });
        let orderRes;
        try {
          orderRes = await executeProtectedRealOrder({
            db,
            bot: realBot,
            stock,
            symbol: stock.code,
            side: 'BUY',
            orderType: usOrderType,
            limitPrice: usLimitPrice,
            sessionCode: resolvedUsSession.session,
            timeoutSec: useExtendedLimit ? resolvedUs23h.us_limit_order_timeout_sec : null,
            market: 'US',
            qty: 1,
            price: unitPriceKrw,
            orderBudgetKrw: unitPriceKrw,
            exchangeRate: priceInfo.exchangeRate || defaultUsdRate,
            brokerBalance: tossBal,
            reason: execReason,
            clientOrderId: intent.clientOrderId,
            nowIso,
          });
        } catch (usUnitErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: isTimeoutError(usUnitErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
            errorMsg: usUnitErr.message,
            nowIso,
          });
          handleRealOrderFailureCooldown('US', stock.code, usUnitErr.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 오류 대기] ${sellPrefix}${stock.name} — ${String(usUnitErr.message || 'US 온주 오류').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] US_UNIT 매수 실패 -> 하위 우선순위 Fallback 진행: ${usUnitErr.message}`);
          continue;
        }

        if (!orderRes || orderRes.success === false) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes?.message || 'US_UNIT 주문 거부',
            nowIso,
          });
          handleRealOrderFailureCooldown('US', stock.code, orderRes?.message, nowMs);
          lastBuyErrorMsg = `[⚠️ 실전 매수 거부 대기] ${sellPrefix}${stock.name} — ${String(orderRes?.message || 'US 온주 거부').replace(/\s+/g, ' ').slice(0, 70)}`;
          console.warn(`[SchedulerService] US_UNIT 매수 거부(${orderRes?.message || '실패'}) -> 하위 우선순위 Fallback 진행`);
          continue;
        }
        reservedSymbolsInCycle.add(stock.code);
        const filledPriceKrw = Number(orderRes.executionPrice) > 0 ? Math.round(Number(orderRes.executionPrice)) : unitPriceKrw;
        const filledQtyUs = Number(orderRes.filledQty) > 0 ? Number(orderRes.filledQty) : 1;
        const filledAmtKrw = Math.round(filledPriceKrw * filledQtyUs);
        const fee = calculateOrderBuyFee(filledAmtKrw, stock.code, 'US');
        const orderId = orderRes.orderId || `TORD_${Date.now()}`;
        const botLogPrefix = gate.regime === 'FALLBACK_PURE_QUANT'
          ? '[🐍 Python 실전매수(Fallback 50%)]'
          : `[🐍 Python 실전매수(${gate.regime} x${gate.regimeMultiplier})]`;

        try {
          withDbTransaction(db, () => {
            openTradeAndPosition(db, {
              botId: realBot.bot_id,
              tradeMode: 'REAL',
              stockCode: stock.code,
              stockName: stock.name,
              orderNo: orderId,
              price: filledPriceKrw,
              qty: filledQtyUs,
              amount: filledAmtKrw,
              buyFee: fee,
              buyDate: nowIso,
              highestPrice: filledPriceKrw,
              buyReason: execReason,
            });

            const deductCost = filledAmtKrw + fee;
            const buyStatusMsg = `${botLogPrefix} 미국 1주: ${stock.name} ($${unitPriceUsd}, ${quantSig.score}점)`;
            db.prepare(`
              UPDATE bots
              SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                  real_status_msg = ?,
                  last_status_msg = ?,
                  updated_at = ?
              WHERE bot_id = ?
            `).run(
              deductCost,
              deductCost,
              buyStatusMsg,
              `${botLogPrefix} 1주 매수: ${stock.name}`,
              nowIso,
              realBot.bot_id
            );
            realBot.real_status_msg = buyStatusMsg;
            markRecentRealExecution(realBot.bot_id, nowMs);

            updateOrderIntentStatus(db, intent.clientOrderId, {
              status: 'CONFIRMED',
              brokerOrderId: orderRes.orderId || intent.clientOrderId,
              nowIso,
              rethrow: true,
            });
          });
          try {
            const recentCutoffIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
            db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
              .run(orderId, stock.code, recentCutoffIso);
          } catch (_) {}
        } catch (txErr) {
          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'LEDGER_SYNC_FAILED',
            brokerOrderId: orderId,
            errorMsg: `체결 후 원장 기록 실패: ${txErr.message}`,
            nowIso,
          });
          txErr.isLedgerSyncFailed = true;
          throw txErr;
        }

        if (tossBal) {
          if (tossBal.availableUsd !== undefined && actualUsd >= unitPriceUsdNum) {
            tossBal.availableUsd = Math.max(0, parseFloat((actualUsd - unitPriceUsdNum).toFixed(2)));
          } else if (tossBal.availableCash !== undefined) {
            tossBal.availableCash = Math.max(0, actualKrw - unitPriceKrw - fee);
          }
        }
        realExecuted = true;
        executedDetail = {
          stockCode: stock.code,
          regime: gate.regime,
          regimeMultiplier: gate.regimeMultiplier,
          orderBudgetKrw: unitPriceKrw,
        };

        try {
          NotificationService.notifyRealTrade({
            botName: realBot.name,
            botNickname: realBot.nickname,
            side: 'BUY',
            stockName: stock.name,
            stockCode: stock.code,
            qty: 1,
            price: unitPriceKrw,
            amount: unitPriceKrw,
            reason: execReason,
            orderId,
          });
        } catch (_) {}
      }
    } else if (priority === 'US_FRACTIONAL') {
      if (usHalt || usHeldCount >= MAX_US_SLOTS) continue;
      if (getRealOrderCooldown('US_BUYING_POWER', nowMs)) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 재시도 보호 중`;
        }
        continue;
      }

      const candidate = entryCandidates.find((c) => c.market === 'US' && !reservedSymbolsInCycle.has(c.stock.code));
      if (!candidate) continue;

      const { stock, quantSig, gate, orderBudgetKrw } = candidate;
      if (stock.isMock || stock.isSyntheticCandles) continue;

      if (tossBal && !tossBal.isMock && tossBal.usdCashVerified === false) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[⚠️ 토스 잔고 점검 대기] ${sellPrefix}외화 주문가능 예수금 미검증(점검/부분장애) — 정상화 대기 중`;
        }
        continue;
      }

      const priceInfo = (typeof stock.current_price === 'number' && stock.current_price > 0 && stock.isMock === false)
        ? {
            currentPrice: stock.current_price,
            currentPriceUsd: stock.currentPriceUsd,
            exchangeRate: stock.exchangeRate || defaultUsdRate,
            isMock: false,
          }
        : await tossClient.getCurrentPrice(stock.code);
      if (!priceInfo || priceInfo.isMock) continue;

      const usdRate = priceInfo.exchangeRate || defaultUsdRate || 1345;
      const effectiveUsMult = (usMult > 0 ? usMult : 1.0) * gate.regimeMultiplier;
      const usScaledRemaining = Math.floor(remainingCap * effectiveUsMult);

      const hasExplicitBal = Boolean(tossBal && (tossBal.availableUsd !== undefined || tossBal.availableCash !== undefined));
      const actualUsd = tossBal?.availableUsd !== undefined ? Number(tossBal.availableUsd) : 0;
      const actualKrw = tossBal?.availableCash !== undefined ? Number(tossBal.availableCash) : 0;
      const accountTotalPurchasingPowerKrw = hasExplicitBal ? (actualKrw + (actualUsd * usdRate)) : usScaledRemaining;

      // [Antigravity-Comment] 토스증권 미국 소수점 주문 최소 단위($1.00)
      const minOrderUsd = 1.0;
      const minOrderKrw = Math.max(minFractionalKrw, Math.ceil(usdRate * minOrderUsd));

      // 소액 계좌 데드락 해소:
      // 1) 미청산 포지션 0건이면 계좌 합산 유휴자금(배수 적용) 허용
      // 2) 기보유가 있더라도 봇 잔여 가용금(remainingCap)과 계좌 총가용금이 최소 소수점 주문금($1.00) 이상이고
      //    허용 레짐(effectiveUsMult > 0)이면 이중 축소로 인한 $1 미만 데드락을 방지해 최소 주문 단위($1.00) 바닥 보장
      let effectiveUsScaledRemaining = usScaledRemaining;
      if (effectiveUsMult > 0 && accountTotalPurchasingPowerKrw >= minOrderKrw && usScaledRemaining < minOrderKrw) {
        const openRealCntRow = db.prepare(
          "SELECT COUNT(*) AS cnt FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN' AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)"
        ).get();
        if (Number(openRealCntRow?.cnt || 0) === 0) {
          effectiveUsScaledRemaining = Math.max(usScaledRemaining, Math.floor(accountTotalPurchasingPowerKrw * effectiveUsMult));
        } else if (remainingCap >= minOrderKrw) {
          effectiveUsScaledRemaining = minOrderKrw;
        }
      }

      const maxAffordableByUsd = Math.floor(actualUsd * 100) / 100;
      const maxAffordableByKrwFx = tossBal?.autoFxEnabled !== false
        ? Math.floor(((actualKrw / 1.05) / usdRate) * 100) / 100
        : maxAffordableByUsd;
      const maxAffordableUsd = hasExplicitBal ? Math.max(maxAffordableByUsd, maxAffordableByKrwFx) : 50;

      // 레짐 비중 및 동적 포지션 사이징 반영 (계좌 실제 가용 한도 내 캡핑 + 토스 최소 소수점 주문 $1.00 보장)
      const botBudgetCapKrw = Math.max(minOrderKrw, effectiveUsScaledRemaining);
      const rawDesiredKrw = Math.min(Math.max(orderBudgetKrw, minOrderKrw), botBudgetCapKrw, 50 * usdRate);
      const desiredUsd = Math.max(minOrderUsd, Math.floor((rawDesiredKrw / usdRate) * 100) / 100);
      const targetUsd = maxAffordableUsd >= minOrderUsd ? Math.max(minOrderUsd, Math.min(desiredUsd, maxAffordableUsd)) : minOrderUsd;
      const targetKrw = Math.round(targetUsd * usdRate);

      if (accountTotalPurchasingPowerKrw < targetKrw) {
        if (!preCheckSkipMsg) {
          preCheckSkipMsg = `[예수금 부족 대기] ${sellPrefix}최소 소수점 주문금($${targetUsd.toFixed(2)} / 약 ${targetKrw.toLocaleString()}원) 미달 (현재 가용: ${Math.round(accountTotalPurchasingPowerKrw).toLocaleString()}원)`;
        }
        continue;
      }

      if (effectiveUsScaledRemaining < Math.min(targetKrw, minOrderKrw)) {
        if (!budgetShortageCandidate) {
          budgetShortageCandidate = {
            market: 'US',
            name: stock.name,
            neededKrw: Math.min(targetKrw, minOrderKrw),
            availableKrw: effectiveUsScaledRemaining,
          };
        }
        continue;
      }

      if (tossBal && (tossBal.availableUsd !== undefined || tossBal.availableCash !== undefined)) {
        const hasDirectUsd = actualUsd >= targetUsd;
        const hasAutoFxKrw = tossBal.autoFxEnabled !== false && actualKrw >= Math.ceil(targetKrw * 1.05);
        if (!hasDirectUsd && !hasAutoFxKrw) {
          if (!preCheckSkipMsg) {
            preCheckSkipMsg = `[달러/예수금 부족 대기] ${sellPrefix}주문 가능 달러($${targetUsd.toFixed(2)}) 또는 원화 자동환전 여유금(${Math.ceil(targetKrw * 1.05).toLocaleString()}원) 부족`;
          }
          continue;
        }
      }

      const resolvedUs23hFrac = us23hSettings || loadUs23hSettings(db);
      const resolvedUsSessionFrac = usSession || resolveUsSessionForTrading(usMarket, resolvedUs23hFrac, nowMs);
      if (!resolvedUsSessionFrac.canTradeFractional || resolvedUsSessionFrac.isOpeningNoiseWindow) {
        if (!deferredWaitStatus) {
          deferredWaitStatus = {
            msg: resolvedUsSessionFrac.isOpeningNoiseWindow
              ? `[⏳ 미국 개장 노이즈 유예] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} $${targetUsd.toFixed(2)} (약 ${targetKrw.toLocaleString()}원) — 개장 직후 10분(09:30~09:40 ET) 경과 후 자동 체결`
              : `[⏳ 소수점 예약대기] ${sellPrefix}[${gate.regime} x${gate.regimeMultiplier}] 매수예정: ${stock.name} $${targetUsd.toFixed(2)} (약 ${targetKrw.toLocaleString()}원) — 미국 정규장 소수점 가능 시간(${usMarket?.nextFractionalTime || '23:30'}) 개장 즉시 자동 체결`,
            lastStatusMsg: resolvedUsSessionFrac.isOpeningNoiseWindow
              ? `[⏳ 미국 개장 노이즈 유예] ${stock.name} $${targetUsd.toFixed(2)} (개장 10분 경과 후 자동 주문)`
              : `[⏳ 소수점 예약대기] ${stock.name} $${targetUsd.toFixed(2)} (${usMarket?.nextFractionalTime || '23:30'} 개장 시 자동 주문)`,
          };
        }
        // 미국 정규장 소수점 창(09:30~15:00 ET) 외 또는 개장 직후 10분 노이즈 구간에는 소수점 발주를 안전 스킵
        continue;
      }

      if (hasActiveOrderIntent(db, { botId: realBot.bot_id, symbol: stock.code, side: 'BUY', windowSec: 60, nowMs })) {
        metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
        continue;
      }
      const execReason = `[${realBot.nickname}][${gate.regime} x${gate.regimeMultiplier}] ${quantSig.reason || stock.name + ' 소수점 진입'} | ${gate.reason}`;
      const intent = createOrderIntent(db, {
        botId: realBot.bot_id,
        symbol: stock.code,
        side: 'BUY',
        market: 'US',
        requestedQty: 0,
        requestedAmountKrw: targetKrw,
        reason: execReason,
        nowIso,
      });
      let orderRes;
      try {
        orderRes = await executeProtectedRealOrder({
          db,
          bot: realBot,
          stock,
          symbol: stock.code,
          side: 'BUY',
          orderType: 'MARKET',
          market: 'US',
          orderAmount: targetUsd,
          price: Number(priceInfo.currentPrice || stock.current_price || 0),
          orderBudgetKrw: targetKrw,
          exchangeRate: priceInfo.exchangeRate || defaultUsdRate,
          brokerBalance: tossBal,
          reason: execReason,
          clientOrderId: intent.clientOrderId,
          nowIso,
        });
      } catch (fracErr) {
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: isTimeoutError(fracErr) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
          errorMsg: fracErr.message,
          nowIso,
        });
        const cd = handleRealOrderFailureCooldown('US', stock.code, fracErr.message, nowMs);
        if (cd?.kind === 'INSUFFICIENT_POWER') {
          lastBuyErrorMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 토스 앱에서 달러(USD) 환전 필요`;
          forceIdleStatus = true;
        } else {
          lastBuyErrorMsg = `[⚠️ 실전 매수 오류 대기] ${sellPrefix}${stock.name} — ${String(fracErr.message || '소수점 주문 오류').replace(/\s+/g, ' ').slice(0, 70)}`;
        }
        // KR_UNIT / US_UNIT과 동일하게 하위 우선순위 Fallback 진행 (throw 시 KR_UNIT 기회 상실 및 오인 쿨다운 방지)
        console.warn(`[SchedulerService] US_FRACTIONAL 매수 실패 -> 하위 우선순위 Fallback 진행: ${fracErr.message}`);
        continue;
      }

      if (!orderRes || orderRes.success === false) {
        const failText = orderRes?.message || '미국 소수점 실전 매수 주문 실행 실패';
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: 'FAILED',
          errorMsg: failText,
          nowIso,
        });
        const cd = handleRealOrderFailureCooldown('US', stock.code, failText, nowMs);
        if (cd?.kind === 'INSUFFICIENT_POWER') {
          lastBuyErrorMsg = `[⚠️ 달러부족 대기(5분 쿨다운)] ${sellPrefix}토스증권 주문가능 달러 부족 — 토스 앱에서 달러(USD) 환전 필요`;
          forceIdleStatus = true;
        } else {
          lastBuyErrorMsg = `[⚠️ 실전 매수 거부 대기] ${sellPrefix}${stock.name} — ${String(failText).replace(/\s+/g, ' ').slice(0, 70)}`;
        }
        console.warn(`[SchedulerService] US_FRACTIONAL 매수 거부(${failText}) -> 하위 우선순위 Fallback 진행`);
        continue;
      }
      reservedSymbolsInCycle.add(stock.code);
      const unitPriceKrw = Number(orderRes.executionPrice) > 0
        ? Math.round(Number(orderRes.executionPrice))
        : Number(priceInfo.currentPrice || stock.current_price || 1);
      const fractionalQty = Number(orderRes.filledQty) > 0
        ? parseFloat(Number(orderRes.filledQty).toFixed(6))
        : parseFloat((targetKrw / unitPriceKrw).toFixed(6));
      const actualCostKrw = (Number(orderRes.filledQty) > 0 && Number(orderRes.executionPrice) > 0)
        ? Math.max(1, Math.round(unitPriceKrw * fractionalQty))
        : targetKrw;
      const fee = calculateOrderBuyFee(actualCostKrw, stock.code, 'US');
      const orderId = orderRes.orderId || `TORD_${Date.now()}`;
      const botLogPrefix = gate.regime === 'FALLBACK_PURE_QUANT'
        ? '[🐍 Python 실전매수(Fallback 50%)]'
        : `[🐍 Python 실전매수(${gate.regime} x${gate.regimeMultiplier})]`;

      try {
        withDbTransaction(db, () => {
          openTradeAndPosition(db, {
            botId: realBot.bot_id,
            tradeMode: 'REAL',
            stockCode: stock.code,
            stockName: stock.name,
            orderNo: orderId,
            price: unitPriceKrw,
            qty: fractionalQty,
            amount: actualCostKrw,
            buyFee: fee,
            buyDate: nowIso,
            highestPrice: unitPriceKrw,
            buyReason: execReason,
          });

          const deductCost = actualCostKrw + fee;
          const buyStatusMsg = `${botLogPrefix} 미국 소수점: ${stock.name} $${targetUsd.toFixed(2)} (${fractionalQty}주, ${quantSig.score}점)`;
          db.prepare(`
            UPDATE bots
            SET real_available_krw = CASE WHEN COALESCE(real_available_krw, 0) > ? THEN COALESCE(real_available_krw, 0) - ? ELSE 0 END,
                real_status_msg = ?,
                last_status_msg = ?,
                updated_at = ?
            WHERE bot_id = ?
          `).run(
            deductCost,
            deductCost,
            buyStatusMsg,
            `${botLogPrefix} 소수점 매수: ${stock.name} ($${targetUsd.toFixed(2)})`,
            nowIso,
            realBot.bot_id
          );
          realBot.real_status_msg = buyStatusMsg;
          markRecentRealExecution(realBot.bot_id, nowMs);

          updateOrderIntentStatus(db, intent.clientOrderId, {
            status: 'CONFIRMED',
            brokerOrderId: orderRes.orderId || intent.clientOrderId,
            nowIso,
            rethrow: true,
          });
        });
        try {
          const recentCutoffIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
          db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL', order_no = ? WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)")
            .run(orderId, stock.code, recentCutoffIso);
        } catch (_) {}
      } catch (txErr) {
        updateOrderIntentStatus(db, intent.clientOrderId, {
          status: 'LEDGER_SYNC_FAILED',
          brokerOrderId: orderId,
          errorMsg: `체결 후 원장 기록 실패: ${txErr.message}`,
          nowIso,
        });
        txErr.isLedgerSyncFailed = true;
        throw txErr;
      }

      if (tossBal) {
        if (tossBal.availableUsd !== undefined && Number(tossBal.availableUsd) >= targetUsd) {
          tossBal.availableUsd = Math.max(0, parseFloat((Number(tossBal.availableUsd || 0) - targetUsd).toFixed(2)));
        } else if (tossBal.availableCash !== undefined) {
          tossBal.availableCash = Math.max(0, Number(tossBal.availableCash || 0) - targetKrw - fee);
        }
      }
      realExecuted = true;
      statusUpdatedInBuy = true;
      executedDetail = {
        stockCode: stock.code,
        regime: gate.regime,
        regimeMultiplier: gate.regimeMultiplier,
        orderBudgetKrw: targetKrw,
      };

      try {
        NotificationService.notifyRealTrade({
          botName: realBot.name,
          botNickname: realBot.nickname,
          side: 'BUY',
          stockName: stock.name,
          stockCode: stock.code,
          qty: fractionalQty,
          price: unitPriceKrw,
          amount: targetKrw,
          reason: execReason,
          orderId,
        });
      } catch (_) {}
    }
  }

  // [Antigravity-Comment] 모든 우선순위에서 매수 미체결 시 사용자에게 가장 명확한 대기 사유를 우선순위대로 표시
  if (!realExecuted && !statusUpdatedInBuy) {
    if (!lastBuyErrorMsg && !deferredWaitStatus && !preCheckSkipMsg && !budgetShortageCandidate && entryCandidates.length > 0) {
      const enabledMarkets = new Set();
      if (priorityList.includes('KR_UNIT')) enabledMarkets.add('KR');
      if (priorityList.includes('US_UNIT') || priorityList.includes('US_FRACTIONAL')) enabledMarkets.add('US');
      const hasMatchingMarketCandidate = entryCandidates.some((c) => enabledMarkets.has(c.market));
      if (!hasMatchingMarketCandidate) {
        const topCand = entryCandidates[0];
        preCheckSkipMsg = `[⏸️ 우선순위 설정 스킵] ${sellPrefix}매수 후보 ${topCand.stock?.name || topCand.stock?.code}(${topCand.market}) 시장이 구매 우선순위(${priorityList.join(',')})에서 제외됨`;
      }
    }
    if (lastBuyErrorMsg) {
      updateRealBotIdleStatus(db, realBot, lastBuyErrorMsg, nowIso, { force: forceIdleStatus });
    } else if (deferredWaitStatus) {
      updateRealBotIdleStatus(db, realBot, deferredWaitStatus.msg, nowIso, {
        lastStatusMsg: deferredWaitStatus.lastStatusMsg || null,
      });
    } else if (preCheckSkipMsg) {
      updateRealBotIdleStatus(db, realBot, preCheckSkipMsg, nowIso);
    } else {
      const fallbackMsg = budgetShortageCandidate
        ? `[💸 예산 부족 대기] ${sellPrefix}매수 후보 ${budgetShortageCandidate.name} (${Math.round(budgetShortageCandidate.neededKrw).toLocaleString()}원) > 가용금 ${Math.round(budgetShortageCandidate.availableKrw).toLocaleString()}원 — 매수 가능 종목 탐색 중`
        : `[🔍 진입 조건 탐색 중] ${sellPrefix}주문 가능 조건 충족 종목 대기 중 (가용 ${Math.round(remainingCap).toLocaleString()}원)`;
      updateRealBotIdleStatus(db, realBot, fallbackMsg, nowIso);
    }
  }

  return executedDetail || realExecuted;
}

/**
 * [Antigravity-Comment]
 * Track B 실전 거래 엔진 (Position Stickiness + Soft Regime Routing)
 * - Phase B-0: 타임아웃 미확정 실전 주문(`TIMEOUT_UNKNOWN`) 브로커 대사 선행
 * - Phase B-1: 모든 미청산 실전 포지션(봇의 `is_real_selected`/`is_real_running` 무관)을 원 소유 봇(`pos.bot_id`)의
 *   고유 청산 수식(`evaluatePureQuantExit`)으로 끝까지 책임 청산 (LLM 교체·일시정지로 인한 강제 손절 금지)
 *   - 장외 시간 대기, 429/60초 멱등성 차단, 외부 수동 청산(`externallyClosed`), `TOSS_SYNC_` 잔고 불일치 정리,
 *     원장 트랜잭션 확정, 손절 쿨다운(60분)/일반 쿨다운(5분) 등록, 선택 해제 봇 Stickiness 상태 정리 포함
 * - Phase B-2: 활성 실전 봇의 신규 매수(BUY) 시도에만 일일 손실 Kill-Switch, 한·미 LLM 거시 필터,
 *   Soft Regime Router 게이트 및 가중치(`evaluateGateFn`), 동적 포지션 사이징을 적용해 주문 집행
 *
 * @param {object} params - DB, 전체/활성 봇, 시세, 장상태, 레짐, 토스 잔고, 하이브리드 판단 및 테스트 주입 훅
 * @returns {Promise<{ exitCount: number, exitEvents: Array, entryCount: number, entryEvents: Array, killSwitchTriggered?: boolean, killSwitch?: object }>}
 */
export async function runRealTradingTrackWithSoftRouting({
  db,
  allBots = [],
  activeRealBots = null,
  enrichedCandidates = [],
  candidateQuotes = null,
  marketStatus = null,
  regimeInfo = null,
  tossBal = null,
  usMarket = null,
  latestHybridDecisions = [],
  evaluateGateFn = evaluateRegimeGateForNewEntry,
  executeRealSellOrder = null,
  executeRealBuyOrderWithPriority = null,
  nowIso = new Date().toISOString(),
}) {
  const quotes = candidateQuotes || enrichedCandidates || [];
  const botMap = new Map(allBots.map((b) => [b.bot_id, b]));
  const resolvedActiveRealBots = Array.isArray(activeRealBots)
    ? activeRealBots
    : allBots.filter((b) => Number(b.is_real_selected) === 1 && Number(b.is_real_running) === 1);

  // [Antigravity-Comment] 봇별 장외 청산 대기 문구 및 사이클 실행 이벤트 누적 컬렉션
  const pendingBotSellMsgs = new Map();
  const exitEvents = [];
  const entryEvents = [];
  const closedOwnerBotIds = new Set();

  // 타임아웃 미확정 실전 주문(TIMEOUT_UNKNOWN)이 존재할 경우 브로커/잔고 대사 선행 수행
  try {
    await reconcileTimeoutOrderIntents(db, {
      tossBal,
      orderStatusFn: process.env.AUTOSTOCK_TEST_MODE === '1'
        ? null
        : (intent) => pythonBridge.getOrderStatus({ clientOrderId: intent.client_order_id, orderId: intent.broker_order_id }),
      nowIso,
    });
  } catch (_) {}

  // =========================================================================
  // [Phase B-1: Position Stickiness & Orphan Protection]
  // 선택/가동 여부와 무관하게 모든 REAL OPEN 포지션을 원 소유 봇의 청산 공식으로 감시
  // =========================================================================
  const allOpenRealPositions = db.prepare(`
    SELECT * FROM bot_positions
    WHERE trade_mode = 'REAL' AND status = 'OPEN'
    ORDER BY id ASC
  `).all();

  for (const pos of allOpenRealPositions) {
    const ownerBot = botMap.get(pos.bot_id) || allBots[0];
    if (!ownerBot) continue;

    const quote = quotes.find((c) => c.code === pos.stock_code) || null;
    const holdingItem = tossBal?.holdings?.find((h) => h.stockCode === pos.stock_code);
    if (!holdingItem && quote?.isMock) {
      continue;
    }
    const curPrice = Number(holdingItem?.currentPrice || quote?.current_price || quote?.currentPrice || pos.avg_buy_price);
    const returnPct = holdingItem?.unrealizedProfitPct !== undefined
      ? Number(holdingItem.unrealizedProfitPct)
      : (pos.avg_buy_price > 0 ? ((curPrice - pos.avg_buy_price) / pos.avg_buy_price) * 100 : 0);

    const exitQuote = quote && !quote.isMock
      ? { ...quote, current_price: Number(quote.current_price || quote.currentPrice || curPrice), isMock: false }
      : { current_price: curPrice, isMock: false };

    // 원 소유 봇(pos.bot_id)의 정통 퀀트 청산 + 트레일링 스탑 + ATR 적응형 손절 판정 (LLM 시황/교체로 강제 청산 금지)
    const exitEval = evaluatePureQuantExit(ownerBot, pos, exitQuote, { fastCycleEnabled: false, adaptiveAtrStop: true });

    if (exitEval.highestPrice > (pos.highest_price || 0) || (exitEval.trailingActive ? 1 : 0) !== (pos.trailing_active || 0)) {
      db.prepare("UPDATE bot_positions SET highest_price = ?, trailing_active = ? WHERE id = ?")
        .run(exitEval.highestPrice, exitEval.trailingActive ? 1 : 0, pos.id);
    }

    if (!exitEval.shouldExit) {
      const curMsg = String(ownerBot.real_status_msg || '');
      const needsStickinessReset =
        Number(ownerBot.is_real_selected) === 0 &&
        !pendingBotSellMsgs.has(ownerBot.bot_id) &&
        (curMsg.includes('청산대기:') || (!curMsg.includes('청산 대기 중') && !curMsg.includes('주간 로테이션')));
      if (needsStickinessReset) {
        const waitHoldMsg = '청산 대기 중 (보유 포지션 자동 관리)';
        try {
          db.prepare("UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?")
            .run(waitHoldMsg, waitHoldMsg, nowIso, ownerBot.bot_id);
          ownerBot.real_status_msg = waitHoldMsg;
          ownerBot.last_status_msg = waitHoldMsg;
          dashboardEventBus.publish('bots_updated', { reason: 'stickiness_status_changed', botId: ownerBot.bot_id });
        } catch (_) {}
      }
      continue;
    }

    const sellReason = `실전 ${exitEval.exitReason || '원칙 청산'}`;
    const isKr = /^[0-9]/.test(pos.stock_code);
    const isFractionalPos = !isKr && (Number(pos.qty) < 1 || (Number(pos.qty) % 1 !== 0));
    const nowMs = Date.parse(nowIso) || Date.now();
    const sellUs23hSettings = loadUs23hSettings(db);
    const sellUsSession = !isKr ? resolveUsSessionForTrading(usMarket, sellUs23hSettings, nowMs) : null;

    // 장운영 시간 확인 (미국 23시간 세션: 점검/전환/주말은 매도 대기, 소수점은 09:30~15:00 ET만 즉시 매도)
    if (!isKr && sellUsSession && ((isFractionalPos && !sellUsSession.canTradeFractional) || (!isFractionalPos && !sellUsSession.canSellUnit))) {
      const waitSellText = `청산대기: ${pos.stock_name} ${pos.qty}주 (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
      pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
      continue;
    }

    const krPhase = marketStatus?.kr?.phase || marketStatus?.phase;
    if (isKr && krPhase && krPhase !== 'REGULAR') {
      const waitSellText = `청산대기: ${pos.stock_name} ${pos.qty}주 (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
      pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
      continue;
    }

    if (!executeRealSellOrder && getRealOrderCooldown('API_429', nowMs)) {
      continue;
    }

    if (!executeRealSellOrder && hasActiveOrderIntent(db, { botId: ownerBot.bot_id, symbol: pos.stock_code, side: 'SELL', windowSec: 60, nowMs })) {
      metricsCollector.incrementCounter('duplicateIntentBlocks', 1);
      continue;
    }

    let sellIntent = null;
    let sellLedgerCommitted = false;
    try {
      const posQty = Number(pos.qty || 0);
      const posBuyAmt = Number(pos.buy_amount || 0);
      const useExtendedSellLimit = Boolean(!isKr && !isFractionalPos && sellUsSession?.isExtended);
      const sellFxRate = Number(exitQuote.exchangeRate || usMarket?.exchangeRate || 1345);
      const sellCurUsd = Number(exitQuote.currentPriceUsd || (sellFxRate > 0 ? curPrice / sellFxRate : 0));
      const sellLimitPrice = useExtendedSellLimit
        ? calculateUsLimitPrice(
            'SELL',
            { ...exitQuote, currentPriceUsd: sellCurUsd },
            Math.max(0.5, Number(sellUs23hSettings.us_extended_limit_buffer_pct ?? 0.35))
          )
        : null;
      if (!executeRealSellOrder) {
        sellIntent = createOrderIntent(db, {
          botId: ownerBot.bot_id,
          symbol: pos.stock_code,
          side: 'SELL',
          market: isKr ? 'KR' : 'US',
          requestedQty: posQty,
          requestedAmountKrw: Math.round(curPrice * posQty),
          nowIso,
        });
      }
      const orderRes = executeRealSellOrder
        ? await executeRealSellOrder({
            ownerBot,
            bot: ownerBot,
            pos,
            curPrice,
            returnPct,
            exitEval,
            reason: sellReason,
          })
        : await executeProtectedRealOrder({
            db,
            bot: ownerBot,
            stock: exitQuote,
            symbol: pos.stock_code,
            side: 'SELL',
            orderType: useExtendedSellLimit ? 'LIMIT' : 'MARKET',
            limitPrice: sellLimitPrice,
            sessionCode: sellUsSession?.session || '',
            timeoutSec: useExtendedSellLimit ? sellUs23hSettings.us_limit_order_timeout_sec : null,
            market: isKr ? 'KR' : 'US',
            qty: posQty,
            price: curPrice,
            brokerBalance: tossBal,
            reason: sellReason,
            pos,
            clientOrderId: sellIntent?.clientOrderId,
            nowIso,
          });

      // [Antigravity-Comment] 주문 전 검증 단계에서 이미 실계좌 미보유(외부 수동 청산)로 정리된 경우 봇 정리 대상에만 추가하고 종료
      if (orderRes?.externallyClosed) {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'CONFIRMED',
            brokerOrderId: 'EXTERNAL_MANUAL_CLOSE',
            nowIso,
          });
        }
        closedOwnerBotIds.add(ownerBot.bot_id);
        continue;
      }

      if (orderRes && orderRes.success === false) {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'FAILED',
            errorMsg: orderRes.message || '실전 매도 거부',
            nowIso,
          });
        }
        const failSellMsg = String(orderRes.message || '');
        handleRealOrderFailureCooldown(isKr ? 'KR' : 'US', pos.stock_code, failSellMsg, nowMs, 'SELL');
        const isInsufficientSellQtyFail = failSellMsg.includes('insufficient-sellable-quantity') || failSellMsg.includes('매도 가능 수량이 부족');
        if (isInsufficientSellQtyFail) {
          if (String(pos.order_no || '').startsWith('TOSS_SYNC_')) {
            try {
              withDbTransaction(db, () => {
                closeTradeAndPosition(db, {
                  positionId: pos.id,
                  tradeId: pos.trade_id,
                  sellOrderNo: `DUP_CLEANUP_${Date.now()}`,
                  sellPrice: Number(pos.avg_buy_price || 0),
                  sellQty: Number(pos.qty || 0),
                  sellAmount: Number(pos.buy_amount || 0),
                  sellDate: nowIso,
                  feeAndTax: Number(pos.buy_fee || 0),
                  profitKrw: 0,
                  profitPct: 0,
                  sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
                });
              });
              closedOwnerBotIds.add(ownerBot.bot_id);
            } catch (_) {}
          } else {
            try {
              await reconcileLocalWithBroker({
                db,
                fetchBalanceFn: (opts) => tossClient.getAccountBalance(opts),
                forceRefresh: true,
                isManual: true,
                nowIso,
                onReconciled: (d, bal) => syncActiveRealBotsAvailableKrw(d, bal),
              });
            } catch (_) {}
          }
        }
        continue;
      }
      if (orderRes?.isPendingFill) {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'TIMEOUT_UNKNOWN',
            brokerOrderId: orderRes.orderId || null,
            errorMsg: orderRes.message || '자동 매도 체결 미확정 — 원장 기록 보류 및 대사 대기',
            nowIso,
          });
        }
        continue;
      }
      const resolvedSellQty = Number(orderRes?.filledQty) > 0
        ? Math.min(posQty, Number(orderRes.filledQty))
        : posQty;
      const isPartialFill = resolvedSellQty < posQty - 1e-6;
      const executionPrice = Number(orderRes?.executionPrice || curPrice);
      const soldRatio = posQty > 0 ? (resolvedSellQty / posQty) : 1;
      const soldBuyAmt = Math.round(posBuyAmt * soldRatio);
      const soldBuyFee = Math.round(Number(pos.buy_fee || 0) * soldRatio);
      const sellAmount = Math.round(executionPrice * resolvedSellQty);
      const { totalSellCosts } = calculateOrderSellCosts(sellAmount, pos.stock_code, isKr ? 'KR' : 'US');
      const feeAndTax = totalSellCosts + soldBuyFee;
      const profitKrw = (sellAmount - soldBuyAmt) - feeAndTax;
      const profitPct = soldBuyAmt > 0 ? parseFloat(((profitKrw / soldBuyAmt) * 100).toFixed(2)) : 0;

      if (isPartialFill && orderRes?.orderId && typeof pythonBridge?.cancelOrder === 'function') {
        try {
          await pythonBridge.cancelOrder({ orderId: orderRes.orderId, clientOrderId: sellIntent?.clientOrderId || '' });
        } catch (_) {}
      }

      // [Antigravity-Comment] 테스트 훅(`executeRealSellOrder`)이 자체 DB를 갱신하지 않은 경우에만 원장 청산 트랜잭션 실행
      if (!orderRes?.handledDb) {
        try {
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: orderRes?.orderId || `TORD_S_${Date.now()}`,
              sellPrice: executionPrice,
              sellQty: resolvedSellQty,
              sellAmount,
              sellDate: nowIso,
              feeAndTax,
              profitKrw,
              profitPct,
              sellReason: isPartialFill ? `${sellReason} (부분체결 ${resolvedSellQty}/${posQty})` : sellReason,
              allowPartial: isPartialFill,
            });
            if (sellIntent) {
              updateOrderIntentStatus(db, sellIntent.clientOrderId, {
                status: 'CONFIRMED',
                brokerOrderId: orderRes?.orderId || sellIntent.clientOrderId,
                nowIso,
                rethrow: true,
              });
            }
          });
          sellLedgerCommitted = true;
        } catch (txErr) {
          if (sellIntent) {
            updateOrderIntentStatus(db, sellIntent.clientOrderId, {
              status: 'LEDGER_SYNC_FAILED',
              brokerOrderId: orderRes?.orderId || sellIntent.clientOrderId,
              errorMsg: `매도 체결 후 원장 기록 실패: ${txErr.message}`,
              nowIso,
            });
          }
          txErr.isLedgerSyncFailed = true;
          throw txErr;
        }
      } else {
        if (sellIntent) {
          updateOrderIntentStatus(db, sellIntent.clientOrderId, {
            status: 'CONFIRMED',
            brokerOrderId: orderRes?.orderId || sellIntent.clientOrderId,
            nowIso,
          });
        }
        sellLedgerCommitted = true;
      }

      if (tossBal && !tossBal.isMock) {
        const netProceedsKrw = Math.max(0, sellAmount - totalSellCosts);
        if (isKr && tossBal.availableCash !== undefined) {
          tossBal.availableCash = Number(tossBal.availableCash || 0) + netProceedsKrw;
        } else if (!isKr && tossBal.availableUsd !== undefined) {
          const usdRate = Number(tossBal.usdRate || usMarket?.exchangeRate || 1345);
          if (usdRate > 0) {
            tossBal.availableUsd = Number(tossBal.availableUsd || 0) + (netProceedsKrw / usdRate);
          }
        }
        // 동일 사이클 내 중복 포지션 422 매도 방지: 메모리상 tossBal.holdings에서도 매도 수량 즉시 차감
        if (Array.isArray(tossBal.holdings)) {
          const soldCode = String(pos.stock_code || '').toUpperCase();
          tossBal.holdings = tossBal.holdings
            .map((h) => {
              const hCode = String(h?.stockCode || h?.symbol || '').toUpperCase();
              if (hCode !== soldCode) return h;
              const nextQty = Math.max(0, Number(h.qty || 0) - posQty);
              return nextQty > 0.000001 ? { ...h, qty: nextQty } : null;
            })
            .filter(Boolean);
        }
      }

      closedOwnerBotIds.add(ownerBot.bot_id);
      // 1.2 손절 청산 시 손절 쿨다운(기본 60분), 일반 청산 시 5분 재진입 쿨다운 영속 등록
      try {
        const isStopLossExit = profitKrw < 0 || /손절|칼손절|stoploss/i.test(sellReason);
        registerSymbolCooldown(
          pos.stock_code,
          sellReason,
          ownerBot.bot_id,
          null,
          { isStopLoss: isStopLossExit, db, nowMs }
        );
      } catch (_) {}
      exitEvents.push({
        botId: ownerBot.bot_id,
        stockCode: pos.stock_code,
        reason: sellReason,
        profitKrw,
        profitPct,
      });

      const sellStatusMsg = `[🐍 Python 실전매도(${ownerBot.nickname})] ${pos.stock_name} ${posQty}주 @ ${executionPrice.toLocaleString()}원 (${profitPct >= 0 ? '+' : ''}${profitPct}%, 이유: ${sellReason})`;
      ownerBot.real_status_msg = sellStatusMsg;
      markRecentRealExecution(ownerBot.bot_id, nowMs);
      try {
        db.prepare("UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?").run(
          sellStatusMsg,
          `[🐍 Python 실전매도] ${pos.stock_name} 매도 완료`,
          nowIso,
          ownerBot.bot_id
        );
      } catch (_) {}

      try {
        const sellDecisionCutoffIso = new Date((Date.parse(nowIso) || Date.now()) - 2 * 60 * 60 * 1000).toISOString();
        db.prepare("UPDATE ai_trade_decisions SET execution_status = 'EXECUTED_REAL_SELL' WHERE id = (SELECT id FROM ai_trade_decisions WHERE symbol = ? AND created_at >= ? ORDER BY id DESC LIMIT 1)").run(pos.stock_code, sellDecisionCutoffIso);
      } catch (_) {}

      if (!executeRealSellOrder) {
        try {
          NotificationService.notifyRealTrade({
            botName: ownerBot.name,
            botNickname: ownerBot.nickname,
            side: 'SELL',
            stockName: pos.stock_name,
            stockCode: pos.stock_code,
            price: executionPrice,
            qty: posQty,
            amount: sellAmount,
            profitKrw,
            profitPct,
            reason: sellReason,
            orderId: orderRes?.orderId,
          });
        } catch (_) {}
      }
    } catch (err) {
      if (err?.isLedgerSyncFailed || sellLedgerCommitted) {
        console.error('[SchedulerService] Python 실전 매도 체결 후 후처리 경고 (원장 보존):', err.message);
        continue;
      }
      if (sellIntent) {
        updateOrderIntentStatus(db, sellIntent.clientOrderId, {
          status: isTimeoutError(err) ? 'TIMEOUT_UNKNOWN' : 'FAILED',
          errorMsg: err.message,
          nowIso,
        });
      }
      handleRealOrderFailureCooldown(isKr ? 'KR' : 'US', pos.stock_code, err.message, nowMs, 'SELL');
      console.error('[SchedulerService] Python 실전 매도 에러:', err.message);
      const errMsg = String(err.message || '');
      const isInsufficientSellQty = errMsg.includes('insufficient-sellable-quantity') || errMsg.includes('매도 가능 수량이 부족');
      if (isInsufficientSellQty) {
        if (String(pos.order_no || '').startsWith('TOSS_SYNC_')) {
          try {
            withDbTransaction(db, () => {
              closeTradeAndPosition(db, {
                positionId: pos.id,
                tradeId: pos.trade_id,
                sellOrderNo: `DUP_CLEANUP_${Date.now()}_${pos.id}`,
                sellPrice: Number(pos.avg_buy_price || 0),
                sellQty: Number(pos.qty || 0),
                sellAmount: Number(pos.buy_amount || 0),
                sellDate: nowIso,
                feeAndTax: Number(pos.buy_fee || 0),
                profitKrw: 0,
                profitPct: 0,
                sellReason: 'DUPLICATE_TOSS_SYNC_CLEANUP',
              });
            });
            closedOwnerBotIds.add(ownerBot.bot_id);
          } catch (_) {}
        } else {
          try {
            await reconcileLocalWithBroker({
              db,
              fetchBalanceFn: (opts) => tossClient.getAccountBalance(opts),
              forceRefresh: true,
              isManual: true,
              nowIso,
              onReconciled: (d, bal) => syncActiveRealBotsAvailableKrw(d, bal),
            });
          } catch (_) {}
        }
      } else if (errMsg.includes('outside-regular-hours') || errMsg.includes('422') || errMsg.includes('429')) {
        const waitSellText = `청산대기: ${pos.stock_name} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
        pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
      } else if (errMsg.includes('잔고') || errMsg.includes('보유') || errMsg.includes('404')) {
        // 브로커 잔고 조회가 정상 검증(holdingsVerified !== false)되고 실제 보유 목록에 없을 때만 미보유 자동 종료
        const canVerifyNotHeld = Boolean(
          tossBal &&
          !tossBal.isMock &&
          tossBal.holdingsVerified !== false &&
          Array.isArray(tossBal.holdings)
        );
        const stillHeldInBroker = canVerifyNotHeld
          ? tossBal.holdings.some((h) => h.stockCode === pos.stock_code && Number(h.qty || 0) > 0)
          : true;

        if (canVerifyNotHeld && !stillHeldInBroker) {
          console.warn(`[SchedulerService] 실전 미보유 확인 포지션(${pos.stock_name}, 사유: ${errMsg}) 자동 닫힘 처리`);
          withDbTransaction(db, () => {
            closeTradeAndPosition(db, {
              positionId: pos.id,
              tradeId: pos.trade_id,
              sellOrderNo: `EXT_NOTFOUND_${Date.now()}_${pos.id}`,
              sellPrice: Number(pos.avg_buy_price || 0),
              sellQty: Number(pos.qty || 0),
              sellAmount: Math.round(Number(pos.buy_amount || (Number(pos.avg_buy_price || 0) * Number(pos.qty || 0)))),
              sellDate: nowIso,
              feeAndTax: Number(pos.buy_fee || 0),
              profitKrw: 0,
              profitPct: 0,
              sellReason: `[실전매도 정리] ${errMsg}`,
            });
          });
          closedOwnerBotIds.add(ownerBot.bot_id);
        } else {
          console.warn(`[SchedulerService] 실전 매도 오류 발생(${pos.stock_name}: ${errMsg}) — 실계좌 보유 중이거나 잔고 미검증 상태로 포지션 강제 닫힘 차단`);
          const waitSellText = `청산대기: ${pos.stock_name} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%)`;
          pendingBotSellMsgs.set(ownerBot.bot_id, waitSellText);
        }
      }
    }
  }

  // 선택 해제되었던 봇의 Stickiness 포지션 청산 후 상태 정리 및 활성 실전 봇 가용 예산 즉시 재동기화
  for (const botId of closedOwnerBotIds) {
    const ownerBot = botMap.get(botId);
    if (ownerBot && Number(ownerBot.is_real_selected) === 0) {
      const remRow = db.prepare(`
        SELECT COUNT(*) AS cnt, COALESCE(SUM(buy_amount), 0) AS amt
        FROM bot_positions
        WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
      `).get(botId);
      if (!remRow || Number(remRow.cnt) === 0) {
        db.prepare(`
          UPDATE bots
          SET real_allocated_capital = 0,
              real_available_krw = 0,
              allocated_capital = 0,
              allocation_ratio = 0,
              real_status_msg = '가상 아레나 전용 (실전 미선택)',
              last_status_msg = CASE
                WHEN last_status_msg LIKE '[🐍 Python 실전%'
                  OR last_status_msg LIKE '%청산 대기%'
                  OR last_status_msg LIKE '%주간 로테이션%'
                THEN '가상 아레나 전용 (실전 미선택)'
                ELSE last_status_msg
              END,
              updated_at = ?
          WHERE bot_id = ?
        `).run(nowIso, botId);
      } else {
        const waitMsg = String(ownerBot.real_status_msg || '').includes('주간 로테이션')
          ? ownerBot.real_status_msg
          : '청산 대기 중 (보유 포지션 자동 관리)';
        db.prepare(`
          UPDATE bots
          SET real_allocated_capital = ?,
              allocated_capital = ?,
              real_status_msg = ?,
              updated_at = ?
          WHERE bot_id = ?
        `).run(Math.round(Number(remRow.amt || 0)), Math.round(Number(remRow.amt || 0)), waitMsg, nowIso, botId);
      }
    }
  }

  for (const [botId, waitSellText] of pendingBotSellMsgs.entries()) {
    const ownerBot = botMap.get(botId);
    if (ownerBot && Number(ownerBot.is_real_selected) === 0 && !closedOwnerBotIds.has(botId)) {
      const nextMsg = `청산 대기 중 (${waitSellText})`;
      if (ownerBot.real_status_msg !== nextMsg || ownerBot.last_status_msg !== nextMsg) {
        try {
          db.prepare('UPDATE bots SET real_status_msg = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?')
            .run(nextMsg, nextMsg, nowIso, botId);
          ownerBot.real_status_msg = nextMsg;
          ownerBot.last_status_msg = nextMsg;
          dashboardEventBus.publish('bots_updated', { reason: 'stickiness_sell_pending', botId });
        } catch (_) {}
      }
    }
  }

  if (closedOwnerBotIds.size > 0 || exitEvents.length > 0) {
    try {
      syncActiveRealBotsAvailableKrw(db, tossBal);
      for (let i = 0; i < resolvedActiveRealBots.length; i++) {
        const refreshed = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(resolvedActiveRealBots[i].bot_id);
        if (refreshed) resolvedActiveRealBots[i] = refreshed;
      }
      dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'SELL', count: exitEvents.length });
      dashboardEventBus.publish('positions_updated', { mode: 'REAL' });
      dashboardEventBus.publish('bots_updated', { reason: 'real_exit' });
    } catch (_) {}
  }

  // =========================================================================
  // [Phase B-2: Soft Regime Routing + 글로벌 일일 킬스위치 (Pre-Trade Guard & Track A 통합)]
  // 일시 정지(is_real_selected = 1 AND is_real_running = 0) 봇의 Stale 상태 문구 정리
  // =========================================================================
  for (const b of allBots) {
    if (Number(b.is_real_selected) === 1 && Number(b.is_real_running) === 0) {
      const hasOpen = db.prepare(
        "SELECT 1 FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' LIMIT 1"
      ).get(b.bot_id);
      const pausedMsg = pendingBotSellMsgs.has(b.bot_id)
        ? `일시 정지 중 (${pendingBotSellMsgs.get(b.bot_id)})`
        : (hasOpen ? '일시 정지 중 (보유 포지션 청산 감시 유지)' : '일시 정지 중 (사용자 수동 중지)');
      const curMsg = String(b.real_status_msg || '');
      if (!hasOpen || pendingBotSellMsgs.has(b.bot_id) || !curMsg.includes('주간 로테이션')) {
        updateRealBotIdleStatus(db, b, pausedMsg, nowIso);
      }
    }
  }

  if (resolvedActiveRealBots.length === 0) {
    return { exitCount: exitEvents.length, exitEvents, entryCount: 0, entryEvents };
  }

  // [Antigravity-Comment] 일일 누적 손실이 한도를 초과하면 신규 매수만 전면 차단하고 기존 포지션 청산 감시는 계속 유지
  const guardKs = checkAndTriggerDailyKillSwitch({ tossBal, db, nowIso });
  const killSwitch = guardKs.active
    ? {
        triggered: true,
        newlyTriggered: guardKs.newlyTriggered,
        dailyPnlPct: guardKs.dailyPnlPct,
        limitPct: guardKs.limitPct,
        reason: guardKs.reason,
        ...guardKs,
      }
    : evaluateDailyKillSwitch(db, { tossBal, nowIso });
  if (killSwitch.triggered) {
    if (killSwitch.newlyTriggered && !guardKs.newlyTriggered) {
      metricsCollector.incrementCounter('killSwitchTriggers', 1);
      dashboardEventBus.publish('kill_switch_updated', { active: true, killSwitch });
    }
    const ksMsg = `[🛑 일일 손실 Kill-Switch 발동] 금일 실전 손익 ${killSwitch.dailyPnlPct.toFixed(2)}% ≤ 한도 ${killSwitch.limitPct.toFixed(2)}% — 신규 매수 전면 중단 (보유 청산 유지)`;
    for (const rb of resolvedActiveRealBots) {
      updateRealBotIdleStatus(db, rb, ksMsg, nowIso, { force: true });
    }
    return {
      exitCount: exitEvents.length,
      exitEvents,
      entryCount: 0,
      entryEvents,
      killSwitchTriggered: true,
      killSwitch,
    };
  }

  // [Antigravity-Comment] DB 거시 시장 필터(market_regime_filter)에서 한·미 매수 차단 여부, 비중 배수, 블랙리스트 로드
  const filterRow = db.prepare("SELECT * FROM market_regime_filter WHERE id = 1").get();
  const krAction = filterRow?.kr_recommended_action || filterRow?.recommended_action || 'NORMAL';
  const krMult = Math.max(0.0, Math.min(1.0, Number(filterRow?.kr_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
  const krHalt = krAction === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1 || regimeInfo?.isKrHalt || regimeInfo?.regime === 'HOLD_CASH';

  const usAction = filterRow?.us_recommended_action || filterRow?.recommended_action || 'NORMAL';
  const usMult = Math.max(0.0, Math.min(1.0, Number(filterRow?.us_position_size_multiplier ?? filterRow?.position_size_multiplier ?? 1.0)));
  const usHalt = usAction === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;

  if (krHalt && usHalt) {
    console.log(`[LLM 방어 작동] 한·미 양대 시장 신규 매수 전면 차단 (🇰🇷KR: ${krAction}, 🇺🇸US: ${usAction})`);
    for (const rb of resolvedActiveRealBots) {
      const haltPrefix = pendingBotSellMsgs.has(rb.bot_id) ? `${pendingBotSellMsgs.get(rb.bot_id)} | ` : '';
      const haltMsg = `[🛡️ LLM 시장 방어 대기] ${haltPrefix}한·미 양대 시장 신규 매수 차단 중 (KR: ${krAction} / US: ${usAction})`;
      updateRealBotIdleStatus(db, rb, haltMsg, nowIso);
    }
    return { exitCount: exitEvents.length, exitEvents, entryCount: 0, entryEvents };
  }

  let krBlacklist = [];
  let usBlacklist = [];
  try {
    krBlacklist = JSON.parse(filterRow?.kr_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
    usBlacklist = JSON.parse(filterRow?.us_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]');
  } catch (_) {}

  const prioRow = db.prepare("SELECT value FROM system_settings WHERE key = 'purchase_priority'").get();
  let priorityList = ['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL'];
  if (prioRow && prioRow.value) {
    try {
      const parsed = JSON.parse(prioRow.value);
      if (Array.isArray(parsed) && parsed.length > 0) priorityList = parsed;
    } catch (_) {}
  }

  const realBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
  const realTotalBudget = realBudgetRow ? parseInt(realBudgetRow.value, 10) : 10000000;

  let defaultUsdRate = 1345;
  let minFractionalKrw = 1345;
  if (!executeRealBuyOrderWithPriority) {
    defaultUsdRate = usMarket?.exchangeRate || (await tossClient.getExchangeRate()) || 1345;
    minFractionalKrw = await tossClient.getMinFractionalOrderBudgetKrw();
  }

  const us23hSettings = loadUs23hSettings(db);
  const cycleNowMs = Date.parse(nowIso) || Date.now();
  const usSession = resolveUsSessionForTrading(usMarket, us23hSettings, cycleNowMs);
  const MAX_TOTAL_SLOTS = us23hSettings.max_total_positions_per_bot;
  const MAX_KR_SLOTS = us23hSettings.max_kr_positions_per_bot;
  const MAX_US_SLOTS = us23hSettings.max_us_positions_per_bot;

  // [Antigravity-Comment] 동일 7초 사이클 내에서 여러 활성 봇이 같은 종목을 중복 매수하지 않도록 선점 종목 집합 관리
  const reservedSymbolsInCycle = new Set();

  for (const realBot of resolvedActiveRealBots) {
    const sellPrefix = pendingBotSellMsgs.has(realBot.bot_id) ? `${pendingBotSellMsgs.get(realBot.bot_id)} | ` : '';
    const botPositions = db.prepare(
      "SELECT stock_code, trade_mode FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'"
    ).all(realBot.bot_id);
    if (botPositions.length >= MAX_TOTAL_SLOTS) {
      updateRealBotIdleStatus(
        db,
        realBot,
        `[📦 보유 한도 도달(${botPositions.length}/${MAX_TOTAL_SLOTS})] ${sellPrefix}보유 포지션 익절·손절 실시간 감시 중`,
        nowIso
      );
      continue;
    }

    const krHeldCount = botPositions.filter((p) => p.stock_code && p.stock_code.length === 6 && /^\d+$/.test(p.stock_code)).length;
    const usHeldCount = botPositions.filter((p) => !(p.stock_code && p.stock_code.length === 6 && /^\d+$/.test(p.stock_code))).length;

    const heldCodes = db.prepare("SELECT stock_code FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'").all().map((p) => p.stock_code);
    const botCap = Number(realBot.real_allocated_capital || 0) > 0
      ? Number(realBot.real_allocated_capital)
      : (Number(realBot.real_available_krw || 0) > 0
        ? Number(realBot.real_available_krw)
        : Math.floor(realTotalBudget * ((realBot.real_allocation_ratio || 33.3) / 100)));
    const usedCapRow = db.prepare(
      "SELECT COALESCE(SUM(buy_amount), 0) AS used FROM bot_positions WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)"
    ).get(realBot.bot_id);
    const usedCap = Number(usedCapRow?.used || 0);
    const rProfitRow = db.prepare(`
      SELECT COALESCE(SUM(profit_krw), 0) AS profit
      FROM trades
      WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
        AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
    `).get(realBot.bot_id);
    const realizedProfitKrw = Number(rProfitRow?.profit || 0);
    // 실계좌 동적 잔고(tossBal)는 이미 과거 손실이 반영되어 있으므로 음수 손실의 이중 차감을 방지 (상한은 dbAvailKrw로 캡핑)
    const effectiveRealizedProfit = (tossBal && !tossBal.isMock && realizedProfitKrw < 0) ? 0 : realizedProfitKrw;
    const compoundRemainingCap = Math.max(0, botCap + effectiveRealizedProfit - usedCap);
    const hasExplicitAvail = realBot.real_available_krw !== null && realBot.real_available_krw !== undefined;
    const dbAvailKrw = hasExplicitAvail ? Math.max(0, Number(realBot.real_available_krw)) : compoundRemainingCap;
    const availableBotKrw = Math.max(0, Math.min(compoundRemainingCap, dbAvailKrw));
    const remainingCap = availableBotKrw;
    if (availableBotKrw <= 0) {
      updateRealBotIdleStatus(
        db,
        realBot,
        `[💰 가용 예산 소진 대기] ${sellPrefix}배정 가용금 0원 — 보유 포지션 청산 후 재진입 대기`,
        nowIso
      );
      continue;
    }

    const entryCandidates = [];
    let validQuoteCount = 0;
    const heldQuantBuyNames = [];
    const blockedByRegime = [];
    const blockedByLlmSell = [];
    let skippedByMarketHalt = 0;
    let skippedBySlotLimit = 0;
    let skippedByBlacklist = 0;

    for (const stock of quotes) {
      if (!stock || !stock.code || stock.isMock || stock.isSyntheticCandles) continue;
      validQuoteCount += 1;

      const isAlreadyHeld = heldCodes.includes(stock.code) || reservedSymbolsInCycle.has(stock.code);
      if (isAlreadyHeld) {
        try {
          const heldSig = evaluatePureQuantAlgorithm(realBot, stock);
          if (heldSig && (heldSig.shouldBuy || heldSig.signal === 'BUY')) {
            heldQuantBuyNames.push(stock.name || stock.code);
          }
        } catch (_) {}
        continue;
      }

      const market = stock.market || (/^[0-9]/.test(stock.code) ? 'KR' : 'US');
      if (market === 'KR') {
        if (krHalt) { skippedByMarketHalt += 1; continue; }
        if (krHeldCount >= MAX_KR_SLOTS) { skippedBySlotLimit += 1; continue; }
        if (krBlacklist.includes(stock.code)) { skippedByBlacklist += 1; continue; }
      }
      if (market === 'US') {
        if (usHalt) { skippedByMarketHalt += 1; continue; }
        if (usHeldCount >= MAX_US_SLOTS) { skippedBySlotLimit += 1; continue; }
        if (usBlacklist.includes(stock.code)) { skippedByBlacklist += 1; continue; }
      }

      // 1) 봇 고유의 퀀트 알고리즘 진입 시그널 평가 (시장 브레드스 방어 게이트 포함)
      const marketBreadth = computeMarketBreadth(quotes);
      const quantSig = evaluatePureQuantAlgorithm(realBot, stock, { marketBreadth });
      if (!quantSig || !(quantSig.shouldBuy || quantSig.signal === 'BUY')) continue;

      // 2) Soft Regime Router 게이트키퍼 평가 (허용 여부 + 예산 배수)
      const gate = await evaluateGateFn(realBot, stock, quantSig, { db });
      if (!gate || !gate.allowNewBuy || Number(gate.regimeMultiplier || 0) <= 0) {
        blockedByRegime.push({ stock, gate });
        continue;
      }

      // LLM이 개별 종목 SELL 경고를 냈다면 (Fallback 모드 제외) 진입 보류
      if (gate.regime !== 'FALLBACK_PURE_QUANT') {
        const llmItem = Array.isArray(latestHybridDecisions)
          ? latestHybridDecisions.find((d) => d.symbol === stock.code)
          : null;
        if (llmItem && llmItem.action === 'SELL') {
          blockedByLlmSell.push(stock);
          continue;
        }
      }

      // 3) 미국 데이마켓/시간외 유동성·호가 스프레드 방어 필터
      let usSessionSizeMult = 1.0;
      if (market === 'US' && usSession?.isExtended) {
        const usLiquidityCheck = validateUsExtendedLiquidity(realBot, stock, usSession, quantSig, us23hSettings);
        if (!usLiquidityCheck.passed) {
          blockedByRegime.push({
            stock,
            gate: {
              ...gate,
              regime: usSession.session,
              reason: usLiquidityCheck.reason,
            },
          });
          continue;
        }
        usSessionSizeMult = Number(usLiquidityCheck.sizeMultiplier || us23hSettings.us_extended_size_multiplier || 0.65);
      }

      // 4) 시그널 점수 + ATR 변동성 + 레짐 가중치 + 시간외 세션 축소 계수 결합 동적 포지션 사이징
      const orderBudgetKrw = calculateDynamicPositionSize(
        realBot,
        quantSig.score,
        stock,
        availableBotKrw,
        gate.regimeMultiplier * usSessionSizeMult
      );
      if (orderBudgetKrw <= 0) continue;

      entryCandidates.push({
        stock,
        market,
        quantSig,
        gate,
        orderBudgetKrw,
        // [Antigravity-Comment] 긍정 뉴스 촉매(hasNewsCatalyst) 종목에 +5점 정렬 가산점 부여
        sortScore: Number(quantSig.score || 0) + (gate.hasNewsCatalyst ? 5 : 0),
      });
    }

    if (entryCandidates.length === 0) {
      const family = getBotStrategyFamily(realBot);
      const krPhaseNow = marketStatus?.kr?.phase || marketStatus?.phase;
      const bothMarketsClosed = krPhaseNow === 'CLOSED' && usMarket && usMarket.phase === 'CLOSED';
      let idleMsg = '';
      if (bothMarketsClosed) {
        let closedProbeGate = null;
        try {
          closedProbeGate = await evaluateGateFn(realBot, { code: '', name: '', market: 'US' }, { score: 85, shouldBuy: false }, { db });
        } catch (_) {}
        const nextUsLabel = usMarket?.nextFractionalTime ? ` (미국 개장: ${usMarket.nextFractionalTime})` : '';
        if (closedProbeGate?.regime === 'BEARISH_DEFENSE' && !closedProbeGate.allowNewBuy) {
          idleMsg = family === 'REVERSION'
            ? `[🌙 휴장 대기 · 약세장 스나이핑] ${sellPrefix}한·미 증시 휴장 중${nextUsLabel} — 개장 시 극단 과매도(92점↑)만 제한 진입`
            : `[🌙 휴장 대기 · 레짐 방어] ${sellPrefix}한·미 증시 휴장 중${nextUsLabel} — BEARISH_DEFENSE로 ${family} 신규 매수 차단 중`;
        } else {
          idleMsg = `[🌙 휴장 대기] ${sellPrefix}한·미 증시 휴장 중${nextUsLabel} — 개장 시 자동 재개`;
        }
      } else if (blockedByRegime.length > 0) {
        const first = blockedByRegime[0];
        const gateReason = String(first.gate?.reason || '');
        const regimeLabel = first.gate?.regime || 'REGIME';
        const stockLabel = first.stock?.name || first.stock?.code || '';
        if (regimeLabel === 'BEARISH_DEFENSE') {
          idleMsg = `[🛡️ 레짐 방어 대기] ${sellPrefix}BEARISH_DEFENSE 약세장 — ${stockLabel} ${family} 신규 매수 차단 (현금 보호)`;
        } else if (gateReason.includes('회피 지정')) {
          idleMsg = `[🛡️ 회피 종목 차단 대기] ${sellPrefix}${regimeLabel} — ${stockLabel} LLM 회피 지정으로 진입 보류`;
        } else {
          idleMsg = `[🛡️ 레짐 필터 대기] ${sellPrefix}${regimeLabel} — ${stockLabel} 진입 보류 (${family})`;
        }
      } else if (blockedByLlmSell.length > 0) {
        const stockLabel = blockedByLlmSell[0]?.name || blockedByLlmSell[0]?.code || '';
        idleMsg = `[🛡️ AI 매도경고 보류] ${sellPrefix}${stockLabel} 개별 AI SELL 경고로 진입 보류`;
      } else {
        let probeGate = null;
        try {
          probeGate = await evaluateGateFn(realBot, { code: '', name: '', market: 'US' }, { score: 85, shouldBuy: false }, { db });
        } catch (_) {}

        if (probeGate?.regime === 'BEARISH_DEFENSE' && !probeGate.allowNewBuy) {
          idleMsg = family === 'REVERSION'
            ? `[🛡️ 약세장 스나이핑 대기] ${sellPrefix}BEARISH_DEFENSE — 극단 과매도(92점↑) 회귀 종목 탐색 중`
            : `[🛡️ 레짐 방어 대기] ${sellPrefix}BEARISH_DEFENSE 약세장 — ${family} 전략 신규 매수 차단 중 (보유 감시)`;
        } else if (heldQuantBuyNames.length > 0) {
          idleMsg = `[🔍 진입 조건 탐색 중] ${sellPrefix}신호 종목(${heldQuantBuyNames.slice(0, 2).join(', ')}) 기보유 — 미보유 신규 종목 탐색 중`;
        } else if (validQuoteCount === 0) {
          idleMsg = `[⏳ 실시간 시세 대기 중] ${sellPrefix}유효 시세·캔들 데이터 수신 대기 중`;
        } else if (skippedBySlotLimit > 0 && skippedBySlotLimit + skippedByMarketHalt + skippedByBlacklist >= validQuoteCount) {
          idleMsg = `[📦 시장별 슬롯 한도 도달] ${sellPrefix}가용 시장 보유 슬롯 만석(KR ${krHeldCount}/${MAX_KR_SLOTS}, US ${usHeldCount}/${MAX_US_SLOTS}) — 청산 후 재진입 대기`;
        } else if (skippedByBlacklist > 0 && skippedByBlacklist + skippedByMarketHalt + skippedBySlotLimit >= validQuoteCount) {
          idleMsg = `[🛡️ 블랙리스트 차단 대기] ${sellPrefix}매수 가능 후보가 LLM 블랙리스트로 차단되어 관망 중`;
        } else if (skippedByMarketHalt > 0 && skippedByMarketHalt >= validQuoteCount) {
          idleMsg = `[🛡️ 부분 시장 방어 대기] ${sellPrefix}신규 매수 차단 시장(KR:${krAction}/US:${usAction}) — 해제 대기 중`;
        } else {
          const regimeLabel = probeGate?.regime || 'NORMAL';
          idleMsg = `[🔍 진입 조건 탐색 중] ${sellPrefix}${regimeLabel} — ${family} 매수 조건 만족 종목 탐색 중 (가용 ${Math.round(availableBotKrw).toLocaleString()}원)`;
        }
      }
      updateRealBotIdleStatus(db, realBot, idleMsg, nowIso);
      continue;
    }
    entryCandidates.sort((a, b) => b.sortScore - a.sortScore);

    try {
      if (executeRealBuyOrderWithPriority) {
        const top = entryCandidates[0];
        const buyRes = await executeRealBuyOrderWithPriority({
          realBot,
          bot: realBot,
          stock: top.stock,
          quantSig: top.quantSig,
          gate: top.gate,
          orderBudgetKrw: top.orderBudgetKrw,
          candidates: entryCandidates,
          priorityList,
          remainingCap,
          krMult,
          usMult,
        });
        if (buyRes !== false) {
          reservedSymbolsInCycle.add(top.stock.code);
          entryEvents.push({
            botId: realBot.bot_id,
            stockCode: top.stock.code,
            regime: top.gate.regime,
            regimeMultiplier: top.gate.regimeMultiplier,
            orderBudgetKrw: top.orderBudgetKrw,
          });
        }
      } else {
        const executed = await executeDefaultPriorityRealBuy({
          db,
          realBot,
          entryCandidates,
          priorityList,
          remainingCap,
          krHalt,
          krMult,
          krHeldCount,
          MAX_KR_SLOTS,
          usHalt,
          usMult,
          usHeldCount,
          MAX_US_SLOTS,
          tossBal,
          marketStatus,
          usMarket,
          usSession,
          us23hSettings,
          defaultUsdRate,
          minFractionalKrw,
          pendingBotSellMsgs,
          reservedSymbolsInCycle,
          nowIso,
        });
        if (executed) {
          const detail = typeof executed === 'object' ? executed : null;
          entryEvents.push({
            botId: realBot.bot_id,
            stockCode: detail?.stockCode || entryCandidates[0].stock.code,
            regime: detail?.regime || entryCandidates[0].gate.regime,
            regimeMultiplier: detail?.regimeMultiplier ?? entryCandidates[0].gate.regimeMultiplier,
            orderBudgetKrw: detail?.orderBudgetKrw ?? entryCandidates[0].orderBudgetKrw,
          });
        }
      }
    } catch (rErr) {
      console.error('[SchedulerService] Python 실전 매수 에러:', rErr.message);
      if (rErr?.isLedgerSyncFailed) {
        updateRealBotIdleStatus(
          db,
          realBot,
          `[⚠️ 체결 후 원장 동기화 대기] ${sellPrefix}실계좌 체결 완료 — 다음 대사 사이클에서 자동 복원 대기`,
          nowIso,
          { force: true }
        );
        continue;
      }
      const errMsg = String(rErr?.message || '');
      const failedMarket = entryCandidates[0]?.market || 'US';
      const failedCode = entryCandidates[0]?.stock?.code || failedMarket;
      handleRealOrderFailureCooldown(failedMarket, failedCode, errMsg, Date.parse(nowIso) || Date.now());
      if (errMsg.includes('insufficient-buying-power') || errMsg.includes('주문가능 달러')) {
        const failMsg = '[⚠️ 달러부족 대기(5분 쿨다운)] 토스증권 주문가능 달러 부족 — 토스 앱에서 달러(USD) 환전 필요';
        updateRealBotIdleStatus(db, realBot, failMsg, nowIso, { force: true });
      } else {
        const shortErr = errMsg.replace(/\s+/g, ' ').slice(0, 80);
        updateRealBotIdleStatus(
          db,
          realBot,
          `[⚠️ 실전 매수 오류 대기] ${failedCode} — ${shortErr || '주문 실행 오류'}`,
          nowIso
        );
      }
    }
  }

  if (entryEvents.length > 0) {
    dashboardEventBus.publish('trade_executed', { mode: 'REAL', side: 'BUY', count: entryEvents.length });
    dashboardEventBus.publish('positions_updated', { mode: 'REAL' });
    dashboardEventBus.publish('bots_updated', { reason: 'real_entry' });
  }

  return {
    exitCount: exitEvents.length,
    exitEvents,
    entryCount: entryEvents.length,
    entryEvents,
  };
}

/**
 * [Antigravity-Comment]
 * 매주 월요일 08:30 KST(08:30~08:59) 정규장 개장 30분 전 자동 전략군별 주간 1위 로테이션 실행기입니다.
 * - `Asia/Seoul` 타임존 기준으로 요일(`Mon`), 시각(`08:30~08:59`) 창을 판정합니다.
 * - `weekly_auto_rotation_enabled` 설정 확인 및 당일(`last_weekly_rotation_date === YYYY-MM-DD`) 중복 실행을 차단합니다.
 * - 조건 충족 시 `rotateWeeklyTopBotsByFamily`를 호출해 실전 봇을 무중단 교체하고 알림 콜백을 실행합니다.
 * @param {Array<object>} [liveQuotes=[]] - 실시간 시세 목록
 * @param {Function|null} [notifyCallback=null] - 로테이션 완료 후 알림 전송 콜백
 * @param {object} [options={}] - `{ db, nowDate, skipTossSync, tossBal }`
 * @returns {Promise<{ executed: boolean, reason?: string, date?: string, result?: object }>}
 */
export async function checkAndRunWeeklyAutoRotation(
  liveQuotes = [],
  notifyCallback = null,
  options = {}
) {
  const db = options.db || getDb();
  if (!db) return { executed: false, reason: 'NO_DB' };

  const nowDate = options.nowDate instanceof Date ? options.nowDate : new Date();
  const kstParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(nowDate);

  const partMap = Object.fromEntries(kstParts.map((p) => [p.type, p.value]));
  const weekday = partMap.weekday;
  const rawHour = Number(partMap.hour);
  // [Antigravity-Comment] 일부 Node/ICU 로케일에서 자정을 '24'로 표기하는 경우를 0으로 정규화
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partMap.minute);
  const todayKst = `${partMap.year}-${partMap.month}-${partMap.day}`;

  // 매주 월요일 08:30 ~ 17:59 KST (정규 창 08:30~08:59 놓친 경우 당일 장 마감 전까지 지연 보정 실행 허용)
  const inMondayWindow = weekday === 'Mon' && ((hour === 8 && minute >= 30) || (hour >= 9 && hour < 18));
  if (!inMondayWindow) {
    return {
      executed: false,
      reason: 'OUTSIDE_WINDOW',
      weekday,
      hour,
      minute,
      date: todayKst,
    };
  }
  const isCatchUp = !(hour === 8 && minute >= 30);

  const enabledRow = db.prepare("SELECT value FROM system_settings WHERE key = 'weekly_auto_rotation_enabled'").get();
  if (enabledRow && enabledRow.value !== 'true') {
    return { executed: false, reason: 'DISABLED', date: todayKst };
  }

  const lastRow = db.prepare("SELECT value FROM system_settings WHERE key = 'last_weekly_rotation_date'").get();
  if (lastRow && lastRow.value === todayKst) {
    return { executed: false, reason: 'ALREADY_ROTATED_TODAY', date: todayKst };
  }

  const result = await rotateWeeklyTopBotsByFamily(liveQuotes, {
    trigger: 'AUTO_MONDAY_0830',
    db,
    nowDate,
    skipTossSync: options.skipTossSync,
    tossBal: options.tossBal,
  });

  if (typeof notifyCallback === 'function') {
    try {
      await notifyCallback(result);
    } catch (_) {}
  }

  return {
    executed: true,
    date: todayKst,
    result,
  };
}

/**
 * [Antigravity-Comment]
 * 매주 금요일 19:00 KST(19:00~19:59) 해외 주식 배당 이력 및 티커별 매수원가·회수율 자동 동기화 배치 실행기입니다.
 * - `Asia/Seoul` 타임존 기준으로 요일(`Fri`), 시각(`19:00~19:59`) 창을 판정합니다.
 * - `weekly_dividend_sync_enabled`가 `'false'`가 아닌 한 활성화되며, 당일(`last_weekly_dividend_sync_date === YYYY-MM-DD`) 중복 실행을 차단합니다.
 * - 실행 완료 시 `system_settings.last_weekly_dividend_sync_date`에 당일 KST 날짜를 기록합니다.
 * @param {Function|null} [notifyCallback=null] - 동기화 완료 후 알림 전송 콜백
 * @param {object} [options={}] - `{ db, nowDate, syncFn }`
 * @returns {Promise<{ executed: boolean, reason?: string, date?: string, result?: object }>}
 */
export async function checkAndRunWeeklyDividendSync(
  notifyCallback = null,
  options = {}
) {
  const db = options.db || getDb();
  if (!db) return { executed: false, reason: 'NO_DB' };

  const nowDate = options.nowDate instanceof Date ? options.nowDate : new Date();
  const kstParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(nowDate);

  const partMap = Object.fromEntries(kstParts.map((p) => [p.type, p.value]));
  const weekday = partMap.weekday;
  const rawHour = Number(partMap.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partMap.minute);
  const todayKst = `${partMap.year}-${partMap.month}-${partMap.day}`;

  // 매주 금요일 19:00 ~ 23:59 KST (정규 창 19:00~19:59 놓친 경우 당일 자정 전까지 지연 보정 실행 허용)
  if (weekday !== 'Fri' || hour < 19) {
    return {
      executed: false,
      reason: 'OUTSIDE_WINDOW',
      weekday,
      hour,
      minute,
      date: todayKst,
    };
  }

  const enabledRow = db.prepare("SELECT value FROM system_settings WHERE key = 'weekly_dividend_sync_enabled'").get();
  if (enabledRow && String(enabledRow.value).toLowerCase() === 'false') {
    return { executed: false, reason: 'DISABLED', date: todayKst };
  }

  const lastRow = db.prepare("SELECT value FROM system_settings WHERE key = 'last_weekly_dividend_sync_date'").get();
  if (lastRow && lastRow.value === todayKst) {
    return { executed: false, reason: 'ALREADY_SYNCED_TODAY', date: todayKst };
  }

  if (!options.syncFn && isDividendSyncInProgress()) {
    return { executed: false, reason: 'SYNC_IN_PROGRESS', date: todayKst };
  }

  const runSync = typeof options.syncFn === 'function' ? options.syncFn : syncOverseasDividends;
  const result = await runSync();

  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('last_weekly_dividend_sync_date', ?, ?)
    ON CONFLICT (key) DO UPDATE SET
      value = EXCLUDED.value,
      updated_at = EXCLUDED.updated_at
  `).run(todayKst, nowIso);

  if (typeof notifyCallback === 'function') {
    try {
      await notifyCallback(result);
    } catch (_) {}
  }

  return {
    executed: true,
    date: todayKst,
    result,
  };
}

// [Antigravity-Comment] 애플리케이션 전역에서 공유되는 싱글턴 스케줄러 인스턴스 및 단위 테스트용 내부 매수 실행기 노출
export const schedulerService = new SchedulerService();
export { executeDefaultPriorityRealBuy as executeDefaultPriorityRealBuyForTest };
