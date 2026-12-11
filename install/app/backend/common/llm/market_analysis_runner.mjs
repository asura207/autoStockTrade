/**
 * 30분 Flash / 60분 Pro 다중 티어 시장 분석 실행기 및 Tier 3 안전모드 폴백 구현체
 */
import { env } from "../../config/env.mjs";
import { evaluatePureQuantAlgorithm } from "../quant_algorithms.mjs";
import { metricsCollector } from "../metrics_collector.mjs";
import {
  normalizeMarketRegime,
  getDefaultAllowedFamiliesForRegime,
  getDefaultMultiplierForRegime,
  formatKstDateTime,
  cleanDecisionText,
  normalizeTickerSymbol,
} from "./regime_normalizer.mjs";
import {
  build30MinNewsRegimePrompt,
  normalize30MinRegimeJson,
  callLocalOllamaNewsAnalyzer,
  callOpenAICompatibleAnalyzer,
} from "./external_analyzers.mjs";

  /**
   * [Antigravity-Comment]
   * `stock_news` 테이블에서 최근 수집된 뉴스 목록을 최신순으로 조회합니다.
   * @param {Object|null} [db=this.getDb()] - SQLite DB 인스턴스
   * @param {number} [limit=20] - 최대 조회 건수
   * @returns {Array<Object>} 뉴스 레코드 배열
   */
export function loadRecentNewsFromDbImpl(db = this.getDb(), limit = 20) {
    if (!db) return [];
    try {
      return db.prepare(`
        SELECT id, title, summary, sentiment, keywords, source, published_at, created_at
        FROM stock_news
        ORDER BY id DESC LIMIT ?
      `).all(limit) || [];
    } catch (_) {
      return [];
    }
  }

  /**
   * [Antigravity-Comment]
   * 실시간 지수 팩트 객체(`fact`) 또는 DB `market_regime_filter`에서 LLM 프롬프트용 한·미 시장 스냅샷을 조립합니다.
   * - `fact`가 없으면 `market_regime_filter`의 `HALT_NEW_BUYS` 여부를 `-2.0%` 근사 등락률로 매핑합니다.
   * @param {Object|null} [db=this.getDb()] - SQLite DB 인스턴스
   * @param {Object|null} [fact=null] - 수집된 시장 지수/환율 팩트 객체
   * @returns {Object} 지수 등락률 및 가격 스냅샷
   */
export function buildMarketSnapshotFromDbImpl(db = this.getDb(), fact = null) {
    if (fact && typeof fact === 'object') {
      return {
        kospiChangePct: fact.kospiChangePct ?? fact.kr20Diff ?? 'N/A',
        kosdaqChangePct: fact.kosdaqChangePct ?? 'N/A',
        sp500ChangePct: fact.sp500ChangePct ?? 'N/A',
        nasdaqChangePct: fact.nasdaqChangePct ?? fact.usChangePct ?? fact.us20Diff ?? 'N/A',
        krPrice: fact.krPrice,
        usPrice: fact.usPrice,
        usdKrwRate: fact.usdKrwRate,
      };
    }

    let filterRow = null;
    try {
      filterRow = db ? db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() : null;
    } catch (_) {}

    return {
      kospiChangePct: filterRow?.kr_recommended_action === 'HALT_NEW_BUYS' ? '-2.0' : 'N/A',
      kosdaqChangePct: 'N/A',
      sp500ChangePct: 'N/A',
      nasdaqChangePct: filterRow?.us_recommended_action === 'HALT_NEW_BUYS' ? '-2.0' : 'N/A',
    };
  }

  /**
   * [Antigravity-Comment]
   * 30분/60분 시장 레짐 분석 결과를 `ai_news_briefings` 저장 및 대시보드/알림 출력용 마크다운 리포트로 포맷합니다.
   * @param {Object} [analysis={}] - 정규화된 시장 레짐 분석 결과
   * @param {Object} [fact={}] - 한·미 지수(KOSPI, QQQ) 및 환율(usdKrwRate) 팩트
   * @param {Array<Object>} [newsItems=[]] - 반영된 최신 뉴스 배열 (상위 5건 헤드라인 표시)
   * @returns {string} 마크다운 형식의 종합 브리핑 텍스트
   */
