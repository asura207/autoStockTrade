/**
 * [Antigravity-Comment]
 * @fileoverview LLM 기반 한·미 증시 시황 판단 및 퀀트 의사결정 인텔리전스 서비스 (llm_decision_service.mjs)
 *
 * [아키텍처 내 위치]
 * - 백엔드 공통 레이어(`backend/common`)에 속하며, 자동매매 스케줄러·매매 엔진·대시보드 API가 호출하는 핵심 AI 전략 엔진입니다.
 * - 시장 레짐(BULLISH_MOMENTUM / NEUTRAL_BOX / BEARISH_DEFENSE), 허용 전략군(BREAKOUT / TREND / REVERSION),
 *   포지션 비중 배율(regime_multiplier), 회피 종목(avoid_tickers), 종목별 BUY/HOLD/SELL 시그널을 산출합니다.
 *
 * [다중 티어 무중단 Fallback 아키텍처]
 * - 30분 Flash 분석: 1순위 로컬 Ollama(qwen3-news) -> 2순위 Gemini Flash -> 2.5순위 OpenAI 호환 백업 LLM -> 3순위 캐시/순수 퀀트 안전모드
 * - 60분 Pro 심층 분석: 1순위 Gemini Pro -> 2순위 로컬 Ollama(qwen3-news) -> 3순위 캐시/순수 퀀트 안전모드
 * - Gemini API 장애·429 할당량 소진 시 지수 백오프 및 Flash/Pro 독립 서킷 브레이커(CircuitBreaker)로 호출을 차단합니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../config/env.mjs`: Ollama/Backup LLM/Gemini 재시도 상한 환경변수 및 keep_alive 정규화 유틸
 * - `./notification_service.mjs`: 서킷 브레이커 OPEN(장애) 및 CLOSED(복구) 알림 발송
 * - `./quant_algorithms.mjs`: Tier 3 안전모드 폴백 시 순수 퀀트 매수 시그널 건수 산출
 * - `./metrics_collector.mjs`: LLM 프로바이더별 호출 성공/실패 및 지연시간(latencyMs) 메트릭 기록
 * - SQLite DB (`stock_news`, `bots`, `bot_positions`, `market_regime_filter`, `ai_trade_decisions`, `ai_news_briefings`, `system_settings`)
 */
import fs from 'fs';
import path from 'path';
import { env, normalizeOllamaKeepAlive } from '../config/env.mjs';
import { NotificationService } from './notification_service.mjs';
import { evaluatePureQuantAlgorithm } from './quant_algorithms.mjs';
import { metricsCollector } from './metrics_collector.mjs';

/**
 * [Antigravity-Comment] Gemini Flash 모델 폴백 체인 (30분 단위 단기·고속 시황 판단용)
 * - 앞 순위 모델이 429/503/404 등으로 실패할 경우 순차적으로 다음 후보 모델을 호출합니다.
 * - 순서 변경 시 1순위 기본 모델 및 비용/속도 특성이 달라집니다.
 */
export const GEMINI_FLASH_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.8-flash',
];

/**
 * [Antigravity-Comment] Gemini Pro 모델 폴백 체인 (1시간 단위 거시·심층 추론용)
 * - 할당량 소진 방어를 위해 경량 Flash 후보를 앞단에 두고 심층 Pro 모델을 후순위로 배치한 체인입니다.
 */
export const GEMINI_PRO_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-pro-latest',
  'gemini-3.1-pro-preview',
];

/**
 * [Antigravity-Comment] 종목코드/티커별 뉴스 키워드 매핑 사전
 * - LLM 미설정 또는 장애 시 `generateFallbackDecisions()`가 최근 뉴스 30건 중 종목과 연관된 기사를 탐색할 때 사용됩니다.
 * - 키: 정규화된 종목코드(한국 6자리 또는 미국 영문 티커), 값: 기사 제목·요약·키워드 매칭용 문자열 배열
 */
export const STOCK_KEYWORDS = {
  AAPL: ['애플', '아이폰', 'Apple', 'AAPL', '팀쿡', 'iOS', '온디바이스', 'Mag 7'],
  NVDA: ['엔비디아', 'Nvidia', 'NVDA', '젠슨황', '블랙웰', 'AI 반도체', 'GPU', 'AI'],
  TSLA: ['테슬라', 'Tesla', 'TSLA', '일론머스크', '전기차', 'FSD', '사이버트럭', '기가'],
  MSFT: ['마이크로소프트', 'Microsoft', 'MSFT', '애저', 'Azure', '코파일럿', '클라우드'],
  AMZN: ['아마존', 'Amazon', 'AMZN', 'AWS', '클라우드', '이커머스'],
  GOOGL: ['구글', '알파벳', 'Alphabet', 'Google', 'GOOGL', '제미나이', 'Gemini', '유튜브'],
  META: ['메타', 'Meta', 'META', '인스타그램', '라마', 'Llama', '저커버그'],
  AVGO: ['브로드컴', 'Broadcom', 'AVGO', 'ASIC', '맞춤형 칩', 'AI 칩'],
  AMD: ['AMD', '리사 수', 'MI300', 'AI 가속기', '라이젠', 'EPYC'],
  QQQ: ['QQQ', '나스닥', 'Nasdaq', '빅테크', '미국증시', '뉴욕증시', 'Futures'],
  SPY: ['SPY', 'S&P500', 'S&P 500', '뉴욕증시', '월가', '미국증시'],
  XLK: ['XLK', '기술주', '빅테크', 'IT 섹터', '테크주'],
  SMH: ['SMH', '반도체 ETF', '필라델피아 반도체', 'SOX', 'AI 반도체', 'TSMC'],
  MAGS: ['MAGS', '매그니피센트', 'Magnificent 7', 'M7', '빅테크'],
  SBUX: ['스타벅스', 'Starbucks', 'SBUX', '커피'],
  '005930': ['삼성전자', '삼성', '005930', 'HBM', '메모리', '반도체'],
  '000660': ['SK하이닉스', '하이닉스', '000660', 'HBM3E', 'HBM', '메모리'],
  '068270': ['셀트리온', '068270', '짐펜트라', '바이오', '시밀러'],
  '005380': ['현대차', '005380', '현대자동차', '하이브리드', '완성차'],
  '381170': ['미국테크TOP10', '381170', '빅테크', '미국테크'],
  '379810': ['미국나스닥100', '379810', '나스닥100', '나스닥'],
};

/**
 * [Antigravity-Comment] 다양한 형태의 시장 레짐 문자열을 시스템 표준 레짐 enum으로 정규화합니다.
 * @param {string|null|undefined} raw - LLM 응답 또는 DB에서 읽은 원시 레짐 문자열
 * @returns {'BULLISH_MOMENTUM'|'BEARISH_DEFENSE'|'FALLBACK_PURE_QUANT'|'NEUTRAL_BOX'} 정규화된 시장 레짐 코드
 */
export function normalizeMarketRegime(raw) {
  const s = String(raw || '').toUpperCase().trim();
  // 강세 모멘텀 키워드 우선 판별
  if (s.includes('BULL')) return 'BULLISH_MOMENTUM';
  // 약세·방어·리스크오프·매수중단 상태는 모두 방어 레짐으로 통일
  if (s.includes('BEAR') || s.includes('DEFENSE') || s.includes('RISK_OFF') || s.includes('HALT')) {
    return 'BEARISH_DEFENSE';
  }
  if (s.includes('FALLBACK')) return 'FALLBACK_PURE_QUANT';
  // 미분류·보합·박스권 기본값
  return 'NEUTRAL_BOX';
}

/**
 * [Antigravity-Comment] 시장 레짐별 기본 허용 퀀트 전략군(allowed_families)을 반환합니다.
 * - 강세장에서는 돌파(BREAKOUT)까지 모두 허용하고, 하락 방어장에서는 역추세 반등(REVERSION)만 허용합니다.
 * @param {string} regime - 시장 레짐 문자열
 * @returns {string[]} 허용 전략군 목록
 */
export function getDefaultAllowedFamiliesForRegime(regime) {
  switch (normalizeMarketRegime(regime)) {
    case 'BULLISH_MOMENTUM':
      return ['BREAKOUT', 'TREND', 'REVERSION'];
    case 'BEARISH_DEFENSE':
      return ['REVERSION'];
    case 'NEUTRAL_BOX':
    default:
      return ['REVERSION', 'TREND'];
  }
}

/**
 * [Antigravity-Comment] 시장 레짐별 신규 진입 포지션 예산 배율(regime_multiplier) 기본값을 반환합니다.
 * - 단위: 배율 (1.0 = 기본 예산 100%, 0.85 = 85% 축소, 0.35 = 방어적 35% 축소)
 * @param {string} regime - 시장 레짐 문자열
 * @returns {number} 기본 포지션 비중 배율
 */
export function getDefaultMultiplierForRegime(regime) {
  switch (normalizeMarketRegime(regime)) {
    case 'BULLISH_MOMENTUM':
      return 1.0;
    case 'BEARISH_DEFENSE':
      return 0.35;
    case 'NEUTRAL_BOX':
    default:
      return 0.85;
  }
}

/**
 * [Antigravity-Comment] 호출자가 후보 종목을 전달하지 않았을 때 사용하는 기본 한·미 대표 관심 종목 목록
 * - 국내 4종목(온주 거래, isFractional: false) + 미국 5종목(소수점 거래 가능, isFractional: true)으로 구성됩니다.
 */
const DEFAULT_FALLBACK_CANDIDATES = [
  { code: '005930', name: '삼성전자', market: 'KR', isFractional: false },
  { code: '000660', name: 'SK하이닉스', market: 'KR', isFractional: false },
  { code: '068270', name: '셀트리온', market: 'KR', isFractional: false },
  { code: '005380', name: '현대차', market: 'KR', isFractional: false },
  { code: 'AAPL', name: '애플', market: 'US', isFractional: true },
  { code: 'NVDA', name: '엔비디아', market: 'US', isFractional: true },
  { code: 'TSLA', name: '테슬라', market: 'US', isFractional: true },
  { code: 'QQQ', name: 'QQQ ETF', market: 'US', isFractional: true },
  { code: 'MSFT', name: '마이크로소프트', market: 'US', isFractional: true },
];

/**
 * [Antigravity-Comment] LLM 응답 문자열에서 공백 및 무의미한 널(null/undefined/none/n/a) 표현을 빈 문자열로 정제합니다.
 * @param {*} val - 정제할 입력 값
 * @returns {string} 정제된 문자열 (무효 값이면 '')
 */
function cleanDecisionText(val) {
  if (val === null || val === undefined) return '';
  const s = String(val).trim();
  if (!s || /^(null|undefined|none|n\/a)$/i.test(s)) return '';
  return s;
}

/**
 * [Antigravity-Comment] Date 또는 ISO 문자열을 한국 표준시(KST, Asia/Seoul) `YYYY-MM-DD HH:mm:ss` 포맷으로 변환합니다.
 * - 유효하지 않은 날짜가 들어오면 현재 시각으로 폴백합니다.
 * @param {Date|string|number} [dateInput=new Date()] - 변환할 시각
 * @returns {string} KST 기준 포맷된 날짜/시각 문자열
 */
function formatKstDateTime(dateInput = new Date()) {
  const parsed = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const target = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(target)) {
    parts[p.type] = p.value;
  }
  // 일부 로케일/런타임에서 자정을 '24'로 반환하는 경우를 방지하기 위해 modulo 24 적용
  const hour = String(parseInt(parts.hour || '0', 10) % 24).padStart(2, '0');
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
}

/**
 * [Antigravity-Comment] 종목명 인덱스 조회를 위해 모든 공백을 제거하고 소문자로 정규화합니다.
 * @param {string} name - 원본 종목명
 * @returns {string} 공백 제거·소문자화된 조회 키
 */
function normalizeNameKey(name) {
  return cleanDecisionText(name).replace(/\s+/g, '').toLowerCase();
}

/**
 * [Antigravity-Comment] 후보 종목 배열로부터 코드(byCode) 및 종목명(byName) 기준 빠른 조회 인덱스를 생성합니다.
 * - 기본 후보 목록(`DEFAULT_FALLBACK_CANDIDATES`)을 먼저 등록한 뒤 호출자 전달 `candidates`로 덮어씁니다.
 * @param {Array<Object>} [candidates=[]] - 후보 종목 객체 배열
 * @returns {{ byCode: Map<string, Object>, byName: Map<string, Object> }} 양방향 조회 맵
 */
function buildCandidateIndex(candidates = []) {
  const byCode = new Map();
  const byName = new Map();
  const register = (item) => {
    if (!item || typeof item !== 'object') return;
    const code = cleanDecisionText(item.code ?? item.symbol ?? item.stock_code).toUpperCase();
    const name = cleanDecisionText(item.name ?? item.stock_name);
    if (!code) return;
    const normalized = { ...item, code, name: name || code };
    byCode.set(code, normalized);
    if (name) byName.set(normalizeNameKey(name), normalized);
  };
  for (const c of DEFAULT_FALLBACK_CANDIDATES) register(c);
  if (Array.isArray(candidates)) {
    for (const c of candidates) register(c);
  }
  return { byCode, byName };
}

/**
 * [Antigravity-Comment] LLM이 반환한 다양한 형식의 심볼/종목명에서 표준 종목코드(symbol)와 매칭 후보를 추출합니다.
 * - 처리 순서:
 *   1) 원시 심볼이 인덱스에 직접 존재할 때
 *   2) KRX 접미사 형식(`005930.KS`, `035720.KQ`)에서 6자리 숫자 추출
 *   3) 괄호 포함 형식(`삼성전자(005930)`, `Apple(AAPL)`)에서 티커 추출
 *   4) 심볼 필드에 종목명이 잘못 들어온 경우 `byName` 역조회
 *   5) 영숫자·`.`·`_`·`-` 기반의 유효 티커 패턴(1~16자)인 경우 대문자 그대로 유지
 *   6) 심볼에서 찾지 못하면 `rawName`의 괄호 표기 또는 종목명 인덱스에서 추출
 * @param {string} rawSym - 원시 심볼 문자열
 * @param {string} rawName - 원시 종목명 문자열
 * @param {{ byCode: Map, byName: Map }} index - `buildCandidateIndex()`로 생성한 조회 인덱스
 * @returns {{ symbol: string, candidate: Object|null }} 추출된 표준 심볼과 후보 메타정보
 */
