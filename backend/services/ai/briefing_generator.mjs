/**
 * Gemini 30분 Flash / 60분 Pro 시황 브리핑 생성·저장·캐시 연장·SSE 스트리밍 구현체
 */
import { getDb } from "../../db/index.mjs";
import { env } from "../../config/env.mjs";
import { parseGeminiRetryInfo } from "../../common/llm_decision_service.mjs";
import { getCorsHeaders } from "../../common/auth_session.mjs";
import { metricsCollector } from "../../common/metrics_collector.mjs";
import { dashboardEventBus } from "../../common/event_bus.mjs";
import {
  llmDecisionService,
  GEMINI_FLASH_MODEL_CHAIN,
  GEMINI_PRO_MODEL_CHAIN,
  GEMINI_MODEL_FALLBACK_CHAIN,
} from "./constants.mjs";

  /**
   * [Antigravity-Comment]
   * 3.2 Gemini Flash 단기 시황 브리핑용 프롬프트 템플릿을 조립한다.
   * 수집된 실시간 팩트 데이터(`fact`)를 6개 항목으로 주입하고 3섹션 마크다운 응답 포맷을 강제한다.
   *
   * @param {object} fact - `collectRealTimeFactData()` 반환 객체
   * @returns {string} Gemini API `contents[0].parts[0].text`로 전달할 완성 프롬프트
   */
export function buildAnalysisPromptImpl(fact) {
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
export function buildFallbackMarkdownReportImpl(fact) {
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
export function insertBriefingRowsImpl(db, { provider = 'gemini', model, fact, triggerType, briefingText, analysisType = 'FLASH_30M', nowStr }) {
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
export function insertBriefingRecordImpl(db, { provider = 'gemini', model, fact, triggerType, briefingText, analysisType = 'FLASH_30M' }) {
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
export function extendCachedBriefingImpl(db, { modelType = 'FLASH', slotLabel = '', skipReason = '', fact = null } = {}) {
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
export async function generateAiMarketAnalysisImpl({ triggerType = 'MANUAL', slotKey = '' } = {}) {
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
export async function generateAiDeepAnalysisImpl({ triggerType = 'AUTO', slotKey = '' } = {}) {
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
export function buildDeepAnalysisPromptImpl(fact) {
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
export function buildFallbackDeepMarkdownReportImpl(fact) {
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
export async function generateAiMarketAnalysisStreamImpl(req, res) {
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

