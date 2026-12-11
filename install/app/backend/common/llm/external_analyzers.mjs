/**
 * 로컬 Ollama(qwen3-news) 및 OpenAI 호환 백업 LLM 30분 시황 분석 클라이언트
 */
import { env, normalizeOllamaKeepAlive } from "../../config/env.mjs";
import { metricsCollector } from "../metrics_collector.mjs";
import {
  normalizeMarketRegime,
  normalizeTickerSymbol,
  cleanDecisionText,
  formatKstDateTime,
  getDefaultAllowedFamiliesForRegime,
  getDefaultMultiplierForRegime,
} from "./regime_normalizer.mjs";

/**
 * [Antigravity-Comment] 최근 30분 한·미 뉴스와 주요 지수 등락률을 바탕으로 Ollama/Backup/30분 Flash 공용 JSON 분석 프롬프트를 생성합니다.
 * - 토큰 절약을 위해 뉴스는 최대 12건, 각 요약문은 최대 150자로 절사합니다.
 * - 뉴스 출처/키워드/영문 여부에 따라 `[미국]` 또는 `[국내]` 태그를 자동 부착합니다.
 * @param {Array<Object>} [newsList=[]] - 최근 수집된 뉴스 목록
 * @param {Object} [marketContext={}] - KOSPI/KOSDAQ/S&P500/NASDAQ 등락률 요약 객체
 * @returns {string} LLM에 전달할 사용자 프롬프트
 */
export function build30MinNewsRegimePrompt(newsList = [], marketContext = {}) {
  const compactNewsText = (Array.isArray(newsList) ? newsList : [])
    .slice(0, 12)
    .map((n, idx) => {
      const title = String(n.title || '').trim();
      const sourceOrKw = `${n.source || ''} ${n.keywords || ''}`;
      // 미국 시장 뉴스 여부 휴리스틱: 명시적 market='US', 영문 금융 키워드, 또는 순수 ASCII 제목
      const marketTag =
        n.market === 'US' ||
        /MarketWatch|Google News|미국|나스닥|뉴욕|S&P|NASDAQ|NYSE|NVDA|AAPL|TSLA|MSFT/i.test(`${title} ${sourceOrKw}`) ||
        /^[A-Za-z0-9\s.,'"-:;!?%&()$]+$/.test(title)
          ? '미국'
          : '국내';
      const snippet = String(n.summary || n.description || '').replace(/\s+/g, ' ').trim().slice(0, 150);
      return `${idx + 1}. [${marketTag}] ${title}${snippet ? ` - ${snippet}` : ''}`;
    })
    .join('\n');

  const kospiPct = marketContext.kospiChangePct ?? marketContext.kr20Diff ?? 'N/A';
  const kosdaqPct = marketContext.kosdaqChangePct ?? 'N/A';
  const sp500Pct = marketContext.sp500ChangePct ?? 'N/A';
  const nasdaqPct = marketContext.nasdaqChangePct ?? marketContext.usChangePct ?? marketContext.us20Diff ?? 'N/A';

  return `다음 최근 30분 한·미 증시 뉴스와 지수 현황을 분석해 반드시 지정된 JSON 스키마로만 응답하라.

[현재 지수 요약]
- KOSPI: ${kospiPct}% | KOSDAQ: ${kosdaqPct}%
- S&P500: ${sp500Pct}% | NASDAQ: ${nasdaqPct}%

[최근 30분 주요 뉴스]
${compactNewsText || '특이 신규 속보 없음 (보합세)'}

[출력 JSON 스키마]
{
  "market_regime": "BULLISH_MOMENTUM | NEUTRAL_BOX | BEARISH_DEFENSE",
  "confidence": 0~100 사이의 정수,
  "sentiment_score": -100~100 사이의 정수,
  "avoid_tickers": ["악재가 발생한 한국 6자리 종목코드(예: 005930) 또는 미국 영문 티커(예: NVDA)"],
  "focus_sectors": ["수혜/강세 섹터 최대 3개"],
  "summary": "한·미 증시 핵심 흐름 및 리스크 1~2문장 한국어 요약"
}`;
}

/**
 * [Antigravity-Comment] 30분/60분 뉴스 레짐 LLM JSON 응답을 안전하게 정규화 및 범위 클램핑합니다.
 * - `confidence`: 0~100 정수 (누락·비수치 시 65)
 * - `sentiment_score`: -100~100 정수 (누락·비수치 시 0)
 * - `avoid_tickers`: `normalizeTickerSymbol()`로 정규화 및 중복 제거
 * - `focus_sectors`: `focus_sectors` 또는 `hot_sectors`에서 최대 3개 추출
 * @param {Object} [parsed={}] - LLM이 반환한 파싱된 JSON 객체
 * @param {string} [fallbackSummary='30분 한·미 뉴스 분석 완료'] - 요약 누락 시 대체 문구
 * @returns {Object} 정규화된 시장 레짐 분석 결과
 */
export function normalize30MinRegimeJson(parsed = {}, fallbackSummary = '30분 한·미 뉴스 분석 완료') {
  const allowedRegimes = ['BULLISH_MOMENTUM', 'NEUTRAL_BOX', 'BEARISH_DEFENSE'];
  const rawRegime = String(parsed?.market_regime || '').toUpperCase().trim();
  const marketRegime = allowedRegimes.includes(rawRegime)
    ? rawRegime
    : normalizeMarketRegime(rawRegime);
  // 30분 뉴스 분석 응답에서는 FALLBACK_PURE_QUANT를 중립 레짐으로 치환
  const resolvedRegime = marketRegime === 'FALLBACK_PURE_QUANT' ? 'NEUTRAL_BOX' : marketRegime;

  const rawConf = Number(parsed?.confidence);
  const confidence = Number.isFinite(rawConf)
    ? Math.min(100, Math.max(0, Math.round(rawConf)))
    : 65;

  const rawSent = Number(parsed?.sentiment_score);
  const sentimentScore = Number.isFinite(rawSent)
    ? Math.min(100, Math.max(-100, Math.round(rawSent)))
    : 0;

  const rawAvoid = Array.isArray(parsed?.avoid_tickers) ? parsed.avoid_tickers : [];
  const avoidTickers = Array.from(
    new Set(rawAvoid.map((t) => normalizeTickerSymbol(t)).filter(Boolean))
  );

  const rawSectors = Array.isArray(parsed?.focus_sectors)
    ? parsed.focus_sectors
    : (Array.isArray(parsed?.hot_sectors) ? parsed.hot_sectors : []);
  const focusSectors = rawSectors
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, 3);

  const summary = String(parsed?.summary || parsed?.marketBriefing || fallbackSummary).trim();

  return {
    market_regime: resolvedRegime,
    confidence,
    sentiment_score: sentimentScore,
    avoid_tickers: avoidTickers,
    focus_sectors: focusSectors,
    summary: summary || fallbackSummary,
  };
}