function extractSymbolCandidate(rawSym, rawName, index) {
  const cleaned = cleanDecisionText(rawSym);
  if (cleaned) {
    const upper = cleaned.toUpperCase();
    if (index.byCode.has(upper)) {
      const candidate = index.byCode.get(upper);
      return { symbol: candidate.code, candidate };
    }
    const dotKrx = upper.match(/^(\d{6})\.(?:KS|KQ)$/);
    if (dotKrx) {
      const candidate = index.byCode.get(dotKrx[1]) || null;
      return { symbol: dotKrx[1], candidate };
    }
    const paren = upper.match(/\(([0-9]{6}|[A-Z]{1,6}(?:\.[A-Z]{1,2})?)\)/);
    if (paren) {
      const candidate = index.byCode.get(paren[1]) || null;
      return { symbol: paren[1], candidate };
    }
    const byNameFromSym = index.byName.get(normalizeNameKey(cleaned));
    if (byNameFromSym) {
      return { symbol: byNameFromSym.code, candidate: byNameFromSym };
    }
    // 유효한 티커/종목코드 형태인 경우 유지 (한글 문장/공백 문자열은 종목명 조회로 넘김)
    if (/^[A-Z0-9._-]{1,16}$/.test(upper)) {
      return { symbol: upper, candidate: null };
    }
  }

  const nameCleaned = cleanDecisionText(rawName);
  if (nameCleaned) {
    const paren = nameCleaned.toUpperCase().match(/\(([0-9]{6}|[A-Z]{1,6}(?:\.[A-Z]{1,2})?)\)/);
    if (paren) {
      const candidate = index.byCode.get(paren[1]) || null;
      return { symbol: paren[1], candidate };
    }
    const byName = index.byName.get(normalizeNameKey(nameCleaned));
    if (byName) {
      return { symbol: byName.code, candidate: byName };
    }
  }

  return { symbol: '', candidate: null };
}

/** @type {{ byCode: Map<string, Object>, byName: Map<string, Object> }} [Antigravity-Comment] 기본 후보 종목 인덱스 싱글톤 */
const DEFAULT_CANDIDATE_INDEX = buildCandidateIndex(DEFAULT_FALLBACK_CANDIDATES);

/**
 * [Antigravity-Comment] 원시 티커/종목명 문자열을 표준 티커 코드(`005930`, `NVDA` 등)로 정규화합니다.
 * @param {string} rawTicker - 정규화할 원시 티커 또는 종목명
 * @param {{ byCode: Map, byName: Map }} [candidateIndex=DEFAULT_CANDIDATE_INDEX] - 후보 종목 인덱스
 * @returns {string} 정규화된 대문자 심볼
 */
export function normalizeTickerSymbol(rawTicker, candidateIndex = DEFAULT_CANDIDATE_INDEX) {
  const { symbol } = extractSymbolCandidate(rawTicker, rawTicker, candidateIndex);
  if (symbol) return symbol;
  return cleanDecisionText(rawTicker).toUpperCase();
}

/**
 * [Antigravity-Comment] 최근 30분 한·미 뉴스와 주요 지수 등락률을 바탕으로 Ollama/Backup/30분 Flash 공용 JSON 분석 프롬프트를 생성합니다.
 * - 토큰 절약을 위해 뉴스는 최대 12건, 각 요약문은 최대 150자로 절사합니다.
 * - 뉴스 출처/키워드/영문 여부에 따라 `[미국]` 또는 `[국내]` 태그를 자동 부착합니다.
 * @param {Array<Object>} [newsList=[]] - 최근 수집된 뉴스 목록
 * @param {Object} [marketContext={}] - KOSPI/KOSDAQ/S&P500/NASDAQ 등락률 요약 객체
 * @returns {string} LLM에 전달할 사용자 프롬프트
 */