export function formatOllamaMarketBriefingImpl(analysis = {}, fact = {}, newsItems = []) {
    const regime = analysis.market_regime || 'NEUTRAL_BOX';
    const regimeBadge =
      regime === 'BULLISH_MOMENTUM'
        ? '🟢 강세 모멘텀 (BULLISH_MOMENTUM)'
        : regime === 'BEARISH_DEFENSE'
        ? '🔴 약세 방어 (BEARISH_DEFENSE)'
        : '🟡 박스권 중립 (NEUTRAL_BOX)';
    const sectors = Array.isArray(analysis.focus_sectors) && analysis.focus_sectors.length > 0
      ? analysis.focus_sectors.join(', ')
      : '주도 섹터 탐색 중';
    const avoids = Array.isArray(analysis.avoid_tickers) && analysis.avoid_tickers.length > 0
      ? analysis.avoid_tickers.join(', ')
      : '특이 회피 종목 없음';
    const newsHeadlines = (Array.isArray(newsItems) ? newsItems : [])
      .slice(0, 5)
      .map((n, i) => `  ${i + 1}. [${n.sentiment || 'NEUTRAL'}] ${n.title || ''}`)
      .join('\n');
    const analyzedAtStr =
      cleanDecisionText(analysis.analyzedAtKst) ||
      (analysis.analyzedAt ? formatKstDateTime(analysis.analyzedAt) : '') ||
      cleanDecisionText(fact?.analyzedAtKst) ||
      (fact?.analyzedAt ? formatKstDateTime(fact.analyzedAt) : '') ||
      formatKstDateTime();
    const latencyMs = Number(analysis.latencyMs ?? 0);
    const latencyText = latencyMs > 0
      ? `${(latencyMs / 1000).toFixed(1)}초 (${latencyMs}ms)`
      : `${latencyMs}ms`;

    return [
      `## 1. 🍎 [로컬 Ollama(${analysis.model || 'qwen3-news'}) 30분 한·미 뉴스 종합 분석]`,
      `- **분석 시각**: **${analyzedAtStr} (KST)** (소요시간 ${latencyText})`,
      `- **시장 레짐 판정**: **${regimeBadge}** (확신도 ${analysis.confidence ?? 65}%, 뉴스 감성지수 ${analysis.sentiment_score ?? 0}점)`,
      `- **핵심 요약**: ${analysis.summary || '한·미 증시 뉴스 분석 완료'}`,
      `- **강세/관심 섹터**: ${sectors}`,
      `- **악재 회피 종목(avoid_tickers)**: ${avoids}`,
      '',
      `## 2. 📊 [한·미 지수 & 거시 체제 스냅샷]`,
      `- **🇰🇷 한국 시장(KOSPI)**: ${fact?.krPrice ?? '-'}pt (20MA 대비 ${fact?.kr20Diff ?? '0.00'}%, 체제: ${fact?.krRegimeStatus || 'NORMAL'})`,
      `- **🇺🇸 미국 시장(QQQ)**: $${fact?.usPrice ?? '-'} (20MA 대비 ${fact?.us20Diff ?? '0.00'}%, 체제: ${fact?.usRegimeStatus || 'NORMAL'}) · 환율 ${fact?.usdKrwRate ?? 1345}원`,
      '',
      `## 3. 📰 [반영된 최신 뉴스 헤드라인]`,
      newsHeadlines || '- 최근 수집 뉴스 반영 완료',
    ].join('\n');
  }

  /**
   * [Antigravity-Comment]
   * 시장 종합 레짐 분석 결과(Ollama / Gemini / Backup / SafeMode)를 DB에 영속화합니다.
   * - `ai_trade_decisions`: 시장 단위(`MARKET`) `REGIME_ANALYSIS` 레코드 삽입
   * - `system_settings`: `ai_regime_snapshot_pro` 또는 `ai_regime_snapshot_flash` 스냅샷 UPSERT
   * - `ai_news_briefings`: `options.persistNewsBriefing !== false`인 경우 마크다운 브리핑 이력 INSERT
   * @param {Object} [analysisResult={}] - 정규화된 시장 분석 결과
   * @param {Object} [options={}] - `db`, `newsItems`, `fact`, `modelType`, `modelTier`, `executionStatus`, `isCached`, `persistNewsBriefing`
   * @returns {{ decisionId: number|null, symbol: string, stock_name: string, modelType: string, modelTier: string, marketRegime: string }|null}
   */