/**
 * [Antigravity-Comment]
 * 맥북 프로 로컬 Ollama(qwen3-news) API(`/api/chat`)를 호출하여 최근 30분 한·미 뉴스 감성 및 시장 레짐을 JSON으로 분석합니다.
 * - `think: false`로 Qwen3 추론 태그 생성을 끄고 `format: 'json'`으로 응답 지연을 최소화합니다.
 * - 응답에 잔존할 수 있는 `<think>...</think>` 및 마크다운 코드펜스를 제거한 뒤 JSON 파싱 및 정규화를 수행합니다.
 * @param {Array<Object>} [newsList=[]] - 최근 수집 뉴스 목록
 * @param {Object} [marketContext={}] - 시장 지수 스냅샷
 * @param {Object} [options={}] - `timeoutMs`(기본 25000ms), `keepAlive` 오버라이드 옵션
 * @returns {Promise<Object>} `provider: 'OLLAMA_LOCAL'`, `latencyMs`, `analyzedAt`, `analyzedAtKst` 및 정규화된 레짐 필드
 * @throws {Error} HTTP 오류, 타임아웃 또는 JSON 파싱 실패 시 예외 발생 (상위에서 Gemini 백업으로 폴백)
 */
export async function callLocalOllamaNewsAnalyzer(newsList = [], marketContext = {}, options = {}) {
  const baseUrl = String(env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '');
  const modelName = env.OLLAMA_NEWS_MODEL || 'qwen3-news';
  const timeoutMs = Number(options.timeoutMs || env.OLLAMA_TIMEOUT_MS || 25000);
  const keepAlive = options.keepAlive !== undefined
    ? normalizeOllamaKeepAlive(options.keepAlive, env.OLLAMA_KEEP_ALIVE)
    : env.OLLAMA_KEEP_ALIVE;
  const userPrompt = build30MinNewsRegimePrompt(newsList, marketContext);

  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model: modelName,
      stream: false,
      think: false, // Qwen3 내부 <think> 비활성화 (속도 3~4배 향상)
      format: 'json', // 엄격한 JSON 출력 강제
      keep_alive: keepAlive, // 서버 전역 설정 없이 요청마다 메모리 상주 유지 시간 지정
      messages: [
        { role: 'user', content: userPrompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const rawContent = String(data?.message?.content || data?.response || '');
  // 혹시라도 포함된 <think> 블록과 마크다운 ```json 코드블록 래퍼를 제거
  const cleanedJsonStr = rawContent
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const parsed = JSON.parse(cleanedJsonStr);
  const normalized = normalize30MinRegimeJson(parsed, '로컬 Ollama 30분 한·미 뉴스 분석 완료');

  const finishedAt = new Date();
  return {
    provider: 'OLLAMA_LOCAL',
    model: modelName,
    latencyMs: finishedAt.getTime() - startedAt,
    analyzedAt: finishedAt.toISOString(),
    analyzedAtKst: formatKstDateTime(finishedAt),
    ...normalized,
  };
}

/**
 * [Antigravity-Comment]
 * Tier 2.5 OpenAI-Compatible 백업 LLM 분석기 (NVIDIA NIM / Groq / OpenRouter / Custom OpenAI 호환 API)
 * - JSON 스키마 강제(`response_format: { type: 'json_object' }`), 15초 기본 타임아웃, 티커 정규화, API 키 평문 로깅 차단을 적용합니다.
 * - 호출 성공/실패 여부 및 지연시간을 `metricsCollector.recordLlmCall('backup', ...)`에 기록합니다.
 * @param {Array<Object>} [newsList=[]] - 최근 뉴스 목록
 * @param {Object} [marketContext={}] - 시장 지수 스냅샷
 * @param {Object} [options={}] - `provider`, `baseUrl`, `apiKey`, `model`, `timeoutMs` 오버라이드 옵션
 * @returns {Promise<Object>} 정규화된 백업 LLM 시장 레짐 분석 결과
 * @throws {Error} 미설정(`BACKUP_LLM_NOT_CONFIGURED`), HTTP 오류 또는 파싱 실패 시 예외 발생
 */
export async function callOpenAICompatibleAnalyzer(newsList = [], marketContext = {}, options = {}) {
  const provider = String(options.provider || env.BACKUP_LLM_PROVIDER || 'none').trim().toLowerCase();
  const baseUrl = String(options.baseUrl || env.BACKUP_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(options.apiKey || env.BACKUP_LLM_API_KEY || '').trim();
  const modelName = String(options.model || env.BACKUP_LLM_MODEL || 'gpt-4o-mini').trim();
  const timeoutMs = Number(options.timeoutMs || env.BACKUP_LLM_TIMEOUT_MS || 15000);

  if (provider === 'none' || !baseUrl || !apiKey) {
    throw new Error('BACKUP_LLM_NOT_CONFIGURED');
  }

  // baseUrl에 이미 `/chat/completions`가 포함된 경우 중복 결합 방지
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const userPrompt = build30MinNewsRegimePrompt(newsList, marketContext);
  const startedAt = Date.now();

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model: modelName,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You are a Korean/US quantitative macro analyst. Always reply with a strict JSON object matching the requested schema.',
          },
          { role: 'user', content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`BackupLLM(${provider}) HTTP ${res.status}: ${errText.slice(0, 180)}`);
    }

    const data = await res.json();
    const rawContent = String(
      data?.choices?.[0]?.message?.content ||
      data?.message?.content ||
      ''
    );
    const cleanedJsonStr = rawContent
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    const parsed = JSON.parse(cleanedJsonStr);
    const normalized = normalize30MinRegimeJson(parsed, `백업 LLM(${provider}) 30분 한·미 뉴스 분석 완료`);

    const finishedAt = new Date();
    const latencyMs = finishedAt.getTime() - startedAt;
    metricsCollector.recordLlmCall('backup', { success: true, latencyMs });
    return {
      provider: `BACKUP_${provider.toUpperCase()}`,
      model: modelName,
      latencyMs,
      analyzedAt: finishedAt.toISOString(),
      analyzedAtKst: formatKstDateTime(finishedAt),
      ...normalized,
    };
  } catch (err) {
    metricsCollector.recordLlmCall('backup', { success: false, latencyMs: Date.now() - startedAt });
    throw err;
  }
}