function build30MinNewsRegimePrompt(newsList = [], marketContext = {}) {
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
function normalize30MinRegimeJson(parsed = {}, fallbackSummary = '30분 한·미 뉴스 분석 완료') {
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

/**
 * [Antigravity-Comment] LLM 응답의 숫자 필드(예: `"85%"`, `"7.5"`, `null`)를 유한한 숫자로 파싱합니다.
 * @param {*} val - 파싱 대상 값
 * @param {number} fallback - 파싱 실패 또는 빈 값일 때 반환할 기본값
 * @returns {number} 파싱된 숫자 또는 `fallback`
 */
function parseDecisionNumber(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const cleaned = typeof val === 'string' ? val.replace(/%/g, '').trim() : val;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * [Antigravity-Comment] LLM이 반환한 단일 종목 의사결정 레코드를 DB 저장·매매 실행에 적합한 표준 스키마로 정규화합니다.
 * - `symbol` 식별이 불가능한 레코드는 `null`을 반환해 호출부에서 필터링하도록 합니다.
 * - `action`: `BUY`/`STRONG_BUY` -> `BUY`, `SELL`/`STRONG_SELL` -> `SELL`, 그 외 -> `HOLD`
 * - `confidence`: 0~100 정수 클램핑 (기본 50)
 * - `sentimentScore`: -10~+10 범위 클램핑 (기본 0)
 * - `isFractional`: 명시값이 없으면 후보 정보 또는 미국(`US`) 시장 여부로 자동 결정
 * @param {Object} raw - LLM 응답의 개별 의사결정 객체
 * @param {{ byCode: Map, byName: Map }} candidateIndex - 후보 종목 인덱스
 * @returns {Object|null} 정규화된 의사결정 객체 (심볼 누락 시 null)
 */
export function normalizeDecisionRecord(raw, candidateIndex) {
  if (!raw || typeof raw !== 'object') return null;

  const rawSym = raw.symbol ?? raw.code ?? raw.stock_code ?? raw.stockCode ?? raw.ticker;
  const rawName = raw.name ?? raw.stock_name ?? raw.stockName;
  const { symbol, candidate } = extractSymbolCandidate(rawSym, rawName, candidateIndex);
  if (!symbol) return null;

  const name = cleanDecisionText(rawName) || candidate?.name || symbol;
  const rawMarket = cleanDecisionText(raw.market ?? candidate?.market).toUpperCase();
  // 시장 구분이 명시되지 않으면 6자리 숫자 코드는 KR, 영문/점(.) 티커는 US로 추론
  const market = (rawMarket === 'KR' || rawMarket === 'US')
    ? rawMarket
    : (/^\d{6}$/.test(symbol) ? 'KR' : (/^[A-Za-z.]+$/.test(symbol) ? 'US' : 'KR'));

  const rawAction = cleanDecisionText(raw.action ?? raw.decision ?? raw.signal).toUpperCase();
  let action = 'HOLD';
  if (rawAction === 'BUY' || rawAction === 'STRONG_BUY') action = 'BUY';
  else if (rawAction === 'SELL' || rawAction === 'STRONG_SELL') action = 'SELL';

  const confidence = Math.max(0, Math.min(100, Math.round(parseDecisionNumber(raw.confidence ?? raw.score, 50))));
  const sentimentScore = Math.max(-10, Math.min(10, parseDecisionNumber(raw.sentimentScore ?? raw.sentiment_score ?? raw.sentiment, 0)));
  const reasoning =
    cleanDecisionText(raw.reasoning ?? raw.reason ?? raw.rationale ?? raw.analysis ?? raw.summary) ||
    `${name}(${symbol}) ${action} 시황 분석 결과`;
  const relatedNews = cleanDecisionText(raw.related_news ?? raw.relatedNews ?? raw.news);
  const isFractional = typeof raw.isFractional === 'boolean'
    ? raw.isFractional
    : (typeof raw.is_fractional === 'boolean' ? raw.is_fractional : (candidate?.isFractional ?? (market === 'US')));
  const suggestedBudgetRatio = parseDecisionNumber(raw.suggestedBudgetRatio, 0.35);

  return {
    ...raw,
    symbol,
    name,
    stock_name: name,
    market,
    action,
    confidence,
    sentimentScore,
    reasoning,
    related_news: relatedNews,
    isFractional,
    suggestedBudgetRatio,
  };
}

/**
 * [Antigravity-Comment]
 * [서킷 브레이커 (Circuit Breaker) 상태 관리 클래스]
 * - CLOSED: 정상 상태, API 호출 허용
 * - OPEN: 장애 감지 (연속 N회 실패 또는 일일 할당량 소진), API 호출 전면 차단 및 백업/퀀트 Fallback 활성화
 * - HALF_OPEN: 쿨다운(기본 15분) 경과 후 단일 테스트 호출을 허용하여 성공 시 CLOSED로 복구
 *
 * 주요 상태 필드:
 * - `failureThreshold`: OPEN 전환까지의 연속 실패 횟수 임계값 (기본 3회)
 * - `resetTimeoutMs`: OPEN 상태 유지 쿨다운 시간 (단위: ms, 기본 900000ms = 15분)
 * - `alertSentForCurrentOutage`: 단일 장애 구간 동안 경보가 중복 발송되는 것을 막는 플래그
 */
export class CircuitBreaker {
  /**
   * @param {Object} [opts={}] - 서킷 브레이커 설정
   * @param {number} [opts.failureThreshold=3] - OPEN 전환 실패 횟수 임계치
   * @param {number} [opts.resetTimeoutMs=900000] - OPEN -> HALF_OPEN 전환 대기 시간(ms)
   * @param {string} [opts.name='Gemini'] - 로그 및 알림에 표시할 모델/서킷 이름
   */
  constructor({ failureThreshold = 3, resetTimeoutMs = 15 * 60 * 1000, name = 'Gemini' } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.name = name;
    this.state = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
    this.failureCount = 0;
    this.lastFailureTime = 0;
    this.lastStateChange = Date.now();
    this.alertSentForCurrentOutage = false;
  }

  /**
   * [Antigravity-Comment] 현재 서킷 상태에서 외부 API 호출이 허용되는지 검사합니다.
   * - OPEN 상태에서 쿨다운 시간이 지났으면 자동으로 HALF_OPEN으로 전환하고 `true`를 반환합니다.
   * @returns {boolean} 호출 허용 여부
   */
  canExecute() {
    const now = Date.now();
    if (this.state === 'OPEN') {
      if (now - this.lastFailureTime >= this.resetTimeoutMs) {
        this.state = 'HALF_OPEN';
        this.lastStateChange = now;
        console.log(`[CircuitBreaker:${this.name}] ⏳ 쿨다운 만료로 상태 전환: OPEN -> HALF_OPEN (테스트 호출 허용)`);
        return true;
      }
      return false; // 아직 OPEN 유지
    }
    return true; // CLOSED or HALF_OPEN
  }

  /**
   * [Antigravity-Comment] API 호출 성공 시 실패 카운터를 초기화하고 OPEN/HALF_OPEN 상태를 CLOSED로 복구합니다.
   * - 장애 경보를 발송했던 상태라면 `NotificationService.notifyCircuitBreakerRecovered()`로 복구 알림을 전송합니다.
   */
  recordSuccess() {
    const prevFailureCount = this.failureCount;
    const hadOutageAlert = this.alertSentForCurrentOutage;
    this.failureCount = 0;
    this.alertSentForCurrentOutage = false;
    if (this.state === 'HALF_OPEN' || this.state === 'OPEN') {
      this.state = 'CLOSED';
      this.lastStateChange = Date.now();
      console.log(`[CircuitBreaker:${this.name}] ✅ 테스트 호출 성공! 서킷 복구 완료: HALF_OPEN -> CLOSED`);
      if (hadOutageAlert) {
        try {
          NotificationService.notifyCircuitBreakerRecovered({
            modelName: this.name,
            previousFailures: prevFailureCount,
          });
        } catch (_) {}
      }
    }
  }

  /**
   * [Antigravity-Comment] 서킷 브레이커를 수동으로 초기화하여 즉시 CLOSED 상태로 복원합니다.
   */
  reset() {
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.lastFailureTime = 0;
    this.lastStateChange = Date.now();
    this.alertSentForCurrentOutage = false;
    console.log(`[CircuitBreaker:${this.name}] 🔄 서킷 브레이커 수동 리셋 완료: -> CLOSED`);
  }

  /**
   * [Antigravity-Comment] RPD(일일 할당량) 소진 또는 장기 429 대기 감지 시 연속 실패 임계치를 기다리지 않고 즉시 OPEN 상태로 전환합니다.
   * @param {Error|string} err - 트리거 사유가 된 오류 객체 또는 메시지
   */
  tripOpen(err) {
    this.lastFailureTime = Date.now();
    this.failureCount = Math.max(this.failureCount + 1, this.failureThreshold);
    this.state = 'OPEN';
    this.lastStateChange = this.lastFailureTime;
    const waitMin = Math.round(this.resetTimeoutMs / 60000);
    console.warn(`[CircuitBreaker:${this.name}] 🔴 서킷 브레이커 즉시 발동(OPEN): 할당량 소진/장기 대기 감지로 향후 ${waitMin}분 동안 Gemini 호출 차단 및 백업 엔진 전환 (${err?.message || err})`);

    if (!this.alertSentForCurrentOutage) {
      this.alertSentForCurrentOutage = true;
      try {
        NotificationService.notifyCircuitBreaker({
          modelName: this.name,
          failureCount: this.failureCount,
          cooldownMin: waitMin,
          reason: err?.message || String(err),
        });
      } catch (_) {}
    } else {
      console.log(`[CircuitBreaker:${this.name}] 🔕 연속 장애 유지 중(누적 ${this.failureCount}회) — 중복 경보 생략 (복구 시 재알림)`);
    }
  }

  /**
   * [Antigravity-Comment] 호출 실패를 기록하고, HALF_OPEN 상태이거나 연속 실패 횟수가 임계치 이상이면 서킷을 OPEN으로 전환합니다.
   * @param {Error|string} err - 발생한 오류
   */
  recordFailure(err) {
    this.lastFailureTime = Date.now();
    this.failureCount++;
    console.warn(`[CircuitBreaker:${this.name}] ⚠️ 호출 실패 감지 (연속 ${this.failureCount}/${this.failureThreshold}회):`, err?.message || err);

    if (this.state === 'HALF_OPEN' || this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
      this.lastStateChange = Date.now();
      const waitMin = Math.round(this.resetTimeoutMs / 60000);
      console.warn(`[CircuitBreaker:${this.name}] 🔴 서킷 브레이커 발동(OPEN): 연속 ${this.failureCount}회 장애로 향후 ${waitMin}분 동안 API 호출 차단 및 순수 퀀트 Fallback 모드 전환`);

      // 4.3 서킷 브레이커 최초 발동 시에만 1회 경보 발송 (연속 장애 재오픈 시 중복 경보 방지, 복구 시 자동 재알림)
      if (!this.alertSentForCurrentOutage) {
        this.alertSentForCurrentOutage = true;
        try {
          NotificationService.notifyCircuitBreaker({
            modelName: this.name,
            failureCount: this.failureCount,
            cooldownMin: waitMin,
            reason: err?.message || String(err),
          });
        } catch (notifyErr) {}
      } else {
        console.log(`[CircuitBreaker:${this.name}] 🔕 연속 장애 유지 중(누적 ${this.failureCount}회) — 중복 경보 생략 (복구 시 재알림)`);
      }
    }
  }

  /**
   * [Antigravity-Comment] 대시보드 모니터링 및 방어 로직에서 참조할 현재 서킷 브레이커 상태 스냅샷을 반환합니다.
   * @returns {{ name: string, state: string, failureCount: number, lastFailureTime: number, remainingCooldownSec: number, isOpen: boolean }}
   */
  getStatus() {
    const now = Date.now();
    const isCoolingDown = this.state === 'OPEN' && (now - this.lastFailureTime < this.resetTimeoutMs);
    const remainingCooldownSec = isCoolingDown ? Math.ceil((this.resetTimeoutMs - (now - this.lastFailureTime)) / 1000) : 0;
    return {
      name: this.name,
      state: this.state,
      failureCount: this.failureCount,
      lastFailureTime: this.lastFailureTime,
      remainingCooldownSec,
      isOpen: this.state === 'OPEN' && isCoolingDown,
    };
  }
}

/**
 * [Antigravity-Comment] Gemini API 오류 응답의 HTTP 헤더(`Retry-After`) 및 JSON 본문(`RetryInfo` / 정규식)을 파싱해 재시도 대기시간과 일일 할당량 소진 여부를 판별합니다.
 * - `Retry-After`는 초 단위 숫자 또는 HTTP 날짜 문자열 모두 지원합니다.
 * - HTTP 429 응답이면서 `headerRetryMs > maxRetryWaitMs`이거나 일일 할당량 소진 문구(`requests_per_day`, `rpd`, `daily quota` 등)가 포함되면 `isDailyQuotaExhausted: true`를 반환합니다.
 * @param {Response|Object} resp - fetch 응답 객체 (headers, status 포함)
 * @param {string} [errText=''] - 응답 본문 텍스트
 * @param {number} [maxRetryWaitMs=30000] - 허용 가능한 최대 재시도 대기시간 상한(ms)
 * @returns {{ headerRetryMs: number, bodyRetryMs: number, rawRetryDelayMs: number, isDailyQuotaExhausted: boolean }}
 */
export function parseGeminiRetryInfo(resp, errText = '', maxRetryWaitMs = 30000) {
  let headerRetryMs = 0;
  try {
    const rawHeader =
      typeof resp?.headers?.get === 'function'
        ? resp.headers.get('retry-after')
        : (resp?.headers?.['retry-after'] ?? resp?.headers?.['Retry-After'] ?? null);
    if (rawHeader !== null && rawHeader !== undefined && String(rawHeader).trim() !== '') {
      const trimmed = String(rawHeader).trim();
      const asNum = Number(trimmed);
      if (Number.isFinite(asNum) && asNum > 0) {
        headerRetryMs = Math.ceil(asNum * 1000);
      } else {
        const parsedDateMs = Date.parse(trimmed);
        if (Number.isFinite(parsedDateMs) && parsedDateMs > Date.now()) {
          headerRetryMs = Math.ceil(parsedDateMs - Date.now());
        }
      }
    }
  } catch (_) {}

  let bodyRetryMs = 0;
  try {
    const errJson = JSON.parse(errText);
    const retryInfo = errJson?.error?.details?.find((d) => d['@type']?.includes('RetryInfo'));
    if (retryInfo?.retryDelay) {
      const seconds = parseFloat(String(retryInfo.retryDelay).replace(/s$/i, ''));
      if (Number.isFinite(seconds) && seconds > 0) {
        bodyRetryMs = Math.ceil(seconds * 1000);
      }
    }
  } catch (_) {}

  // JSON RetryInfo 파싱에 실패했거나 필드가 없는 경우 평문 에러 메시지에서 `retry in Xs` 패턴 보조 추출
  if (bodyRetryMs <= 0 && errText) {
    const m = String(errText).match(/retry(?:[\s_-]*(?:after|in|delay))?[\s:=]+(\d+(?:\.\d+)?)\s*s?\b/i);
    if (m) {
      const seconds = parseFloat(m[1]);
      if (Number.isFinite(seconds) && seconds > 0) {
        bodyRetryMs = Math.ceil(seconds * 1000);
      }
    }
  }

  const rawRetryDelayMs = Math.max(headerRetryMs, bodyRetryMs);
  const status = Number(resp?.status || 0);
  const hasExplicitDailyQuotaText =
    status === 429 &&
    /generate_requests_per_model_per_day|requests_per_day|\brpd\b|daily\s*(?:quota|limit)|per\s*day/i.test(String(errText || ''));
  const isDailyQuotaExhausted =
    status === 429 && (headerRetryMs > maxRetryWaitMs || hasExplicitDailyQuotaText);

  return {
    headerRetryMs,
    bodyRetryMs,
    rawRetryDelayMs,
    isDailyQuotaExhausted,
  };
}

/**
 * [Antigravity-Comment]
 * Gemini LLM 기반 퀀트 의사결정 인텔리전스 엔진 (`LLMDecisionService`)
 * - 30분 단위 Flash 종합 판단 (실시간 속보 뉴스 및 단기 호가 시그널)
 * - 1시간 단위 Pro 심층 분석 (거시 경제 지표, 이평선 괴리율 및 심층 리스크 평가)
 * - 다중 LLM(Local Ollama / Gemini Flash·Pro / Backup OpenAI 호환 API) 하이브리드 의사결정 지원
 * - 지수 백오프 & 429 방어 및 Flash/Pro 독립 서킷 브레이커(Circuit Breaker) 탑재
 * - SQLite DB(`ai_trade_decisions`, `ai_news_briefings`, `system_settings`) 영속화 담당
 */
export class LLMDecisionService {
  /**
   * @param {string} projectRoot - `config/broker_config.json`, `config/stock_config.json` 탐색 기준 프로젝트 루트 경로
   * @param {Function} getDb - SQLite 데이터베이스 핸들을 반환하는 팩토리 함수
   */
  constructor(projectRoot, getDb) {
    this.projectRoot = projectRoot;
    this.getDb = getDb;
    this.flashQuotaExceededUntil = 0;
    this.proQuotaExceededUntil = 0;
    this.quotaExceededUntil = 0; // 호환용

    // 서킷 브레이커 (Flash & Pro 분리 관리, 3회 연속 실패 시 15분 차단)
    this.circuitBreakers = {
      FLASH: new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 15 * 60 * 1000, name: 'Gemini-Flash' }),
      PRO: new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 15 * 60 * 1000, name: 'Gemini-Pro' }),
    };
  }

  /**
   * [Antigravity-Comment] 모델 티어('FLASH' | 'PRO')에 해당하는 서킷 브레이커 인스턴스를 반환합니다.
   * @param {string} [modelType='FLASH'] - 모델 구분자
   * @returns {CircuitBreaker}
   */
  getCircuitBreaker(modelType = 'FLASH') {
    const cleanType = String(modelType || 'FLASH').toUpperCase() === 'PRO' ? 'PRO' : 'FLASH';
    return this.circuitBreakers[cleanType];
  }

  /**
   * [Antigravity-Comment] 특정 모델 또는 전체(FLASH + PRO) 서킷 브레이커의 상태 요약을 조회합니다.
   * @param {string|null} [modelType=null] - 지정 시 해당 모델 상태만 반환, 생략 시 전체 객체 반환
   * @returns {Object} 서킷 브레이커 상태 객체
   */
  getCircuitBreakerStatus(modelType = null) {
    if (modelType) {
      return this.getCircuitBreaker(modelType).getStatus();
    }
    return {
      FLASH: this.circuitBreakers.FLASH.getStatus(),
      PRO: this.circuitBreakers.PRO.getStatus(),
      isOpen: this.circuitBreakers.FLASH.getStatus().isOpen || this.circuitBreakers.PRO.getStatus().isOpen,
    };
  }

  /**
   * [Antigravity-Comment] 지정 모델(또는 전체 중 하나)의 서킷 브레이커가 현재 OPEN(차단) 상태인지 여부를 반환합니다.
   * @param {string|null} [modelType=null] - 모델 타입
   * @returns {boolean} 차단 중이면 true
   */
  isCircuitOpen(modelType = null) {
    if (modelType) {
      return this.getCircuitBreaker(modelType).getStatus().isOpen;
    }
    return this.circuitBreakers.FLASH.getStatus().isOpen || this.circuitBreakers.PRO.getStatus().isOpen;
  }

  /**
   * [Antigravity-Comment]
   * 동적 프롬프트 토큰 최적화 (Token Truncation)
   * - 잦은 호출에 따른 토큰 낭비 및 Rate Limit(TPM) 초과를 방지하기 위해 최대 글자수(기본 7,500자 ≈ 약 4,500토큰)를 제한합니다.
   * - 응답 JSON 스키마와 평가 규칙이 손실되지 않도록 `[평가 지침 및 규칙]` 또는 `[응답 JSON 스키마]` 마커 이후 꼬리 영역을 우선 보존하고 앞쪽 뉴스 본문만 절사합니다.
   * @param {string} prompt - 원본 프롬프트
   * @param {number} [maxChars=7500] - 최대 허용 문자 길이
   * @returns {string} 길이가 최적화된 프롬프트
   */
  optimizePromptTokens(prompt, maxChars = 7500) {
    if (!prompt || typeof prompt !== 'string') return '';
    if (prompt.length <= maxChars) return prompt;

    console.log(`[LLMDecisionService] ✂️ 프롬프트 길이(${prompt.length}자)가 허용치(${maxChars}자)를 초과하여 동적 토큰 절사(Truncation)를 적용합니다.`);
    const omissionNotice = '\n\n[...이하 토큰 최적화를 위해 중간 뉴스/참고 데이터 일부 생략...]\n\n';
    const tailMarkers = ['[평가 지침 및 규칙]', '[응답 JSON 스키마]'];
    for (const marker of tailMarkers) {
      const idx = prompt.indexOf(marker);
      if (idx > 0) {
        const tail = prompt.slice(idx);
        const headBudget = maxChars - tail.length - omissionNotice.length;
        // 앞쪽 컨텍스트 최소 800자가 확보되는 경우에만 마커 기준 분할 적용
        if (headBudget >= 800) {
          return prompt.slice(0, headBudget) + omissionNotice + tail;
        }
      }
    }

    // 마커를 찾지 못하거나 꼬리가 너무 길 경우 하위 30%(최대 1,800자)를 보존하는 폴백 분할
    const fallbackTailLen = Math.min(1800, Math.floor(maxChars * 0.3));
    const fallbackHeadLen = Math.max(0, maxChars - fallbackTailLen - omissionNotice.length);
    return prompt.slice(0, fallbackHeadLen) + omissionNotice + prompt.slice(prompt.length - fallbackTailLen);
  }

  /**
   * [Antigravity-Comment] 환경변수 및 로컬 설정 파일(`broker_config.json`, `stock_config.json`)에서 Gemini API 키와 후보 모델 체인을 로드합니다.
   * - 우선순위: `process.env.GEMINI_API_KEY` -> `broker_config.json` -> `stock_config.json`
   * - 사용자 지정 `configuredModel`이 있으면 기본 후보 체인의 맨 앞(`unshift`)에 배치해 1순위로 시도합니다.
   * @param {string} [modelType='FLASH'] - `'FLASH'` 또는 `'PRO'`
   * @returns {{ geminiApiKey: string, geminiModel: string, candidateChain: string[], modelType: 'FLASH'|'PRO' }}
   */
  loadGeminiConfig(modelType = 'FLASH') {
    const brokerConfPath = path.join(this.projectRoot, 'config', 'broker_config.json');
    const stockConfPath = path.join(this.projectRoot, 'config', 'stock_config.json');
    let geminiApiKey = process.env.GEMINI_API_KEY || '';
    let configuredModel = '';

    if (fs.existsSync(brokerConfPath)) {
      try {
        const conf = JSON.parse(fs.readFileSync(brokerConfPath, 'utf8'));
        if (conf.gemini?.api_key) geminiApiKey = conf.gemini.api_key;
        if (conf.gemini?.model) configuredModel = conf.gemini.model;
      } catch (e) {}
    }

    if (!geminiApiKey && fs.existsSync(stockConfPath)) {
      try {
        const sConf = JSON.parse(fs.readFileSync(stockConfPath, 'utf8'));
        if (sConf.gemini_api_key) geminiApiKey = sConf.gemini_api_key;
        else if (sConf.gemini?.api_key) geminiApiKey = sConf.gemini.api_key;
      } catch (e) {}
    }

    const isPro = String(modelType || '').toUpperCase() === 'PRO';
    const candidateChain = isPro ? [...GEMINI_PRO_MODELS] : [...GEMINI_FLASH_MODELS];

    if (configuredModel) {
      const cleanConf = configuredModel.replace(/^models\//, '');
      if (!candidateChain.includes(cleanConf)) {
        candidateChain.unshift(cleanConf);
      }
    }

    const defaultModel = candidateChain[0];
    return {
      geminiApiKey: String(geminiApiKey || '').trim(),
      geminiModel: defaultModel,
      candidateChain,
      modelType: isPro ? 'PRO' : 'FLASH',
    };
  }

  /**
   * [Antigravity-Comment]
   * [API 방어 래퍼 (Circuit Breaker & Exponential Backoff)]
   * - 서킷 브레이커 상태 확인 (OPEN 시 즉시 차단 후 `err.circuitOpen = true`로 예외를 던져 Fallback 유도)
   * - 429 Too Many Requests / 500 / 503 에러 발생 시 지수 백오프 (2초 -> 4초 -> 8초, 최대 상한 `maxRetryWaitMs`) 적용
   * - 일일 할당량(RPD) 소진 또는 `maxRetryWaitMs` 초과 장기 429 감지 시 대기 없이 다음 후보 모델로 전환하고, 전 모델 소진 시 서킷을 즉시 OPEN(`tripOpen`)
   * - 동적 프롬프트 토큰 절사(`optimizePromptTokens`) 및 요청 타임아웃(PRO 35초 / FLASH 25초) 적용
   * @param {string} prompt - Gemini에 전송할 프롬프트
   * @param {string} [modelType='FLASH'] - `'FLASH'` 또는 `'PRO'`
   * @param {{ maxRetries?: number }} [opts={}] - 모델당 최대 재시도 횟수(기본 3회)
   * @returns {Promise<{ success: boolean, parsed: Object, usedModel: string }>}
   * @throws {Error} 서킷 OPEN, API 키 누락, 할당량 소진 또는 전 모델 실패 시 예외 발생
   */
  async callGeminiApiWithDefense(prompt, modelType = 'FLASH', { maxRetries = 3 } = {}) {
    const breaker = this.getCircuitBreaker(modelType);
    if (!breaker.canExecute()) {
      const status = breaker.getStatus();
      const errMsg = `[CircuitBreaker:${breaker.name}] 서킷 브레이커가 OPEN 상태입니다. (${status.remainingCooldownSec}초 남음) 무의미한 API 호출을 차단하고 순수 퀀트 Fallback 모드를 가동합니다.`;
      console.warn(`[LLMDecisionService] ${errMsg}`);
      const err = new Error(errMsg);
      err.circuitOpen = true;
      err.status = status;
      throw err;
    }

    const optimizedPrompt = this.optimizePromptTokens(prompt);
    const { geminiApiKey, candidateChain } = this.loadGeminiConfig(modelType);

    if (!geminiApiKey) {
      const err = new Error('Gemini API 키가 설정되지 않았습니다.');
      err.code = 'NO_API_KEY';
      throw err;
    }

    const backoffDelays = [2000, 4000, 8000]; // 2초 -> 4초 -> 8초
    // 재시도 대기 상한은 최소 1초 ~ 최대 30초 범위로 클램핑하여 이벤트 루프 장기 블로킹 차단
    const maxRetryWaitMs = Math.min(30000, Math.max(1000, Number(env.GEMINI_MAX_RETRY_WAIT_MS || 30000)));
    const isPro = String(modelType).toUpperCase() === 'PRO';
    const timeoutMs = isPro ? 35000 : 25000;
    const temperature = isPro ? 0.15 : 0.25;

    let lastError = null;
    let sawLongRetry429 = false;

    // 후보 모델 체인을 순회하며 지수 백오프 적용
    for (const candidateModel of candidateChain) {
      const cleanModel = candidateModel.replace(/^models\//, '');

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let resp = null;
        let controller = new AbortController();
        let timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          resp = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent`,
            {
              method: 'POST',
              signal: controller.signal,
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': geminiApiKey,
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: optimizedPrompt }] }],
                generationConfig: {
                  temperature,
                  maxOutputTokens: 8192,
                  responseMimeType: 'application/json',
                },
              }),
            }
          );
          clearTimeout(timer);

          if (resp.ok) {
            const resData = await resp.json();
            const rawText = resData.candidates?.[0]?.content?.parts?.[0]?.text || '';
            let jsonStr = rawText.trim();
            // Gemini가 JSON MIME 설정에도 마크다운 코드펜스를 감싸 반환하는 경우 추출
            const match = rawText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
            if (match && match[1]) jsonStr = match[1].trim();
            jsonStr = jsonStr.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '').trim();

            const parsed = JSON.parse(jsonStr);
            breaker.recordSuccess();
            return { success: true, parsed, usedModel: cleanModel };
          }

          const errText = typeof resp.text === 'function' ? await resp.text() : '';
          const status = resp.status;

          // 429 Rate Limit 또는 500/503 서버 일시 장애 처리
          if (status === 429 || status === 503 || status === 500) {
            const {
              headerRetryMs,
              rawRetryDelayMs,
              isDailyQuotaExhausted,
            } = parseGeminiRetryInfo(resp, errText, maxRetryWaitMs);
            let retryDelayMs = Math.min(backoffDelays[attempt] || 8000, maxRetryWaitMs);
            if (rawRetryDelayMs > 0) {
              retryDelayMs = Math.min(rawRetryDelayMs, maxRetryWaitMs);
            }

            lastError = new Error(`Gemini ${cleanModel} ${status} (${errText.slice(0, 120)})`);
            lastError.status = status;

            // HTTP Retry-After 헤더가 30초 초과 또는 일일 할당량(RPD) 소진 판별 시 -> 대기 0초, 즉시 다음 후보 모델로 폴백 (모든 모델 소진 시 서킷 OPEN)
            if (status === 429 && (headerRetryMs > maxRetryWaitMs || isDailyQuotaExhausted)) {
              sawLongRetry429 = true;
              const retrySec = Math.round((rawRetryDelayMs || headerRetryMs) / 1000);
              const maxWaitSec = Math.round(maxRetryWaitMs / 1000);
              console.warn(`[LLMDefense] Gemini ${cleanModel} 429 장기 대기(${retrySec}s > ${maxWaitSec}s) 또는 RPD 소진 감지 -> 대기 중단 및 다음 후보 모델 즉시 전환`);
              const quotaErr = new Error(
                `GEMINI_DAILY_QUOTA_EXHAUSTED: Gemini ${cleanModel} 429 장기 대기(${retrySec}s > ${maxWaitSec}s) 또는 일일 할당량(RPD) 소진`
              );
              quotaErr.code = 'GEMINI_DAILY_QUOTA_EXHAUSTED';
              quotaErr.status = 429;
              quotaErr.isDailyQuotaExhausted = true;
              quotaErr.retryAfterSec = retrySec;
              lastError = quotaErr;
              break;
            }

            // 개별 모델 JSON RetryInfo가 상한(30초) 초과 시 -> 절대 대기하지 않고 즉시 다음 후보 모델로 폴백
            if (rawRetryDelayMs > maxRetryWaitMs) {
              sawLongRetry429 = true;
              const retrySec = (rawRetryDelayMs / 1000).toFixed(1);
              const maxWaitSec = (maxRetryWaitMs / 1000).toFixed(0);
              console.warn(`[LLMDefense] Gemini 429 장기 대기(${retrySec}s > ${maxWaitSec}s) 감지 -> 대기 중단 및 다음 후보 모델/백업 엔진 즉시 전환 (${cleanModel})`);
              break; // 장시간 대기 방지: 즉시 다음 후보 모델로 전환
            }

            if (attempt < maxRetries) {
              const waitSec = (retryDelayMs / 1000).toFixed(1);
              console.warn(`[LLMDefense] ⚠️ Gemini ${modelType}(${cleanModel}) ${status} 발생. 지수 백오프 대기 후 재시도 (${attempt + 1}/${maxRetries}회, ${waitSec}초 대기)...`);
              await new Promise((r) => setTimeout(r, retryDelayMs));
              continue; // 동일 모델 재시도
            } else {
              console.warn(`[LLMDefense] ⚠️ Gemini ${cleanModel} ${status} 최대 재시도 초과. 다음 후보 모델로 폴백 시도...`);
              break; // 다음 모델 시도
            }
          } else {
            // 기타 404, 400 등 비복구성 오류는 즉시 다음 모델 시도
            lastError = new Error(`Gemini ${cleanModel} HTTP ${status}: ${errText.slice(0, 100)}`);
            lastError.status = status;
            break;
          }
        } catch (fetchErr) {
          clearTimeout(timer);
          if (fetchErr?.code === 'GEMINI_DAILY_QUOTA_EXHAUSTED') {
            throw fetchErr;
          }
          lastError = fetchErr;
          if (attempt < maxRetries) {
            const delay = Math.min(backoffDelays[attempt] || 4000, maxRetryWaitMs);
            console.warn(`[LLMDefense] ⚠️ Gemini ${modelType}(${cleanModel}) 네트워크/타임아웃 오류(${fetchErr.message}). 백오프 대기 후 재시도 (${attempt + 1}/${maxRetries}회, ${delay / 1000}초 대기)...`);
            await new Promise((r) => setTimeout(r, delay));
          } else {
            break;
          }
        }
      }
    }

    // 모든 후보 모델이 장기 429/할당량 소진으로 실패한 경우 서킷 브레이커 즉시 OPEN
    if (sawLongRetry429) {
      const quotaErr = lastError || new Error('GEMINI_DAILY_QUOTA_EXHAUSTED: 모든 Gemini 모델 일일 할당량 소진');
      quotaErr.code = 'GEMINI_DAILY_QUOTA_EXHAUSTED';
      quotaErr.isDailyQuotaExhausted = true;
      breaker.tripOpen(quotaErr);
      throw quotaErr;
    }

    // 모든 후보 모델 및 재시도 실패 시 서킷 브레이커 실패 기록
    breaker.recordFailure(lastError);
    throw lastError || new Error('모든 Gemini 모델 호출에 실패하였습니다.');
  }

  /**
   * [Antigravity-Comment]
   * 하위 호환 호출 래퍼 (예외를 던지지 않고 `{ success: false, reason, circuitOpen }` 형태로 반환)
   * @param {{ prompt: string, modelType?: string, temperature?: number }} params
   * @returns {Promise<Object>}
   */
  async callGeminiJson({ prompt, modelType = 'FLASH', temperature = 0.2 }) {
    try {
      return await this.callGeminiApiWithDefense(prompt, modelType);
    } catch (err) {
      return { success: false, reason: err.message, circuitOpen: !!err.circuitOpen };
    }
  }

  /**
   * [Antigravity-Comment]
   * 30분 단위 Flash 종합 판단 (Gemini Flash 적용)
   * - 네이버 금융/언론사 RSS 실시간 뉴스와 빠른 시황을 입력받아 30분 단위 단기 트렌드 시그널을 출력합니다.
   * @param {Array<Object>} [candidates=[]] - 평가 대상 종목 리스트
   * @param {Object} [context={}] - 추가 실행 컨텍스트 (`botsSummary`, `triggerType`, `slotLabel` 등)
   * @returns {Promise<Array<Object>>} 종목별 매매 의사결정 리스트
   */
  async evaluateFlashSignals(candidates = [], context = {}) {
    return await this._evaluateWithModel(candidates, {
      ...context,
      modelType: 'FLASH',
      timeframeLabel: '30분 단기 트렌드',
      focusArea: '실시간 뉴스 속보 감성, 호가창 수급 모멘텀, 단기 급등락 대응 및 30분 내 유효한 진입/이탈 타점',
    });
  }

  /**
   * [Antigravity-Comment]
   * 1시간 단위 Pro 심층 분석 (Gemini Pro 적용)
   * - 누적된 지표와 심층 프롬프트를 입력받아 1시간 단위 거시적/심층 트렌드를 출력합니다.
   * @param {Array<Object>} [candidates=[]] - 평가 대상 종목 리스트
   * @param {Object} [context={}] - 추가 실행 컨텍스트
   * @returns {Promise<Array<Object>>} 종목별 매매 의사결정 리스트
   */
  async evaluateProDeepAnalysis(candidates = [], context = {}) {
    return await this._evaluateWithModel(candidates, {
      ...context,
      modelType: 'PRO',
      timeframeLabel: '1시간 거시/심층 트렌드',
      focusArea: '일봉 20MA/60분봉 60MA 이동평균선 괴리율, 거시 경제 환경(환율·금리), 종목별 펀더멘털 및 1시간 이상 유지될 중기 추세 지지/저항',
    });
  }

  /**
   * [Antigravity-Comment]
   * 기존 시그니처 호환용 진입점으로 `context.modelType`에 따라 Flash 또는 Pro 분석기로 자동 분기합니다.
   * @param {Array<Object>} [candidates=[]] - 평가 대상 종목 리스트
   * @param {Object} [context={}] - `modelType` 포함 컨텍스트
   * @returns {Promise<Array<Object>>}
   */
  async evaluateTradeSignals(candidates = [], context = {}) {
    const modelType = String(context.modelType || 'FLASH').toUpperCase();
    if (modelType === 'PRO') {
      return await this.evaluateProDeepAnalysis(candidates, context);
    }
    return await this.evaluateFlashSignals(candidates, context);
  }

  /**
   * [Antigravity-Comment]
   * 내부 공통 LLM 평가 실행 엔진
   * - 처리 흐름:
   *   1) DB(`stock_news`)에서 최신 뉴스 30건 조회
   *   2) DB(`bots`, `bot_positions`)에서 실전 퀀트 봇 및 보유 포지션 요약 생성
   *   3) Gemini API 키 미설정 시 즉시 `generateFallbackDecisions()` 규칙 기반 폴백 실행
   *   4) DB(`market_regime_filter`)의 한·미 시장 체제(action/multiplier/reason)를 프롬프트에 주입
   *   5) `callGeminiApiWithDefense()` 호출 -> 실패(서킷 OPEN 포함) 또는 빈/파싱불가 응답 시 폴백 전환
   *   6) 응답 정규화 후 `saveDecisionsToDb()` 및 `saveLatestAnalysisToDb()`로 DB 영속화
   * - 부수효과: `this.lastEvaluationMeta[modelType]` 갱신, `ai_trade_decisions`·`system_settings` DB 기록
   * @param {Array<Object>} [candidates=[]] - 평가 대상 후보 종목 배열
   * @param {Object} [context={}] - 모델 타입, 타임프레임 라벨, 트리거 유형 등 실행 컨텍스트
   * @returns {Promise<Array<Object>>} 정규화된 종목별 매매 의사결정 리스트
   */
  async _evaluateWithModel(candidates = [], context = {}) {
    const db = this.getDb();
    const modelType = String(context.modelType || 'FLASH').toUpperCase();
    const isPro = modelType === 'PRO';
    const { geminiApiKey } = this.loadGeminiConfig(modelType);

    // 1. 최근 수집된 뉴스 상위 30건 (네이버 금융, 한경, 매경, 구글 등)
    let recentNews = [];
    try {
      recentNews = db.prepare(`
        SELECT id, title, summary, sentiment, keywords, source, created_at
        FROM stock_news
        ORDER BY id DESC LIMIT 30
      `).all() || [];
    } catch (e) {
      console.warn('[LLMDecisionService] 뉴스 조회 실패:', e.message);
    }

    // 2. 봇 상태 요약
    let botsSummaryText = context.botsSummary || '';
    if (!botsSummaryText) {
      try {
        const realBots = db.prepare(`
          SELECT bot_id, name, nickname, real_allocated_capital, real_status_msg, take_profit_pct, stop_loss_pct
          FROM bots WHERE is_real_selected = 1
        `).all();
        const openRealPos = db.prepare(`
          SELECT bot_id, stock_name, stock_code, qty, avg_buy_price
          FROM bot_positions WHERE trade_mode = 'REAL' AND status = 'OPEN'
        `).all();
        botsSummaryText = realBots.map((b) => {
          const posList = openRealPos
            .filter((p) => p.bot_id === b.bot_id)
            .map((p) => `${p.stock_name}(${p.stock_code}) ${p.qty}주`)
            .join(', ') || '보유 포지션 없음';
          return `- ${b.name}(${b.nickname}): 예산 ${Number(b.real_allocated_capital || 0).toLocaleString()}원, 익절 +${b.take_profit_pct}%/손절 -${b.stop_loss_pct}%, 보유[${posList}], 상태[${b.real_status_msg || '정상'}]`;
        }).join('\n');
      } catch (e) {}
    }

    // 3. 후보 종목 기본값
    const targetCandidates = candidates.length > 0 ? candidates : DEFAULT_FALLBACK_CANDIDATES;

    if (!geminiApiKey) {
      console.warn(`[LLMDecisionService] Gemini API 키 부재 -> ${modelType} 규칙 기반 폴백 시그널 적용`);
      return this.generateFallbackDecisions(targetCandidates, recentNews, botsSummaryText, { ...context, modelType });
    }

    // 프롬프트 토큰 한도 내에서 최신 기사 20건, 요약 90자까지만 반영
    const newsContext = recentNews.slice(0, 20).map((n, i) => {
      const title = cleanDecisionText(n.title);
      const summary = cleanDecisionText(n.summary).slice(0, 90);
      return `[기사 ${i + 1}] (${n.sentiment || 'NEUTRAL'} | ${n.source || '증시속보'}) ${title}${summary ? ` - ${summary}` : ''}`;
    }).join('\n');

    const candidateListStr = targetCandidates.map((c) => {
      const code = cleanDecisionText(c.code ?? c.symbol ?? c.stock_code);
      const name = cleanDecisionText(c.name ?? c.stock_name) || code;
      return `- [${c.market || 'KR'}] ${name}(${code}): ${c.isFractional ? '미국 소수점 금액 주문 가능' : '국내 온주(1주 단위) 주문'}`;
    }).join('\n');

    // 거시 경제 및 체제 데이터 (Pro 심층 분석 시 강조)
    let filterRow = null;
    try {
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    const parseMult = (val, fallback = 1.0) => {
      if (val === null || val === undefined || val === '') return fallback;
      const n = Number(val);
      return Number.isFinite(n) ? n : fallback;
    };
    const macroContext = [
      `- 🇰🇷 한국 시장 체제: ${filterRow?.kr_recommended_action || 'NORMAL'} (배율: ${Math.round(parseMult(filterRow?.kr_position_size_multiplier, 1.0) * 100)}%, 사유: ${filterRow?.kr_reason || '정상'})`,
      `- 🇺🇸 미국 시장 체제: ${filterRow?.us_recommended_action || 'NORMAL'} (배율: ${Math.round(parseMult(filterRow?.us_position_size_multiplier, 1.0) * 100)}%, 사유: ${filterRow?.us_reason || '정상'})`,
      `- 분석 주기 및 분석 모델: ${isPro ? 'Gemini 1.5 Pro (1시간 단위 거시·심층 퀀트 분석)' : 'Gemini 1.5 Flash (30분 단위 뉴스·시황 고속 스캔)'}`,
    ].join('\n');

    const prompt = `
당신은 월스트리트와 여의도 탑티어 퀀트 헤지펀드의 수석 AI 전략가입니다.
현재 모드는 [${isPro ? 'Gemini Pro 1시간 심층 퀀트 분석' : 'Gemini Flash 30분 고속 시황 판단'}] 엔진입니다.

아래에 제공된 ${isPro ? '누적된 시장 거시 지표, 60분봉/일봉 추세, 심층 수급 및' : '네이버 금융 및 주요 언론사 실시간 속보 뉴스와 빠른 시황'} 데이터를 바탕으로:
1) marketBriefing: ${isPro ? '1시간 단위 거시적 관점의 종합 심층 브리핑' : '30분 단위 실시간 빠른 시황 판단'}
2) krMarketOverview: 🇰🇷 한국 주식 시장(KRX) 구두 시황 해설
3) usMarketOverview: 🇺🇸 미국 주식 시장(NYSE/NASDAQ) 구두 시황 해설
4) verbalOverview: 3개 파트([🇰🇷 한국 시장], [🇺🇸 미국 시장], [🤖 실전 봇 진단])로 구분된 상세 브리핑
5) market_regime / confidence / allowed_families / regime_multiplier / hot_sectors / avoid_tickers: Soft Regime Routing용 구조화 시장 국면 메타데이터
   - market_regime: 'BULLISH_MOMENTUM' (강세·거래량 폭발), 'NEUTRAL_BOX' (횡보·박스권), 'BEARISH_DEFENSE' (급락·거시 악재) 중 택1
   - confidence: 현재 시장 레짐 판단 확신도 (0~100 정수)
   - allowed_families: 현재 레짐에서 진입 허용할 전략군 배열 (예: ["BREAKOUT", "TREND", "REVERSION"])
   - regime_multiplier: 신규 진입 예산 배율 (0.0 ~ 1.2)
   - hot_sectors: 최근 호재/수급 집중 섹터 배열 (예: ["반도체", "AI"])
   - avoid_tickers: 악재 또는 리스크로 신규 진입 회피할 종목 코드 배열 (예: ["TSLA"])