export function saveMarketAnalysisToDbImpl(analysisResult = {}, options = {}) {
    const db = options.db || (typeof this.getDb === 'function' ? this.getDb() : null);
    if (!db) return null;

    const nowIso = new Date().toISOString();
    const newsItems = Array.isArray(options.newsItems) ? options.newsItems : [];
    const marketRegime = normalizeMarketRegime(analysisResult.market_regime || 'NEUTRAL_BOX');
    const resolvedRegime = marketRegime === 'FALLBACK_PURE_QUANT' ? 'NEUTRAL_BOX' : marketRegime;
    const confidence = Math.min(100, Math.max(0, Math.round(Number(analysisResult.confidence ?? 65))));
    const sentimentScore = Math.min(100, Math.max(-100, Number(analysisResult.sentiment_score ?? 0)));
    const focusSectors = Array.isArray(analysisResult.focus_sectors) ? analysisResult.focus_sectors.slice(0, 3) : [];
    const avoidTickers = Array.isArray(analysisResult.avoid_tickers)
      ? Array.from(new Set(analysisResult.avoid_tickers.map((t) => normalizeTickerSymbol(t)).filter(Boolean)))
      : [];
    const allowedFamilies = getDefaultAllowedFamiliesForRegime(resolvedRegime);
    const regimeMultiplier = getDefaultMultiplierForRegime(resolvedRegime);

    const provider = analysisResult.provider || 'OLLAMA_LOCAL';
    const inferredModelType =
      String(options.modelType || '').toUpperCase() === 'PRO' ||
      /60M|PRO/i.test(String(options.modelTier || ''))
        ? 'PRO'
        : 'FLASH';
    // 호출자가 modelTier를 명시하지 않은 경우 provider와 30M/60M 주기를 조합해 기본 티어 라벨 결정
    const defaultTier =
      provider === 'OLLAMA_LOCAL'
        ? (inferredModelType === 'PRO' ? 'OLLAMA_QWEN3_60M_FALLBACK' : 'OLLAMA_QWEN3_30M')
        : provider === 'GEMINI_PRO'
        ? 'GEMINI_PRO_60M'
        : provider === 'GEMINI_FLASH'
        ? 'GEMINI_FLASH_30M'
        : (inferredModelType === 'PRO' ? 'FALLBACK_QUANT_60M' : 'FALLBACK_QUANT_30M');
    const modelTier = options.modelTier || defaultTier;
    const executionStatus =
      options.executionStatus ||
      (provider === 'PURE_QUANT_FALLBACK' ? 'FALLBACK_QUANT' : (options.isCached ? 'CACHED' : 'MARKET_REGIME'));

    const relatedNews = newsItems
      .slice(0, 3)
      .map((n) => cleanDecisionText(n.title))
      .filter(Boolean)
      .join(' | ')
      .slice(0, 300);

    const reasoning = String(analysisResult.summary || '30분 한·미 증시 뉴스 종합 분석 결과').trim();
    const safeSymbol = (analysisResult.symbol && String(analysisResult.symbol).trim()) || 'MARKET';
    const safeStockName = (analysisResult.stock_name && String(analysisResult.stock_name).trim()) || '한·미 시장종합';
    const snapshotKey = inferredModelType === 'PRO' ? 'ai_regime_snapshot_pro' : 'ai_regime_snapshot_flash';

    let lastDecisionId = null;
    try {
      const res = db.prepare(`
        INSERT INTO ai_trade_decisions (
          symbol, stock_name, market, action, confidence, sentiment_score,
          reasoning, related_news, suggested_order_type, executed_by, execution_status,
          model_type, model_tier, market_regime, allowed_families_json, regime_multiplier,
          hot_sectors_json, avoid_tickers_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        safeSymbol,
        safeStockName,
        analysisResult.market && String(analysisResult.market).trim() ? String(analysisResult.market).trim() : 'GLOBAL',
        'HOLD',
        confidence,
        sentimentScore,
        reasoning,
        relatedNews,
        'REGIME_ANALYSIS',
        provider,
        executionStatus,
        inferredModelType,
        modelTier,
        resolvedRegime,
        JSON.stringify(allowedFamilies),
        regimeMultiplier,
        JSON.stringify(focusSectors),
        JSON.stringify(avoidTickers),
        nowIso
      );

      if (res && res.lastInsertRowid) {
        lastDecisionId = Number(res.lastInsertRowid);
      } else {
        const row = db.prepare('SELECT MAX(id) AS max_id FROM ai_trade_decisions WHERE model_tier = ?').get(modelTier);
        if (row?.max_id) lastDecisionId = Number(row.max_id);
      }

      const snapshotVal = JSON.stringify({
        lastDecisionId,
        modelTier,
        marketRegime: resolvedRegime,
        regimeConfidence: confidence,
        allowedFamilies,
        regimeMultiplier,
        hotSectors: focusSectors,
        avoidTickers,
        updatedAt: nowIso,
      });

      db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(snapshotKey, snapshotVal, nowIso);
    } catch (e) {
      console.warn('[LLMDecisionService] 시장 종합 분석 DB 저장 오류:', e.message);
    }

    if (options.persistNewsBriefing !== false) {
      try {
        const counts = options.fact?.newsCounts || newsItems.reduce(
          (acc, n) => {
            acc.total += 1;
            const s = String(n.sentiment || 'NEUTRAL').toUpperCase();
            if (s === 'BULLISH') acc.bullish += 1;
            else if (s === 'BEARISH') acc.bearish += 1;
            else acc.neutral += 1;
            return acc;
          },
          { total: 0, bullish: 0, bearish: 0, neutral: 0 }
        );
        const briefingProvider =
          provider === 'OLLAMA_LOCAL'
            ? 'ollama'
            : (provider === 'GEMINI_FLASH' || provider === 'GEMINI_PRO' ? 'gemini' : 'quant_fallback');
        const briefingModel = analysisResult.model || modelTier;
        const briefingText = this.formatOllamaMarketBriefing(
          {
            ...analysisResult,
            analyzedAt: analysisResult.analyzedAt || nowIso,
            analyzedAtKst: analysisResult.analyzedAtKst || formatKstDateTime(nowIso),
            market_regime: resolvedRegime,
            confidence,
            sentiment_score: sentimentScore,
            focus_sectors: focusSectors,
            avoid_tickers: avoidTickers,
          },
          options.fact || {},
          newsItems
        );
        db.prepare(`
          INSERT INTO ai_news_briefings (provider, model, news_count, bullish_count, bearish_count, neutral_count, briefing_text, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          briefingProvider,
          briefingModel,
          counts.total || 0,
          counts.bullish || 0,
          counts.bearish || 0,
          counts.neutral || 0,
          briefingText,
          nowIso
        );
      } catch (e) {
        console.warn('[LLMDecisionService] ai_news_briefings 저장 오류:', e.message);
      }
    }

    return {
      decisionId: lastDecisionId,
      symbol: safeSymbol,
      stock_name: safeStockName,
      modelType: inferredModelType,
      modelTier,
      marketRegime: resolvedRegime,
    };
  }

  /**
   * [Antigravity-Comment]
   * Tier 3 무중단 안전모드 폴백 (모든 상위 LLM 엔진 실패 시 최후 방어선)
   * - 직전 4시간(`4 * 60 * 60 * 1000`ms) 이내의 정상 LLM 판단(`execution_status != 'FALLBACK_QUANT'`)이 DB에 남아 있으면 해당 레짐/회피종목 캐시를 재사용(`isCached: true`)합니다.
   * - 유효 캐시가 없거나 만료된 경우 `NEUTRAL_BOX` 중립 레짐으로 전환하고, 전달된 `bots`/`quotes`에 대해 `evaluatePureQuantAlgorithm()`으로 감시 중인 순수 퀀트 매수 시그널 건수를 집계합니다.
   * - 부수효과: `saveMarketAnalysisToDb()`를 호출하여 DB에 캐시 또는 폴백 상태 기록
   * @param {Object} [params={}] - DB 핸들, 뉴스, 팩트, 봇/시세, 모델 타입 등
   * @returns {Object} `fallbackLevel: 3`, `isCached`, `saved` 등을 포함한 폴백 분석 결과
   */
