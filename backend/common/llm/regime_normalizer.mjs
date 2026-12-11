/**
 * LLM 시장 레짐 상수·키워드, 종목 티커 정규화 및 의사결정 레코드 정규화 유틸리티
 */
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
export function cleanDecisionText(val) {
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
export function formatKstDateTime(dateInput = new Date()) {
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
export function normalizeNameKey(name) {
  return cleanDecisionText(name).replace(/\s+/g, '').toLowerCase();
}

/**
 * [Antigravity-Comment] 후보 종목 배열로부터 코드(byCode) 및 종목명(byName) 기준 빠른 조회 인덱스를 생성합니다.
 * - 기본 후보 목록(`DEFAULT_FALLBACK_CANDIDATES`)을 먼저 등록한 뒤 호출자 전달 `candidates`로 덮어씁니다.
 * @param {Array<Object>} [candidates=[]] - 후보 종목 객체 배열
 * @returns {{ byCode: Map<string, Object>, byName: Map<string, Object> }} 양방향 조회 맵
 */
export function buildCandidateIndex(candidates = []) {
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
export function extractSymbolCandidate(rawSym, rawName, index) {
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
export const DEFAULT_CANDIDATE_INDEX = buildCandidateIndex(DEFAULT_FALLBACK_CANDIDATES);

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
 * [Antigravity-Comment] LLM 응답의 숫자 필드(예: `"85%"`, `"7.5"`, `null`)를 유한한 숫자로 파싱합니다.
 * @param {*} val - 파싱 대상 값
 * @param {number} fallback - 파싱 실패 또는 빈 값일 때 반환할 기본값
 * @returns {number} 파싱된 숫자 또는 `fallback`
 */
export function parseDecisionNumber(val, fallback) {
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