6) decisions: 각 종목에 대한 매매 판단(BUY, HOLD, SELL), 신뢰도(0~100), 감성점수(-10.0 ~ +10.0), 근거 뉴스 및 구체적 사유
를 JSON 객체로 작성해주세요.

[분석 핵심 중점사항]
- 주기: ${context.timeframeLabel || (isPro ? '1시간 단위 심층 트렌드' : '30분 단위 단기 트렌드')}
- 중점 영역: ${context.focusArea || (isPro ? '거시 경제, 20MA/60MA 이동평균선, 종목 펀더멘털' : '실시간 속보 뉴스 감성, 단기 수급, 즉시성 호재/악재')}

[시장 체제 및 거시 환경]
${macroContext}

[현재 실전 가동 퀀트 봇 및 보유 포지션 현황]
${botsSummaryText || '3대 실전 퀀트 봇 정상 가동 중'}

[분석 대상 종목군]
${candidateListStr}

[최근 수집 실시간 뉴스]
${newsContext || '최근 뉴스가 아직 충분치 않습니다. 글로벌 테크 반도체 및 AI 밸류체인 수혜 관점으로 평가해주세요.'}

[평가 지침 및 규칙]
1. decisions 배열: 각 종목에 대해 'BUY'(매수 권고), 'HOLD'(관망), 'SELL'(매도/리스크 관리)을 부여하세요.
2. ${isPro ? 'Pro 심층 분석 모드이므로, 단기 잡음(Noise)에 휘둘리지 않고 펀더멘털과 60분봉/일봉 지지선, 거시 리스크를 기준으로 보수적이고 깊이 있게 추론하세요.' : 'Flash 모드이므로 실시간 속보 뉴스 키워드와 단기 수급 탄력을 기민하게 반영하여 30분 단위 단기 시그널을 신속하게 도출하세요.'}
3. 🇰🇷 한국 종목과 🇺🇸 미국 종목은 서로 독립적으로 평가하세요 (코스피 지표와 나스닥 지표 각각 적용).
4. 'BUY' 신호는 확신도(confidence) 70% 이상, 호재 감성점수(sentimentScore) +3.0점 이상일 때 부여하세요.
5. 각 종목의 'reasoning' 필드는 최근 뉴스 제목과 핵심 이슈를 직접 언급하며 ${isPro ? '1시간 단위 심층 거시/기술적 관점' : '30분 단위 단기 트렌드/뉴스 모멘텀 관점'}에서 2~3문장의 생생한 구어체로 서술하세요.
6. 반드시 아래 JSON 객체 스키마 형식으로만 응답하세요.

