/**
 * 하이브리드 LLM + 퀀트 시그널 결합 평가 및 순수 퀀트 폴백 평가기
 */
import { getDb } from "../../db/index.mjs";
import { ALL_CANDIDATE_STOCKS } from "../market_service.mjs";
import { evaluatePureQuantAlgorithm } from "../../common/quant_algorithms.mjs";

export function evaluateWithHybridLLMImpl(candidates = ALL_CANDIDATE_STOCKS, { db = getDb(), isCircuitOpen = false, nowMs = Date.now() } = {}) {
    if (!db) return [];

    try {
      // 1. DB에서 유효 TTL 내 최신 Flash(90분) 및 Pro(150분) 결정 조회 (만료된 과거 BUY 및 기준 시각 이후 미래 결정 누수 방지)
      const nowIso = new Date(nowMs).toISOString();
      const flashCutoffIso = new Date(nowMs - 90 * 60 * 1000).toISOString();
      const proCutoffIso = new Date(nowMs - 150 * 60 * 1000).toISOString();
      let latestMarketRegimeRow = null;
      try {
        latestMarketRegimeRow = db.prepare(`
          SELECT market_regime, created_at FROM ai_trade_decisions
          WHERE symbol = 'MARKET' AND created_at <= ?
          ORDER BY id DESC LIMIT 1
        `).get(nowIso) || null;
      } catch (_) {}
      // [Antigravity-Comment] 최신 시장 레짐이 약세 방어(BEARISH_DEFENSE)로 전환된 경우, 전환 시점 이전의 과거 BUY 판단은 모두 HOLD로 무효화
      const bearishMarketTs = latestMarketRegimeRow && String(latestMarketRegimeRow.market_regime || '').toUpperCase() === 'BEARISH_DEFENSE'
        ? Date.parse(latestMarketRegimeRow.created_at || '')
        : NaN;
      const sanitizeStaleBuy = (rows) => {
        if (!Number.isFinite(bearishMarketTs)) return rows;
        return rows.map((r) => {
          const rowTs = Date.parse(r.created_at || '');
          if (String(r.action || '').toUpperCase() === 'BUY' && Number.isFinite(rowTs) && rowTs <= bearishMarketTs) {
            return {
              ...r,
              action: 'HOLD',
              reasoning: `[만료 BUY 무효화: 최신 BEARISH_DEFENSE 레짐 전환] ${r.reasoning || ''}`,
            };
          }
          return r;
        });
      };

      let flashRows = [];
      let proRows = [];
      try {
        flashRows = sanitizeStaleBuy(db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE model_type = 'FLASH'
            AND symbol != 'MARKET'
            AND created_at >= ?
            AND created_at <= ?
            AND id IN (
              SELECT MAX(id) FROM ai_trade_decisions
              WHERE model_type = 'FLASH' AND symbol != 'MARKET' AND created_at >= ? AND created_at <= ?
              GROUP BY symbol
            )
        `).all(flashCutoffIso, nowIso, flashCutoffIso, nowIso) || []);
      } catch (e) {}

      try {
        proRows = sanitizeStaleBuy(db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE model_type = 'PRO'
            AND symbol != 'MARKET'
            AND created_at >= ?
            AND created_at <= ?
            AND id IN (
              SELECT MAX(id) FROM ai_trade_decisions
              WHERE model_type = 'PRO' AND symbol != 'MARKET' AND created_at >= ? AND created_at <= ?
              GROUP BY symbol
            )
        `).all(proCutoffIso, nowIso, proCutoffIso, nowIso) || []);
      } catch (e) {}

      const targetList = Array.isArray(candidates) && candidates.length > 0
        ? candidates
        : ALL_CANDIDATE_STOCKS;

      // 아직 model_type 구분이 축적되지 않은 초기 상태 시 전체 레코드 폴백 (TTL 내)
      if (flashRows.length === 0 && proRows.length === 0) {
        try {
          const fallbackRows = sanitizeStaleBuy(db.prepare(`
            SELECT * FROM ai_trade_decisions
            WHERE symbol != 'MARKET'
              AND created_at >= ?
              AND created_at <= ?
              AND id IN (
                SELECT MAX(id) FROM ai_trade_decisions
                WHERE symbol != 'MARKET' AND created_at >= ? AND created_at <= ?
                GROUP BY symbol
              )
          `).all(proCutoffIso, nowIso, proCutoffIso, nowIso) || []);
          flashRows = fallbackRows;
          proRows = fallbackRows;
        } catch (e) {}
      }

      // 로컬 Ollama(symbol='MARKET' 단독 저장) 구동 시:
      // 1) 한쪽 모델만 종목 행이 있고 다른 쪽은 MARKET 행만 있으면 avoid_tickers만 방어적 SELL로 보강 (허위 자기복제 CONSENSUS 원천 차단)
      // 2) 두 모델 모두 종목 행이 없고 MARKET 행만 유효 TTL 내에 존재하면 MARKET 레짐/avoid_tickers 기반으로 종목 행 합성 (NO_DATA_HOLD 마비 방지)
      const buildRowsFromMarketRow = (marketRow, onlyAvoidTickers = false) => {
        if (!marketRow) return [];
        let avoidSet = new Set();
        try {
          const parsedAvoid = JSON.parse(marketRow.avoid_tickers_json || '[]');
          if (Array.isArray(parsedAvoid)) {
            avoidSet = new Set(parsedAvoid.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean));
          }
        } catch (_) {}
        const synthesized = [];
        for (const t of targetList) {
          const sym = String(t.code || t.symbol || '').trim().toUpperCase();
          if (!sym) continue;
          const isAvoid = avoidSet.has(sym);
          if (onlyAvoidTickers && !isAvoid) continue;
          synthesized.push({
            ...marketRow,
            symbol: sym,
            stock_name: t.name || t.stock_name || sym,
            market: t.market || (sym.length === 6 && /^\d+$/.test(sym) ? 'KR' : 'US'),
            action: isAvoid ? 'SELL' : 'HOLD',
            confidence: Number(marketRow.confidence || 65),
            sentiment_score: isAvoid ? Math.min(-5, Number(marketRow.sentiment_score || -5)) : Number(marketRow.sentiment_score || 0),
            reasoning: isAvoid
              ? `[${marketRow.model_tier || marketRow.model_type} 악재 회피(avoid_tickers) 지정] ${marketRow.reasoning || ''}`
              : `[${marketRow.model_tier || marketRow.model_type} 시장 종합(${marketRow.market_regime || 'NEUTRAL_BOX'})] ${marketRow.reasoning || ''}`,
          });
        }
        return synthesized;
      };

      const bothStockRowsEmpty = flashRows.length === 0 && proRows.length === 0;
      if (flashRows.length === 0) {
        try {
          const flashMarketRow = db.prepare(`
            SELECT * FROM ai_trade_decisions
            WHERE model_type = 'FLASH' AND symbol = 'MARKET' AND created_at >= ? AND created_at <= ?
            ORDER BY id DESC LIMIT 1
          `).get(flashCutoffIso, nowIso);
          if (flashMarketRow) {
            flashRows = buildRowsFromMarketRow(flashMarketRow, !bothStockRowsEmpty);
          }
        } catch (_) {}
      }
      if (proRows.length === 0) {
        try {
          const proMarketRow = db.prepare(`
            SELECT * FROM ai_trade_decisions
            WHERE model_type = 'PRO' AND symbol = 'MARKET' AND created_at >= ? AND created_at <= ?
            ORDER BY id DESC LIMIT 1
          `).get(proCutoffIso, nowIso);
          if (proMarketRow) {
            proRows = buildRowsFromMarketRow(proMarketRow, !bothStockRowsEmpty);
          }
        } catch (_) {}
      }

      // 서킷 브레이커 OPEN 상태이거나 DB에 유효 결정이 전무한 경우 순수 퀀트 Fallback 모드 시그널 반환
      const isFallback = isCircuitOpen || (flashRows.length === 0 && proRows.length === 0);

      const flashMap = new Map(flashRows.map((r) => [r.symbol, r]));
      const proMap = new Map(proRows.map((r) => [r.symbol, r]));

      const hybridDecisions = targetList.map((target) => {
        const code = target.code || target.symbol;
        const name = target.name || target.stock_name || code;
        const market = target.market || (code.length === 6 && /^\d+$/.test(code) ? 'KR' : 'US');
        const isFractional = target.isFractional !== undefined ? !!target.isFractional : market === 'US';

        const flash = flashMap.get(code) || null;
        const pro = proMap.get(code) || null;

        // 서킷 브레이커 OPEN 또는 데이터 부재 시 순수 퀀트 Fallback 모드 객체 생성
        if (isFallback || (!flash && !pro)) {
          return {
            symbol: code,
            name,
            market,
            action: 'HOLD', // LLM 신호 자체는 관망이나 fallbackMode = true로 실전 엔진에 순수 퀀트 분기 유도
            confidence: 50,
            sentimentScore: 0,
            reasoning: isCircuitOpen
              ? '🛡️ LLM 서킷 브레이커(OPEN) 발동으로 순수 퀀트 알고리즘 50% 분할 매매 Fallback 모드가 적용됩니다.'
              : 'Flash 및 Pro 분석 데이터 수집 대기 중 (보수적 관망)',
            related_news: '',
            consensusType: isCircuitOpen ? 'CIRCUIT_OPEN_FALLBACK' : 'NO_DATA_HOLD',
            isFractional,
            fallbackMode: true,
            flashDecision: null,
            proDecision: null,
            evaluatedAt: new Date().toISOString(),
          };
        }

        // 한쪽만 있는 경우 해당 모델 기준으로 안전 할인 적용
        // [Antigravity-Comment] 단일 모델만 유효할 때는 교차 검증 부재를 반영해 확신도에서 5점을 차감(하한 40)
        if (flash && !pro) {
          return {
            symbol: code,
            name,
            market,
            action: flash.action,
            confidence: Math.max(40, Number(flash.confidence || 50) - 5),
            sentimentScore: Number(flash.sentiment_score || 0),
            reasoning: `[Flash 30분 단독 시그널 | Pro 대기] ${flash.reasoning || ''}`,
            related_news: flash.related_news || '',
            consensusType: 'FLASH_ONLY',
            isFractional,
            fallbackMode: false,
            flashDecision: flash,
            proDecision: null,
            evaluatedAt: new Date().toISOString(),
          };
        }

        if (!flash && pro) {
          return {
            symbol: code,
            name,
            market,
            action: pro.action,
            confidence: Math.max(40, Number(pro.confidence || 50) - 5),
            sentimentScore: Number(pro.sentiment_score || 0),
            reasoning: `[Pro 1시간 심층 단독 시그널 | Flash 대기] ${pro.reasoning || ''}`,
            related_news: pro.related_news || '',
            consensusType: 'PRO_ONLY',
            isFractional,
            fallbackMode: false,
            flashDecision: null,
            proDecision: pro,
            evaluatedAt: new Date().toISOString(),
          };
        }

        const flashAction = String(flash.action || 'HOLD').toUpperCase();
        const proAction = String(pro.action || 'HOLD').toUpperCase();
        const flashConf = Number(flash.confidence || 50);
        const proConf = Number(pro.confidence || 50);
        const flashSent = Number(flash.sentiment_score || 0);
        const proSent = Number(pro.sentiment_score || 0);

        let finalAction = 'HOLD';
        let hybridConfidence = 50;
        let hybridSentiment = 0;
        let consensusType = 'NEUTRAL_HOLD';
        let reasoning = '';
        const relatedNews = flash.related_news || pro.related_news || '';

        // =========================================================================
        // [1] 방어적 긴급 매도 (Defensive SELL - 자본 보호 최우선 합집합 원칙)
        // =========================================================================
        if (flashAction === 'SELL' && proAction === 'SELL') {
          finalAction = 'SELL';
          hybridConfidence = Math.min(100, Math.max(flashConf, proConf) + 5);
          hybridSentiment = Math.min(flashSent, proSent);
          consensusType = 'CONSENSUS_SELL';
          reasoning = `🚨 [Flash 30분 속보 악재 ⨉ Pro 1시간 거시 추세 이탈 만장일치 매도] Flash: ${flash.reasoning} | Pro: ${pro.reasoning}`;
        } else if (flashAction === 'SELL' && proAction !== 'SELL') {
          // [Antigravity-Comment] 단기 악재 주도 매도: Flash 가중치 70% + Pro 30%, 최소 확신도 65 보장
          finalAction = 'SELL';
          hybridConfidence = Math.max(65, Math.round(flashConf * 0.7 + proConf * 0.3));
          hybridSentiment = Math.min(flashSent, -3.0);
          consensusType = 'FLASH_DEFENSIVE_SELL';
          reasoning = `⚡ [Flash 30분 단기 악재 긴급 매도 권고] ${flash.reasoning} (Pro 심층 의견: ${proAction}, 중기 이평선 지지 여부와 별개로 단기 악재 리스크 선제 차단)`;
        } else if (proAction === 'SELL' && flashAction !== 'SELL') {
          // [Antigravity-Comment] 중기 거시 추세 붕괴 매도: Pro 가중치 75% + Flash 25%, 최소 확신도 65 보장
          finalAction = 'SELL';
          hybridConfidence = Math.max(65, Math.round(proConf * 0.75 + flashConf * 0.25));
          hybridSentiment = Math.min(proSent, -3.0);
          consensusType = 'PRO_MACRO_SELL';
          reasoning = `🏛️ [Pro 1시간 거시 퀀트 추세 붕괴 매도 권고] ${pro.reasoning} (Flash 단기 의견: ${flashAction}, 단기 반등 소음 배제 및 중기 리스크 방어 청산)`;
        }
        // =========================================================================
        // [2] 보수적 교집합 매수 (Conservative Consensus BUY - 만장일치 우선 원칙)
        // =========================================================================
        else if (flashAction === 'BUY' && proAction === 'BUY') {
          // [Antigravity-Comment] 만장일치 매수: Pro 비중(55%)을 Flash(45%)보다 높게 반영하고 합의 보너스 +5 가산
          finalAction = 'BUY';
          hybridConfidence = Math.min(100, Math.round(flashConf * 0.45 + proConf * 0.55) + 5);
          hybridSentiment = parseFloat((flashSent * 0.4 + proSent * 0.6).toFixed(1));
          consensusType = 'CONSENSUS_BUY';
          reasoning = `💎 [Flash 30분 속보 호재 ⨉ Pro 1시간 거시 심층 퀀트 만장일치 매수] Flash: ${flash.reasoning} | Pro: ${pro.reasoning}`;
        }
        // =========================================================================
        // [3] 의견 엇갈림 (Divergence - 한쪽 BUY, 다른쪽 HOLD)
        // =========================================================================
        else if (flashAction === 'BUY' && proAction === 'HOLD') {
          finalAction = 'HOLD';
          hybridConfidence = Math.round(flashConf * 0.4 + proConf * 0.6);
          hybridSentiment = parseFloat((flashSent * 0.4 + proSent * 0.6).toFixed(1));
          consensusType = 'FLASH_ALONE_HOLD';
          reasoning = `⚠️ [단기 호재 vs 거시 관망 엇갈림] Flash 30분 속보 호재(확신도 ${flashConf}%)가 포착되었으나, Pro 1시간 심층 분석(확신도 ${proConf}%)이 거시 관망(HOLD)을 권고하여 보수적 자본 보호를 위해 신규 매수를 유보하고 관망(HOLD)합니다.`;
        } else if (proAction === 'BUY' && flashAction === 'HOLD') {
          finalAction = 'HOLD';
          hybridConfidence = Math.round(proConf * 0.55 + flashConf * 0.45);
          hybridSentiment = parseFloat((proSent * 0.6 + flashSent * 0.4).toFixed(1));
          consensusType = 'PRO_ALONE_HOLD';
          reasoning = `⏳ [거시 유망 vs 단기 수급 미확인 엇갈림] Pro 1시간 심층 퀀트(확신도 ${proConf}%)는 중기 상승 추세를 지지하나, Flash 30분 단기 수급 모멘텀(확신도 ${flashConf}%)이 미확인 상태이므로 안전한 분할 타점 형성을 위해 관망(HOLD)합니다.`;
        }
        // =========================================================================
        // [4] 둘 다 HOLD (Neutral HOLD)
        // =========================================================================
        else {
          finalAction = 'HOLD';
          hybridConfidence = Math.round(flashConf * 0.5 + proConf * 0.5);
          hybridSentiment = parseFloat(((flashSent + proSent) / 2).toFixed(1));
          consensusType = 'NEUTRAL_HOLD';
          reasoning = `⚖️ [방향성 탐색 중립 관망] Flash(30분)와 Pro(1시간) 양대 모델 모두 뚜렷한 모멘텀 없이 중립 지지선을 테스트 중이므로 관망(HOLD)을 유지합니다.`;
        }

        return {
          symbol: code,
          name,
          market,
          action: finalAction,
          confidence: hybridConfidence,
          sentimentScore: hybridSentiment,
          reasoning,
          related_news: relatedNews,
          consensusType,
          isFractional,
          fallbackMode: false,
          flashDecision: {
            action: flashAction,
            confidence: flashConf,
            sentimentScore: flashSent,
            reasoning: flash.reasoning || '',
          },
          proDecision: {
            action: proAction,
            confidence: proConf,
            sentimentScore: proSent,
            reasoning: pro.reasoning || '',
          },
          evaluatedAt: new Date().toISOString(),
        };
      });

      // 배열에 서킷 브레이커/Fallback 상태 속성 부착
      hybridDecisions.isCircuitOpen = !!isCircuitOpen;
      hybridDecisions.isFallback = isFallback;
      return hybridDecisions;
    } catch (err) {
      // [Antigravity-Comment] DB 조회나 파싱 중 예기치 않은 오류 시 전 종목 HOLD + ERROR_FALLBACK으로 안전 전환해 매매 중단 및 오매수 방지
      console.warn('[TradeService] evaluateWithHybridLLM 예외 발생 -> Fallback 모드 전환:', err.message);
      const fallbackList = ALL_CANDIDATE_STOCKS.map((stock) => ({
        symbol: stock.code,
        name: stock.name,
        market: stock.market,
        action: 'HOLD',
        confidence: 50,
        sentimentScore: 0,
        reasoning: `🛡️ 하이브리드 LLM 예외(${err.message})로 인해 순수 퀀트 Fallback 모드로 안전 전환됩니다.`,
        related_news: '',
        consensusType: 'ERROR_FALLBACK',
        isFractional: !!stock.isFractional,
        fallbackMode: true,
        evaluatedAt: new Date().toISOString(),
      }));
      fallbackList.isCircuitOpen = true;
      fallbackList.isFallback = true;
      return fallbackList;
    }
  }

  /**
   * [Antigravity-Comment]
   * [Fallback 전용] LLM 서킷 브레이커 차단(OPEN) 또는 예외 발생 시 순수 퀀트 모드 전환
   * - 실전 담당 봇(`is_real_running = 1`)의 `evaluatePureQuantAlgorithm()` 점수만으로 매매 판단
   * - `ACTION = pureAlgorithmResult.shouldBuy ? 'BUY' : 'HOLD'`
   * - 주문 금액은 평소 배정 예산의 50% 수준(`budgetMultiplier: 0.5`)으로 축소하여 리스크를 제한합니다.
   *
   * @param {Object} params - 퀀트 폴백 평가 파라미터
   * @param {Object} params.bot - 실행 대상 봇 레코드
   * @param {Array<Object>} [params.candidateQuotes=[]] - 후보 종목 현재가/지표 시세 배열
   * @param {number} [params.budgetMultiplier=0.5] - 기본 예산 대비 축소 승수 (기본 0.5 = 50%)
   * @returns {Array<Object>} 순수 퀀트 기반 매매 시그널 목록
   */
