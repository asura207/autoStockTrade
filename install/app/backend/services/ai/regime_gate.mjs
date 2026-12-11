/**
 * 시장 레짐(Soft Regime Routing) 및 뉴스 촉매(Catalyst) 신규 진입 게이트 평가기
 */
import { getDb } from "../../db/index.mjs";
import { STOCK_KEYWORDS, normalizeMarketRegime } from "../../common/llm_decision_service.mjs";
import { getBotStrategyFamily } from "../../common/quant_algorithms.mjs";
import { llmDecisionService } from "./constants.mjs";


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

