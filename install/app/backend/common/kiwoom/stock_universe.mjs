/**
 * 국내·미국 후보 종목 유니버스, KRX 호가 보정 및 키움 해외 TR 기본 상수
 */

/**
 * [Antigravity-Comment]
 * KRX Tick size rule (한국거래소 호가 단위 자동 보정)
 * - 역할: 한국거래소 가격대별 호가 단위 규정에 맞추어 주문/시세 가격을 유효 호가 단위로 내림(floor) 정렬합니다.
 * - 매개변수: `price` — 원화(KRW) 기준 원본 가격
 * - 반환값: KRX 호가 단위에 맞춰 보정된 정수 가격
 */
export function adjustKRXTickSize(price) {
  price = Math.round(price);
  if (price < 2000) return price; // 1원
  if (price < 5000) return Math.floor(price / 5) * 5; // 5원
  if (price < 20000) return Math.floor(price / 10) * 10; // 10원
  if (price < 50000) return Math.floor(price / 50) * 50; // 50원
  if (price < 200000) return Math.floor(price / 100) * 100; // 100원
  if (price < 500000) return Math.floor(price / 500) * 500; // 500원
  return Math.floor(price / 1000) * 1000; // 1,000원
}

/**
 * [Antigravity-Comment]
 * Major domestic benchmark stocks (실시간 키움/네이버/토스 시세 연동 및 최신 실거래가 기준)
 * - 용도: 스캔 대상 기본 국내 우량주 유니버스 및 오프라인 폴백 시 기준가(`basePrice`) 제공
 * - 비고: 실시간 시세 조회 성공 시 해당 종목의 `basePrice`가 최신 체결가로 메모리상 자동 갱신됩니다.
 */
export const TOP_KR_STOCKS = [
  { code: '005930', name: '삼성전자', sector: '반도체', basePrice: 209000, market: 'KR', isFractional: false },
  { code: '000660', name: 'SK하이닉스', sector: '반도체', basePrice: 1233000, market: 'KR', isFractional: false },
  { code: '373220', name: 'LG에너지솔루션', sector: '2차전지', basePrice: 324500, market: 'KR', isFractional: false },
  { code: '207940', name: '삼성바이오로직스', sector: '바이오', basePrice: 1411000, market: 'KR', isFractional: false },
  { code: '005380', name: '현대차', sector: '자동차', basePrice: 270500, market: 'KR', isFractional: false },
  { code: '000270', name: '기아', sector: '자동차', basePrice: 94600, market: 'KR', isFractional: false },
  { code: '068270', name: '셀트리온', sector: '바이오', basePrice: 213500, market: 'KR', isFractional: false },
  { code: '005490', name: 'POSCO홀딩스', sector: '철강/2차전지', basePrice: 275000, market: 'KR', isFractional: false },
  { code: '035420', name: 'NAVER', sector: 'AI/IT', basePrice: 173600, market: 'KR', isFractional: false },
  { code: '105560', name: 'KB금융', sector: '금융/지주', basePrice: 158000, market: 'KR', isFractional: false },
  { code: '247540', name: '에코프로비엠', sector: '2차전지', basePrice: 91700, market: 'KR', isFractional: false },
  { code: '086520', name: '에코프로', sector: '2차전지', basePrice: 73400, market: 'KR', isFractional: false },
  { code: '041510', name: '에스엠', sector: '엔터', basePrice: 78500, market: 'KR', isFractional: false },
  { code: '028300', name: 'HLB', sector: '바이오', basePrice: 29000, market: 'KR', isFractional: false },
  { code: '259960', name: '크래프톤', sector: '게임', basePrice: 198200, market: 'KR', isFractional: false },
  { code: '381170', name: 'TIGER 미국테크TOP10', sector: '빅테크ETF', basePrice: 27300, market: 'KR', isFractional: false },
  { code: '379810', name: 'KODEX 미국나스닥100', sector: '나스닥ETF', basePrice: 23700, market: 'KR', isFractional: false },
];

/**
 * [Antigravity-Comment]
 * 토스증권 소수점 거래(orderAmount / fractional qty) 지원 미국 대표 우량 종목군 및 빅테크·반도체 ETF
 * - 각 항목의 `basePriceUsd`는 오프라인 폴백 시 환율(1340원)을 곱해 원화 환산가로 사용됩니다.
 */
export const TOP_US_STOCKS = [
  { code: 'AAPL', name: '애플', sector: '빅테크/AI', basePriceUsd: 355.4, market: 'US', isFractional: true },
  { code: 'NVDA', name: '엔비디아', sector: 'AI반도체', basePriceUsd: 161.04, market: 'US', isFractional: true },
  { code: 'TSLA', name: '테슬라', sector: '전기차/로봇', basePriceUsd: 387.16, market: 'US', isFractional: true },
  { code: 'MSFT', name: '마이크로소프트', sector: '클라우드/AI', basePriceUsd: 522.46, market: 'US', isFractional: true },
  { code: 'AMZN', name: '아마존', sector: '클라우드/AI', basePriceUsd: 259.86, market: 'US', isFractional: true },
  { code: 'GOOGL', name: '알파벳A', sector: '빅테크/AI', basePriceUsd: 296.37, market: 'US', isFractional: true },
  { code: 'META', name: '메타', sector: '빅테크/AI', basePriceUsd: 632.74, market: 'US', isFractional: true },
  { code: 'AVGO', name: '브로드컴', sector: 'AI반도체', basePriceUsd: 329.01, market: 'US', isFractional: true },
  { code: 'AMD', name: 'AMD', sector: 'AI반도체', basePriceUsd: 433.71, market: 'US', isFractional: true },
  { code: 'QQQ', name: 'Invesco QQQ', sector: '나스닥100', basePriceUsd: 674.26, market: 'US', isFractional: true },
  { code: 'SPY', name: 'SPDR S&P500 ETF', sector: '미국대표ETF', basePriceUsd: 733.79, market: 'US', isFractional: true },
  { code: 'XLK', name: 'SPDR 기술주 ETF', sector: '빅테크ETF', basePriceUsd: 162.61, market: 'US', isFractional: true },
  { code: 'SMH', name: 'VanEck 반도체 ETF', sector: 'AI반도체ETF', basePriceUsd: 454.8, market: 'US', isFractional: true },
  { code: 'MAGS', name: 'Roundhill M7 ETF', sector: '빅테크ETF', basePriceUsd: 67.72, market: 'US', isFractional: true },
  { code: 'SBUX', name: '스타벅스', sector: '소비재', basePriceUsd: 106.4, market: 'US', isFractional: true },
];

/**
 * [Antigravity-Comment]
 * 국내(TOP_KR_STOCKS) 및 미국(TOP_US_STOCKS) 전체 기본 감시 종목 통합 목록
 */
export const ALL_CANDIDATE_STOCKS = [
  ...TOP_KR_STOCKS,
  ...TOP_US_STOCKS,
];

/**
 * [Antigravity-Comment]
 * 키움증권 REST API 해외주식 배당/위탁종합거래내역 기본 TR ID 및 엔드포인트 경로 상수
 * - 기본값: `kt00015` (위탁종합거래내역요청, `gds_tp: '3'` 해외주식 필터) + `/api/dostk/acnt`
 * - `config/broker_config.json`의 `kiwoom_overseas_dividend_api_id` / `kiwoom_overseas_dividend_path`로 코드 수정 없이 오버라이드 가능
 */
export const DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID = 'kt00015';
export const DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH = '/api/dostk/acnt';
export const DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID = 'kt00015';
export const DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID = 'kt00018';

