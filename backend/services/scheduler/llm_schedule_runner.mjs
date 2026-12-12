import { aiHealth } from "../../common/ai_health.mjs";
/**
 * 듀얼 트랙 LLM 시황/레짐 스케줄러(30분 Flash / 60분 Pro) 및 스마트 캐시 연장 구현체
 */
import { env } from "../../config/env.mjs";
import { getDb } from "../../db/index.mjs";
import { MarketService, kiwoomClient, tossClient, ALL_CANDIDATE_STOCKS } from "../market_service.mjs";
import { TradeService } from "../trade_service.mjs";
import { AiService, llmDecisionService } from "../ai_service.mjs";
import { callLocalOllamaNewsAnalyzer, callOpenAICompatibleAnalyzer } from "../../common/llm_decision_service.mjs";
import { NotificationService } from "../../common/notification_service.mjs";
import { metricsCollector } from "../../common/metrics_collector.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";

export function shouldSkipLLMCallImpl({ modelType = 'FLASH', currentFact, newsCount = 0, nowMs = Date.now() }) {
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
export async function applyCachedDecisionsImpl({ modelType = 'FLASH', slotKey = '', slotLabel = '', skipReason = '', currentFact = null }) {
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
export async function checkAndRunScheduledLlmAnalysisImpl() {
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
export async function checkAndRunScheduledFlashAnalysisImpl(db, flashSlotKey, flashSlotLabel) {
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
export async function checkAndRunScheduledProAnalysisImpl(db, proSlotKey, proSlotLabel) {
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
export async function refreshFlashDecisionsImpl({ triggerType = 'AUTO', slotKey = '', slotLabel = '' } = {}) {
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

      const failedProviders = [];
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
          failedProviders.push("Ollama");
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
          failedProviders.push("Gemini");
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
      aiHealth.record('FLASH', handledByOllama ? 'Ollama'
        : !failedProviders.includes('Gemini') ? 'Gemini'
        : usedEngineLabel.startsWith('BackupLLM') ? env.BACKUP_LLM_PROVIDER : 'quant_fallback', failedProviders);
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
export async function refreshProAnalysisImpl({ triggerType = 'AUTO', slotKey = '', slotLabel = '' } = {}) {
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
      const failedProProviders = [];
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
        failedProProviders.push("Gemini");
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
            failedProProviders.push("Ollama");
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

      aiHealth.record('PRO', !proGeminiFailed ? 'Gemini'
        : failedProProviders.includes('Ollama') || !env.USE_LOCAL_OLLAMA_NEWS ? 'quant_fallback' : 'Ollama', failedProProviders);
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
export async function refreshLlmDecisionsImpl(params = {}) {
    await this.refreshFlashDecisions(params);
  }

  /**
   * [Antigravity-Comment]
   * 30분 Flash와 1시간 Pro 최신 분석 결과를 교차 검증한 하이브리드 종목별 의사결정 목록을 조회합니다.
   * DB 조회 또는 평가 오류 발생 시 직전에 성공했던 메모리 캐시(`cachedHybridDecisions`)로 폴백합니다.
   * @param {object} db - DB 핸들
   * @returns {Array<object>} 종목별 하이브리드 LLM 판단 목록
   */
export function getLatestHybridDecisionsImpl(db) {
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
export function getLatestLlmDecisionsImpl(db) {
    return this.getLatestHybridDecisions(db);
  }