export function evaluatePureQuantFallbackImpl({ bot, candidateQuotes = [], budgetMultiplier = 0.5 }) {
    if (!bot || !Array.isArray(candidateQuotes) || candidateQuotes.length === 0) {
      return [];
    }

    return candidateQuotes.map((quote) => {
      const pureResult = evaluatePureQuantAlgorithm(bot, quote);
      const shouldBuy = Boolean(pureResult && pureResult.shouldBuy);
      const action = shouldBuy ? 'BUY' : 'HOLD';
      const confidence = pureResult?.score ? Number(pureResult.score) : (shouldBuy ? 80 : 35);
      const symbol = quote.code || quote.symbol;

      return {
        symbol,
        name: quote.name || symbol,
        market: quote.market || (symbol && symbol.length === 6 && /^\d+$/.test(symbol) ? 'KR' : 'US'),
        action,
        confidence,
        sentimentScore: 0,
        reasoning: `[🛡️순수퀀트 Fallback 모드 (예산 ${Math.round(budgetMultiplier * 100)}%)] ${pureResult?.reason || '순수 알고리즘 지표 판정'}`,
        related_news: '',
        consensusType: 'PURE_QUANT_FALLBACK',
        isFractional: quote.isFractional !== undefined ? !!quote.isFractional : quote.market === 'US',
        fallbackMode: true,
        budgetMultiplier,
        pureAlgorithmResult: pureResult,
        evaluatedAt: new Date().toISOString(),
      };
    });
  }