[응답 JSON 스키마]
{
  "marketBriefing": "${isPro ? '[1시간 Pro 심층 퀀트 분석]' : '[30분 Flash 실시간 종합 판단]'} ...",
  "krMarketOverview": "🇰🇷 [한국 시장] ...",
  "usMarketOverview": "🇺🇸 [미국 시장] ...",
  "verbalOverview": "### 🇰🇷 [한국 시장 종합 진단]\n...\n\n### 🇺🇸 [미국 시장 종합 진단]\n...\n\n### 🤖 [실전 봇 진단]\n...",
  "market_regime": "BULLISH_MOMENTUM | NEUTRAL_BOX | BEARISH_DEFENSE",
  "confidence": 82,
  "allowed_families": ["BREAKOUT", "TREND"],
  "regime_multiplier": 1.0,
  "hot_sectors": ["반도체", "AI"],
  "avoid_tickers": [],
  "decisions": [
    {
      "symbol": "AAPL",
      "name": "애플",
      "market": "US",
      "action": "BUY",
      "confidence": 85,
      "sentimentScore": 7.5,
      "related_news": "애플 AI 채택 가속화 및 서비스 부문 분기 호실적",
      "reasoning": "...",
      "isFractional": true,
      "suggestedBudgetRatio": 0.35
    }
  ]
}
`;

    if (!this.lastEvaluationMeta) this.lastEvaluationMeta = {};
    let apiResult = null;
    try {
      apiResult = await this.callGeminiApiWithDefense(prompt, modelType);
    } catch (defenseErr) {
      this.lastEvaluationMeta[modelType] = {
        allModelsFailed: true,
        circuitOpen: !!defenseErr.circuitOpen,
        reason: defenseErr.message,
      };
      console.warn(`[LLMDecisionService] 🛡️ Gemini ${modelType} API 방어/서킷 브레이커 발동 (${defenseErr.message}) -> 내장 퀀트 감성 폴백 전환`);
      return this.generateFallbackDecisions(targetCandidates, recentNews, botsSummaryText, { ...context, modelType, circuitOpen: !!defenseErr.circuitOpen });
    }

    if (apiResult && apiResult.success && apiResult.parsed) {
      const parsed = apiResult.parsed;
      const rawDecisionsList = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.decisions) ? parsed.decisions : []);

      const decisionsList = this.normalizeDecisionsList(rawDecisionsList, targetCandidates);
      if (decisionsList.length > 0) {
        this.lastEvaluationMeta[modelType] = {
          allModelsFailed: false,
          circuitOpen: false,
          usedModel: apiResult.usedModel,
        };
        const regimeMeta = this.buildRegimeMetaFromParsed(parsed, decisionsList, filterRow, modelType, context.modelTier);
        this.saveDecisionsToDb(decisionsList, modelType, regimeMeta, targetCandidates);
        const defaultSummaries = this.buildDefaultAnalysisSummaries(decisionsList, botsSummaryText, { ...context, modelType });
        const marketBriefing = parsed?.marketBriefing || defaultSummaries.marketBriefing;
        const krMarketOverview = parsed?.krMarketOverview || defaultSummaries.krMarketOverview;
        const usMarketOverview = parsed?.usMarketOverview || defaultSummaries.usMarketOverview;
        let verbalOverview = parsed?.verbalOverview;
        // LLM이 verbalOverview를 문자열 대신 구조화 객체로 반환한 경우 마크다운 섹션 문자열로 변환
        if (verbalOverview && typeof verbalOverview === 'object') {
          const parts = [];
          if (verbalOverview.krMarket || verbalOverview.kr) parts.push(`### 🇰🇷 [한국 주식 시장 (KRX: KOSPI / KOSDAQ)] 종합 분석 & 온주 전략\n- ${verbalOverview.krMarket || verbalOverview.kr}`);
          if (verbalOverview.usMarket || verbalOverview.us) parts.push(`### 🇺🇸 [미국 주식 시장 (US: NYSE / NASDAQ)] 종합 분석 & 소수점 전략\n- ${verbalOverview.usMarket || verbalOverview.us}`);
          if (verbalOverview.botDiagnostic || verbalOverview.bot) parts.push(`### 🤖 [실전 퀀트 봇 & 알고리즘 매매 진단]\n- ${verbalOverview.botDiagnostic || verbalOverview.bot}`);
          verbalOverview = parts.length > 0 ? parts.join('\n\n') : JSON.stringify(verbalOverview);
        }
        if (!verbalOverview) verbalOverview = defaultSummaries.verbalOverview;

        this.saveLatestAnalysisToDb({
          marketBriefing,
          krMarketOverview,
          usMarketOverview,
          verbalOverview,
          triggerType: context.triggerType || 'AUTO',
          slotLabel: context.slotLabel || (isPro ? '1시간 Pro 심층분석' : '30분 Flash 자동분석'),
          modelType,
        });
        return decisionsList;
      }
    }

    this.lastEvaluationMeta[modelType] = {
      allModelsFailed: true,
      circuitOpen: false,
      reason: 'PARSE_OR_EMPTY_RESPONSE',
    };
    console.warn(`[LLMDecisionService] Gemini ${modelType} API 응답 실패/파싱불가 -> 내장 퀀트 폴백 적용`);
    return this.generateFallbackDecisions(targetCandidates, recentNews, botsSummaryText, { ...context, modelType });
  }

  /**
   * [Antigravity-Comment]
   * 종목별 의사결정 배열과 `market_regime_filter` DB 상태를 조합해 대시보드 표시용 한·미 시장 요약 및 구어체 브리핑을 생성합니다.
   * - LLM 응답에 요약 필드가 누락되었거나 폴백 모드일 때 기본 브리핑 텍스트를 제공합니다.
   * @param {Array<Object>} decisions - 정규화된 의사결정 배열
   * @param {string} [botsSummaryText=''] - 실전 봇 상태 요약 문자열
   * @param {Object} [context={}] - `triggerType`, `slotLabel` 등 메타데이터
   * @returns {{ marketBriefing: string, krMarketOverview: string, usMarketOverview: string, verbalOverview: string }}
   */
  buildDefaultAnalysisSummaries(decisions, botsSummaryText = '', context = {}) {
    const db = this.getDb();
    const kstTimeStr = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date());

    let filterRow = null;
    try {
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    // 한국 시장 거시 체제 및 매수 차단 여부 판별
    const krAction = filterRow?.kr_recommended_action || 'NORMAL';
    const krReason = filterRow?.kr_reason || '한국 거시 지표 및 이동평균선 정상 구간';
    const krMult = filterRow?.kr_position_size_multiplier !== undefined ? Number(filterRow.kr_position_size_multiplier) : 1.0;
    const krRiskAlert = Number(filterRow?.kr_risk_alert || 0);
    const krIsHalted = krAction === 'HALT_NEW_BUYS' || krRiskAlert === 1;

    // 미국 시장 거시 체제 및 매수 차단 여부 판별
    const usAction = filterRow?.us_recommended_action || 'NORMAL';
    const usReason = filterRow?.us_reason || '미국 나스닥/S&P500 안정적 추세 유지';
    const usMult = filterRow?.us_position_size_multiplier !== undefined ? Number(filterRow.us_position_size_multiplier) : 1.0;
    const usRiskAlert = Number(filterRow?.us_risk_alert || 0);
    const usIsHalted = usAction === 'HALT_NEW_BUYS' || usRiskAlert === 1;

    const krDecisions = decisions.filter((d) => d.market === 'KR');
    const usDecisions = decisions.filter((d) => d.market === 'US');

    const krBuyList = krDecisions.filter((d) => d.action === 'BUY').sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
    const krHoldList = krDecisions.filter((d) => d.action === 'HOLD');
    const krSellList = krDecisions.filter((d) => d.action === 'SELL');

    const usBuyList = usDecisions.filter((d) => d.action === 'BUY').sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
    const usHoldList = usDecisions.filter((d) => d.action === 'HOLD');
    const usSellList = usDecisions.filter((d) => d.action === 'SELL');

    const modeLabel = context.triggerType === 'MANUAL' ? '수동 즉시 분석' : `정기 자동 분석(${context.slotLabel || '4시간 주기'})`;

    const krTopNames = krBuyList.slice(0, 4).map((d) => `${d.name || d.stock_name}(${d.symbol}, 확신도 ${d.confidence}%)`).join(', ') || '삼성전자, SK하이닉스';
    const usTopNames = usBuyList.slice(0, 4).map((d) => `${d.name || d.stock_name}(${d.symbol}, 확신도 ${d.confidence}%)`).join(', ') || '엔비디아(NVDA), QQQ, 애플(AAPL)';

    const krBadgeShort = krIsHalted ? '🔴매수차단' : krMult < 1.0 ? `🟡비중${Math.round(krMult * 100)}%` : '🟢정상매매';
    const usBadgeShort = usIsHalted ? '🔴매수차단' : usMult < 1.0 ? `🟡비중${Math.round(usMult * 100)}%` : '🟢정상매매';

    const marketBriefing = `[AI 실시간 한·미 시장 분석 & 봇 진단 | ${kstTimeStr} ${modeLabel}] ` +
      `🇰🇷한국장(${krBadgeShort} | 매수 ${krBuyList.length}건·관망 ${krHoldList.length}건) 및 ` +
      `🇺🇸미국장(${usBadgeShort} | 매수 ${usBuyList.length}건·관망 ${usHoldList.length}건) 분석 완료. ` +
      (krIsHalted
        ? `국내 증시 급락 리스크로 온주 매수는 전면 차단되며, 미국 [${usBuyList[0]?.name || usBuyList[0]?.stock_name || '엔비디아'}] 중심 소수점 분할 진입만 진행됩니다.`
        : `최우선 추천: 국내 [${krBuyList[0]?.name || krBuyList[0]?.stock_name || 'SK하이닉스'}], 미국 [${usBuyList[0]?.name || usBuyList[0]?.stock_name || '엔비디아'}].`);

    let krMarketOverview = '';
    if (krIsHalted) {
      krMarketOverview =
        `현재 한국 증시(KOSPI/KOSDAQ)는 급락 및 리스크 경보 발동으로 **신규 매수 차단(🔴 HALT_NEW_BUYS, 비중 0%)** 체제입니다. ` +
        `지표 분석 결과: ${krReason}. 코스피 지수가 일봉 20일 이동평균선을 대폭 하회하고 있어 추가 낙폭 리스크 방어를 위해 국내 온주 신규 매수는 전면 보류됩니다. ` +
        `국내 분석 대상 ${krDecisions.length}종목 중 매수 추천은 지수 안정화 시까지 보류(관망 ${krHoldList.length}건, 매도 ${krSellList.length}건)하며, 기보유 종목의 손절/익절 청산 관리만 엄격하게 집행됩니다.`;
    } else if (krMult < 1.0) {
      krMarketOverview =
        `현재 한국 증시(KOSPI/KOSDAQ)는 변동성 확대 구간으로 **투자비중 축소(🟡 REDUCE_SIZE, 비중 ${Math.round(krMult * 100)}%)** 체제입니다. ` +
        `지표 분석 결과: ${krReason}. 국내 분석 대상 ${krDecisions.length}종목 중 매수 유효(BUY) ${krBuyList.length}건이 포착되었으나 리스크 관리를 위해 축소된 비중으로 1주 온주 분할 진입합니다.`;
    } else {
      krMarketOverview =
        `현재 한국 증시(KOSPI/KOSDAQ)는 일봉 20일 이동평균선 상단 지지를 확보하며 **정상 거래 허용(🟢 Normal, 비중 100%)** 체제를 유지하고 있습니다. ` +
        `국내 분석 대상 ${krDecisions.length}종목 중 매수 유효(BUY) ${krBuyList.length}건, 관망(HOLD) ${krHoldList.length}건이 포착되었으며, ` +
        `특히 HBM 반도체 및 수출 실적 모멘텀이 집중된 ${krTopNames} 종목에서 강한 기관·외인 수급 시그널이 확인됩니다. ` +
        `주간 정규장(09:00~15:30 KST)에서는 키움증권 실시간 호가 지지선을 기반으로 1주 온주 단위 알고리즘 분할 진입이 유효합니다.`;
    }

    let usMarketOverview = '';
    if (usIsHalted) {
      usMarketOverview =
        `현재 미국 증시(NYSE/NASDAQ)는 거시 리스크 경보 발동으로 **신규 매수 차단(🔴 HALT_NEW_BUYS, 비중 0%)** 체제입니다. ` +
        `지표 분석 결과: ${usReason}. 나스닥 및 S&P500의 추가 하락 리스크를 방어하기 위해 미국 소수점 신규 매수는 일시 보류됩니다.`;
    } else if (usMult < 1.0) {
      usMarketOverview =
        `현재 미국 증시(NYSE/NASDAQ)는 단기 조정 구간으로 **투자비중 축소(🟡 REDUCE_SIZE, 비중 ${Math.round(usMult * 100)}%)** 체제입니다. ` +
        `지표 분석 결과: ${usReason}. 토스증권 소수점 주문 금액을 축소 산정하여 방어적으로 분할 매수합니다.`;
    } else {
      usMarketOverview =
        `현재 미국 증시(NYSE/NASDAQ)는 나스닥 100(QQQ) 지수가 일봉 20MA 및 장중 60MA 상단 추세를 유지하며 **정상 거래 허용(🟢 Normal, 비중 100%)** 체제에서 움직이고 있습니다. ` +
        `미국 분석 대상 ${usDecisions.length}종목 중 매수 유효(BUY) ${usBuyList.length}건, 관망(HOLD) ${usHoldList.length}건이 도출되었으며, ` +
        `글로벌 AI 인프라 투자를 주도하는 ${usTopNames} 중심으로 높은 호재 감성점수가 유지되고 있습니다. ` +
        `가용 예수금 규모에 맞춰 토스증권 소수점 금액 주문($1~$10)이 자동 산정되었으며, 미국 정규장(23:30~05:00 KST) 개장 즉시 신규 소수점 매수가 동시 집행됩니다.`;
    }

    const krAlgoLine = krIsHalted
      ? `- **🇰🇷 한국 온주 알고리즘 매매 판정**: **🔴 신규 매수 차단 (청산만 허용)** — 코스피 급락 및 리스크 경보로 신규 온주 매수가 일시 동결되었으며 기보유 종목만 관리합니다.`
      : `- **🇰🇷 한국 온주 알고리즘 매매 판정**: **🟢 정상 진행 (투자비중 ${Math.round(krMult * 100)}%)** — 주간 정규장 키움증권 호가 기반 1주 온주 자동 매수 집행 중.`;

    const usAlgoLine = usIsHalted
      ? `- **🇺🇸 미국 소수점 알고리즘 매매 판정**: **🔴 신규 매수 차단 (청산만 허용)** — 미국 지수 급락 경보로 신규 소수점 매수가 보류되었습니다.`
      : `- **🇺🇸 미국 소수점 알고리즘 매매 판정**: **🟢 정상 진행 (투자비중 ${Math.round(usMult * 100)}%)** — 미국 정규장(23:30 KST) 개장 즉시 100% LLM 호재 추천 종목(${usTopNames})으로 토스 소수점 자동 체결 진행.`;

    const verbalOverview =
      `### 🇰🇷 [한국 주식 시장 (KRX: KOSPI / KOSDAQ)] 종합 분석 & 온주 전략\n` +
      `- **시장 체제 및 지표 진단**: ${krMarketOverview}\n` +
      `- **국내 최우선 매수 추천 종목**: **${krTopNames}**\n\n` +
      `### 🇺🇸 [미국 주식 시장 (US: NYSE / NASDAQ)] 종합 분석 & 소수점 전략\n` +
      `- **시장 체제 및 빅테크 모멘텀**: ${usMarketOverview}\n` +
      `- **미국 최우선 소수점 추천 종목**: **${usTopNames}**\n\n` +
      `### 🤖 [실전 퀀트 봇 3기 & 한·미 분리 알고리즘 매매 진행 진단]\n` +
      `${krAlgoLine}\n` +
      `${usAlgoLine}\n` +
      (botsSummaryText ? `${botsSummaryText}` : `- 현재 실전 담당 3대 퀀트 봇은 목표 익절 및 손절 라인에 따라 포지션을 자동 관리하고 있습니다.`);

    return { marketBriefing, krMarketOverview, usMarketOverview, verbalOverview };
  }

  /**
   * [Antigravity-Comment]
   * 최신 시황 브리핑과 한·미 거시 레짐 스냅샷을 `system_settings` 테이블(`key='ai_latest_analysis_json'`)에 UPSERT 합니다.
   * - 부수효과: DB `system_settings` 테이블 갱신
   * @param {Object} params - 브리핑 및 트리거 메타 정보
   * @returns {Object} 저장된 스냅샷 페이로드 객체
   */
  saveLatestAnalysisToDb({ marketBriefing, krMarketOverview, usMarketOverview, verbalOverview, triggerType = 'AUTO', slotLabel = '' }) {
    const db = this.getDb();
    const nowIso = new Date().toISOString();
    const analyzedAtKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date());

    let filterRow = null;
    try {
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    const payload = {
      marketBriefing,
      krMarketOverview: krMarketOverview || '',
      usMarketOverview: usMarketOverview || '',
      verbalOverview,
      triggerType,
      slotLabel,
      analyzedAt: nowIso,
      analyzedAtKst,
      krRegime: {
        action: filterRow?.kr_recommended_action || 'NORMAL',
        regime: filterRow?.kr_market_regime || 'SIDEWAYS',
        reason: filterRow?.kr_reason || '',
        multiplier: filterRow?.kr_position_size_multiplier !== null && filterRow?.kr_position_size_multiplier !== undefined && Number.isFinite(Number(filterRow.kr_position_size_multiplier))
          ? Number(filterRow.kr_position_size_multiplier)
          : 1.0,
        riskAlert: Number(filterRow?.kr_risk_alert || 0),
      },
      usRegime: {
        action: filterRow?.us_recommended_action || 'NORMAL',
        regime: filterRow?.us_market_regime || 'BULL',
        reason: filterRow?.us_reason || '',
        multiplier: filterRow?.us_position_size_multiplier !== null && filterRow?.us_position_size_multiplier !== undefined && Number.isFinite(Number(filterRow.us_position_size_multiplier))
          ? Number(filterRow.us_position_size_multiplier)
          : 1.0,
        riskAlert: Number(filterRow?.us_risk_alert || 0),
      },
    };

    try {
      db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES ('ai_latest_analysis_json', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(JSON.stringify(payload), nowIso);
    } catch (e) {
      console.warn('[LLMDecisionService] 최신 시장/봇 진단 저장 오류:', e.message);
    }
    return payload;
  }

  /**
   * [Antigravity-Comment]
   * DB에서 가장 최근 저장된 AI 시장 분석 스냅샷을 조회합니다.
   * - 1차로 `system_settings('ai_latest_analysis_json')`를 읽고, 없으면 레거시 테이블 `ai_market_briefings`의 최신 레코드로 폴백합니다.
   * @returns {Object|null} 최신 분석 스냅샷 객체 또는 null
   */
  getLatestAnalysisFromDb() {
    const db = this.getDb();
    try {
      const row = db.prepare("SELECT value FROM system_settings WHERE key = 'ai_latest_analysis_json'").get();
      if (row && row.value) {
        return JSON.parse(row.value);
      }
      const bRow = db.prepare("SELECT briefing_text, created_at FROM ai_market_briefings ORDER BY id DESC LIMIT 1").get();
      if (bRow) {
        return {
          marketBriefing: bRow.briefing_text,
          verbalOverview: bRow.briefing_text,
          triggerType: 'AUTO',
          slotLabel: '',
          analyzedAt: bRow.created_at,
          analyzedAtKst: bRow.created_at,
        };
      }
    } catch (e) {}
    return null;
  }

  /**
   * [Antigravity-Comment]
   * LLM 미설정, API 장애 또는 서킷 브레이커 OPEN 시 작동하는 규칙·뉴스 감성 기반 폴백 의사결정 생성기
   * - 판단 우선순위:
   *   1) `market_regime_filter`의 블랙리스트 종목 여부 -> `HOLD` (신규 매수 차단)
   *   2) 서킷 브레이커 OPEN 폴백(`context.circuitOpen`) -> 보수적 `HOLD` (자동 BUY 생성 중단)
   *   3) 시장별 `HALT_NEW_BUYS` -> `HOLD`
   *   4) 매칭 뉴스 감성(`BEARISH` / `BULLISH`) 및 `REDUCE_SIZE` 여부 -> `SELL`/`HOLD`/`BUY` 분기
   * - 부수효과: 생성된 폴백 의사결정 및 요약을 DB(`ai_trade_decisions`, `system_settings`)에 저장합니다.
   * @param {Array<Object>} candidates - 후보 종목 배열
   * @param {Array<Object>} [recentNews=[]] - 최근 수집 뉴스 배열
   * @param {string} [botsSummaryText=''] - 실전 봇 현황 문자열
   * @param {Object} [context={}] - `modelType`, `circuitOpen`, `modelTier` 등 컨텍스트
   * @returns {Array<Object>} 폴백 의사결정 배열
   */
  generateFallbackDecisions(candidates, recentNews = [], botsSummaryText = '', context = {}) {
    const db = this.getDb();
    let filterRow = null;
    try {
      filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get() || null;
    } catch (e) {}

    const krAction = filterRow?.kr_recommended_action || 'NORMAL';
    const krReason = filterRow?.kr_reason || '한국 시장 안정적 흐름';
    const krIsHalted = krAction === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1;

    const usAction = filterRow?.us_recommended_action || 'NORMAL';
    const usReason = filterRow?.us_reason || '미국 증시 우상향 추세';
    const usIsHalted = usAction === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;
    const krIsReduced = !krIsHalted && krAction === 'REDUCE_SIZE';
    const usIsReduced = !usIsHalted && usAction === 'REDUCE_SIZE';
    const isCircuitOpenFallback = Boolean(context.circuitOpen);
    let krBlacklistSet = new Set();
    let usBlacklistSet = new Set();
    try {
      krBlacklistSet = new Set(JSON.parse(filterRow?.kr_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]').map((s) => String(s).toUpperCase()));
      usBlacklistSet = new Set(JSON.parse(filterRow?.us_blacklist_tickers_json || filterRow?.blacklist_tickers_json || '[]').map((s) => String(s).toUpperCase()));
    } catch (_) {}

    const results = candidates.map((c) => {
      const code = cleanDecisionText(c.code ?? c.symbol ?? c.stock_code);
      const name = cleanDecisionText(c.name ?? c.stock_name) || code;
      const market = cleanDecisionText(c.market).toUpperCase() || (/^\d{6}$/.test(code) ? 'KR' : 'US');
      const isKr = market === 'KR';
      const keywords = STOCK_KEYWORDS[code] || [name, code];

      // 최근 뉴스 30건 중 종목 키워드와 매칭되는 최신 뉴스 탐색
      const matchedNews = recentNews.find((n) => {
        const title = n.title || '';
        const summary = n.summary || '';
        const kw = n.keywords || '';
        return keywords.some((k) => title.includes(k) || summary.includes(k) || kw.includes(k));
      }) || recentNews[0] || null;

      const newsTitle = matchedNews?.title || (isKr ? '국내 증시 수급 및 섹터 모멘텀 점검' : '글로벌 테크 증시 및 수급 모멘텀 분석');
      const newsSentiment = matchedNews?.sentiment || 'NEUTRAL';
      const isBlacklisted = isKr ? krBlacklistSet.has(code.toUpperCase()) : usBlacklistSet.has(code.toUpperCase());

      let action = 'HOLD';
      let confidence = 60;
      let sentimentScore = 0;
      let reasoning = '';

      if (isBlacklisted) {
        action = 'HOLD';
        confidence = 50;
        sentimentScore = -4.0;
        reasoning = `📰 [블랙리스트 차단] "${newsTitle}" — 거시 리스크 필터에 의해 악재 회피 종목(${code})으로 지정되어 신규 매수를 보류(HOLD)합니다.`;
      } else if (isCircuitOpenFallback) {
        action = 'HOLD';
        confidence = 55;
        sentimentScore = newsSentiment === 'BEARISH' ? -3.0 : 0;
        reasoning = `🛡️ [LLM 서킷 OPEN 안전 관망] "${newsTitle}" — Gemini API 장애 보호 중으로 자동 BUY 시그널 생성을 중단하고 순수 퀀트/거시 필터 기준으로 보수적 관망(HOLD)합니다.`;
      } else if (isKr) {
        if (krIsHalted) {
          action = 'HOLD';
          confidence = 55;
          sentimentScore = -2.8;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 최근 언론 보도에도 불구하고, 현재 국내 증시는 급락 경보(코스피 20일선 대폭 하회 및 리스크 차단) 발동으로 국내 온주 신규 매수가 일시 전면 차단(🔴 HALT_NEW_BUYS) 상태입니다. 무리한 물타기나 신규 진입보다는 지수 안정세 확인 시까지 관망(HOLD)을 유지하시고 기보유 포지션 관리에 집중하시기를 권고합니다.`;
        } else if (newsSentiment === 'BEARISH') {
          action = 'SELL';
          confidence = 74;
          sentimentScore = -4.5;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 최근 악재성 뉴스 및 단기 차익 실현 매물 출회 가능성이 관측되고 있습니다. 키움증권 호가 매도 우위 상태를 점검하시며 보유 비중을 축소하시거나 현금을 확보하여 리스크를 관리하시는 전략을 추천합니다.`;
        } else if (krIsReduced && newsSentiment !== 'BULLISH') {
          action = 'HOLD';
          confidence = 60;
          sentimentScore = -0.5;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 국내 증시 비중 축소(🟡 REDUCE_SIZE) 구간으로 뚜렷한 호재 확인 전까지 관망(HOLD)을 유지합니다.`;
        } else {
          action = 'BUY';
          confidence = 81;
          sentimentScore = 6.8;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 최근 언론에 보도된 긍정적인 실적 및 수급 모멘텀에 힘입어 양호한 흐름이 이어지고 있습니다. 키움증권 호가 지지선을 확인하시면서 1주 온주 단위 분할 매수로 접근하시는 전략이 유효합니다.`;
        }
      } else {
        // 미국 주식
        if (usIsHalted) {
          action = 'HOLD';
          confidence = 58;
          sentimentScore = -2.2;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 미국 증시 급락 경보 발동으로 소수점 신규 매수가 일시 보류되었습니다. 나스닥 지수의 기술적 지지력 회복을 확인하신 후 진입하시기 바랍니다.`;
        } else if (newsSentiment === 'BEARISH') {
          action = 'HOLD';
          confidence = 68;
          sentimentScore = 1.0;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 최근 단기 변동성 요인이 보도되고 있어 성급한 매수보다는 미국 정규장 개장 후 60분 이동평균선 지지 여부를 확인하며 관망(HOLD)하시는 것을 추천합니다.`;
        } else if (usIsReduced && newsSentiment !== 'BULLISH') {
          action = 'HOLD';
          confidence = 62;
          sentimentScore = -0.5;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 미국 증시 비중 축소(🟡 REDUCE_SIZE) 방어 구간으로 뚜렷한 호재 확인 전까지 보수적 관망(HOLD)을 유지합니다.`;
        } else {
          action = 'BUY';
          confidence = 86;
          sentimentScore = 8.1;
          reasoning = `📰 [관련 뉴스] "${newsTitle}" — 미국 증시는 나스닥 100(QQQ)이 20MA 상단에서 견조한 상승 추세를 유지하는 가운데, 해당 종목에 대한 글로벌 호재 모멘텀이 확인됩니다. 토스증권 소수점 금액 주문($1~$10)을 활용하여 미국 정규장 개장 시 소액 분할 매수로 비중을 늘려가시는 전략을 적극 추천해 드립니다.`;
        }
      }

      const isPro = String(context.modelType || '').toUpperCase() === 'PRO';
      if (isPro) {
        if (action === 'BUY') {
          reasoning = `📊 [Pro 거시/심층 분석 | 1시간 추세] "${newsTitle}" 관련 밸류에이션 호재와 함께 중기 이평선(20MA/60MA) 상단 지지가 견고합니다. 거시 지표 안정세 속에서 분할 매수 관점을 유지합니다.`;
        } else if (action === 'SELL') {
          reasoning = `⚠️ [Pro 거시/심층 분석 | 1시간 추세] "${newsTitle}" 관련 하방 압력 및 거시 리스크가 심화되고 있습니다. 중기 추세 이탈 방어를 위해 보수적 비중 축소 및 매도를 권고합니다.`;
        } else {
          reasoning = `⚖️ [Pro 거시/심층 분석 | 1시간 추세] "${newsTitle}" 보도 속에서 방향성 탐색 구간입니다. 거시 경제 지표와 수급 전환 확인 시까지 관망(HOLD)을 유지합니다.`;
        }
      }

      return {
        symbol: code,
        name,
        market,
        action,
        confidence,
        sentimentScore,
        related_news: newsTitle,
        reasoning,
        modelType: isPro ? 'PRO' : 'FLASH',
        isFractional: typeof c.isFractional === 'boolean' ? c.isFractional : !isKr,
        suggestedBudgetRatio: 0.35,
      };
    });

    const usedModelType = String(context.modelType || 'FLASH').toUpperCase();
    const resolvedFallbackTier = isCircuitOpenFallback
      ? (usedModelType === 'PRO' ? 'FALLBACK_QUANT_60M' : 'FALLBACK_QUANT_30M')
      : context.modelTier;
    const regimeMeta = this.buildFallbackRegimeMeta(results, recentNews, filterRow, usedModelType, resolvedFallbackTier);
    this.saveDecisionsToDb(results, usedModelType, regimeMeta);
    const defaultSummaries = this.buildDefaultAnalysisSummaries(results, botsSummaryText, context);
    this.saveLatestAnalysisToDb({
      marketBriefing: defaultSummaries.marketBriefing,
      krMarketOverview: defaultSummaries.krMarketOverview,
      usMarketOverview: defaultSummaries.usMarketOverview,
      verbalOverview: defaultSummaries.verbalOverview,
      triggerType: context.triggerType || 'AUTO',
      slotLabel: context.slotLabel || (usedModelType === 'PRO' ? '1시간 Pro 심층분석' : '30분 Flash 자동분석'),
      modelType: usedModelType,
    });
    return results;
  }

  /**
   * [Antigravity-Comment]
   * LLM JSON 응답(`parsed`)과 정규화된 종목 의사결정 목록(`decisionsList`)으로부터 Soft Regime Routing 메타데이터를 구성합니다.
   * - `parsed.market_regime`이 누락된 경우 매수/매도 비율, 평균 감성점수, 한·미 시장 동시 중단 여부를 기반으로 레짐을 자동 추론합니다.
   * - `avoidTickers`에는 LLM이 지목한 `avoid_tickers`와 개별 `SELL` 판정 종목을 합쳐 중복 제거합니다.
   * - `regimeMultiplier`는 [0.0, 1.2] 범위로 클램핑합니다.
   * @param {Object} [parsed={}] - LLM 응답 JSON
   * @param {Array<Object>} [decisionsList=[]] - 정규화된 종목별 의사결정 배열
   * @param {Object|null} [filterRow=null] - `market_regime_filter` 행
   * @param {string} [modelType='FLASH'] - 모델 구분자
   * @param {string|null} [overrideModelTier=null] - 명시적 `model_tier` 라벨
   * @returns {Object} `modelTier`, `marketRegime`, `regimeConfidence`, `allowedFamilies`, `regimeMultiplier`, `hotSectors`, `avoidTickers`
   */
  buildRegimeMetaFromParsed(parsed = {}, decisionsList = [], filterRow = null, modelType = 'FLASH', overrideModelTier = null) {
    const cleanModelType = String(modelType || 'FLASH').toUpperCase() === 'PRO' ? 'PRO' : 'FLASH';
    const modelTier = overrideModelTier || (cleanModelType === 'PRO' ? 'GEMINI_PRO_60M' : 'GEMINI_FLASH_30M');

    const buyCount = decisionsList.filter((d) => String(d.action).toUpperCase() === 'BUY').length;
    const sellCount = decisionsList.filter((d) => String(d.action).toUpperCase() === 'SELL').length;
    const avgSentiment = decisionsList.length > 0
      ? decisionsList.reduce((acc, d) => acc + Number(d.sentimentScore ?? d.sentiment_score ?? 0), 0) / decisionsList.length
      : 0;
    const avgDecisionConf = decisionsList.length > 0
      ? Math.round(decisionsList.reduce((acc, d) => acc + Number(d.confidence ?? 70), 0) / decisionsList.length)
      : 70;

    const krHalted = filterRow?.kr_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1;
    const usHalted = filterRow?.us_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;

    // LLM이 market_regime을 생략했을 때 사용하는 종목 신호·감성 기반 휴리스틱 레짐 추론
    let inferredRegime = 'NEUTRAL_BOX';
    if (krHalted && usHalted) {
      inferredRegime = 'BEARISH_DEFENSE';
    } else if (sellCount > buyCount || avgSentiment <= -1.5) {
      inferredRegime = 'BEARISH_DEFENSE';
    } else if (buyCount >= Math.max(1, Math.ceil(decisionsList.length * 0.5)) && avgSentiment >= 2.5) {
      inferredRegime = 'BULLISH_MOMENTUM';
    }

    const marketRegime = parsed?.market_regime
      ? normalizeMarketRegime(parsed.market_regime)
      : inferredRegime;

    const regimeConfidence = Number.isFinite(Number(parsed?.confidence))
      ? Math.max(0, Math.min(100, Math.round(Number(parsed.confidence))))
      : avgDecisionConf;

    const rawFamilies = Array.isArray(parsed?.allowed_families)
      ? parsed.allowed_families.map((f) => String(f || '').toUpperCase().trim()).filter((f) => ['BREAKOUT', 'TREND', 'REVERSION'].includes(f))
      : [];
    const allowedFamilies = rawFamilies.length > 0 ? rawFamilies : getDefaultAllowedFamiliesForRegime(marketRegime);

    const parsedMult = Number(parsed?.regime_multiplier);
    const regimeMultiplier = Number.isFinite(parsedMult)
      ? Math.max(0.0, Math.min(1.2, parsedMult))
      : getDefaultMultiplierForRegime(marketRegime);

    const hotSectors = Array.isArray(parsed?.hot_sectors)
      ? parsed.hot_sectors.map((s) => String(s || '').trim()).filter(Boolean)
      : [];

    const avoidTickersFromParsed = Array.isArray(parsed?.avoid_tickers)
      ? parsed.avoid_tickers.map((t) => normalizeTickerSymbol(t)).filter(Boolean)
      : [];
    const sellTickers = decisionsList
      .filter((d) => String(d.action || '').toUpperCase() === 'SELL')
      .map((d) => String(d.symbol || '').toUpperCase().trim())
      .filter(Boolean);
    const avoidTickers = Array.from(new Set([...avoidTickersFromParsed, ...sellTickers]));

    return {
      modelTier,
      marketRegime,
      regimeConfidence,
      allowedFamilies,
      regimeMultiplier,
      hotSectors,
      avoidTickers,
    };
  }

  /**
   * [Antigravity-Comment]
   * 폴백 의사결정 결과와 최근 뉴스 키워드 힌트를 조합해 시장 레짐 메타데이터를 생성합니다.
   * - 최근 뉴스에서 반도체/AI/모빌리티/바이오 섹터 힌트를 자동 추출합니다.
   * @param {Array<Object>} [results=[]] - 폴백 의사결정 배열
   * @param {Array<Object>} [recentNews=[]] - 최근 뉴스 목록
   * @param {Object|null} [filterRow=null] - `market_regime_filter` 행
   * @param {string} [modelType='FLASH'] - 모델 구분자
   * @param {string|null} [overrideModelTier=null] - 명시적 `model_tier` 라벨
   * @returns {Object} 폴백 시장 레짐 메타데이터
   */
  buildFallbackRegimeMeta(results = [], recentNews = [], filterRow = null, modelType = 'FLASH', overrideModelTier = null) {
    const cleanModelType = String(modelType || 'FLASH').toUpperCase() === 'PRO' ? 'PRO' : 'FLASH';
    const modelTier = overrideModelTier || (cleanModelType === 'PRO' ? 'GEMINI_PRO_60M' : 'GEMINI_FLASH_30M');

    const krHalted = filterRow?.kr_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow?.kr_risk_alert || 0) === 1;
    const usHalted = filterRow?.us_recommended_action === 'HALT_NEW_BUYS' || Number(filterRow?.us_risk_alert || 0) === 1;

    const buyCount = results.filter((r) => r.action === 'BUY').length;
    const sellCount = results.filter((r) => r.action === 'SELL').length;
    const avgSentiment = results.length > 0
      ? results.reduce((acc, r) => acc + Number(r.sentimentScore || 0), 0) / results.length
      : 0;
    const avgConf = results.length > 0
      ? Math.round(results.reduce((acc, r) => acc + Number(r.confidence || 70), 0) / results.length)
      : 70;

    let marketRegime = 'NEUTRAL_BOX';
    if (krHalted && usHalted) {
      marketRegime = 'BEARISH_DEFENSE';
    } else if (krHalted || usHalted || sellCount > buyCount || avgSentiment <= -1.0) {
      marketRegime = (sellCount >= Math.max(2, buyCount) || (krHalted && usHalted)) ? 'BEARISH_DEFENSE' : 'NEUTRAL_BOX';
    } else if (buyCount >= Math.max(1, Math.ceil(results.length * 0.6)) && avgSentiment >= 4.0) {
      marketRegime = 'BULLISH_MOMENTUM';
    }

    const sectorHints = new Set();
    for (const n of recentNews || []) {
      const text = `${n.title || ''} ${n.summary || ''} ${n.keywords || ''}`;
      if (/반도체|HBM|메모리|GPU/i.test(text)) sectorHints.add('반도체');
      if (/AI|인공지능|클라우드/i.test(text)) sectorHints.add('AI');
      if (/전기차|배터리|자동차/i.test(text)) sectorHints.add('모빌리티');
      if (/바이오|신약|헬스케어/i.test(text)) sectorHints.add('바이오');
    }

    const avoidTickers = results
      .filter((r) => r.action === 'SELL')
      .map((r) => String(r.symbol || '').toUpperCase().trim())
      .filter(Boolean);

    return {
      modelTier,
      marketRegime,
      regimeConfidence: avgConf,
      allowedFamilies: getDefaultAllowedFamiliesForRegime(marketRegime),
      regimeMultiplier: getDefaultMultiplierForRegime(marketRegime),
      hotSectors: Array.from(sectorHints),
      avoidTickers,
    };
  }

  /**
   * [Antigravity-Comment]
   * 원시 의사결정 배열의 각 항목을 `normalizeDecisionRecord()`로 정제하고 심볼 식별이 불가한 항목을 제외합니다.
   * @param {Array<Object>} [decisions=[]] - 원시 의사결정 배열
   * @param {Array<Object>} [candidates=[]] - 후보 종목 메타정보 배열
   * @returns {Array<Object>} 유효하고 정규화된 의사결정 배열
   */
  normalizeDecisionsList(decisions = [], candidates = []) {
    if (!Array.isArray(decisions) || decisions.length === 0) return [];
    const index = buildCandidateIndex(candidates);
    const normalized = [];
    let droppedCount = 0;

    for (const raw of decisions) {
      const item = normalizeDecisionRecord(raw, index);
      if (item) {
        normalized.push(item);
      } else {
        droppedCount++;
      }
    }

    if (droppedCount > 0) {
      console.warn(`[LLMDecisionService] symbol 누락/식별 불가 의사결정 ${droppedCount}건 제외 (유효 ${normalized.length}건 유지)`);
    }
    return normalized;
  }

  /**
   * [Antigravity-Comment]
   * 정규화된 종목별 매매 의사결정 목록을 `ai_trade_decisions` 테이블에 INSERT하고,
   * 모델 티어별 레짐 스냅샷(`ai_regime_snapshot_pro` / `ai_regime_snapshot_flash`)을 `system_settings`에 UPSERT 합니다.
   * - 부수효과: DB `ai_trade_decisions` 다중 행 삽입 및 `system_settings` 갱신
   * @param {Array<Object>} decisions - 저장할 의사결정 배열
   * @param {string} [modelType='FLASH'] - `'FLASH'` 또는 `'PRO'`
   * @param {Object} [regimeMeta={}] - 시장 레짐 메타데이터
   * @param {Array<Object>} [candidates=[]] - 심볼 정규화용 후보 종목 배열
   */
  saveDecisionsToDb(decisions, modelType = 'FLASH', regimeMeta = {}, candidates = []) {
    const validDecisions = this.normalizeDecisionsList(decisions, candidates);
    if (validDecisions.length === 0) {
      console.warn('[LLMDecisionService] 저장 가능한 유효 의사결정이 없어 DB 저장을 건너뜁니다.');
      return;
    }

    const db = this.getDb();
    const nowIso = new Date().toISOString();
    const cleanModelType = String(modelType || 'FLASH').toUpperCase() === 'PRO' ? 'PRO' : 'FLASH';
    const modelTier = regimeMeta?.modelTier || (cleanModelType === 'PRO' ? 'GEMINI_PRO_60M' : 'GEMINI_FLASH_30M');
    const marketRegime = normalizeMarketRegime(regimeMeta?.marketRegime || 'NEUTRAL_BOX');
    const allowedFamilies = Array.isArray(regimeMeta?.allowedFamilies) && regimeMeta.allowedFamilies.length > 0
      ? regimeMeta.allowedFamilies
      : getDefaultAllowedFamiliesForRegime(marketRegime);
    const regimeMultiplier = Number.isFinite(Number(regimeMeta?.regimeMultiplier))
      ? Math.max(0.0, Math.min(1.2, Number(regimeMeta.regimeMultiplier)))
      : getDefaultMultiplierForRegime(marketRegime);
    const hotSectors = Array.isArray(regimeMeta?.hotSectors) ? regimeMeta.hotSectors : [];
    const avoidTickers = Array.isArray(regimeMeta?.avoidTickers) ? regimeMeta.avoidTickers : [];

    const allowedFamiliesJson = JSON.stringify(allowedFamilies);
    const hotSectorsJson = JSON.stringify(hotSectors);
    const avoidTickersJson = JSON.stringify(avoidTickers);

    let lastDecisionId = null;
    try {
      const stmt = db.prepare(`
        INSERT INTO ai_trade_decisions (
          symbol, stock_name, market, action, confidence, sentiment_score,
          reasoning, related_news, suggested_order_type, executed_by, execution_status,
          model_type, model_tier, market_regime, allowed_families_json, regime_multiplier,
          hot_sectors_json, avoid_tickers_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const d of validDecisions) {
        const safeSymbol = (d.symbol && String(d.symbol).trim()) || 'MARKET';
        const safeStockName = ((d.name || d.stock_name) && String(d.name || d.stock_name).trim()) || '한·미 시장종합';
        const res = stmt.run(
          safeSymbol,
          safeStockName,
          d.market || 'GLOBAL',
          d.action || 'HOLD',
          Math.max(0, Math.min(100, Math.round(Number(d.confidence ?? 50)) || 0)),
          d.sentimentScore ?? d.sentiment_score ?? 0,
          d.reasoning || 'AI 시황 분석 결과',
          d.related_news || '',
          d.isFractional ? 'AMOUNT_FRACTIONAL' : 'UNIT_ORDER',
          'PYTHON_TOSS_EXECUTOR',
          d.action === 'BUY' ? 'READY_TO_EXECUTE' : 'SKIPPED_HOLD',
          cleanModelType,
          modelTier,
          marketRegime,
          allowedFamiliesJson,
          regimeMultiplier,
          hotSectorsJson,
          avoidTickersJson,
          nowIso
        );
        if (res && res.lastInsertRowid) {
          lastDecisionId = Number(res.lastInsertRowid);
        }
      }

      if (!lastDecisionId) {
        const row = db.prepare(`SELECT MAX(id) AS max_id FROM ai_trade_decisions WHERE model_tier = ?`).get(modelTier);
        if (row?.max_id) lastDecisionId = Number(row.max_id);
      }

      // 시장 레짐 신뢰도 및 메타 스냅샷 저장 (종목별 confidence와 분리된 시장 단위 신뢰도)
      const regimeConfidence = Number.isFinite(Number(regimeMeta?.regimeConfidence))
        ? Math.max(0, Math.min(100, Math.round(Number(regimeMeta.regimeConfidence))))
        : (validDecisions.length > 0
          ? Math.round(validDecisions.reduce((acc, d) => acc + Number(d.confidence ?? 70), 0) / validDecisions.length)
          : 70);
      const snapshotKey = cleanModelType === 'PRO' ? 'ai_regime_snapshot_pro' : 'ai_regime_snapshot_flash';
      const snapshotVal = JSON.stringify({
        lastDecisionId,
        modelTier,
        marketRegime,
        regimeConfidence,
        allowedFamilies,
        regimeMultiplier,
        hotSectors,
        avoidTickers,
        updatedAt: nowIso,
      });
      try {
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(snapshotKey, snapshotVal, nowIso);
      } catch (_) {}
    } catch (e) {
      console.warn('[LLMDecisionService] 의사결정 DB 저장 오류:', e.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 최근 저장된 `ai_trade_decisions` 이력을 최신순으로 조회합니다.
   * @param {number} [limit=20] - 최대 조회 건수
   * @param {string|null} [modelType=null] - 지정 시 해당 모델(`FLASH`/`PRO`)만 필터링
   * @returns {Array<Object>} 의사결정 레코드 배열
   */
  getRecentDecisions(limit = 20, modelType = null) {
    const db = this.getDb();
    try {
      if (modelType) {
        const cleanType = String(modelType).toUpperCase();
        return db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE model_type = ?
          ORDER BY id DESC LIMIT ?
        `).all(cleanType, limit);
      }
      return db.prepare(`
        SELECT * FROM ai_trade_decisions
        ORDER BY id DESC LIMIT ?
      `).all(limit);
    } catch (e) {
      return [];
    }
  }

  /**
   * [Antigravity-Comment]
   * 모델별(FLASH 또는 PRO) 종목별 최신 의사결정 목록 조회
   * - 구버전 스키마(`model_type` 컬럼 미존재) 환경에서도 동작하도록 전체 심볼별 최신 조회 폴백을 포함합니다.
   * @param {string} [modelType='FLASH'] - `'FLASH'` 또는 `'PRO'`
   * @returns {Array<Object>} 종목별 최신 의사결정 행 배열
   */
  getLatestDecisionsByModel(modelType = 'FLASH') {
    const db = this.getDb();
    const cleanType = String(modelType || 'FLASH').toUpperCase();
    try {
      const rows = db.prepare(`
        SELECT * FROM ai_trade_decisions
        WHERE model_type = ?
          AND id IN (
            SELECT MAX(id) FROM ai_trade_decisions
            WHERE model_type = ?
            GROUP BY symbol
          )
        ORDER BY id DESC
      `).all(cleanType, cleanType);
      return rows || [];
    } catch (e) {
      // model_type 컬럼이 구버전일 경우 전체 최신 조회 폴백
      try {
        return db.prepare(`
          SELECT * FROM ai_trade_decisions
          WHERE id IN (SELECT MAX(id) FROM ai_trade_decisions GROUP BY symbol)
          ORDER BY id DESC
        `).all() || [];
      } catch (_) {
        return [];
      }
    }
  }

  /**
   * [Antigravity-Comment]
   * `stock_news` 테이블에서 최근 수집된 뉴스 목록을 최신순으로 조회합니다.
   * @param {Object|null} [db=this.getDb()] - SQLite DB 인스턴스
   * @param {number} [limit=20] - 최대 조회 건수
   * @returns {Array<Object>} 뉴스 레코드 배열
   */
  loadRecentNewsFromDb(db = this.getDb(), limit = 20) {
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
  buildMarketSnapshotFromDb(db = this.getDb(), fact = null) {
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
  formatOllamaMarketBriefing(analysis = {}, fact = {}, newsItems = []) {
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
  saveMarketAnalysisToDb(analysisResult = {}, options = {}) {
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
  applyTier3SafeModeFallback({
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
  async run30MinFlashMarketAnalysis(options = {}) {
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
  async run60MinProMarketAnalysis(options = {}) {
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
}

/**
 * [Antigravity-Comment]
 * 30분 Flash 시장 분석을 서비스 인스턴스 생성 없이 바로 호출할 수 있는 모듈 레벨 편의 래퍼 함수입니다.
 * - `options.service`가 주입되면 해당 인스턴스를 재사용하여 서킷 브레이커 상태를 공유하고, 없으면 새 인스턴스를 생성합니다.
 * @param {Object} [options={}] - `run30MinFlashMarketAnalysis` 전달 옵션
 * @returns {Promise<Object>}
 */
export async function run30MinFlashMarketAnalysis(options = {}) {
  if (options.service && typeof options.service.run30MinFlashMarketAnalysis === 'function') {
    return await options.service.run30MinFlashMarketAnalysis(options);
  }
  const { getDb } = await import('../db/index.mjs');
  const service = new LLMDecisionService(env.PROJECT_ROOT, options.getDb || getDb);
  return await service.run30MinFlashMarketAnalysis(options);
}

/**
 * [Antigravity-Comment]
 * 60분 Pro 심층 시장 분석을 서비스 인스턴스 생성 없이 바로 호출할 수 있는 모듈 레벨 편의 래퍼 함수입니다.
 * - `options.service`가 주입되면 해당 인스턴스를 재사용하여 서킷 브레이커 상태를 공유하고, 없으면 새 인스턴스를 생성합니다.
 * @param {Object} [options={}] - `run60MinProMarketAnalysis` 전달 옵션
 * @returns {Promise<Object>}
 */
export async function run60MinProMarketAnalysis(options = {}) {
  if (options.service && typeof options.service.run60MinProMarketAnalysis === 'function') {
    return await options.service.run60MinProMarketAnalysis(options);
  }
  const { getDb } = await import('../db/index.mjs');
  const service = new LLMDecisionService(env.PROJECT_ROOT, options.getDb || getDb);
  return await service.run60MinProMarketAnalysis(options);
}