export function applyTier3SafeModeFallbackImpl({
    db = (typeof this.getDb === 'function' ? this.getDb() : null),
    newsItems = [],
    fact = null,
    candidates = [],
    quotes = [],
    bots = [],
    modelType = 'FLASH',
    modelTier = null,
    persistNewsBriefing = true,
  } = {}) {
    const cleanModelType = String(modelType || 'FLASH').toUpperCase() === 'PRO' ? 'PRO' : 'FLASH';
    const defaultSafeTier = cleanModelType === 'PRO' ? 'FALLBACK_QUANT_60M' : 'FALLBACK_QUANT_30M';
    const defaultCachedTier = cleanModelType === 'PRO' ? 'GEMINI_PRO_60M' : 'GEMINI_FLASH_30M';

    let cachedRow = null;
    if (db) {
      try {
        cachedRow = db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE model_type = ?
            AND execution_status != 'FALLBACK_QUANT'
          ORDER BY id DESC LIMIT 1
        `).get(cleanModelType) || null;
      } catch (_) {}
    }

    let quantBuySignals = 0;
    if (Array.isArray(bots) && bots.length > 0 && Array.isArray(quotes) && quotes.length > 0) {
      for (const bot of bots) {
        for (const stock of quotes) {
          const sig = evaluatePureQuantAlgorithm(bot, stock);
          if (sig?.shouldBuy) quantBuySignals += 1;
        }
      }
    }

    let fallbackPayload;
    let isCached = false;
    // 캐시 유효기간: 4시간 이내의 최근 정상 LLM 판단만 재사용
    const cacheAgeMs = cachedRow?.created_at ? (Date.now() - Date.parse(cachedRow.created_at)) : Infinity;
    if (cachedRow && Number.isFinite(cacheAgeMs) && cacheAgeMs < 4 * 60 * 60 * 1000) {
      isCached = true;
      let cachedAvoid = [];
      let cachedSectors = [];
      try { cachedAvoid = JSON.parse(cachedRow.avoid_tickers_json || '[]'); } catch (_) {}
      try { cachedSectors = JSON.parse(cachedRow.hot_sectors_json || '[]'); } catch (_) {}
      fallbackPayload = {
        provider: 'PURE_QUANT_FALLBACK',
        model: 'cache-neutral-safe',
        latencyMs: 0,
        market_regime: normalizeMarketRegime(cachedRow.market_regime || 'NEUTRAL_BOX') === 'FALLBACK_PURE_QUANT'
          ? 'NEUTRAL_BOX'
          : normalizeMarketRegime(cachedRow.market_regime || 'NEUTRAL_BOX'),
        confidence: Number(cachedRow.confidence ?? 55),
        sentiment_score: Number(cachedRow.sentiment_score ?? 0),
        avoid_tickers: Array.isArray(cachedAvoid) ? cachedAvoid : [],
        focus_sectors: Array.isArray(cachedSectors) ? cachedSectors : [],
        summary: `[3순위 캐시 안전모드] 직전 유효 판단(${cachedRow.model_tier || defaultCachedTier}) 유지: ${cachedRow.reasoning || '보수적 중립 운용'}`,
      };
    } else {
      fallbackPayload = {
        provider: 'PURE_QUANT_FALLBACK',
        model: 'pure-quant-neutral',
        latencyMs: 0,
        market_regime: 'NEUTRAL_BOX',
        confidence: 50,
        sentiment_score: 0,
        avoid_tickers: [],
        focus_sectors: [],
        summary: `[3순위 순수 퀀트 안전모드] Ollama 및 Gemini 호출 실패로 NEUTRAL_BOX 중립 레짐 전환 (퀀트 매수 시그널 ${quantBuySignals}건 감시 중)`,
      };
    }

    const resolvedTier = modelTier || (isCached ? (cachedRow?.model_tier || defaultCachedTier) : defaultSafeTier);
    const saved = this.saveMarketAnalysisToDb(fallbackPayload, {
      db,
      newsItems,
      fact,
      modelType: cleanModelType,
      modelTier: resolvedTier,
      executionStatus: isCached ? 'CACHED' : 'FALLBACK_QUANT',
      isCached,
      persistNewsBriefing,
    });

    return {
      ...fallbackPayload,
      modelType: cleanModelType,
      modelTier: saved?.modelTier || resolvedTier,
      fallbackLevel: 3,
      isCached,
      saved,
    };
  }

  /**
   * [Antigravity-Comment]
   * 30분 단위 한·미 뉴스 감성 & 시장 레짐 종합 분석 진입점 (4단계 무중단 Fallback)
   * - 1순위: 맥북 프로 로컬 Ollama (`qwen3-news`) -> `OLLAMA_QWEN3_30M` (`fallbackLevel: 1`)
   * - 2순위: 기존 Gemini Flash (`callGeminiApiWithDefense(..., 'FLASH')`) -> `GEMINI_FLASH_30M` (`fallbackLevel: 2`)
   * - 2.5순위: OpenAI-Compatible 백업 LLM (NVIDIA NIM / Groq / OpenRouter 등) -> `BACKUP_LLM_30M` (`fallbackLevel: 2.5`)
   * - 3순위: 직전 유효 캐시 또는 순수 퀀트 알고리즘(`NEUTRAL_BOX`) 안전 모드 (`fallbackLevel: 3`)
   * - 부수효과: 각 티어 성공/실패 메트릭(`metricsCollector`) 기록 및 DB 분석 결과·브리핑 저장
   * @param {Object} [options={}] - 실행 옵션 (`db`, `newsItems`, `marketSnapshot`, `fact`, `useLocalOllama`, `skipGeminiFallback`, `skipBackupLlm`, `throwOnOllamaError`, `keepAlive`, `persistNewsBriefing`, `candidates`, `quotes`, `bots`)
   * @returns {Promise<Object>} 정규화된 레짐 분석 결과 및 `fallbackLevel`, `modelTier`, `saved`
   */
export async function run30MinFlashMarketAnalysisImpl(options = {}) {
    const db = options.db || (typeof this.getDb === 'function' ? this.getDb() : null);
    const recentNews = Array.isArray(options.newsItems)
      ? options.newsItems
      : this.loadRecentNewsFromDb(db, 20);
    const marketSnapshot = options.marketSnapshot || this.buildMarketSnapshotFromDb(db, options.fact);
    const useLocalOllama = options.useLocalOllama !== undefined
      ? Boolean(options.useLocalOllama)
      : (env.USE_LOCAL_OLLAMA_NEWS === true);
    const persistNewsBriefing = options.persistNewsBriefing !== false;

    // 1순위: 로컬 Ollama (qwen3-news)
    if (useLocalOllama) {
      const t0 = Date.now();
      try {
        const ollamaCallOptions = options.keepAlive !== undefined ? { keepAlive: options.keepAlive } : {};
        const ollamaRes = await callLocalOllamaNewsAnalyzer(recentNews, marketSnapshot, ollamaCallOptions);
        metricsCollector.recordLlmCall('ollama', { success: true, latencyMs: ollamaRes.latencyMs || (Date.now() - t0) });
        const saved = this.saveMarketAnalysisToDb(ollamaRes, {
          db,
          newsItems: recentNews,
          fact: options.fact,
          modelTier: 'OLLAMA_QWEN3_30M',
          persistNewsBriefing,
        });
        return {
          ...ollamaRes,
          modelTier: 'OLLAMA_QWEN3_30M',
          fallbackLevel: 1,
          saved,
        };
      } catch (ollamaErr) {
        metricsCollector.recordLlmCall('ollama', { success: false, latencyMs: Date.now() - t0 });
        console.warn(`[OllamaFallback] 로컬 맥북 연결 실패 -> Gemini Flash 백업 전환 (${ollamaErr?.message || ollamaErr})`);
        if (options.throwOnOllamaError) {
          throw ollamaErr;
        }
      }
    }

    // 2순위: Gemini Flash 백업 엔진
    if (!options.skipGeminiFallback) {
      const t1 = Date.now();
      try {
        const flashPrompt = build30MinNewsRegimePrompt(recentNews, marketSnapshot);
        const geminiRes = await this.callGeminiApiWithDefense(flashPrompt, 'FLASH');
        if (geminiRes && geminiRes.success && geminiRes.parsed) {
          const latencyMs = Date.now() - t1;
          metricsCollector.recordLlmCall('gemini', { success: true, latencyMs });
          const parsed = geminiRes.parsed;
          const normalized = normalize30MinRegimeJson(parsed, 'Gemini Flash 30분 한·미 뉴스 백업 분석 완료');
          const geminiPayload = {
            provider: 'GEMINI_FLASH',
            model: geminiRes.usedModel || 'gemini-flash-lite-latest',
            latencyMs,
            ...normalized,
          };
          const saved = this.saveMarketAnalysisToDb(geminiPayload, {
            db,
            newsItems: recentNews,
            fact: options.fact,
            modelTier: 'GEMINI_FLASH_30M',
            persistNewsBriefing,
          });

          // Gemini Flash 응답에 개별 종목 `decisions` 배열이 포함된 경우 함께 정규화·저장
          if (Array.isArray(parsed.decisions) && parsed.decisions.length > 0) {
            const candidates = Array.isArray(options.candidates) && options.candidates.length > 0
              ? options.candidates
              : DEFAULT_FALLBACK_CANDIDATES;
            const decisionsList = this.normalizeDecisionsList(parsed.decisions, candidates);
            if (decisionsList.length > 0) {
              const regimeMeta = this.buildRegimeMetaFromParsed(parsed, decisionsList, null, 'FLASH', 'GEMINI_FLASH_30M');
              this.saveDecisionsToDb(decisionsList, 'FLASH', regimeMeta, candidates);
            }
          }

          return {
            ...geminiPayload,
            modelTier: 'GEMINI_FLASH_30M',
            fallbackLevel: 2,
            saved,
          };
        }
        metricsCollector.recordLlmCall('gemini', { success: false, latencyMs: Date.now() - t1 });
      } catch (geminiErr) {
        metricsCollector.recordLlmCall('gemini', { success: false, latencyMs: Date.now() - t1 });
        console.warn(`[OllamaFallback] Gemini Flash 백업 호출 실패 -> 하위 백업/안전 모드 전환 (${geminiErr?.message || geminiErr})`);
      }
    }

    // 2.5순위: OpenAI-Compatible 백업 프로바이더 (NVIDIA NIM / Groq / OpenRouter / Custom)
    const backupConfigured = env.BACKUP_LLM_PROVIDER !== 'none' && Boolean(env.BACKUP_LLM_API_KEY) && Boolean(env.BACKUP_LLM_BASE_URL);
    if (!options.skipBackupLlm && backupConfigured) {
      try {
        const backupRes = await callOpenAICompatibleAnalyzer(recentNews, marketSnapshot, options.backupLlmOptions || {});
        const saved = this.saveMarketAnalysisToDb(backupRes, {
          db,
          newsItems: recentNews,
          fact: options.fact,
          modelTier: 'BACKUP_LLM_30M',
          persistNewsBriefing,
        });
        return {
          ...backupRes,
          modelTier: 'BACKUP_LLM_30M',
          fallbackLevel: 2.5,
          saved,
        };
      } catch (backupErr) {
        console.warn(`[BackupLLMFallback] Tier 2.5 백업 LLM(${env.BACKUP_LLM_PROVIDER}) 호출 실패 -> 3순위 순수 퀀트 안전 모드 전환 (${backupErr?.message || backupErr})`);
      }
    }

    // 3순위: 직전 유효 캐시 또는 순수 퀀트(NEUTRAL_BOX) 안전 모드
    metricsCollector.recordLlmCall('tier3', { success: true, latencyMs: 0 });
    return this.applyTier3SafeModeFallback({
      db,
      newsItems: recentNews,
      fact: options.fact,
      candidates: options.candidates,
      quotes: options.quotes,
      bots: options.bots,
      modelType: 'FLASH',
      persistNewsBriefing,
    });
  }

  /**
   * [Antigravity-Comment]
   * 1시간 단위 심층 분석 진입점 (3중 무중단 Fallback)
   * - 1순위: Gemini Pro (`callGeminiApiWithDefense(..., 'PRO')` -> `GEMINI_PRO_60M`, `fallbackLevel: 1`)
   * - 2순위: 맥북 프로 로컬 Ollama (`qwen3-news` -> `OLLAMA_QWEN3_60M_FALLBACK`, `fallbackLevel: 2`)
   * - 3순위: 직전 유효 캐시 또는 순수 퀀트 알고리즘(`NEUTRAL_BOX`) 안전 모드 (`fallbackLevel: 3`)
   * - 부수효과: 프로바이더별 메트릭 기록 및 DB(`ai_trade_decisions`, `system_settings`, `ai_news_briefings`) 저장
   * @param {Object} [options={}] - 실행 옵션 (`db`, `newsItems`, `marketSnapshot`, `fact`, `skipGeminiPro`, `useLocalOllama`, `keepAlive`, `persistNewsBriefing` 등)
   * @returns {Promise<Object>} 정규화된 60분 심층 시장 분석 결과
   */
export async function run60MinProMarketAnalysisImpl(options = {}) {
    const db = options.db || (typeof this.getDb === 'function' ? this.getDb() : null);
    const recentNews = Array.isArray(options.newsItems)
      ? options.newsItems
      : this.loadRecentNewsFromDb(db, 20);
    const marketSnapshot = options.marketSnapshot || this.buildMarketSnapshotFromDb(db, options.fact);
    const useLocalOllama = options.useLocalOllama !== undefined
      ? Boolean(options.useLocalOllama)
      : (env.USE_LOCAL_OLLAMA_NEWS === true);
    const persistNewsBriefing = options.persistNewsBriefing !== false;

    // 1순위: Gemini Pro 심층 분석
    if (!options.skipGeminiPro) {
      const t0 = Date.now();
      try {
        const proPrompt = build30MinNewsRegimePrompt(recentNews, marketSnapshot);
        const geminiRes = await this.callGeminiApiWithDefense(proPrompt, 'PRO');
        if (geminiRes && geminiRes.success && geminiRes.parsed) {
          const latencyMs = Date.now() - t0;
          metricsCollector.recordLlmCall('gemini', { success: true, latencyMs });
          const parsed = geminiRes.parsed;
          const normalized = normalize30MinRegimeJson(parsed, 'Gemini Pro 1시간 거시·심층 시장 분석 완료');
          const proPayload = {
            provider: 'GEMINI_PRO',
            model: geminiRes.usedModel || GEMINI_PRO_MODELS[0],
            latencyMs,
            ...normalized,
          };
          const saved = this.saveMarketAnalysisToDb(proPayload, {
            db,
            newsItems: recentNews,
            fact: options.fact,
            modelType: 'PRO',
            modelTier: 'GEMINI_PRO_60M',
            persistNewsBriefing,
          });
          return {
            ...proPayload,
            modelType: 'PRO',
            modelTier: 'GEMINI_PRO_60M',
            fallbackLevel: 1,
            saved,
          };
        }
        metricsCollector.recordLlmCall('gemini', { success: false, latencyMs: Date.now() - t0 });
      } catch (proErr) {
        metricsCollector.recordLlmCall('gemini', { success: false, latencyMs: Date.now() - t0 });
        console.warn(`[OllamaFallback] Gemini Pro 1시간 심층 분석 실패 -> 로컬 Ollama(qwen3-news) 백업 전환 (${proErr?.message || proErr})`);
      }
    }

    // 2순위: 맥북 프로 로컬 Ollama(qwen3-news) 60분 Pro 백업
    if (useLocalOllama) {
      const t1 = Date.now();
      try {
        const ollamaCallOptions = options.keepAlive !== undefined ? { keepAlive: options.keepAlive } : {};
        const ollamaRes = await callLocalOllamaNewsAnalyzer(recentNews, marketSnapshot, ollamaCallOptions);
        metricsCollector.recordLlmCall('ollama', { success: true, latencyMs: ollamaRes.latencyMs || (Date.now() - t1) });
        const saved = this.saveMarketAnalysisToDb(ollamaRes, {
          db,
          newsItems: recentNews,
          fact: options.fact,
          modelType: 'PRO',
          modelTier: 'OLLAMA_QWEN3_60M_FALLBACK',
          persistNewsBriefing,
        });
        return {
          ...ollamaRes,
          modelType: 'PRO',
          modelTier: 'OLLAMA_QWEN3_60M_FALLBACK',
          fallbackLevel: 2,
          saved,
        };
      } catch (ollamaErr) {
        metricsCollector.recordLlmCall('ollama', { success: false, latencyMs: Date.now() - t1 });
        console.warn(`[OllamaFallback] 1시간 Pro 로컬 Ollama 백업도 실패 -> 3순위 순수 퀀트 안전 모드 전환 (${ollamaErr?.message || ollamaErr})`);
      }
    }

    // 3순위: 직전 유효 캐시 또는 순수 퀀트(NEUTRAL_BOX) 안전 모드
    metricsCollector.recordLlmCall('tier3', { success: true, latencyMs: 0 });
    return this.applyTier3SafeModeFallback({
      db,
      newsItems: recentNews,
      fact: options.fact,
      candidates: options.candidates,
      quotes: options.quotes,
      bots: options.bots,
      modelType: 'PRO',
      persistNewsBriefing,
    });
  }
