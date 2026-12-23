import { createDailyAnalysisSchedule, dailyAnalyzers } from './review_codex.mjs';
import { recordMinutes, captureVwapExit } from './intraday_review.mjs';
import { readDailyReview, runDailyReview } from './daily_review.mjs';
import { entryLimits, signalBatch } from '../common/strategy_controls.mjs';
import { virtualSessionOpen, freshQuote, selectEntryQuotes } from '../common/quote_safety.mjs';
import { virtualCooldowns } from '../common/virtual_engine.mjs';
/**
 * backend/services/scheduler_service.mjs — 듀얼 트랙 자율 트레이딩 스케줄러 Facade 진입점
 */
import path from "node:path";
import { PROJECT_ROOT, env, getBrokerAccountMode } from "../config/env.mjs";
import { getDb, runTransaction, safeNum } from "../db/index.mjs";
import { syncPgToSqliteBackup } from "../db/pg_sync.mjs";
import {
  DEFAULT_RETENTION_DAYS,
  formatLocalYyyymmdd,
  msUntilNextLocalMidnight,
  rotateAndCleanupLogs,
} from "../common/log_rotator.mjs";
import { reopenActiveDailyLogger } from "../common/daily_logger.mjs";
import { MarketService, kiwoomClient, tossClient, TOP_KR_STOCKS, TOP_US_STOCKS, ALL_CANDIDATE_STOCKS } from "./market_service.mjs";
import {
  virtualEngine,
  BotService,
  rotateWeeklyTopBotsByFamily,
  syncActiveRealBotsAvailableKrw,
} from "./bot_service.mjs";
import { TradeService, pythonBridge, executeProtectedRealOrder } from "./trade_service.mjs";
import {
  getGuardSettings,
  reconcileLocalWithBroker,
} from "../common/pre_trade_guard.mjs";
import {
  parseBotConfig,
  evaluatePureQuantExit,
  calculateDynamicPositionSize,
  createMarketBreadthLookup,
} from "../common/quant_algorithms.mjs";
import { enrichStockWithIndicators } from "../common/indicator_calculator.mjs";
import { llmDecisionService } from "./ai_service.mjs";
import {
  syncInvestorFlows,
  refreshIntradayProvisional,
  getKstParts,
  isKrRegularSession,
  INTRADAY_REFRESH_INTERVAL_MS,
  BACKFILL_TARGET_TRADING_DAYS,
} from "./investor_flow_service.mjs";
import { NotificationService } from "../common/notification_service.mjs";
import { metricsCollector } from "../common/metrics_collector.mjs";
import { dashboardEventBus } from "../common/event_bus.mjs";
import { isDividendSyncInProgress } from "./dividend_service.mjs";
import {
  evaluateDailyKillSwitch,
  getKillSwitchStatus,
  resetKillSwitch,
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  reconcileTimeoutOrderIntents,
} from "../common/risk_guard.mjs";
import { AssetSnapshotService } from "./asset_snapshot_service.mjs";
import {
  clearRealOrderCooldownsForTest,
  handleRealOrderFailureCooldown,
  updateRealBotIdleStatus,
} from "./scheduler/real_order_state.mjs";
import {
  shouldSkipLLMCallImpl,
  applyCachedDecisionsImpl,
  checkAndRunScheduledLlmAnalysisImpl,
  checkAndRunScheduledFlashAnalysisImpl,
  checkAndRunScheduledProAnalysisImpl,
  refreshFlashDecisionsImpl,
  refreshProAnalysisImpl,
  refreshLlmDecisionsImpl,
  getLatestHybridDecisionsImpl,
  getLatestLlmDecisionsImpl,
} from "./scheduler/llm_schedule_runner.mjs";
import { syncRealHoldingsWithDbImpl } from "./scheduler/broker_position_sync.mjs";
import { executeDefaultPriorityRealBuy } from "./scheduler/real_buy_executor.mjs";
import { runRealTradingTrackWithSoftRouting } from "./scheduler/real_trading_track.mjs";
import {
  checkAndRunWeeklyAutoRotation,
  checkAndRunWeeklyDividendSync,
} from "./scheduler/weekly_jobs.mjs";

export {
  evaluateDailyKillSwitch,
  getKillSwitchStatus,
  resetKillSwitch,
  hasActiveOrderIntent,
  createOrderIntent,
  updateOrderIntentStatus,
  reconcileTimeoutOrderIntents,
  clearRealOrderCooldownsForTest,
  handleRealOrderFailureCooldown,
  runRealTradingTrackWithSoftRouting,
  checkAndRunWeeklyAutoRotation,
  checkAndRunWeeklyDividendSync,
};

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
    this._stopped = false;
    console.log('[SchedulerService] 듀얼 트랙 스케줄러 시작 (7초 거래주기, ⚡30분 Gemini Flash 시황 & 🏛️60분 Gemini Pro 심층분석)');

    // 자정(00:00) 로그 일별 분할(yyyyMMdd) 및 7일 경과 로그 정리 스케줄 시작
    this.runDailyLogRotation({ silentIfNoop: true });
    this.scheduleNextMidnightLogRotation();
    
    this.checkDailyReview();
    // 시작 시 즉시 30분 Flash 및 60분 Pro 최신 분석 상태 점검 및 실행
    this.checkAndRunScheduledLlmAnalysis().catch((err) => {
      console.warn('[SchedulerService] 초기 스케줄 분석 점검 오류:', err?.message || err);
    });
    
    // 7초 주기 자율 트레이딩 엔진
    this.timer = setInterval(() => this.runCycle(), this.intervalMs);
    
    // 10초 간격으로 30분 Flash / 60분 Pro 슬롯, 일자 변경 로그 로테이션 및 매주 금요일 19:00 해외 배당 자동 동기화 체크
    this.aiScheduleTimer = setInterval(() => {
      this.checkDailyReview();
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

  // 거래 루프나 LLM 호출이 지연되어도 별도 10초 타이머에서 확인한다.
  checkDailyReview(now = Date.now()) {
    const due = new Date(now).toISOString().slice(0, 10);
    if (this.lastAnalysisDate === due) return;
    try {
      const db = getDb();
      if (this.lastReviewDate !== due) {
        const date = runDailyReview(db, now);
        if (!date) return;
        this.lastReviewDate = date;
        console.log(`[일별 점검] ${date} 보고서 저장 확인`);
        if (date !== due) return;
      }
      if (process.env.AUTOSTOCK_TEST_MODE === '1') {
        this.lastAnalysisDate = due;
        return;
      }
      this.scheduleAnalysis ??= createDailyAnalysisSchedule(dailyAnalyzers);
      const { report } = readDailyReview(db, due);
      if (this.scheduleAnalysis(db, report, now)) this.lastAnalysisDate = due;
    } catch (err) {
      console.warn('[일별 점검] 생성 실패, 다음 주기에 재시도합니다.', err.message);
    }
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
      const existingRows = db.prepare('SELECT DISTINCT symbol FROM investor_daily_flows').all();
      const existingSet = new Set(existingRows.map((r) => String(r.symbol)));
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

  shouldSkipLLMCall(params) { return shouldSkipLLMCallImpl.call(this, params); }
  async applyCachedDecisions(params) { return applyCachedDecisionsImpl.call(this, params); }
  async checkAndRunScheduledLlmAnalysis() { return checkAndRunScheduledLlmAnalysisImpl.call(this); }
  async checkAndRunScheduledFlashAnalysis(db, flashSlotKey, flashSlotLabel) { return checkAndRunScheduledFlashAnalysisImpl.call(this, db, flashSlotKey, flashSlotLabel); }
  async checkAndRunScheduledProAnalysis(db, proSlotKey, proSlotLabel) { return checkAndRunScheduledProAnalysisImpl.call(this, db, proSlotKey, proSlotLabel); }
  async refreshFlashDecisions(params) { return refreshFlashDecisionsImpl.call(this, params); }
  async refreshProAnalysis(params) { return refreshProAnalysisImpl.call(this, params); }
  async refreshLlmDecisions(params) { return refreshLlmDecisionsImpl.call(this, params); }
  getLatestHybridDecisions(db) { return getLatestHybridDecisionsImpl.call(this, db); }
  getLatestLlmDecisions(db) { return getLatestLlmDecisionsImpl.call(this, db); }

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
    if (this._stopped || this.isRunningCycle || this.isTickRunning) return;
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
      // 시세 수집 장애가 매매 처리를 중단시키지 않도록 분리한다.
      try {
        recordMinutes(db, candidateQuotes);
      } catch (err) {
        console.warn('[분봉 기록 실패]', err.message);
      }

      // ===========================================================================
      // [TRACK A] 11대 퀀트 봇 상시 가상 경쟁 아레나 (Always-On | 순수 알고리즘 | LLM 미사용)
      // ===========================================================================
      const cooldownSettings = getGuardSettings(db);
      for (const bot of allBots) {
        await this.runPureVirtualArenaCycle(db, bot, candidateQuotes, cooldownSettings);
      }

      // 매주 월요일 08:30 KST 자동 전략군별 주간 1위 로테이션 체크 및 무중단 교체
      let currentAllBots = allBots;
      if (!this.isWeeklyRotating) {
        this.isWeeklyRotating = true;
        try {
          const rotCheck = await checkAndRunWeeklyAutoRotation(candidateQuotes, (rotRes) => {
            if (rotRes.skippedNoQualifiedWinner) {
              NotificationService.broadcast(rotRes.message).catch(() => {});
              return;
            }
            const summaryLines = (rotRes.winners || [])
              .map((w) => `• [${w.strategy_family}] ${w.nickname || w.name}: 주간 ${w.weekly_return_pct >= 0 ? '+' : ''}${w.weekly_return_pct}% (비중 ${w.ratio}%)`)
              .join('\n');
            NotificationService.broadcast(
              `<b>🏆 [autoStockTrader] 매주 월요일 08:30 전략군별 주간 1위 자동 로테이션 완료</b>\n` +
              `• 기준 자산: ${Number(rotRes.balanceBasisKrw || rotRes.totalBudget || 0).toLocaleString()}원 → 자동 선출 봇 수: <b>${rotRes.targetBotCount || (rotRes.winners || []).length}개</b>\n` +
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
  async runPureVirtualArenaCycle(db, bot, candidateQuotes, cooldownSettings) {
    try {
      const sellTime = Date.now();

      // 2.1 system_settings의 virtual_fast_cycle_mode 확인
      // '0' (기본값): 정밀 전략 검증 모드 (무작위 진입/초단기 청산 비활성화, 순수 퀀트 수식 및 고유 익절/손절만 적용)
      // '1': 고속 순환/데모 모드 (Math.random < 0.65 탐색 진입 및 25초/75초 강제 청산 허용)
      const fastCycleSetting = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_fast_cycle_mode'").get();
      const isFastCycleMode = fastCycleSetting?.value === '1' || fastCycleSetting?.value === 'true';

      // 1) 보유 가상 포지션 동적 청산 검사 (전략별 기술적 청산 + 트레일링 스탑 + 고정 익손절)
      const vPositions = db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'").all(bot.bot_id);

      const closedThisCycle = new Set();
      const eligibleForSell = (q, fractional) => {
        if (!q || q.isMock || !q.code) return false;
        const market = q.market || (/^[0-9]/.test(q.code) ? 'KR' : 'US');
        return virtualSessionOpen(market, 'SELL', sellTime, fractional) && freshQuote(q, market, sellTime);
      };
      for (const pos of vPositions) {
        const quote = candidateQuotes.find((c) => c.code === pos.stock_code);
        if (!eligibleForSell(quote, !Number.isInteger(Number(pos.qty)))) continue;

        // 정통 퀀트 청산 및 트레일링 스탑 통합 판정 (ATR 적응형 손절 활성화)
        const exitEval = evaluatePureQuantExit(bot, pos, quote, { fastCycleEnabled: isFastCycleMode, adaptiveAtrStop: true });

        // 최고가 및 트레일링 스탑 활성화 상태 DB 갱신
        if (exitEval.highestPrice > (pos.highest_price || 0) || (exitEval.trailingActive ? 1 : 0) !== (pos.trailing_active || 0)) {
          db.prepare("UPDATE bot_positions SET highest_price = ?, trailing_active = ? WHERE id = ?")
            .run(exitEval.highestPrice, exitEval.trailingActive ? 1 : 0, pos.id);
        }

        if (exitEval.shouldExit) {
          closedThisCycle.add(pos.stock_code);
          try {
            await virtualEngine.executeVirtualSell({ positionId: pos.id, reason: exitEval.reason || exitEval.exitReason });
          } catch (err) {
            console.warn(`[가상매도 보류] ${pos.stock_code}: ${err.message}`);
            continue;
          }
          if (!isFastCycleMode && bot.bot_id === 'bot_08_stoch_vwap_scalp' && exitEval.reason?.startsWith('[VWAP이탈청산]')) {
            try {
              captureVwapExit(db, bot, pos, quote, sellTime);
            } catch (err) {
              console.warn('[VWAP 비교 기록 실패]', err.message);
            }
          }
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

      const guards = cooldownSettings ?? getGuardSettings(db);
      const openVirtualPositions = db.prepare(`SELECT stock_code,bot_id,buy_amount FROM bot_positions
        WHERE trade_mode='VIRTUAL' AND status='OPEN'`).all();
      const heldCodes = new Set(openVirtualPositions
        .filter(p => guards.guard_virtual_unique || p.bot_id === bot.bot_id).map(p => p.stock_code));
      const symbolPrincipals = new Map();
      for (const p of openVirtualPositions) {
        symbolPrincipals.set(p.stock_code, (symbolPrincipals.get(p.stock_code) || 0) + Number(p.buy_amount || 0));
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const cooling = virtualCooldowns(db, bot.bot_id, nowMs, guards);
      const signals = signalBatch(db, bot, 'VIRTUAL', nowMs);
      const limits = entryLimits(db, bot.bot_id, 'VIRTUAL', nowMs, {
        KR: parseBotConfig(bot, 'KR'), US: parseBotConfig(bot, 'US'),
      });
      const entryQuotes = selectEntryQuotes(candidateQuotes, nowMs);
      const pool = entryQuotes.filter((c) => {
        if (closedThisCycle.has(c.code) || cooling.has(c.code) || limits.has(c.code)) {
          signals.add(c, limits.get(c.code) || '재진입 대기');
          return false;
        }
        if (heldCodes.has(c.code)) return false;
        if (c.market === 'KR' && (krHalt || krBlacklist.includes(c.code))) {
          signals.add(c, krHalt ? '시장 매수 중지' : '제외 종목');
          return false;
        }
        if (c.market === 'US' && (usHalt || usBlacklist.includes(c.code))) {
          signals.add(c, usHalt ? '시장 매수 중지' : '제외 종목');
          return false;
        }
        return true;
      });
      if (pool.length === 0) return signals.flush();

      const buyCandidates = [];
      // [Antigravity-Comment] 시장별 매수 가능 후보 종목의 20일선 상회 비율(시장 브레드스)을 산출해 약세장 돌파/추세 헛신호 차단 및 비중 축소에 반영
      const breadthFor = createMarketBreadthLookup(entryQuotes);

      for (const stock of pool) {
        const sig = signals.evaluate(stock, breadthFor(stock));
        if (sig.shouldBuy) {
          buyCandidates.push({ stock, sig });
        }
      }

      signals.flush();

      buyCandidates.sort((a, b) => b.sig.score - a.sig.score);

      const virtualKrw = Number(bot.virtual_krw || 0);
      const symbolCap = Number(guards.guard_virtual_symbol_krw || 0);
      const calcInvestAmount = (stock, sig) => {
        const stockMarket = stock?.market === 'US' ? 'US' : 'KR';
        const marketMult = stockMarket === 'US' ? (usMult > 0 ? usMult : 1.0) : (krMult > 0 ? krMult : 1.0);
        const marketBreadth = breadthFor(stock);
        const breadthSizingMult = (marketBreadth !== null && marketBreadth < 0.35) ? 0.5 : 1.0;
        const multiplier = marketMult * breadthSizingMult;
        // 정통 변동성(ATR) 댐퍼 및 알고리즘 점수 가중치(15%~40%) 동적 포지션 사이징
        const baseInvest = calculateDynamicPositionSize(bot, sig.score, stock, virtualKrw);
        return Math.floor(Math.min(virtualKrw, baseInvest) * multiplier);
      };

      let bestStock = null;
      let bestSignal = null;
      let bestInvestAmount = 0;
      for (const { stock, sig } of buyCandidates) {
        const amt = calcInvestAmount(stock, sig);
        if (symbolCap > 0 && (symbolPrincipals.get(stock.code) || 0) + amt > symbolCap) {
          continue;
        }
        bestStock = stock;
        bestSignal = sig;
        bestInvestAmount = amt;
        break;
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
        bestInvestAmount = calcInvestAmount(bestStock, bestSignal);
      }

      if (bestStock && bestSignal) {
        const investAmount = bestInvestAmount;

        // [Antigravity-Comment] 미국 정규장 개장 직후 10분(09:30~09:39 ET) 시가 갭/스프레드 노이즈 방어: 신규 매수만 유예 (매도는 정상 허용)
        if (investAmount >= 10000) {
          await virtualEngine.executeVirtualBuy({
            automatic: true,
            botId: bot.bot_id,
            stockCode: bestStock.code,
            stockName: bestStock.name,
            requestedBudget: investAmount,
            isFractional: bestStock.isFractional,
            buyReason: bestSignal.reason,
            strategyEntry: !isFastCycleMode,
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
  syncRealHoldingsWithDb(db, activeRealBots, tossBal, nowIso, allBots = null, options = {}) {
    return syncRealHoldingsWithDbImpl.call(this, db, activeRealBots, tossBal, nowIso, allBots, options);
  }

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
      entryClock: Date.now,
    });
  }
}

export const schedulerService = new SchedulerService();
export { executeDefaultPriorityRealBuy as executeDefaultPriorityRealBuyForTest };
