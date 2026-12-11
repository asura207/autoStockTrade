/**
 * [Antigravity-Comment]
 * backend/common/kiwoom_client.mjs
 *
 * - 전체 역할: 국내외 주식 시세 조회, 일봉 OHLCV 캔들 수집, KRX 호가 단위 보정, 장 운영 상태 판독 및
 *   한·미 독립 시장 체제(Market Regime) 필터 판단을 수행하는 시세·시장 데이터 통합 게이트웨이입니다.
 * - 아키텍처 내 위치: `backend/common`에서 시세 제공자(Provider) 추상화 계층을 담당하며,
 *   1순위 키움증권 공식 REST API -> 2순위 네이버 금융 실시간 API -> 3순위 토스증권 클라이언트 -> 4순위 오프라인 기준가 폴백 순으로
 *   무중단 시세 공급을 보장합니다.
 * - 주요 의존 모듈/외부 연동:
 *   - `node:fs`, `node:path`: `config/broker_config.json` 및 레거시 `config/kis_config.json` API 키 설정 로드
 *   - 외부 HTTP 연동: 키움 REST API(`api.kiwoom.com`), 네이버 금융(`polling.finance.naver.com`, `fchart.stock.naver.com`, `m.stock.naver.com`), Yahoo Finance(`query1.finance.yahoo.com`)
 *   - 내부 동적 연동: `../db/index.mjs` (`market_regime_filter`, `ai_market_briefings` 테이블 조회), 선택적 `tossClient` 위임
 */

import fs from 'node:fs';
import path from 'node:path';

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

/**
 * [Antigravity-Comment]
 * 날짜 문자열(`YYYY-MM-DD` 또는 `YYYYMMDD`)을 `'YYYY-MM-DD'` ISO 날짜 형식으로 정규화합니다.
 */
export function normalizeIsoDate(rawDate) {
  const digits = String(rawDate || '').replace(/[^0-9]/g, '');
  if (digits.length >= 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return '';
}

/**
 * [Antigravity-Comment]
 * 키움 REST API 기간 제한(1개월/3개월 단위 제한 가능성) 방어를 위해 `startDate ~ endDate` 구간을 월 단위 청크 배열로 분할합니다.
 * @param {string} startDate - 시작일 (`YYYY-MM-DD` 또는 `YYYYMMDD`)
 * @param {string} endDate - 종료일 (`YYYY-MM-DD` 또는 `YYYYMMDD`)
 * @returns {Array<{ startIso: string, endIso: string, startYmd: string, endYmd: string }>}
 */
export function buildMonthlyDateChunks(startDate, endDate) {
  const startIso = normalizeIsoDate(startDate);
  const endIso = normalizeIsoDate(endDate);
  if (!startIso || !endIso) {
    throw new Error('유효하지 않은 조회 기간 형식입니다. (YYYY-MM-DD 형식이 필요합니다.)');
  }
  if (startIso > endIso) {
    return [
      {
        startIso: endIso,
        endIso,
        startYmd: endIso.replace(/-/g, ''),
        endYmd: endIso.replace(/-/g, ''),
      },
    ];
  }

  const chunks = [];
  let [curYear, curMonth, curDay] = startIso.split('-').map((v) => parseInt(v, 10));
  const [endYear, endMonth, endDay] = endIso.split('-').map((v) => parseInt(v, 10));

  while (curYear < endYear || (curYear === endYear && curMonth <= endMonth)) {
    const lastDayOfMonth = new Date(Date.UTC(curYear, curMonth, 0)).getUTCDate();
    const isEndMonth = curYear === endYear && curMonth === endMonth;
    const chunkEndDay = isEndMonth ? Math.min(endDay, lastDayOfMonth) : lastDayOfMonth;

    const sIso = `${String(curYear).padStart(4, '0')}-${String(curMonth).padStart(2, '0')}-${String(curDay).padStart(2, '0')}`;
    const eIso = `${String(curYear).padStart(4, '0')}-${String(curMonth).padStart(2, '0')}-${String(chunkEndDay).padStart(2, '0')}`;
    if (sIso <= eIso) {
      chunks.push({
        startIso: sIso,
        endIso: eIso,
        startYmd: sIso.replace(/-/g, ''),
        endYmd: eIso.replace(/-/g, ''),
      });
    }

    curMonth += 1;
    if (curMonth > 12) {
      curMonth = 1;
      curYear += 1;
    }
    curDay = 1;
  }

  return chunks;
}

/**
 * [Antigravity-Comment]
 * 키움 REST API 문자열 수치(콤마, 통화 기호, 앞뒤 공백, + 부호 포함 가능)를 부동소수점 숫자로 안전하게 파싱합니다.
 */
function parseKiwoomNumber(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const cleaned = String(val).replace(/[^0-9.-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.') return 0;
  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * [Antigravity-Comment]
 * 키움 거래내역 레코드가 해외주식 배당금/분배금 입금 내역인지 판별합니다.
 * - 전용 배당 TR(배당금 전용 필드가 존재하고 매수/매도 체결이 아닌 경우) 및
 *   위탁종합거래내역(`kt00015`)/미국주식 거래내역(`ust21100`)의 적요·거래구분 문자열을 모두 지원합니다.
 */
export function isOverseasDividendRecord(raw, apiId = DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID) {
  if (!raw || typeof raw !== 'object') return false;

  // 출금(io_tp === '2' 또는 io_tp_nm === '출금') 레코드는 배당 입금이 아니므로 즉시 제외 (예: 세액추징(배당)출금, 외국납부세출금)
  const ioTp = String(raw.io_tp || '').trim();
  const ioTpNm = String(raw.io_tp_nm || '').trim();
  if (ioTp === '2' || /출금|매수|매도/i.test(ioTpNm)) {
    return false;
  }

  const labelFields = [
    raw.rmrk_nm,
    raw.trde_tp_nm,
    raw.io_tp_nm,
    raw.sll_buy_tp_nm,
    raw.trde_cls_nm,
    raw.trde_kind_nm,
    raw.smry_nm,
    raw.tp_nm,
    raw.brkr_tp_nm,
    raw.proc_nm,
    raw.deal_tp_nm,
    raw.evnt_nm,
    raw.rght_tp_nm,
    raw.memo,
    raw.desc,
    raw.record_type,
  ]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => String(v).trim())
    .join(' | ');

  // 취소/정정/세액추징/세금환급/예탁금이용료(이자) 등 비배당 입출금 내역 완벽 제외
  if (/배당취소|분배금취소|입금취소|정정취소|취소출금|세액추징|추징|환급|이용료|이자/i.test(labelFields)) {
    return false;
  }

  // 명시적 배당/분배금 입금 키워드 매칭 (예: '배당금(외화)입금', '외화배당금입금' 등)
  if (/배당|분배금|현금배당|외화배당|해외배당|dividend|distribution/i.test(labelFields)) {
    return true;
  }

  // 전용 배당 조회 TR로 오버라이드된 경우: 배당금 전용 필드가 양수로 존재하면 배당 레코드로 인정
  const hasExplicitDividendField =
    parseKiwoomNumber(raw.dvdn_amt ?? raw.div_amt ?? raw.frcr_dvdn_amt ?? raw.gross_dividend ?? raw.net_dividend) > 0;
  if (hasExplicitDividendField && !/매수|매도|환전|buy|sell/i.test(labelFields)) {
    return true;
  }

  // apiId가 배당 전용 커스텀 TR이면서 적요 필드가 아예 없는 순수 배당 응답 구조일 때 방어 허용
  if (
    apiId !== 'kt00015' &&
    apiId !== 'ust21100' &&
    !labelFields &&
    parseKiwoomNumber(raw.gross_amount ?? raw.net_amount ?? raw.fc_exct_amt ?? raw.sttl_amt ?? raw.rcvg_amt) > 0
  ) {
    return true;
  }

  return false;
}

/**
 * [Antigravity-Comment]
 * 키움 응답에서 종목 티커를 정제합니다. (거래소 접두사 `NAS:AAPL` -> `AAPL` 등 정규화)
 */
function normalizeTickerSymbol(rawTicker, rawName = '') {
  let sym = String(rawTicker || '').trim().toUpperCase();
  if (sym.includes(':')) sym = sym.split(':').pop().trim();
  if (/^(US|NAS|NYS|AMS|AMEX|NYSE|NASDAQ)\.[A-Z0-9.]+$/.test(sym)) {
    sym = sym.slice(sym.indexOf('.') + 1);
  }
  if (/^A\d{6}$/.test(sym)) {
    sym = sym.slice(1);
  }
  if (!sym) {
    const fallback = String(rawName || '').trim().toUpperCase().replace(/\s+/g, '_').slice(0, 24);
    return fallback || 'UNKNOWN';
  }
  return sym;
}

/**
 * [Antigravity-Comment]
 * 키움 REST API 배당/거래내역 원본 배열을 `overseas_dividends` 테이블 스키마에 맞춰 정규화합니다.
 * - 동일 일자·티커·통화·세전금액에 대해 거래번호(`tx_seq`)가 없을 경우 결정론적 순번(`1`, `2`, ...)을 부여하여
 *   최초 동기화와 증분 동기화 간 `unique_key`가 100% 동일하게 생성되도록 보장합니다.
 *
 * @param {Array<Object>} rawItems - 필터링된 배당 원본 레코드 배열
 * @param {number} [fallbackFxRate=1340] - 응답에 환율/원화환산액이 없을 때 사용할 기본 환율
 * @returns {Array<Object>}
 */
export function normalizeOverseasDividendItems(rawItems = [], fallbackFxRate = 1340) {
  const safeFallbackFx = Number.isFinite(Number(fallbackFxRate)) && Number(fallbackFxRate) > 0
    ? Number(fallbackFxRate)
    : 1340;
  const groupSeqCounter = new Map();
  const dedupedMap = new Map();

  for (const raw of rawItems) {
    const payDate = normalizeIsoDate(
      raw.pay_date ??
      raw.pay_dt ??
      raw.rcvg_dt ??
      raw.trde_dt ??
      raw.sttl_dt ??
      raw.io_dt ??
      raw.ord_dt ??
      raw.bas_dt ??
      raw.dt
    );
    if (!payDate) continue;
    const payMonth = payDate.slice(0, 7);

    const rawTicker =
      raw.ticker ??
      raw.stk_cd ??
      raw.ovrs_pdno ??
      raw.symb ??
      raw.pdno ??
      raw.isrt_cd ??
      raw.stnd_iscd ??
      raw.item_cd ??
      '';
    const rawStockName =
      raw.stock_name ??
      raw.stk_nm ??
      raw.ovrs_item_name ??
      raw.prdt_name ??
      raw.item_nm ??
      raw.kor_item_nm ??
      '';

    const ticker = normalizeTickerSymbol(rawTicker, rawStockName);
    const knownUs = TOP_US_STOCKS.find((s) => s.code === ticker);
    const stockName = String(rawStockName || knownUs?.name || ticker).trim() || ticker;

    const currency = String(
      raw.currency ??
      raw.crnc_cd ??
      raw.crcy_cd ??
      raw.trde_crnc_cd ??
      raw.frcr_cd ??
      'USD'
    ).trim().toUpperCase() || 'USD';

    const shares = Math.max(
      0,
      parseKiwoomNumber(
        raw.shares ??
        raw.dvdn_std_qty ??
        raw.rght_qty ??
        raw.trde_qty_jwa_cnt ??
        raw.hldg_qty ??
        raw.bal_qty ??
        raw.cntr_qty ??
        raw.trde_qty ??
        0
      )
    );

    let dividendPerShare = Math.max(
      0,
      parseKiwoomNumber(
        raw.dividend_per_share ??
        raw.per_stk_dvdn ??
        raw.stck_dvdn_pric ??
        raw.dps ??
        raw.dvdn_uprc ??
        0
      )
    );

    // 키움 kt00015 실제 외화 거래금액 필드(`fc_trde_amt`) 최우선 매핑 (KRW `trde_amt`가 '000000000000000'인 경우 대비)
    const fcGross = Math.abs(parseKiwoomNumber(raw.fc_trde_amt));
    let grossAmount = fcGross > 0
      ? fcGross
      : Math.abs(
          parseKiwoomNumber(
            raw.gross_amount ??
            raw.tot_dvdn_amt ??
            raw.dvdn_amt ??
            raw.div_amt ??
            raw.frcr_dvdn_amt ??
            raw.frcr_trde_amt ??
            raw.trde_amt ??
            raw.exec_amt ??
            0
          )
        );

    // 키움 kt00015 외국납부세액(`frgn_pay_txam`) 및 외화세금(`fc_trde_tax`) 최우선 매핑
    const fcTax = Math.abs(parseKiwoomNumber(raw.frgn_pay_txam)) || Math.abs(parseKiwoomNumber(raw.fc_trde_tax));
    let taxAmount = fcTax > 0
      ? fcTax
      : Math.abs(
          parseKiwoomNumber(
            raw.tax_amount ??
            raw.frcr_tax ??
            raw.fgn_tax_amt ??
            raw.ovrs_tax_amt ??
            raw.ictx_amt ??
            raw.tax_amt ??
            raw.tax ??
            0
          )
        );

    // 키움 kt00015 외화정산입금액(`fc_exct_amt`) 최우선 매핑
    const fcNet = Math.abs(parseKiwoomNumber(raw.fc_exct_amt));
    let netAmount = fcNet > 0
      ? fcNet
      : Math.abs(
          parseKiwoomNumber(
            raw.net_amount ??
            raw.frcr_sttl_amt ??
            raw.frcr_rcvg_amt ??
            raw.rcvg_amt ??
            raw.dpst_amt ??
            raw.sttl_amt ??
            raw.adj_amt ??
            0
          )
        );

    if (grossAmount > 0 && netAmount === 0) {
      netAmount = Math.max(0, Number((grossAmount - taxAmount).toFixed(4)));
    } else if (netAmount > 0 && grossAmount === 0) {
      grossAmount = Number((netAmount + taxAmount).toFixed(4));
    } else if (grossAmount > 0 && netAmount > 0 && taxAmount === 0 && grossAmount > netAmount) {
      taxAmount = Number((grossAmount - netAmount).toFixed(4));
    }

    grossAmount = Number(grossAmount.toFixed(4));
    taxAmount = Number(taxAmount.toFixed(4));
    netAmount = Number(netAmount.toFixed(4));

    if (grossAmount <= 0 && netAmount <= 0) {
      continue;
    }

    if (dividendPerShare === 0 && shares > 0 && grossAmount > 0) {
      dividendPerShare = Number((grossAmount / shares).toFixed(4));
    } else {
      dividendPerShare = Number(dividendPerShare.toFixed(4));
    }

    let fxRate = Math.max(
      0,
      parseKiwoomNumber(
        raw.fx_rate ??
        raw.aply_exrt ??
        raw.trde_exrt ??
        raw.exrt ??
        raw.exchange_rate ??
        0
      )
    );
    if (currency === 'KRW') {
      fxRate = 1;
    } else if (fxRate <= 0) {
      fxRate = safeFallbackFx;
    }
    fxRate = Number(fxRate.toFixed(2));

    const explicitKrw = Math.abs(
      parseKiwoomNumber(
        raw.net_amount_krw ??
        raw.krw_sttl_amt ??
        raw.won_sttl_amt ??
        raw.krw_rcvg_amt ??
        0
      )
    );
    const explicitGrossKrw = Math.abs(
      parseKiwoomNumber(
        raw.gross_amount_krw ??
        raw.krw_dvdn_amt ??
        raw.won_dvdn_amt ??
        0
      )
    );
    const explicitTaxKrw = Math.abs(
      parseKiwoomNumber(
        raw.tax_amount_krw ??
        raw.krw_tax_amt ??
        raw.won_tax_amt ??
        0
      )
    );

    const netAmountKrw = explicitKrw > 0
      ? Math.round(explicitKrw)
      : currency === 'KRW'
      ? Math.round(netAmount)
      : Math.round(netAmount * fxRate);
    const grossAmountKrw = explicitGrossKrw > 0
      ? Math.round(explicitGrossKrw)
      : currency === 'KRW'
      ? Math.round(grossAmount)
      : Math.round(grossAmount * fxRate);
    const taxAmountKrw = explicitTaxKrw > 0
      ? Math.round(explicitTaxKrw)
      : currency === 'KRW'
      ? Math.round(taxAmount)
      : Math.round(taxAmount * fxRate);

    const explicitSeq = String(
      raw.tx_seq ??
      raw.trde_no ??
      raw.seq_no ??
      raw.deal_no ??
      raw.tr_seq ??
      raw.ord_no ??
      ''
    ).trim();

    const baseKeyPrefix = `${payDate}|${ticker}|${currency}|${grossAmount.toFixed(4)}`;
    let txSeq = explicitSeq;
    if (!txSeq) {
      const nextCount = (groupSeqCounter.get(baseKeyPrefix) || 0) + 1;
      groupSeqCounter.set(baseKeyPrefix, nextCount);
      txSeq = String(nextCount);
    }

    const uniqueKey = raw.unique_key
      ? String(raw.unique_key).trim()
      : `${baseKeyPrefix}|${txSeq}`;

    dedupedMap.set(uniqueKey, {
      unique_key: uniqueKey,
      pay_date: payDate,
      pay_month: payMonth,
      ticker,
      stock_name: stockName,
      currency,
      shares,
      dividend_per_share: dividendPerShare,
      gross_amount: grossAmount,
      tax_amount: taxAmount,
      net_amount: netAmount,
      fx_rate: fxRate,
      gross_amount_krw: grossAmountKrw,
      tax_amount_krw: taxAmountKrw,
      net_amount_krw: netAmountKrw,
      raw_json: JSON.stringify(raw),
    });
  }

  return Array.from(dedupedMap.values()).sort((a, b) => {
    if (a.pay_date !== b.pay_date) return a.pay_date.localeCompare(b.pay_date);
    return a.unique_key.localeCompare(b.unique_key);
  });
}

/**
 * [Antigravity-Comment]
 * 키움증권 Open API 시세/조회 클라이언트
 * - 국내주식 실시간 호가/체결가/거래량 조회 (다중 폴백 지원)
 * - 시장 체제(Market Regime) 및 장운영 상태 판독
 * - KRX 호가단위 보정 및 요청 큐(Rate Limiting) 관리
 */
/**
 * [Antigravity-Comment]
 * 키움 투자자별 수급 값 파서 (ka10059/ka10060/ka10063 공통)
 * - 응답 값은 전부 문자열이며 부호(+/-)와 천 단위 쉼표가 섞여 올 수 있다.
 * - 투자자 칸의 부호는 순매수/순매도 방향이므로 절대 `Math.abs`를 적용하지 않는다.
 * - 파싱 불가면 `NaN`을 반환해 호출부가 "데이터 없음"으로 처리하게 한다 (0으로 추정 금지).
 * @param {string|number|null|undefined} raw 원본 값 (단위: 백만원)
 * @returns {number} 순매수 금액(백만원) 또는 NaN
 */
export function parseInvestorNetAmount(raw) {
  if (raw === null || raw === undefined) return NaN;
  const cleaned = String(raw).replace(/,/g, '').trim();
  if (cleaned === '' || cleaned === '-' || cleaned === '+') return NaN;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * [Antigravity-Comment]
 * ka10059/ka10060 응답 행(`stk_invsr_orgn[_chart]`) 정규화
 * - `dt`를 YYYYMMDD 8자리로 정규화하고, 날짜 중복을 제거해 최신 행만 남긴다.
 * - 검산: 순매수(`trde_tp=0`)는 개인+외국인+기관계+기타법인 합이 0이어야 한다.
 *   백만원 반올림으로 ±5까지는 허용하고, 그 이상이면 경고를 남긴 뒤에도 행은 그대로 쓴다
 *   (경고만 하고 버리지 않는다 — 부분 데이터라도 streak 계산에 쓸 수 있기 때문).
 * @param {Array<object>} rawRows 키움 응답 리스트
 * @returns {Array<object>} 거래일 내림차순 정렬된 정규화 행
 *   `{ trade_date, close_price, foreign_net_amt, institution_net_amt,
 *      individual_net_amt, etc_corp_net_amt, foreign_sub_total }`
 */
export function normalizeInvestorFlowRows(rawRows = []) {
  const byDate = new Map();
  for (const row of Array.isArray(rawRows) ? rawRows : []) {
    if (!row || typeof row !== 'object') continue;
    const tradeDate = String(row.dt || '').replace(/[^0-9]/g, '').slice(0, 8);
    if (!/^\d{8}$/.test(tradeDate)) continue;
    if (byDate.has(tradeDate)) continue;
    const foreign = parseInvestorNetAmount(row.frgnr_invsr);
    const institution = parseInvestorNetAmount(row.orgn);
    const individual = parseInvestorNetAmount(row.ind_invsr);
    const etcCorp = parseInvestorNetAmount(row.etc_corp);
    const subTotal = ['fnnc_invt', 'insrnc', 'invtrt', 'etc_fnnc', 'bank', 'penfnd_etc', 'samo_fund']
      .map((k) => parseInvestorNetAmount(row[k]))
      .reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);
    // 검산: 개인+외국인+기관계+기타법인 = 0 (±5 백만원 허용)
    if ([individual, foreign, institution, etcCorp].every(Number.isFinite)) {
      const gap = individual + foreign + institution + etcCorp;
      if (Math.abs(gap) > 5) {
        console.warn(`[Kiwoom] 투자자 수급 합계 검산 경고 (${tradeDate}): 개인+외국인+기관+기타법인=${gap}백만원 (0이어야 함)`);
      }
    }
    byDate.set(tradeDate, {
      trade_date: tradeDate,
      close_price: Math.abs(parseInvestorNetAmount(row.cur_prc)) || null,
      foreign_net_amt: foreign,
      institution_net_amt: institution,
      individual_net_amt: individual,
      etc_corp_net_amt: etcCorp,
      institution_sub_total_amt: subTotal,
    });
  }
  return [...byDate.values()].sort((a, b) => (a.trade_date < b.trade_date ? 1 : -1));
}

export class KiwoomClient {
  /**
   * [Antigravity-Comment]
   * KiwoomClient 인스턴스 초기화
   * - 매개변수: `projectRoot` — 설정 파일(`config/broker_config.json`) 탐색을 위한 프로젝트 루트 경로
   * - 내부 상태: OAuth 토큰/만료시각, 250ms Rate Limit 타임스탬프, 시세 캐시(`priceCache`), 위임용 `tossClient`
   */
  constructor(projectRoot) {
    this.projectRoot = projectRoot;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.lastRequestTime = 0;
    this.minIntervalMs = 380; // 380ms Rate Limit (초당 약 2.6회 — 키움 시세/차트 초당 3회 일시 감축 대응 안전 마진)
    this.priceCache = new Map();
    this.mockPriceOffsets = new Map();
    this.tossClient = null; // 1안: 미국주식 실시간 시세 토스증권 클라이언트 위임
    this._shareLedgerCache = null; // 해외주식 입출고(tp=2)·매매(tp=3) 유가잔고 타임라인 캐시
  }

  /**
   * [Antigravity-Comment]
   * 미국 주식 시세 및 국내 3순위 폴백 시세 조회를 위임할 토스증권 클라이언트를 주입합니다.
   */
  setTossClient(tossClient) {
    this.tossClient = tossClient;
  }

  /**
   * [Antigravity-Comment]
   * 브로커 API 인증 설정 로드
   * - 동작: `config/broker_config.json`의 `kiwoom` 섹션을 우선 읽고, 없을 경우 레거시 `config/kis_config.json`에서 폴백 로드합니다.
   * - 예외 처리: 파일 미존재 또는 JSON 파싱 실패 시 빈 키와 기본 엔드포인트(`https://api.kiwoom.com`)를 반환합니다.
   */
  loadConfig() {
    const brokerConfigPath = path.join(this.projectRoot, 'config', 'broker_config.json');
    const legacyConfigPath = path.join(this.projectRoot, 'config', 'kis_config.json');

    if (fs.existsSync(brokerConfigPath)) {
      try {
        const conf = JSON.parse(fs.readFileSync(brokerConfigPath, 'utf8'));
        const rawBaseUrl = String(conf.kiwoom?.base_url || 'https://api.kiwoom.com').trim();
        const isMockServer = rawBaseUrl.includes('mockapi.kiwoom.com') || conf.kiwoom?.is_mock === true;
        // openapi.kiwoom.com은 개발자 포털 웹페이지이므로 실제 REST API 엔드포인트(api.kiwoom.com)로 정규화
        const normalizedBaseUrl = rawBaseUrl.includes('openapi.kiwoom.com')
          ? 'https://api.kiwoom.com'
          : rawBaseUrl.replace(/\/+$/, '');
        return {
          app_key: conf.kiwoom?.app_key || conf.real?.kiwoom_app_key || '',
          app_secret: conf.kiwoom?.app_secret || conf.real?.kiwoom_app_secret || '',
          base_url: normalizedBaseUrl,
          raw_base_url: rawBaseUrl,
          is_mock: isMockServer,
          overseas_dividend_api_id:
            conf.kiwoom_overseas_dividend_api_id ||
            conf.kiwoom?.kiwoom_overseas_dividend_api_id ||
            conf.kiwoom?.overseas_dividend_api_id ||
            DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID,
          overseas_dividend_path:
            conf.kiwoom_overseas_dividend_path ||
            conf.kiwoom?.kiwoom_overseas_dividend_path ||
            conf.kiwoom?.overseas_dividend_path ||
            DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
          overseas_dividend_body:
            conf.kiwoom_overseas_dividend_body ||
            conf.kiwoom?.overseas_dividend_body ||
            null,
          overseas_purchase_api_id:
            conf.kiwoom_overseas_purchase_api_id ||
            conf.kiwoom?.kiwoom_overseas_purchase_api_id ||
            conf.kiwoom?.overseas_purchase_api_id ||
            DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID,
          overseas_purchase_path:
            conf.kiwoom_overseas_purchase_path ||
            conf.kiwoom?.kiwoom_overseas_purchase_path ||
            conf.kiwoom?.overseas_purchase_path ||
            DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
          overseas_holding_api_id:
            conf.kiwoom_overseas_holding_api_id ||
            conf.kiwoom?.kiwoom_overseas_holding_api_id ||
            conf.kiwoom?.overseas_holding_api_id ||
            DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID,
          overseas_holding_path:
            conf.kiwoom_overseas_holding_path ||
            conf.kiwoom?.kiwoom_overseas_holding_path ||
            conf.kiwoom?.overseas_holding_path ||
            DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
          default_fx_rate: Number(conf.kiwoom?.default_fx_rate || conf.default_fx_rate || 0),
        };
      } catch (e) {
        console.error('[Kiwoom] broker_config.json 파싱 오류:', e.message);
      }
    } else if (fs.existsSync(legacyConfigPath)) {
      try {
        const conf = JSON.parse(fs.readFileSync(legacyConfigPath, 'utf8'));
        return {
          app_key: conf.virtual?.app_key || conf.real?.app_key || '',
          app_secret: conf.virtual?.app_secret || conf.real?.app_secret || '',
          base_url: 'https://api.kiwoom.com',
          raw_base_url: 'https://api.kiwoom.com',
          is_mock: false,
          overseas_dividend_api_id: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID,
          overseas_dividend_path: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
          overseas_dividend_body: null,
          overseas_purchase_api_id: DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID,
          overseas_purchase_path: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
          overseas_holding_api_id: DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID,
          overseas_holding_path: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
          default_fx_rate: 0,
        };
      } catch (e) {}
    }

    return {
      app_key: '',
      app_secret: '',
      base_url: 'https://api.kiwoom.com',
      raw_base_url: 'https://api.kiwoom.com',
      is_mock: false,
      overseas_dividend_api_id: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID,
      overseas_dividend_path: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
      overseas_dividend_body: null,
      overseas_purchase_api_id: DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID,
      overseas_purchase_path: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
      overseas_holding_api_id: DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID,
      overseas_holding_path: DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
      default_fx_rate: 0,
    };
  }

  /**
   * [Antigravity-Comment]
   * 키움 API 초당 호출 제한(초당 3회 일시 감축 대응, 380ms 간격 ≈ 2.6 req/sec) 준수를 위한 비동기 대기 함수
   * - 부수효과: `this.lastRequestTime`을 예약 실행 시각으로 미리 갱신하여 동시 호출 간에도 직렬 간격을 보장합니다.
   */
  async rateLimitWait() {
    const now = Date.now();
    const wait = Math.max(0, this.lastRequestTime + this.minIntervalMs - now);
    this.lastRequestTime = now + wait;
    if (wait > 0) {
      await new Promise((res) => setTimeout(res, wait));
    }
  }

  /**
   * [Antigravity-Comment]
   * 키움증권 OAuth 토큰 발급 / 캐시 (공식 REST API: POST https://api.kiwoom.com/oauth2/token)
   * - 동작: 만료 60초 전까지 메모리 캐시 토큰을 재사용하며, 만료 임박/미발급 또는 `forceRefresh=true` 시 신규 발급을 요청합니다.
   * - 반환값: 유효한 Bearer 액세스 토큰 문자열 또는 `null`(키 미설정/네트워크 실패 시)
   */
  async getAccessToken(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.token && this.tokenExpiresAt > now + 60000) {
      return this.token;
    }
    if (this._tokenPromise) {
      return this._tokenPromise;
    }

    const config = this.loadConfig();
    if (!config.app_key || !config.app_secret) {
      return null;
    }

    this._tokenPromise = (async () => {
      await this.rateLimitWait();
      try {
        const resp = await fetch(`${config.base_url}/oauth2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json;charset=UTF-8' },
          body: JSON.stringify({
            grant_type: 'client_credentials',
            appkey: config.app_key,
            secretkey: config.app_secret,
            appsecret: config.app_secret,
          }),
          signal: AbortSignal.timeout(8000),
        });

        if (resp.ok) {
          const data = await resp.json();
          const issuedToken = data.token || data.access_token;
          if (issuedToken) {
            // forceRefresh 시에도 새 토큰 확보 성공 후에만 기존 토큰을 교체
            this.token = issuedToken;
            this.tokenExpiresAt = Date.now() + (data.expires_in ? data.expires_in * 1000 : 12 * 3600 * 1000);
            return this.token;
          }
        }
      } catch (e) {
        console.warn(`[Kiwoom] 토큰 발급 시도 실패: ${e.message}`);
      }
      return forceRefresh ? (this.token && this.tokenExpiresAt > Date.now() ? this.token : null) : null;
    })().finally(() => {
      this._tokenPromise = null;
    });

    return this._tokenPromise;
  }

  /**
   * 키움 REST TR 공용 요청 헬퍼 (rateLimitWait + 401 토큰 갱신 + 429/1700 지수 백오프 + return_code 검사)
   */
  async requestKiwoomTr(endpointPath, apiId, body = {}, { maxRetries = 2, extraHeaders = {}, timeoutMs = 8000 } = {}) {
    const config = this.loadConfig();
    let token = await this.getAccessToken(false);
    if (!token) throw new Error('[Kiwoom] 인증 토큰을 발급받을 수 없습니다.');

    let refreshed401 = false;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.rateLimitWait();
      const resp = await fetch(`${config.base_url}${endpointPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          authorization: `Bearer ${token}`,
          'api-id': apiId,
          ...extraHeaders,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (resp.status === 401 && !refreshed401) {
        refreshed401 = true;
        token = await this.getAccessToken(true);
        if (!token) throw new Error(`[Kiwoom] ${apiId} 401 후 토큰 재발급 실패`);
        continue;
      }

      if (resp.status === 429 && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (2 ** attempt)));
        continue;
      }

      const data = await resp.json().catch(() => ({}));
      const rc = data?.return_code !== undefined ? Number(data.return_code) : 0;
      if ((rc === 1700 || resp.status >= 500) && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * (2 ** attempt)));
        continue;
      }
      return { resp, data, returnCode: rc, isMock: Boolean(config.is_mock) };
    }
    throw new Error(`[Kiwoom] ${apiId} 요청 재시도 한도 초과`);
  }

  /**
   * [Antigravity-Comment]
   * 국내 정규장(KRX) 장 운영 상태 확인
   * - 기준 시간대: OS 로컬 타임존에 무관하게 UTC를 KST(UTC+9)로 변환해 요일과 시각(분 단위)을 판별합니다.
   * - 반환값: `{ isOpen, phase, badge, color, timeStr }` (`PRE_MARKET`, `REGULAR`, `POST_MARKET`, `CLOSED`)
   */
  getMarketStatus() {
    const now = new Date();
    // KST 기준 (UTC+9)
    const utc = now.getTime() + now.getTimezoneOffset() * 60000;
    const kst = new Date(utc + 9 * 3600000);
    const day = kst.getDay(); // 0=일, 6=토
    const hours = kst.getHours();
    const minutes = kst.getMinutes();
    const totalMinutes = hours * 60 + minutes;

    if (day === 0 || day === 6) {
      return {
        isOpen: false,
        phase: 'CLOSED',
        badge: '⚪ 장마감/휴장 - 가상시뮬레이션 가능',
        color: 'gray',
        timeStr: kst.toTimeString().slice(0, 8),
      };
    }

    // 08:30 ~ 09:00: 장전 시간외 / 동시호가
    if (totalMinutes >= 8 * 60 + 30 && totalMinutes < 9 * 60) {
      return {
        isOpen: false,
        phase: 'PRE_MARKET',
        badge: '🟡 장전 시간외 동시호가',
        color: 'yellow',
        timeStr: kst.toTimeString().slice(0, 8),
      };
    }

    // 09:00 ~ 15:30: 정규장 진행중
    if (totalMinutes >= 9 * 60 && totalMinutes <= 15 * 60 + 30) {
      return {
        isOpen: true,
        phase: 'REGULAR',
        badge: '🟢 정규장 진행중',
        color: 'green',
        timeStr: kst.toTimeString().slice(0, 8),
      };
    }

    // 15:30 ~ 16:00: 장후 시간외 종가
    if (totalMinutes > 15 * 60 + 30 && totalMinutes <= 16 * 60) {
      return {
        isOpen: false,
        phase: 'POST_MARKET',
        badge: '🟡 장후 시간외 매매',
        color: 'yellow',
        timeStr: kst.toTimeString().slice(0, 8),
      };
    }

    return {
      isOpen: false,
      phase: 'CLOSED',
      badge: '⚪ 장마감 - 가상시뮬레이션 가능',
      color: 'gray',
      timeStr: kst.toTimeString().slice(0, 8),
    };
  }

  /**
   * [Antigravity-Comment]
   * 키움증권 시세 API 통신 상태 진단
   * - 반환값: `{ status: 'green'|'yellow', label: string, hasKeys: boolean }` (UI 대시보드 상태 배지 표시용)
   */
  async getApiHealth() {
    const config = this.loadConfig();
    if (!config.app_key) {
      return {
        status: 'yellow',
        label: '키움 API 키 미설정 (로컬 고정밀 시세 시뮬레이션 동작)',
        hasKeys: false,
      };
    }

    const token = await this.getAccessToken();
    if (token) {
      return { status: 'green', label: '키움증권 실시간 시세 연동 정상', hasKeys: true };
    }
    return { status: 'yellow', label: '키움증권 통신 대기/토큰 갱신 중', hasKeys: true };
  }

  /**
   * [Antigravity-Comment]
   * 국내외 주식 현재가 및 1호가 조회 (다중 폴백 체인)
   * - 캐시: 동일 종목에 대해 3.5초(`3500ms`)간 메모리 캐시를 재사용하여 API 부하를 줄입니다.
   * - 라우팅 및 폴백 우선순위:
   *   0) 영문 알파벳 티커(미국 주식) + `tossClient` 보유 시 -> 토스증권 클라이언트로 위임
   *   1) 키움증권 공식 REST API (`ka10001`)
   *   2) 네이버 금융 실시간 국내주식 폴링 API
   *   3) 토스증권 국내 실시간 시세 폴백
   *   4) 오프라인 기준가 폴백 (`getMockPrice`, `isMock: true` 표시로 실전/가상 매수 진입 차단 가능)
   * - 부수효과: `this.priceCache` 및 `ALL_CANDIDATE_STOCKS` 내 해당 종목 `basePrice` 갱신
   */
  async getCurrentPrice(stockCode) {
    const symbol = String(stockCode || '').trim();
    if (!symbol) return null;

    const cached = this.priceCache.get(symbol);
    if (cached && Date.now() - cached.ts < 3500) {
      return cached.data;
    }

    const isUsStock = /^[A-Za-z.]+$/.test(symbol);
    if (isUsStock && this.tossClient) {
      try {
        const tossPrice = await this.tossClient.getCurrentPrice(symbol);
        if (tossPrice) {
          this.priceCache.set(symbol, { ts: Date.now(), data: tossPrice });
          return tossPrice;
        }
      } catch (e) {
        console.warn(`[Kiwoom->Toss] 미국 주식 실시간 시세 위임 실패 (${symbol}):`, e.message);
      }
    }

    const knownStock = ALL_CANDIDATE_STOCKS.find((s) => s.code === symbol);
    const config = this.loadConfig();
    const token = await this.getAccessToken();

    // 1순위: 키움증권 공식 REST API (POST https://api.kiwoom.com/api/dostk/stkinfo, api-id: ka10001)
    if (token && config.app_key) {
      await this.rateLimitWait();
      try {
        const url = `${config.base_url}/api/dostk/stkinfo`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json;charset=UTF-8',
            authorization: `Bearer ${token}`,
            'api-id': 'ka10001',
          },
          body: JSON.stringify({ stk_cd: symbol }),
          signal: AbortSignal.timeout(6000),
        });

        if (resp.ok) {
          const resData = await resp.json();
          // 키움 응답 가격 문자열에는 하락/상승 부호(+/-)가 접두사로 포함될 수 있으므로 숫자만 추출 후 절대값 처리
          const rawCur = Math.abs(parseInt(String(resData.cur_prc || resData.output?.stck_prpr || '0').replace(/[^0-9-]/g, ''), 10));
          if (rawCur > 0) {
            const currentPrice = adjustKRXTickSize(rawCur);
            const openPrice = Math.abs(parseInt(String(resData.open_pric || currentPrice).replace(/[^0-9-]/g, ''), 10)) || currentPrice;
            const highPrice = Math.abs(parseInt(String(resData.high_pric || currentPrice).replace(/[^0-9-]/g, ''), 10)) || currentPrice;
            const lowPrice = Math.abs(parseInt(String(resData.low_pric || currentPrice).replace(/[^0-9-]/g, ''), 10)) || currentPrice;
            const volume = Math.abs(parseInt(String(resData.trde_qty || '0').replace(/[^0-9-]/g, ''), 10)) || 0;
            const changeRate = parseFloat(String(resData.flu_rt || '0').replace('+', '')) || 0;

            if (knownStock) knownStock.basePrice = currentPrice;

            const resObj = {
              stockCode: symbol,
              stockName: resData.stk_nm || knownStock?.name || symbol,
              market: 'KR',
              isFractional: false,
              currentPrice,
              openPrice: adjustKRXTickSize(openPrice),
              highPrice: adjustKRXTickSize(highPrice),
              lowPrice: adjustKRXTickSize(lowPrice),
              askPrice1: null,
              bidPrice1: null,
              volume,
              volumeKrw: Math.round(currentPrice * volume),
              changeRate,
              fetchedAt: new Date().toISOString(),
              provider: config.is_mock ? '키움증권(모의)' : '키움증권(실시간)',
              isMock: Boolean(config.is_mock),
            };
            this.priceCache.set(symbol, { ts: Date.now(), data: resObj });
            return resObj;
          }
        }
      } catch (e) {
        console.warn(`[Kiwoom] 실시간 시세 조회 실패 (${symbol}):`, e.message);
      }
    }

    // 2순위: 네이버 금융 KRX 실시간 시세 폴백 (API 키 미설정 또는 레이트리밋 시에도 100% 실제 현재가 보장)
    try {
      const naverResp = await fetch(`https://polling.finance.naver.com/api/realtime/domestic/stock/${symbol}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (naverResp.ok) {
        const naverJson = await naverResp.json();
        const item = naverJson?.datas?.[0];
        const rawCur = parseInt(String(item?.closePriceRaw || item?.closePrice || '0').replace(/[^0-9]/g, ''), 10);
        if (rawCur > 0) {
          const currentPrice = adjustKRXTickSize(rawCur);
          const openPrice = parseInt(String(item?.openPriceRaw || currentPrice).replace(/[^0-9]/g, ''), 10) || currentPrice;
          const highPrice = parseInt(String(item?.highPriceRaw || currentPrice).replace(/[^0-9]/g, ''), 10) || currentPrice;
          const lowPrice = parseInt(String(item?.lowPriceRaw || currentPrice).replace(/[^0-9]/g, ''), 10) || currentPrice;
          const volume = parseInt(String(item?.accumulatedTradingVolumeRaw || '0').replace(/[^0-9]/g, ''), 10) || 0;
          // 네이버 금융 응답의 전일대비 코드('5' 또는 'FALLING')를 확인해 등락률 음수 부호를 보정
          const sign = item?.compareToPreviousPrice?.code === '5' || item?.compareToPreviousPrice?.name === 'FALLING' ? -1 : 1;
          const rawRatio = parseFloat(String(item?.fluctuationsRatioRaw || item?.fluctuationsRatio || '0'));
          const changeRate = rawRatio < 0 ? rawRatio : rawRatio * (sign < 0 ? -1 : 1);

          if (knownStock) knownStock.basePrice = currentPrice;

          const resObj = {
            stockCode: symbol,
            stockName: item.stockName || knownStock?.name || symbol,
            market: 'KR',
            isFractional: false,
            currentPrice,
            openPrice: adjustKRXTickSize(openPrice),
            highPrice: adjustKRXTickSize(highPrice),
            lowPrice: adjustKRXTickSize(lowPrice),
            askPrice1: null,
            bidPrice1: null,
            volume,
            volumeKrw: Math.round(currentPrice * volume),
            changeRate,
            fetchedAt: new Date().toISOString(),
            provider: 'KRX실시간(키움/네이버)',
            isMock: false,
          };
          this.priceCache.set(symbol, { ts: Date.now(), data: resObj });
          return resObj;
        }
      }
    } catch (e) {}

    // 3순위: 토스증권 국내 실시간 시세 폴백
    if (this.tossClient) {
      try {
        const tossKr = await this.tossClient.getCurrentPrice(symbol);
        if (tossKr && !tossKr.isMock && tossKr.currentPrice > 0) {
          if (knownStock) knownStock.basePrice = tossKr.currentPrice;
          this.priceCache.set(symbol, { ts: Date.now(), data: tossKr });
          return tossKr;
        }
      } catch (e) {}
    }

    // 최후 오프라인 폴백 (무작위 왜곡 없이 최신 기준 실거래가 그대로 반환)
    const fallbackObj = this.getMockPrice(symbol);
    this.priceCache.set(symbol, { ts: Date.now(), data: fallbackObj });
    return fallbackObj;
  }

  /**
   * [Antigravity-Comment]
   * 실제 일봉 OHLCV 캔들 시계열 조회 (최근 65영업일, 10분 캐시; 국내 네이버/미국 Yahoo Finance)
   * - 분기: 영문 티커이면 `getUsDailyCandles`로 위임하고, 국내 숫자 코드이면 네이버 fchart XML 피드를 파싱합니다.
   * - 반환값: `{ date, open, high, low, close, volume }[]` (최소 20봉 미만 또는 오류 시 `null` 반환)
   */
  async getDailyCandles(stockCode, count = 65) {
    const symbol = String(stockCode || '').trim();
    if (!symbol) return null;
    if (/^[A-Za-z.]+$/.test(symbol)) {
      return await this.getUsDailyCandles(symbol, count);
    }

    if (!this.candleCache) this.candleCache = new Map();
    const cached = this.candleCache.get(symbol);
    // 국내 일봉 캔들은 장중 변화 폭이 제한적이므로 10분(600,000ms) TTL 캐시 사용
    if (cached && Date.now() - cached.ts < 600000 && cached.candles.length >= 20) {
      return cached.candles;
    }

    try {
      const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${symbol}&timeframe=day&count=${count}&requestType=0`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (resp.ok) {
        const xml = await resp.text();
        // `<item data="YYYYMMDD|open|high|low|close|volume" />` 형식 XML 속성 파싱
        const matches = [...xml.matchAll(/<item\s+data="([^"]+)"/g)];
        const candles = [];
        for (const m of matches) {
          const parts = m[1].split('|');
          if (parts.length >= 6) {
            const open = parseInt(parts[1], 10);
            const high = parseInt(parts[2], 10);
            const low = parseInt(parts[3], 10);
            const close = parseInt(parts[4], 10);
            const volume = parseInt(parts[5], 10);
            if (close > 0) {
              candles.push({
                date: parts[0],
                open: open > 0 ? open : close,
                high: high > 0 ? high : close,
                low: low > 0 ? low : close,
                close,
                volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
              });
            }
          }
        }
        if (candles.length >= 20) {
          this.candleCache.set(symbol, { ts: Date.now(), candles });
          return candles;
        }
      }
    } catch (e) {}
    return null;
  }

  /**
   * [Antigravity-Comment]
   * 미국 주식 실제 일봉 OHLCV 캔들 및 전일대비·거래량 메타 조회 (Yahoo Finance, 5분 캐시)
   * - 부수효과: `this.candleCache`(`US:${symbol}`)와 `this.usMetaCache`에 최근 전일 종가/장중 고저/거래량 메타를 저장합니다.
   * - 반환값: USD 기준 일봉 OHLCV 배열 (20개 미만 또는 실패 시 `null`)
   */
  async getUsDailyCandles(stockCode, count = 65) {
    const symbol = String(stockCode || '').trim().toUpperCase();
    if (!symbol) return null;

    if (!this.candleCache) this.candleCache = new Map();
    if (!this.usMetaCache) this.usMetaCache = new Map();
    const cached = this.candleCache.get(`US:${symbol}`);
    if (cached && Date.now() - cached.ts < 300000 && cached.candles.length >= 20) {
      return cached.candles;
    }

    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=6mo`;
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) return null;

      const data = await resp.json();
      const result = data?.chart?.result?.[0];
      const timestamps = result?.timestamp || [];
      const q = result?.indicators?.quote?.[0] || {};
      const meta = result?.meta || {};

      const candles = [];
      for (let i = 0; i < timestamps.length; i++) {
        const close = Number(q.close?.[i] || 0);
        if (!Number.isFinite(close) || close <= 0) continue;
        const open = Number(q.open?.[i] || close) || close;
        const high = Number(q.high?.[i] || Math.max(open, close)) || Math.max(open, close);
        const low = Number(q.low?.[i] || Math.min(open, close)) || Math.min(open, close);
        const volume = Math.max(0, Math.round(Number(q.volume?.[i] || 0)));
        const dateStr = new Date(Number(timestamps[i]) * 1000).toISOString().slice(0, 10).replace(/-/g, '');
        candles.push({
          date: dateStr,
          currency: 'USD',
          open,
          high,
          low,
          close,
          volume,
        });
      }

      if (candles.length >= 20) {
        const sliced = candles.slice(-count);
        const latestBar = sliced[sliced.length - 1];
        const prevBar = sliced[sliced.length - 2] || latestBar;
        // 토스/환율 보정 시 전일 대비 등락률·장중 고저가를 참조할 수 있도록 메타 캐시에 함께 보관
        this.usMetaCache.set(symbol, {
          prevCloseUsd: prevBar.close,
          openUsd: latestBar.open,
          highUsd: Number(meta.regularMarketDayHigh || latestBar.high),
          lowUsd: Number(meta.regularMarketDayLow || latestBar.low),
          volume: Number(meta.regularMarketVolume || latestBar.volume || 0),
          regularMarketPriceUsd: Number(meta.regularMarketPrice || latestBar.close),
          fetchedAt: Date.now(),
        });
        this.candleCache.set(`US:${symbol}`, { ts: Date.now(), candles: sliced });
        return sliced;
      }
    } catch (e) {}
    return null;
  }

  /**
   * [Antigravity-Comment]
   * `getUsDailyCandles` 호출 시 수집된 미국 종목 메타 캐시(전일 종가, 장중 고저, 정규장 가격 등)를 조회합니다.
   */
  getUsMeta(stockCode) {
    if (!this.usMetaCache) return null;
    return this.usMetaCache.get(String(stockCode || '').trim().toUpperCase()) || null;
  }

  /**
   * [Antigravity-Comment]
   * 종목별 투자자기관별 차트 수급 조회 (키움 REST ka10060)
   * - bot_02(외인·기관 듀얼 모멘텀)의 `inst_net_buy_streak` 실데이터 공급원.
   * - `POST https://api.kiwoom.com/api/dostk/chart`, api-id `ka10060`
   * - 요청: `{ dt: YYYYMMDD, stk_cd, amt_qty_tp: '1'(금액), trde_tp: '0'(순매수), unit_tp: '1000' }`
   * - 응답: `stk_invsr_orgn_chart` 리스트. `dt` 하루만 넣어도 그날부터 과거로 여러 거래일이 오며,
   *   더 있으면 응답 `cont-yn: Y` + `next-key` 헤더로 이어받는다 (공식 예제 MAX_PAGES=10, 간격 0.2초).
   * - 장중 호출 시 오늘 행은 잠정치(당일 누적)다. 확정 여부는 호출부가 `is_finalized`로 따로 판단한다.
   * - 토큰이 없으면(앱키 미설정) `null`을 반환해 호출부가 "수급 없음 → 진입 차단"으로 처리하게 한다.
   * - 국내 6자리 숫자 코드만 지원한다. 미국 종목은 키움에 투자자 수급 TR이 없어 `null`이다.
   * @param {string} stockCode 국내 6자리 종목코드
   * @param {object} [options={}] `{ asOfDate: 'YYYYMMDD'(기본 오늘 KST), maxPages: 10 }`
   * @returns {Promise<Array<object>|null>} 거래일 내림차순 정규화 행, 토큰 없으면 null
   */
  async fetchInvestorFlowChart(stockCode, options = {}) {
    const symbol = String(stockCode || '').trim();
    if (!/^\d{6}$/.test(symbol)) return null;
    const config = this.loadConfig();
    const token = await this.getAccessToken();
    if (!token || !config.app_key) return null;

    const asOfDate = String(options.asOfDate || '').replace(/[^0-9]/g, '').slice(0, 8) || new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date()).replace(/-/g, '');
    const maxPages = Math.max(1, Math.min(10, Number(options.maxPages) || 10));

    const collected = [];
    let contYn = '';
    let nextKey = '';
    for (let page = 0; page < maxPages; page += 1) {
      await this.rateLimitWait();
      let resp;
      try {
        resp = await fetch(`${config.base_url}/api/dostk/chart`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json;charset=UTF-8',
            authorization: `Bearer ${token}`,
            'api-id': 'ka10060',
            ...(contYn ? { 'cont-yn': contYn } : {}),
            ...(nextKey ? { 'next-key': nextKey } : {}),
          },
          body: JSON.stringify({ dt: asOfDate, stk_cd: symbol, amt_qty_tp: '1', trde_tp: '0', unit_tp: '1000' }),
          signal: AbortSignal.timeout(8000),
        });
      } catch (e) {
        console.warn(`[Kiwoom] 투자자 수급 조회 실패 (${symbol}):`, e.message);
        return collected.length > 0 ? collected : null;
      }
      if (!resp.ok) {
        console.warn(`[Kiwoom] 투자자 수급 조회 HTTP ${resp.status} (${symbol})`);
        return collected.length > 0 ? collected : null;
      }
      const resData = await resp.json().catch(() => null);
      if (!resData || (resData.return_code !== undefined && Number(resData.return_code) !== 0)) {
        console.warn(`[Kiwoom] 투자자 수급 조회 오류 (${symbol}):`, resData?.return_msg || `return_code ${resData?.return_code}`);
        return collected.length > 0 ? collected : null;
      }
      const list = Array.isArray(resData.stk_invsr_orgn_chart) ? resData.stk_invsr_orgn_chart : [];
      collected.push(...normalizeInvestorFlowRows(list));
      const nextCont = resp.headers.get('cont-yn') || resData?.['cont-yn'] || resData?.cont_yn || 'N';
      const next = resp.headers.get('next-key') || resData?.['next-key'] || resData?.next_key || '';
      if (nextCont !== 'Y' || !next) break;
      contYn = 'Y';
      nextKey = next;
    }
    // 페이지 경계 중복 제거 + 거래일 내림차순
    const deduped = [...new Map(collected.map((r) => [r.trade_date, r])).values()]
      .sort((a, b) => (a.trade_date < b.trade_date ? 1 : -1));
    return deduped;
  }

  /**
   * [Antigravity-Comment]
   * 장중 투자자별 매매 랭킹 조회 (키움 REST ka10063)
   * - `POST https://api.kiwoom.com/api/dostk/mrkcond`, api-id `ka10063`
   * - 요청에 종목코드가 없다. 투자자 1명(`invsr`: 6=외국인, 7=기관계)을 골라 시장 전체 랭킹을 받는다.
   * - `smtm_netprps_tp: '1'`(동시순매수 체크)이면 외인·기관이 동시에 순매수 중인 종목만 온다.
   * - 용도: ka10060 오늘 잠정치가 없을 때의 보조 확인용. 랭킹은 상위 종목만 오르므로
   *   목록에 없다고 해서 "순매수 아님"이 아니다. 따라서 이 결과만으로 streak를 깎지 않는다.
   * @param {object} [options={}] `{ investor: '6'|'7', simultaneous: true }`
   * @returns {Promise<Map<string, number>|null>} 종목코드 → 당일 순매수금액(백만원), 토큰 없으면 null
   */
  async fetchIntradayInvestorRanking(options = {}) {
    const config = this.loadConfig();
    const token = await this.getAccessToken();
    if (!token || !config.app_key) return null;
    const investor = String(options.investor || '6');
    await this.rateLimitWait();
    let resp;
    try {
      resp = await fetch(`${config.base_url}/api/dostk/mrkcond`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          authorization: `Bearer ${token}`,
          'api-id': 'ka10063',
        },
        body: JSON.stringify({
          mrkt_tp: '000',
          amt_qty_tp: '1',
          invsr: investor,
          frgn_all: '0',
          smtm_netprps_tp: options.simultaneous === false ? '0' : '1',
          stex_tp: '1',
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      console.warn('[Kiwoom] 장중 투자자 랭킹 조회 실패:', e.message);
      return null;
    }
    if (!resp.ok) {
      console.warn(`[Kiwoom] 장중 투자자 랭킹 조회 HTTP ${resp.status}`);
      return null;
    }
    const resData = await resp.json().catch(() => null);
    if (!resData || (resData.return_code !== undefined && Number(resData.return_code) !== 0)) {
      console.warn('[Kiwoom] 장중 투자자 랭킹 조회 오류:', resData?.return_msg || `return_code ${resData?.return_code}`);
      return null;
    }
    const list = Array.isArray(resData.opmr_invsr_trde) ? resData.opmr_invsr_trde : [];
    const byCode = new Map();
    for (const item of list) {
      const code = String(item?.stk_cd || '').trim();
      if (!/^\d{6}$/.test(code)) continue;
      byCode.set(code, parseInvestorNetAmount(item?.netprps_amt));
    }
    return byCode;
  }

  /**
   * [Antigravity-Comment]
   * 오프라인/네트워크 장애 최후 폴백 시세 생성
   * - 역할: 모든 실시간 API 조회가 실패했을 때 `ALL_CANDIDATE_STOCKS`의 기준가(미등록 종목은 50,000원)로
   *   `isMock: true` 플래그가 설정된 안전 객체를 반환해 실전 주문 오작동을 방지합니다.
   */
  getMockPrice(stockCode) {
    const stock = ALL_CANDIDATE_STOCKS.find((s) => s.code === stockCode) || {
      code: stockCode,
      name: `종목 ${stockCode}`,
      basePrice: 50000,
      sector: '일반',
      market: 'KR',
      isFractional: false,
    };

    const effectiveBasePrice = stock.basePrice || (stock.basePriceUsd ? Math.round(stock.basePriceUsd * 1340) : 50000);
    const currentPrice = adjustKRXTickSize(effectiveBasePrice);

    return {
      stockCode: stock.code,
      stockName: stock.name,
      market: stock.market || 'KR',
      isFractional: !!stock.isFractional,
      currentPrice,
      openPrice: currentPrice,
      highPrice: currentPrice,
      lowPrice: currentPrice,
      currentPriceUsd: stock.basePriceUsd ? parseFloat(stock.basePriceUsd.toFixed(2)) : undefined,
      askPrice1: currentPrice,
      bidPrice1: currentPrice,
      volume: 1500000,
      volumeKrw: Math.floor(currentPrice * 1500000),
      changeRate: 0.0,
      provider: '기준종가(오프라인폴백)',
      isMock: true,
    };
  }

  /**
   * [Antigravity-Comment]
   * 1.3 국내/미국 독립 시장 체제 필터 (Market Regime Filter: KOSPI / KOSDAQ 지수 및 20/60 MA)
   * - 역할: DB `market_regime_filter` 및 `ai_market_briefings`의 AI 리스크 판단과 네이버 모바일 지수 API를 결합해
   *   국내(`krRegime`) 및 미국(`usRegime`) 시장의 매매 허용 수준(`NORMAL` | `REDUCE_SIZE` | `HOLD_CASH`)을 반환합니다.
   * - 중요 규칙: KOSPI 20일선 및 KOSDAQ 60일선 기반 `HOLD_CASH` 판별은 국내 주식(KR) 매수에만 적용되며 미국 주식(US)을 차단하지 않습니다.
   * - 테스트 모드: `AUTOSTOCK_TEST_MODE === '1'`이면 외부 네이버 지수 네트워크 요청을 생략합니다.
   */
  async getMarketRegime() {
    let filterRow = null;
    let latestBriefing = null;
    try {
      const { getDb } = await import('../db/index.mjs');
      const db = getDb();
      if (db) {
        filterRow = db.prepare('SELECT * FROM market_regime_filter WHERE id = 1').get();
        latestBriefing = db.prepare('SELECT kospi_index, kosdaq_index, kospi_20ma, kosdaq_60ma FROM ai_market_briefings ORDER BY id DESC LIMIT 1').get();
      }
    } catch (e) {}

    // 실시간 KOSPI / KOSDAQ 지수 및 20MA 조회 (5분 메모리 캐시, 테스트 모드에서는 외부 네트워크 스킵)
    const nowMs = Date.now();
    const INDEX_TTL_MS = 5 * 60 * 1000;
    if (
      process.env.AUTOSTOCK_TEST_MODE !== '1' &&
      (!this._krIndexCache || nowMs - this._krIndexCache.fetchedAt > INDEX_TTL_MS)
    ) {
      try {
        const headers = { 'User-Agent': 'Mozilla/5.0' };
        const [kospiResp, kosdaqResp, ma20Resp] = await Promise.all([
          fetch('https://m.stock.naver.com/api/index/KOSPI/basic', { headers, signal: AbortSignal.timeout(3000) }),
          fetch('https://m.stock.naver.com/api/index/KOSDAQ/basic', { headers, signal: AbortSignal.timeout(3000) }),
          fetch('https://m.stock.naver.com/api/index/KOSPI/price?page=1&pageSize=20', { headers, signal: AbortSignal.timeout(3000) }),
        ]);
        const nextCache = { ...(this._krIndexCache || {}), fetchedAt: nowMs };
        if (kospiResp.ok) {
          const d = await kospiResp.json();
          const v = parseFloat(String(d?.closePrice || '').replace(/,/g, ''));
          if (Number.isFinite(v) && v > 0) nextCache.kospiIndex = v;
        }
        if (kosdaqResp.ok) {
          const d = await kosdaqResp.json();
          const v = parseFloat(String(d?.closePrice || '').replace(/,/g, ''));
          if (Number.isFinite(v) && v > 0) nextCache.kosdaqIndex = v;
        }
        if (ma20Resp.ok) {
          const arr = await ma20Resp.json();
          if (Array.isArray(arr) && arr.length >= 5) {
            const closes = arr
              .map((p) => parseFloat(String(p?.closePrice || '').replace(/,/g, '')))
              .filter((v) => Number.isFinite(v) && v > 0);
            if (closes.length >= 5) {
              nextCache.kospi20MA = Number((closes.slice(0, 20).reduce((a, b) => a + b, 0) / Math.min(20, closes.length)).toFixed(2));
            }
          }
        }
        // kosdaq60MA 가짜 산식(index*0.995) 제거: 실데이터 없으면 null 유지
        this._krIndexCache = nextCache;
      } catch (_) {}
    }

    const rawKospi = Number(this._krIndexCache?.kospiIndex || latestBriefing?.kospi_index || 0);
    const rawKosdaq = Number(this._krIndexCache?.kosdaqIndex || latestBriefing?.kosdaq_index || 0);
    const rawKospi20MA = Number(this._krIndexCache?.kospi20MA || latestBriefing?.kospi_20ma || 0);
    const rawKosdaq60MA = Number(this._krIndexCache?.kosdaq60MA || latestBriefing?.kosdaq_60ma || 0);
    const kospiIndex = rawKospi > 0 ? rawKospi : null;
    const kosdaqIndex = rawKosdaq > 0 ? rawKosdaq : null;
    const kospi20MA = rawKospi20MA > 0 ? rawKospi20MA : null;
    const kosdaq60MA = rawKosdaq60MA > 0 ? rawKosdaq60MA : null;

    // 한·미 독립 체제 필터 판정 (kr_recommended_action 우선, 없을 때만 전역 fallback)
    const krAct = filterRow?.kr_recommended_action || filterRow?.recommended_action || 'NORMAL';
    const usAct = filterRow?.us_recommended_action || filterRow?.recommended_action || 'NORMAL';
    const isHalt = Boolean(
      filterRow && (
        krAct === 'HALT_NEW_BUYS' ||
        filterRow.kr_market_regime === 'CRASH_SHOCK' ||
        Number(filterRow.kr_risk_alert || 0) === 1
      )
    );
    const isBear = Boolean(
      filterRow && (
        krAct === 'REDUCE_SIZE' ||
        filterRow.kr_market_regime === 'BEAR'
      )
    );
    const isUsHalt = Boolean(
      filterRow && (
        usAct === 'HALT_NEW_BUYS' ||
        filterRow.us_market_regime === 'CRASH_SHOCK' ||
        Number(filterRow.us_risk_alert || 0) === 1
      )
    );
    const isUsBear = Boolean(
      filterRow && (
        usAct === 'REDUCE_SIZE' ||
        filterRow.us_market_regime === 'BEAR'
      )
    );

    const hasMarketData = Boolean(filterRow || kospiIndex !== null || kosdaqIndex !== null);
    const krRegime = !hasMarketData ? 'UNKNOWN' : isHalt ? 'HOLD_CASH' : isBear ? 'REDUCE_SIZE' : 'NORMAL';
    const usRegime = !hasMarketData ? 'UNKNOWN' : isUsHalt ? 'HOLD_CASH' : isUsBear ? 'REDUCE_SIZE' : 'NORMAL';

    return {
      targetMarket: 'KR',
      kospiIndex,
      kosdaqIndex,
      kospi20MA,
      kosdaq60MA,
      regime: krRegime, // 하위 호환
      krRegime,
      usRegime,
      isKrHalt: isHalt,
      isUsHalt,
      statusText: isHalt
        ? `⚠️ [국내 전용] 시장 폭락 및 리스크 경보: ${filterRow?.kr_reason || filterRow?.reason || '국내 신규 매수 차단 (현금보유, 미국 매매 정상)'}`
        : isBear
        ? `🟡 [국내 전용] 시장 급락/변동성 확대: ${filterRow?.kr_reason || filterRow?.reason || '국내 1회 투자 비중 50% 축소 방어'}`
        : '🟢 국내 시장 체제 정상 (국내 정규장 정상 매매)',
    };
  }

  /**
   * [Antigravity-Comment]
   * 키움 REST API 기반 해외주식 배당 입금 이력 조회 (`fetchOverseasDividendHistory`)
   * - 동작:
   *   1) `broker_config.json`의 키움 API 키 및 모의투자 서버 여부 검증
   *   2) `startDate ~ endDate`를 월 단위 청크(`buildMonthlyDateChunks`)로 분할
   *   3) 각 청크별 `cont-yn === 'Y'` 및 `next-key` 연속조회 루프 + 250ms Rate Limiter 적용
   *   4) HTTP 401 또는 토큰 만료 응답 시 `getAccessToken(true)`로 1회 자동 재발급 재시도
   *   5) 해외주식 배당/분배금 내역 필터링 및 원화 환산액(`net_amount_krw`) 폴백 계산 후 정규화 반환
   *
   * @param {Object} params
   * @param {string} params.startDate - 조회 시작일 (`YYYY-MM-DD` 또는 `YYYYMMDD`)
   * @param {string} params.endDate - 조회 종료일 (`YYYY-MM-DD` 또는 `YYYYMMDD`)
   * @returns {Promise<Array<Object>>} 정규화된 배당 레코드 배열
   */
  async fetchOverseasDividendHistory({ startDate, endDate }) {
    const config = this.loadConfig();
    if (!config.app_key || !config.app_secret) {
      const err = new Error(
        '키움증권 REST API 키(App Key / App Secret)가 설정되지 않았습니다. [환경설정] 탭에서 키움증권 API 키를 먼저 등록해주세요.'
      );
      err.statusCode = 400;
      throw err;
    }

    if (config.is_mock) {
      const err = new Error(
        '키움증권 모의투자 계좌(mockapi.kiwoom.com)에서는 해외주식 배당 입금 내역 조회가 지원되지 않습니다. 실전투자 API 설정을 확인해주세요.'
      );
      err.statusCode = 400;
      throw err;
    }

    let token = await this.getAccessToken();
    if (!token) {
      const err = new Error(
        '키움증권 REST API 접근 토큰 발급에 실패했습니다. 등록된 App Key / App Secret 및 네트워크 상태를 확인해주세요.'
      );
      err.statusCode = 401;
      throw err;
    }

    const apiId = String(config.overseas_dividend_api_id || DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID).trim();
    const rawPath = String(config.overseas_dividend_path || DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH).trim();
    const endpointUrl = rawPath.startsWith('http')
      ? rawPath
      : `${config.base_url}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`;

    // kt00015는 초당 1회 유량 제한(유량=1, 1700 에러)이 적용되며 최대 1년 구간 연속조회를 지원하므로
    // 180일(반기) 단위 청크로 호출 횟수를 최소화하고 각 페이지 호출 간 1,100ms 간격을 보장합니다.
    const startIso = normalizeIsoDate(startDate);
    const endIso = normalizeIsoDate(endDate);
    if (!startIso || !endIso) {
      throw new Error('유효하지 않은 조회 기간 형식입니다. (YYYY-MM-DD 형식이 필요합니다.)');
    }

    const chunks = [];
    {
      let curMs = Date.parse(`${startIso <= endIso ? startIso : endIso}T00:00:00Z`);
      const endMs = Date.parse(`${endIso}T00:00:00Z`);
      const maxSpanMs = 179 * 86400000;
      while (curMs <= endMs) {
        const chunkEndMs = Math.min(endMs, curMs + maxSpanMs);
        const sIso = new Date(curMs).toISOString().slice(0, 10);
        const eIso = new Date(chunkEndMs).toISOString().slice(0, 10);
        chunks.push({
          startIso: sIso,
          endIso: eIso,
          startYmd: sIso.replace(/-/g, ''),
          endYmd: eIso.replace(/-/g, ''),
        });
        curMs = chunkEndMs + 86400000;
      }
    }

    // 테스트 환경(minIntervalMs < 250)에서는 빠른 단위 검증을 허용하고, 운영 환경에서는 kt00015 유량(1req/s)에 맞춰 1100ms 대기
    const pageIntervalMs = this.minIntervalMs < 250 ? this.minIntervalMs : Math.max(1100, this.minIntervalMs);
    const waitDividendRateLimit = async () => {
      const now = Date.now();
      const wait = Math.max(0, this.lastRequestTime + pageIntervalMs - now);
      this.lastRequestTime = now + wait;
      if (wait > 0) {
        await new Promise((res) => setTimeout(res, wait));
      }
    };

    const collectedRawRows = [];

    for (const chunk of chunks) {
      let contYn = 'N';
      let nextKey = '';
      let pageCount = 0;
      const MAX_PAGES_PER_CHUNK = 200;

      while (pageCount < MAX_PAGES_PER_CHUNK) {
        pageCount += 1;

        // tp='1'(입출금 내역만 필터) + crnc_cd='USD'(외화 배당 원장) + gds_tp='3'(해외주식)
        const requestBody = {
          strt_dt: chunk.startYmd,
          end_dt: chunk.endYmd,
          tp: '1',
          stk_cd: '',
          crnc_cd: 'USD',
          gds_tp: '3',
          frgn_stex_code: '',
          dmst_stex_tp: '%',
          ...(config.overseas_dividend_body && typeof config.overseas_dividend_body === 'object'
            ? config.overseas_dividend_body
            : {}),
        };

        const executePageFetch = async (bearerToken) => {
          await waitDividendRateLimit();
          return fetch(endpointUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json;charset=UTF-8',
              authorization: `Bearer ${bearerToken}`,
              'api-id': apiId,
              'cont-yn': contYn,
              'next-key': nextKey,
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(15000),
          });
        };

        let resp = await executePageFetch(token);

        // 429 Too Many Requests 시 1.3초 백오프 후 재시도
        if (resp.status === 429) {
          await new Promise((r) => setTimeout(r, 1300));
          resp = await executePageFetch(token);
        }

        // 401 토큰 만료 시 강제 재발급 후 1회 자동 재시도
        if (resp.status === 401) {
          const refreshedToken = await this.getAccessToken(true);
          if (!refreshedToken) {
            const err = new Error('키움증권 REST API 토큰이 만료되었으며 재발급에 실패했습니다.');
            err.statusCode = 401;
            throw err;
          }
          token = refreshedToken;
          resp = await executePageFetch(token);
        }

        let resData = null;
        try {
          resData = await resp.json();
        } catch (_) {
          resData = null;
        }

        // 키움 유량 초과(return_code=5 / [1700:허용된 API 요청 개수를 초과하였습니다]) 시 최대 3회 자동 대기 후 재시도
        let rateRetry = 0;
        while (
          rateRetry < 3 &&
          resData &&
          resData.return_code !== undefined &&
          Number(resData.return_code) !== 0 &&
          /1700|허용된.*요청.*초과|유량/i.test(String(resData.return_msg || ''))
        ) {
          rateRetry += 1;
          await new Promise((r) => setTimeout(r, 1350 * rateRetry));
          resp = await executePageFetch(token);
          try {
            resData = await resp.json();
          } catch (_) {
            resData = null;
          }
        }

        // 키움 REST API가 HTTP 200 내부 return_code / return_msg로 토큰 만료를 알리는 경우 1회 재발급 재시도
        const returnCode = resData?.return_code;
        const returnMsg = String(resData?.return_msg || resData?.msg1 || resData?.message || '').trim();
        if (
          returnCode !== undefined &&
          Number(returnCode) !== 0 &&
          /토큰|token|인증|만료|expired/i.test(returnMsg)
        ) {
          const refreshedToken = await this.getAccessToken(true);
          if (refreshedToken) {
            token = refreshedToken;
            resp = await executePageFetch(token);
            try {
              resData = await resp.json();
            } catch (_) {
              resData = null;
            }
          }
        }

        if (!resp.ok) {
          const detailMsg = String(resData?.return_msg || resData?.message || `HTTP ${resp.status}`).trim();
          if (/모의투자|mock/i.test(detailMsg)) {
            const err = new Error(
              `키움증권 모의투자 계좌에서는 해외주식 배당 조회 TR(${apiId})을 지원하지 않습니다: ${detailMsg}`
            );
            err.statusCode = 400;
            throw err;
          }
          const err = new Error(`키움증권 배당 내역 조회 실패 (${apiId}): ${detailMsg}`);
          err.statusCode = resp.status >= 400 && resp.status < 500 ? resp.status : 502;
          throw err;
        }

        if (resData && resData.return_code !== undefined && Number(resData.return_code) !== 0) {
          const errMsg = String(resData.return_msg || `오류코드 ${resData.return_code}`).trim();
          // 조회 결과 0건(데이터 없음) 메시지인 경우는 정상 빈 배열로 처리
          if (!/데이터가 없습니다|내역이 없습니다|조회된.*없습니다|no data/i.test(errMsg)) {
            if (/모의투자|지원하지 않/i.test(errMsg)) {
              const err = new Error(
                `키움증권 모의투자 또는 현재 계좌에서 해당 TR(${apiId}) 조회가 지원되지 않습니다: ${errMsg}`
              );
              err.statusCode = 400;
              throw err;
            }
            const err = new Error(`키움증권 API 응답 오류 (${apiId}): ${errMsg}`);
            err.statusCode = 400;
            throw err;
          }
        }

        // 응답 본문 내 배열 필드 추출 (TR별 상이한 배열 키 이름 자동 호환)
        if (Array.isArray(resData)) {
          collectedRawRows.push(...resData);
        } else if (resData && typeof resData === 'object') {
          for (const val of Object.values(resData)) {
            if (Array.isArray(val)) {
              collectedRawRows.push(...val);
            }
          }
        }

        const respContYn = String(
          resp.headers.get('cont-yn') || resData?.['cont-yn'] || resData?.cont_yn || 'N'
        ).trim().toUpperCase();
        const respNextKey = String(
          resp.headers.get('next-key') || resData?.['next-key'] || resData?.next_key || ''
        ).trim();

        if (respContYn === 'Y' && respNextKey && respNextKey !== nextKey) {
          contYn = 'Y';
          nextKey = respNextKey;
        } else {
          break;
        }
      }
    }

    const filteredRows = collectedRawRows.filter((row) => isOverseasDividendRecord(row, apiId));

    // 환율 폴백 결정: 1순위 tossClient 실시간/캐시 환율 -> 2순위 broker_config 기본 환율 -> 3순위 1340원
    let fallbackFxRate = config.default_fx_rate > 0 ? config.default_fx_rate : 1340;
    if (this.tossClient && typeof this.tossClient.getExchangeRate === 'function') {
      try {
        const liveRate = await this.tossClient.getExchangeRate();
        if (Number.isFinite(liveRate) && liveRate > 0) {
          fallbackFxRate = liveRate;
        }
      } catch (_) {}
    }

    const normalized = normalizeOverseasDividendItems(filteredRows, fallbackFxRate);
    let ledgerByTicker = null;
    if (
      process.env.AUTOSTOCK_TEST_MODE !== '1' &&
      apiId === DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID &&
      normalized.some((it) => Number(it.shares || 0) <= 0 || Number(it.dividend_per_share || 0) <= 0)
    ) {
      try {
        ledgerByTicker = await this.fetchOverseasShareLedger({
          endDate: endIso,
          token,
          endpointUrl,
          apiId,
          config,
          waitDividendRateLimit,
        });
      } catch (e) {
        console.warn('[Kiwoom] 해외주식 유가잔고 원장 보조 조회 실패 (Yahoo 배당단가 폴백 사용):', e.message);
      }
    }
    return await enrichDividendSharesAndDps(normalized, { ledgerByTicker });
  }

  /**
   * [Antigravity-Comment]
   * 키움 `kt00015`의 유가증권 입출고(`tp='2'`, 액면병합·분할 등) 및 매매(`tp='3'`, 매수·매도 체결 후 `vlbl_nowrm` 유가잔고) 원장을 조회하여
   * 종목별 일자별 실제 보유수량 타임라인(`Map<ticker, LedgerEntry>`)을 구축합니다.
   * - `kt00015`는 최대 1년 이내 구간 조회만 허용하므로 364일 단위 청크로 분할 조회합니다.
   * - 최초 조회 이후에는 `this._shareLedgerCache`에 원본 이벤트를 캐시하고, 증분 동기화 시 마지막 조회일(`coveredEndIso`) 이후 구간만 추가 조회합니다.
   */
  async fetchOverseasShareLedger({
    endDate,
    token: initialToken = null,
    endpointUrl: customEndpointUrl = '',
    apiId: customApiId = '',
    config: preloadedConfig = null,
    waitDividendRateLimit: customWaitFn = null,
  } = {}) {
    const config = preloadedConfig || this.loadConfig();
    const endIso = normalizeIsoDate(endDate) || new Date().toISOString().slice(0, 10);
    let token = initialToken || (await this.getAccessToken());
    if (!token) return null;

    const apiId = String(customApiId || config.overseas_dividend_api_id || DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID).trim();
    const rawPath = String(config.overseas_dividend_path || DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH).trim();
    const endpointUrl = customEndpointUrl || (
      rawPath.startsWith('http')
        ? rawPath
        : `${config.base_url}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`
    );

    const pageIntervalMs = this.minIntervalMs < 250 ? this.minIntervalMs : Math.max(1100, this.minIntervalMs);
    const waitFn = typeof customWaitFn === 'function'
      ? customWaitFn
      : async () => {
          const now = Date.now();
          const wait = Math.max(0, this.lastRequestTime + pageIntervalMs - now);
          this.lastRequestTime = now + wait;
          if (wait > 0) await new Promise((res) => setTimeout(res, wait));
        };

    const ledgerStartIso = this._shareLedgerCache?.coveredEndIso
      ? this._shareLedgerCache.coveredEndIso
      : '2024-01-01';

    const yearChunks = [];
    {
      let curMs = Date.parse(`${ledgerStartIso <= endIso ? ledgerStartIso : endIso}T00:00:00Z`);
      const endMs = Date.parse(`${endIso}T00:00:00Z`);
      const maxSpanMs = 364 * 86400000; // 윤년 포함 항상 1년(365일) 이내 보장
      while (curMs <= endMs) {
        const chunkEndMs = Math.min(endMs, curMs + maxSpanMs);
        const sIso = new Date(curMs).toISOString().slice(0, 10);
        const eIso = new Date(chunkEndMs).toISOString().slice(0, 10);
        yearChunks.push({
          startYmd: sIso.replace(/-/g, ''),
          endYmd: eIso.replace(/-/g, ''),
        });
        curMs = chunkEndMs + 86400000;
      }
    }

    const newlyFetched = [];
    for (const tp of ['2', '3']) {
      for (const chunk of yearChunks) {
        let contYn = 'N';
        let nextKey = '';
        let pageCount = 0;
        const MAX_PAGES = 100;

        while (pageCount < MAX_PAGES) {
          pageCount += 1;
          const requestBody = {
            strt_dt: chunk.startYmd,
            end_dt: chunk.endYmd,
            tp,
            stk_cd: '',
            crnc_cd: '',
            gds_tp: '3',
            frgn_stex_code: '',
            dmst_stex_tp: '%',
          };

          const execCall = async (bearer) => {
            await waitFn();
            return fetch(endpointUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json;charset=UTF-8',
                authorization: `Bearer ${bearer}`,
                'api-id': apiId,
                'cont-yn': contYn,
                'next-key': nextKey,
              },
              body: JSON.stringify(requestBody),
              signal: AbortSignal.timeout(15000),
            });
          };

          let resp = await execCall(token);
          if (resp.status === 429) {
            await new Promise((r) => setTimeout(r, 1300));
            resp = await execCall(token);
          }
          if (resp.status === 401) {
            const refreshed = await this.getAccessToken(true);
            if (!refreshed) break;
            token = refreshed;
            resp = await execCall(token);
          }

          let resData = null;
          try {
            resData = await resp.json();
          } catch (_) {
            resData = null;
          }

          let rateRetry = 0;
          while (
            rateRetry < 3 &&
            resData &&
            resData.return_code !== undefined &&
            Number(resData.return_code) !== 0 &&
            /1700|허용된.*요청.*초과|유량/i.test(String(resData.return_msg || ''))
          ) {
            rateRetry += 1;
            await new Promise((r) => setTimeout(r, 1350 * rateRetry));
            resp = await execCall(token);
            try {
              resData = await resp.json();
            } catch (_) {
              resData = null;
            }
          }

          if (!resp.ok || (resData && resData.return_code !== undefined && Number(resData.return_code) !== 0)) {
            break;
          }

          if (resData && typeof resData === 'object') {
            for (const val of Object.values(resData)) {
              if (Array.isArray(val)) {
                for (const row of val) {
                  newlyFetched.push({ ...row, _tp: tp });
                }
              }
            }
          }

          const respContYn = String(
            resp.headers.get('cont-yn') || resData?.['cont-yn'] || resData?.cont_yn || 'N'
          ).trim().toUpperCase();
          const respNextKey = String(
            resp.headers.get('next-key') || resData?.['next-key'] || resData?.next_key || ''
          ).trim();

          if (respContYn === 'Y' && respNextKey && respNextKey !== nextKey) {
            contYn = 'Y';
            nextKey = respNextKey;
          } else {
            break;
          }
        }
      }
    }

    const mergedMap = new Map();
    const prevRaw = Array.isArray(this._shareLedgerCache?.rawEvents) ? this._shareLedgerCache.rawEvents : [];
    for (const ev of [...prevRaw, ...newlyFetched]) {
      const dedupKey = [
        ev._tp || '',
        ev.trde_dt || '',
        ev.trde_no || '',
        ev.stk_cd || '',
        ev.rmrk_nm || '',
        ev.trde_qty_jwa_cnt || '',
        ev.vlbl_nowrm || '',
      ].join('|');
      mergedMap.set(dedupKey, ev);
    }

    const mergedEvents = Array.from(mergedMap.values());
    const nextCoveredEnd = !this._shareLedgerCache?.coveredEndIso || endIso > this._shareLedgerCache.coveredEndIso
      ? endIso
      : this._shareLedgerCache.coveredEndIso;
    this._shareLedgerCache = {
      coveredEndIso: nextCoveredEnd,
      rawEvents: mergedEvents,
    };

    return buildShareLedgerByTicker(mergedEvents);
  }

  /**
   * [Antigravity-Comment]
   * 키움 REST API에서 해외주식 매수 체결 내역 및 보유종목 평균매입단가를 수집하여
   * `overseas_stock_purchases` 테이블 규격으로 정규화해 반환합니다.
   * - 기존 OAuth 2.0 토큰 및 250ms Rate Limiter를 그대로 재사용합니다.
   * - 매수 체결 이력(1차) -> 누락 보유종목 잔고 평균가 보완(2차, `source='KIWOOM_HOLDING'`) 순으로 동작합니다.
   * - 일시적 API 오류나 미지원 계좌에서도 예외를 던지지 않고 `{ purchases, warnings }`를 반환하여 배당 동기화를 보호합니다.
   */
  async fetchOverseasPurchaseBasis({ startDate = '2020-01-01', endDate = '' } = {}) {
    const warnings = [];
    const config = this.loadConfig();
    if (!config.app_key || !config.app_secret) {
      return {
        purchases: [],
        warnings: ['키움 API 키가 미설정되어 매수 이력 자동 수집을 건너뛰었습니다.'],
      };
    }

    const token = await this.getAccessToken();
    if (!token) {
      return {
        purchases: [],
        warnings: ['키움 OAuth 토큰 발급에 실패하여 매수 이력 자동 수집을 건너뛰었습니다.'],
      };
    }

    const endIso = normalizeIsoDate(endDate) || new Date().toISOString().slice(0, 10);
    let fallbackFxRate = config.default_fx_rate > 0 ? config.default_fx_rate : 1340;
    if (this.tossClient && typeof this.tossClient.getExchangeRate === 'function') {
      try {
        const liveRate = await this.tossClient.getExchangeRate();
        if (Number.isFinite(liveRate) && liveRate > 0) {
          fallbackFxRate = liveRate;
        }
      } catch (_) {}
    }

    // 키움 kt00015 유량 제한(1700) 방어용 안전 페이싱 대기 함수 (1100ms)
    const pageIntervalMs = this.minIntervalMs < 250 ? this.minIntervalMs : Math.max(1100, this.minIntervalMs);
    const waitSafeRateLimit = async () => {
      const now = Date.now();
      const wait = Math.max(0, this.lastRequestTime + pageIntervalMs - now);
      this.lastRequestTime = now + wait;
      if (wait > 0) {
        await new Promise((res) => setTimeout(res, wait));
      }
    };

    const normalizedPurchases = new Map();
    const coveredTickers = new Set();

    // 1단계: 해외주식 매수 체결 내역 조회 (kt00015 tp='3', gds_tp='3', 364일 청크 + 1700/429 재시도)
    try {
      const purchaseApiId = String(config.overseas_purchase_api_id || DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID).trim();
      const rawPurchasePath = String(config.overseas_purchase_path || DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH).trim();
      const purchaseUrl = rawPurchasePath.startsWith('http')
        ? rawPurchasePath
        : `${config.base_url}${rawPurchasePath.startsWith('/') ? rawPurchasePath : `/${rawPurchasePath}`}`;

      const rawBuyEvents = [];
      const startIso = normalizeIsoDate(startDate) || '2020-01-01';
      const yearChunks = [];
      let curMs = Date.parse(`${startIso <= endIso ? startIso : endIso}T00:00:00Z`);
      const endMs = Date.parse(`${endIso}T00:00:00Z`);
      const maxSpanMs = 364 * 86400000;
      while (curMs <= endMs) {
        const chunkEndMs = Math.min(endMs, curMs + maxSpanMs);
        yearChunks.push({
          startYmd: new Date(curMs).toISOString().slice(0, 10).replace(/-/g, ''),
          endYmd: new Date(chunkEndMs).toISOString().slice(0, 10).replace(/-/g, ''),
        });
        curMs = chunkEndMs + 86400000;
      }

      let activeToken = token;
      for (const chunk of yearChunks) {
        let contYn = 'N';
        let nextKey = '';
        let pageCount = 0;
        while (pageCount < 100) {
          pageCount += 1;
          const execCall = async (bearer) => {
            await waitSafeRateLimit();
            return fetch(purchaseUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json;charset=UTF-8',
                authorization: `Bearer ${bearer}`,
                'api-id': purchaseApiId,
                'cont-yn': contYn,
                'next-key': nextKey,
              },
              body: JSON.stringify({
                strt_dt: chunk.startYmd,
                end_dt: chunk.endYmd,
                tp: '3',
                stk_cd: '',
                crnc_cd: '',
                gds_tp: '3',
                frgn_stex_code: '',
                dmst_stex_tp: '%',
              }),
              signal: AbortSignal.timeout(15000),
            });
          };

          let resp = await execCall(activeToken);
          if (resp.status === 429) {
            await new Promise((r) => setTimeout(r, 1350));
            resp = await execCall(activeToken);
          }
          if (resp.status === 401) {
            const refreshed = await this.getAccessToken(true);
            if (!refreshed) break;
            activeToken = refreshed;
            resp = await execCall(activeToken);
          }

          let resData = await resp.json().catch(() => null);
          let rateRetry = 0;
          while (
            rateRetry < 4 &&
            resData &&
            resData.return_code !== undefined &&
            Number(resData.return_code) !== 0 &&
            /1700|허용된.*요청.*초과|유량/i.test(String(resData.return_msg || ''))
          ) {
            rateRetry += 1;
            await new Promise((r) => setTimeout(r, 1400 * rateRetry));
            resp = await execCall(activeToken);
            resData = await resp.json().catch(() => null);
          }

          if (!resp.ok || !resData || (resData.return_code !== undefined && Number(resData.return_code) !== 0)) {
            break;
          }
          for (const val of Object.values(resData)) {
            if (Array.isArray(val)) {
              rawBuyEvents.push(...val);
            }
          }
          const respContYn = String(
            resp.headers.get('cont-yn') || resData?.['cont-yn'] || resData?.cont_yn || 'N'
          ).trim().toUpperCase();
          const respNextKey = String(
            resp.headers.get('next-key') || resData?.['next-key'] || resData?.next_key || ''
          ).trim();
          if (respContYn === 'Y' && respNextKey && respNextKey !== nextKey) {
            contYn = 'Y';
            nextKey = respNextKey;
          } else {
            break;
          }
        }
      }

      const seqCounter = new Map();
      for (const raw of rawBuyEvents) {
        const label = [raw.rmrk_nm, raw.io_tp_nm, raw.trde_tp_nm, raw.sll_buy_tp_nm]
          .filter(Boolean)
          .join(' ');
        if (!/매수|buy/i.test(label) || /취소|정정|매도|sell/i.test(label)) continue;

        const rawTicker = raw.ticker ?? raw.stk_cd ?? raw.ovrs_pdno ?? raw.pdno ?? '';
        const rawName = raw.stock_name ?? raw.stk_nm ?? raw.ovrs_item_name ?? '';
        if (!rawTicker || String(rawTicker).includes('-')) continue;
        const ticker = normalizeTickerSymbol(rawTicker, rawName);
        if (!ticker || ticker === 'UNKNOWN') continue;

        const buyDate = normalizeIsoDate(raw.cntr_dt ?? raw.trde_dt ?? raw.ord_dt ?? raw.buy_date);
        if (!buyDate) continue;

        const qty = Math.abs(
          parseKiwoomNumber(raw.qty ?? raw.trde_qty_jwa_cnt ?? raw.cntr_qty ?? raw.trde_qty ?? 0)
        );
        if (qty <= 0) continue;

        let buyAmountUsd = Math.abs(
          parseKiwoomNumber(raw.buy_amount_usd ?? raw.fc_trde_amt ?? raw.fc_exct_amt ?? raw.frcr_trde_amt ?? 0)
        );
        let buyPriceUsd = Math.abs(
          parseKiwoomNumber(raw.buy_price_usd ?? raw.fc_trde_uprc ?? raw.trde_uprc ?? raw.trde_unit ?? raw.cntr_pric ?? 0)
        );
        if (buyPriceUsd <= 0 && buyAmountUsd > 0) {
          buyPriceUsd = buyAmountUsd / qty;
        } else if (buyAmountUsd <= 0 && buyPriceUsd > 0) {
          buyAmountUsd = buyPriceUsd * qty;
        }
        if (buyPriceUsd <= 0 || buyAmountUsd <= 0) continue;

        let fxRate = Math.abs(
          parseKiwoomNumber(raw.fx_rate ?? raw.aply_exrt ?? raw.trde_exrt ?? raw.exrt ?? 0)
        );
        if (fxRate <= 0) fxRate = fallbackFxRate;
        fxRate = Number(fxRate.toFixed(2));

        const buyPriceKrw = Math.round(buyPriceUsd * fxRate);
        const buyAmountKrw = Math.round(buyAmountUsd * fxRate);
        const txSeq = String(raw.trde_no ?? raw.ord_no ?? raw.seq_no ?? '').trim();
        const keyBase = `KIWOOM_API|${buyDate}|${ticker}|${qty.toFixed(4)}|${buyPriceUsd.toFixed(4)}`;
        const resolvedSeq = txSeq || String((seqCounter.get(keyBase) || 0) + 1);
        seqCounter.set(keyBase, (seqCounter.get(keyBase) || 0) + 1);
        const uniqueKey = `${keyBase}|${resolvedSeq}`;

        normalizedPurchases.set(uniqueKey, {
          unique_key: uniqueKey,
          ticker,
          stock_name: String(rawName || ticker).trim(),
          buy_date: buyDate,
          qty: Number(qty.toFixed(6)),
          buy_price_usd: Number(buyPriceUsd.toFixed(4)),
          buy_amount_usd: Number(buyAmountUsd.toFixed(4)),
          fx_rate: fxRate,
          buy_price_krw: buyPriceKrw,
          buy_amount_krw: buyAmountKrw,
          source: 'KIWOOM_API',
          memo: '키움 체결내역 자동 수집',
        });
        coveredTickers.add(ticker);
      }

      // 1-2단계: 매수일 이후 발생한 액면병합/분할(Stock Splits / Reverse Splits) 자동 소급 보정
      // - 총 매수 원금(buy_amount_usd / buy_amount_krw)은 불변, 수량(qty) 및 1주당 매수단가만 분할/병합 비율로 정확 보정
      if (process.env.AUTOSTOCK_TEST_MODE !== '1' && coveredTickers.size > 0) {
        const tickerList = Array.from(coveredTickers).filter((sym) => /^[A-Z0-9.-]+$/.test(sym));
        const minBuyDate = Array.from(normalizedPurchases.values())
          .map((p) => p.buy_date)
          .sort()[0] || '2020-01-01';
        const period1 = Math.floor((Date.parse(`${minBuyDate}T00:00:00Z`) - 7 * 86400000) / 1000);
        const period2 = Math.ceil((Date.now() + 7 * 86400000) / 1000);
        const splitsByTicker = new Map();

        await Promise.all(
          tickerList.map(async (sym) => {
            try {
              const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${period1}&period2=${period2}&interval=1d&events=splits`;
              const resp = await fetch(url, {
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(5000),
              });
              if (!resp.ok) return;
              const data = await resp.json();
              const rawSplits = Object.values(data?.chart?.result?.[0]?.events?.splits || {})
                .map((s) => ({
                  iso: Number.isFinite(Number(s.date)) ? new Date(Number(s.date) * 1000).toISOString().slice(0, 10) : '',
                  numerator: Number(s.numerator || 1),
                  denominator: Number(s.denominator || 1),
                }))
                .filter((s) => s.iso && s.numerator > 0 && s.denominator > 0)
                .sort((a, b) => a.iso.localeCompare(b.iso));
              if (rawSplits.length > 0) {
                splitsByTicker.set(sym, rawSplits);
              }
            } catch (_) {}
          })
        );

        // 분할/병합 경계일(±3일) 오차 방어용 티커별 분할 이후 기준 단가 맵 생성
        const purchasesByTicker = new Map();
        for (const rec of normalizedPurchases.values()) {
          if (rec.source !== 'KIWOOM_API') continue;
          if (!purchasesByTicker.has(rec.ticker)) purchasesByTicker.set(rec.ticker, []);
          purchasesByTicker.get(rec.ticker).push(rec);
        }

        for (const [, rec] of normalizedPurchases.entries()) {
          if (rec.source !== 'KIWOOM_API') continue;
          const splits = splitsByTicker.get(rec.ticker);
          if (!splits || splits.length === 0) continue;
          const peerRecs = purchasesByTicker.get(rec.ticker) || [];
          const recMs = Date.parse(`${rec.buy_date}T00:00:00Z`);

          let factor = 1;
          for (const sp of splits) {
            if (sp.iso <= rec.buy_date) continue;
            const spMs = Date.parse(`${sp.iso}T00:00:00Z`);
            const diffDays = Number.isFinite(spMs) && Number.isFinite(recMs)
              ? (spMs - recMs) / 86400000
              : 999;

            // Yahoo 분할일과 실제 체결일 간 ±3일 경계 오차 시, 이미 분할가 체결인지 단가로 교차 검증
            if (diffDays <= 3) {
              const postPeers = peerRecs
                .filter((p) => p.buy_date >= sp.iso && p.buy_price_usd > 0)
                .sort((a, b) => a.buy_date.localeCompare(b.buy_date));
              if (postPeers.length > 0) {
                const refPrice = postPeers[0].buy_price_usd;
                const stepFactor = sp.numerator / sp.denominator;
                const distWithout = Math.abs(rec.buy_price_usd - refPrice) / refPrice;
                const distWith = Math.abs((rec.buy_price_usd / stepFactor) - refPrice) / refPrice;
                if (distWithout < distWith) {
                  continue;
                }
              }
            }

            factor *= sp.numerator / sp.denominator;
          }
          if (Math.abs(factor - 1) > 1e-6 && factor > 0) {
            rec.qty = Number((rec.qty * factor).toFixed(6));
            rec.buy_price_usd = Number((rec.buy_price_usd / factor).toFixed(4));
            rec.buy_price_krw = Math.round(rec.buy_price_krw / factor);
            const ratioLabel = factor < 1
              ? `병합 1:${Number((1 / factor).toFixed(2))}`
              : `분할 ${Number(factor.toFixed(2))}:1`;
            rec.memo = `키움 체결내역 자동 수집 (${ratioLabel} 보정)`;
          }
        }
      }
    } catch (err) {
      warnings.push(`해외주식 매수 체결 내역 조회 경고: ${err.message}`);
    }

    // 2단계: 매수 체결 이력이 누락된 보유 종목을 해외주식 잔고 TR(평균매입단가·보유수량)로 보완
    try {
      const holdingApiId = String(config.overseas_holding_api_id || DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID).trim();
      const rawHoldingPath = String(config.overseas_holding_path || DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH).trim();
      const holdingUrl = rawHoldingPath.startsWith('http')
        ? rawHoldingPath
        : `${config.base_url}${rawHoldingPath.startsWith('/') ? rawHoldingPath : `/${rawHoldingPath}`}`;

      await this.rateLimitWait();
      const resp = await fetch(holdingUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          authorization: `Bearer ${token}`,
          'api-id': holdingApiId,
        },
        body: JSON.stringify({
          qry_tp: '1',
          dmst_stex_tp: 'KRX',
          gds_tp: '3',
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (resp.ok) {
        const resData = await resp.json().catch(() => null);
        if (resData && (resData.return_code === undefined || Number(resData.return_code) === 0)) {
          const holdingRows = [];
          for (const val of Object.values(resData)) {
            if (Array.isArray(val)) holdingRows.push(...val);
          }
          for (const h of holdingRows) {
            const rawTicker = h.ticker ?? h.stk_cd ?? h.ovrs_pdno ?? h.pdno ?? '';
            const rawName = h.stock_name ?? h.stk_nm ?? h.ovrs_item_name ?? '';
            const ticker = normalizeTickerSymbol(rawTicker, rawName);
            if (!ticker || ticker === 'UNKNOWN' || !/^[A-Z][A-Z0-9.-]*$/.test(ticker)) continue;
            if (coveredTickers.has(ticker)) continue;

            const qty = Math.abs(
              parseKiwoomNumber(h.hldg_qty ?? h.rmnd_qty ?? h.bal_qty ?? h.qty ?? 0)
            );
            const avgPriceUsd = Math.abs(
              parseKiwoomNumber(h.pchs_avg_pric ?? h.avg_buy_price ?? h.pur_pric ?? h.fc_pur_pric ?? 0)
            );
            if (qty <= 0 || avgPriceUsd <= 0) continue;

            const buyAmountUsd = Number((qty * avgPriceUsd).toFixed(4));
            const fxRate = Number(fallbackFxRate.toFixed(2));
            const uniqueKey = `KIWOOM_HOLDING|${ticker}`;

            normalizedPurchases.set(uniqueKey, {
              unique_key: uniqueKey,
              ticker,
              stock_name: String(rawName || ticker).trim(),
              buy_date: endIso,
              qty: Number(qty.toFixed(6)),
              buy_price_usd: Number(avgPriceUsd.toFixed(4)),
              buy_amount_usd: buyAmountUsd,
              fx_rate: fxRate,
              buy_price_krw: Math.round(avgPriceUsd * fxRate),
              buy_amount_krw: Math.round(buyAmountUsd * fxRate),
              source: 'KIWOOM_HOLDING',
              memo: '키움 보유잔고 평균단가 보완',
            });
          }
        }
      }
    } catch (err) {
      warnings.push(`해외주식 보유잔고 평균단가 보완 조회 경고: ${err.message}`);
    }

    return {
      purchases: Array.from(normalizedPurchases.values()),
      warnings,
    };
  }
}

/**
 * [Antigravity-Comment]
 * 키움 `kt00015` 입출고(`tp='2'`) 및 매매(`tp='3'`) 원장 배열로부터 종목별 보유수량 변동 타임라인을 생성합니다.
 * - 매수/매도(`tp='3'`)는 배당락일 판정 기준인 실제 현지 체결일(`cntr_dt`)을 `effectiveDate`로 기록합니다.
 * - 액면병합/분할 등 유가증권 입출고(`tp='2'`)는 원장 반영일(`trde_dt`)을 기준으로 기록합니다.
 * - 최초 이벤트 이전 기초 잔고(`initialBeforeFirst`)도 첫 매수/매도/병합출고 수량으로부터 역산하여 복원합니다.
 */
export function buildShareLedgerByTicker(rawEvents = []) {
  const byTicker = new Map();
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) return byTicker;

  const parseOptionalNum = (val) => {
    if (val === null || val === undefined || String(val).trim() === '') return NaN;
    const cleaned = String(val).replace(/[^0-9.-]/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.') return NaN;
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : NaN;
  };

  const indexed = rawEvents.map((r, idx) => ({ r, idx }));
  indexed.sort((a, b) => {
    const dtA = normalizeIsoDate(a.r.trde_dt);
    const dtB = normalizeIsoDate(b.r.trde_dt);
    if (dtA !== dtB) return dtA.localeCompare(dtB);
    const seqA = parseInt(String(a.r.trde_no || '0').replace(/\D/g, ''), 10) || 0;
    const seqB = parseInt(String(b.r.trde_no || '0').replace(/\D/g, ''), 10) || 0;
    if (seqA !== seqB) return seqA - seqB;
    return a.idx - b.idx;
  });

  for (const { r } of indexed) {
    const rawSym = String(r.stk_cd || '').trim().toUpperCase();
    // 신주인수권 임시 종목코드(예: HYT-R, HYT-R-W, NRO-R)는 본주 잔고 타임라인에서 제외
    if (!rawSym || rawSym.includes('-')) continue;
    const ticker = normalizeTickerSymbol(rawSym, r.stk_nm);
    if (!ticker || ticker === 'UNKNOWN' || !/^[A-Z0-9.]+$/.test(ticker)) continue;

    const trdeDate = normalizeIsoDate(r.trde_dt);
    if (!trdeDate) continue;
    const cntrDate = normalizeIsoDate(r.cntr_dt);
    const tp = String(r._tp || '');
    const rmrk = String(r.rmrk_nm || r.io_tp_nm || '').trim();
    const qty = parseOptionalNum(r.trde_qty_jwa_cnt);
    const bal = parseOptionalNum(r.vlbl_nowrm);

    if (!byTicker.has(ticker)) {
      byTicker.set(ticker, { initialBeforeFirst: null, events: [] });
    }
    const entry = byTicker.get(ticker);

    if (entry.events.length === 0 && entry.initialBeforeFirst === null) {
      if (/출고/.test(rmrk) && Number.isFinite(qty) && qty > 0 && !Number.isFinite(bal)) {
        entry.initialBeforeFirst = { beforeDate: trdeDate, shares: qty };
      } else if (/매수/.test(rmrk) && Number.isFinite(qty) && Number.isFinite(bal) && bal >= qty) {
        const preBuy = Number((bal - qty).toFixed(6));
        if (preBuy > 0) {
          entry.initialBeforeFirst = { beforeDate: cntrDate || trdeDate, shares: preBuy };
        }
      } else if (/매도/.test(rmrk) && Number.isFinite(qty) && qty > 0) {
        const postSell = Number.isFinite(bal) ? bal : 0;
        entry.initialBeforeFirst = {
          beforeDate: cntrDate || trdeDate,
          shares: Number((postSell + qty).toFixed(6)),
        };
      }
    }

    let resolvedBal = bal;
    if (!Number.isFinite(resolvedBal) && /매도/.test(rmrk)) {
      const prevBal = entry.events.length > 0
        ? entry.events[entry.events.length - 1].shares
        : entry.initialBeforeFirst?.shares;
      if (Number.isFinite(prevBal) && Number.isFinite(qty)) {
        resolvedBal = Math.max(0, Number((prevBal - qty).toFixed(6)));
      }
    }
    if (!Number.isFinite(resolvedBal)) continue;

    const isTrade = tp === '3' || /매수|매도/.test(rmrk);
    const effectiveDate = isTrade && cntrDate ? cntrDate : trdeDate;

    entry.events.push({
      effectiveDate,
      trdeDate,
      shares: resolvedBal,
      isSplit: /분할|병합/.test(rmrk),
      rmrk,
    });
  }

  for (const [, entry] of byTicker) {
    entry.events.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    const collapsed = [];
    for (const ev of entry.events) {
      if (
        collapsed.length > 0 &&
        collapsed[collapsed.length - 1].effectiveDate === ev.effectiveDate &&
        collapsed[collapsed.length - 1].isSplit === ev.isSplit
      ) {
        collapsed[collapsed.length - 1] = ev;
      } else {
        collapsed.push(ev);
      }
    }
    entry.events = collapsed;
  }

  return byTicker;
}

/**
 * [Antigravity-Comment]
 * 종목별 유가잔고 타임라인(`ledgerEntry`)에서 특정 배당의 배당락일(`exDateIso`) 및 지급일(`payDateIso`) 기준
 * 배당 수령 권리가 확정된 실제 보유수량을 반환합니다.
 * - 일반 매수/매도(`!isSplit`): 현지 체결일(`effectiveDate`)이 배당락일 이전(`effectiveDate < exDateIso`)인 잔고만 인정
 * - Yahoo에 아직 신규 배당락일이 등재되지 않은 경우(`exDateIso === null`): 현지 배당락~국내 입금 시차(최소 2~3일)를 반영해 `payDateIso - 3일` 이하 체결분까지 인정
 */
export function getLedgerSharesForDividend(ledgerEntry, exDateIso, payDateIso, allowPostExSplitUpToPayDate = false) {
  if (!ledgerEntry) return null;
  const { initialBeforeFirst, events } = ledgerEntry;
  let cur = initialBeforeFirst ? initialBeforeFirst.shares : null;
  const payTs = Date.parse(`${payDateIso}T00:00:00Z`);
  const fallbackCutoffIso = Number.isFinite(payTs)
    ? new Date(payTs - 3 * 86400000).toISOString().slice(0, 10)
    : payDateIso;

  for (const ev of events) {
    if (ev.isSplit) {
      if (allowPostExSplitUpToPayDate) {
        if (ev.trdeDate <= payDateIso) cur = ev.shares;
      } else if (ev.trdeDate <= payDateIso && (!exDateIso || ev.trdeDate <= exDateIso)) {
        cur = ev.shares;
      }
    } else if (exDateIso) {
      if (ev.effectiveDate < exDateIso) {
        cur = ev.shares;
      }
    } else if (ev.effectiveDate <= fallbackCutoffIso) {
      cur = ev.shares;
    }
  }
  return cur !== null && cur > 0 ? cur : null;
}

/**
 * [Antigravity-Comment]
 * 키움 `kt00015`(위탁종합거래내역)가 배당 입금 행에서 비워두는 `shares`(보유수량) 및 `dividend_per_share`(주당배당금)를
 * 1순위 키움 계좌 실잔고 타임라인(`ledgerByTicker`) + 2순위 Yahoo Finance 공식 배당 이벤트(`events=div%2Csplits`)와 대조하여 복원합니다.
 * - 계좌 실잔고(`ledgerByTicker`)가 존재하면 Yahoo의 소수점 3자리 반올림 오차(예: TSLY 700주 -> 701주)나
 *   신규 배당 미등재로 인한 전월 배당 오매칭(예: JEPQ 614주 -> 728주)을 원천 차단하고 정확한 보유수량을 기록합니다.
 * - 계좌 원장이 없는 종목(예: 2024년 이전 매수 후 무거래 보유 종목)도 동일 배당락 이벤트 중복 소비 차단(`usedExDates`) 및
 *   배당 주기 기반 스테일 이벤트 차단으로 전월 배당단가 오매칭을 방지합니다.
 */
export async function enrichDividendSharesAndDps(items = [], options = {}) {
  if (!Array.isArray(items) || items.length === 0) return items;
  const {
    ledgerByTicker = null,
    dividendEventsByTicker = null,
    forceEnrich = false,
  } = options || {};

  if (process.env.AUTOSTOCK_TEST_MODE === '1' && !forceEnrich && !ledgerByTicker && !dividendEventsByTicker) {
    return items;
  }

  const needEnrichTickers = [
    ...new Set(
      items
        .filter((it) => (Number(it.shares || 0) <= 0 || Number(it.dividend_per_share || 0) <= 0) && /^[A-Z0-9.-]+$/.test(it.ticker))
        .map((it) => it.ticker)
    ),
  ];
  if (needEnrichTickers.length === 0) return items;

  const tickerDivMap = new Map();
  if (dividendEventsByTicker instanceof Map) {
    for (const [k, v] of dividendEventsByTicker.entries()) {
      tickerDivMap.set(k, v);
    }
  } else if (process.env.AUTOSTOCK_TEST_MODE !== '1' || forceEnrich) {
    const dates = items.map((it) => Date.parse(`${it.pay_date}T00:00:00Z`)).filter(Number.isFinite);
    const minPeriodSec = Math.floor(((Math.min(...dates) || Date.now()) - 60 * 86400000) / 1000);
    // 과거 배당 이후 발생한 액면병합/분할(splits)까지 모두 수집하기 위해 상한은 항상 현재 시각 이후로 설정
    const maxPeriodSec = Math.ceil((Math.max(Date.now(), ...(dates.length ? dates : [0])) + 7 * 86400000) / 1000);

    await Promise.all(
      needEnrichTickers.map(async (sym) => {
        try {
          const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${minPeriodSec}&period2=${maxPeriodSec}&interval=1d&events=div%2Csplits`;
          const resp = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(5000),
          });
          if (!resp.ok) return;
          const data = await resp.json();
          const eventsObj = data?.chart?.result?.[0]?.events || {};
          const rawSplits = Object.values(eventsObj.splits || {})
            .map((s) => ({
              ts: Number(s.date) * 1000,
              numerator: Number(s.numerator || 1),
              denominator: Number(s.denominator || 1),
            }))
            .filter((s) => Number.isFinite(s.ts) && s.numerator > 0 && s.denominator > 0)
            .sort((a, b) => a.ts - b.ts);

          const rawDivs = Object.values(eventsObj.dividends || {});
          const parsed = rawDivs
            .map((d) => {
              const divTs = Number(d.date) * 1000;
              let unadjustedAmt = Number(d.amount);
              // Yahoo Finance는 배당락일 이후 발생한 액면병합/분할 비율(denominator/numerator)을 과거 배당금에 소급 곱하므로
              // 역비율(numerator/denominator)을 곱해 실제 지급 당시의 주당 배당금으로 원복합니다.
              for (const sp of rawSplits) {
                if (sp.ts > divTs) {
                  unadjustedAmt *= sp.numerator / sp.denominator;
                }
              }
              return {
                ts: divTs,
                iso: Number.isFinite(divTs) ? new Date(divTs).toISOString().slice(0, 10) : '',
                amount: unadjustedAmt,
              };
            })
            .filter((d) => Number.isFinite(d.ts) && d.iso && Number.isFinite(d.amount) && d.amount > 0)
            .sort((a, b) => a.ts - b.ts);
          if (parsed.length > 0) {
            tickerDivMap.set(sym, parsed);
          }
        } catch (_) {}
      })
    );
  }

  // 티커별로 지급일 오름차순 처리하여 동일 배당락 이벤트(usedExDates)가 다음 달/다음 주 배당에 중복 매칭되지 않도록 보장
  const itemsByTicker = new Map();
  for (const item of items) {
    if (!itemsByTicker.has(item.ticker)) {
      itemsByTicker.set(item.ticker, []);
    }
    itemsByTicker.get(item.ticker).push(item);
  }

  for (const [sym, tickerItems] of itemsByTicker.entries()) {
    const sortedItems = [...tickerItems].sort((a, b) => String(a.pay_date).localeCompare(String(b.pay_date)));
    const divs = (tickerDivMap.get(sym) || []).map((d) => ({
      ...d,
      iso: d.iso || new Date(d.ts).toISOString().slice(0, 10),
    }));
    const ledgerEntry = ledgerByTicker instanceof Map ? ledgerByTicker.get(sym) || null : null;
    const usedExDates = new Set();

    // 티커의 고유 배당 주기(일수 중앙값: 주배당 ~7일, 월배당 ~30일, 분기배당 ~91일) 산출
    let medianIntervalDays = null;
    if (divs.length >= 3) {
      const intervals = [];
      for (let i = Math.max(1, divs.length - 8); i < divs.length; i += 1) {
        const gap = (divs[i].ts - divs[i - 1].ts) / 86400000;
        if (gap >= 4 && gap <= 120) intervals.push(gap);
      }
      if (intervals.length >= 2) {
        intervals.sort((a, b) => a - b);
        medianIntervalDays = intervals[Math.floor(intervals.length / 2)];
      }
    }
    const maxLatestLagDays = medianIntervalDays
      ? Math.min(45, Math.max(11, medianIntervalDays * 0.85))
      : 45;
    const latestDivTs = divs.length > 0 ? divs[divs.length - 1].ts : -Infinity;

    for (const item of sortedItems) {
      if (Number(item.shares) > 0 && Number(item.dividend_per_share) > 0) continue;
      const gross = Number(item.gross_amount || 0);
      if (gross <= 0) continue;

      const payTs = Date.parse(`${item.pay_date}T00:00:00Z`);
      if (!Number.isFinite(payTs)) continue;

      const candidates = divs.filter((d) => {
        const diffDays = (payTs - d.ts) / 86400000;
        if (diffDays < -1 || diffDays > 45) return false;
        if (usedExDates.has(d.iso)) return false;
        // Yahoo에 최신 배당이 아직 등록되지 않은 상태에서 직전 주기(전월/전주) 마지막 배당을 오매칭하지 않도록 차단
        if (d.ts === latestDivTs && diffDays > maxLatestLagDays) return false;
        return true;
      });

      // 1순위: 키움 계좌 실잔고 타임라인(ledgerEntry) 기반 정밀 확정
      if (ledgerEntry) {
        let matchedEx = null;
        let matchedShares = null;
        let bestLedgerScore = Infinity;

        for (const c of candidates) {
          const candidateShareOptions = [
            getLedgerSharesForDividend(ledgerEntry, c.iso, item.pay_date, false),
            getLedgerSharesForDividend(ledgerEntry, c.iso, item.pay_date, true),
          ].filter((v, idx, arr) => v && v > 0 && arr.indexOf(v) === idx);

          for (const sAtEx of candidateShareOptions) {
            const impliedDps = gross / sAtEx;
            const absDpsErr = Math.abs(impliedDps - c.amount);
            const relDpsErr = absDpsErr / c.amount;
            // Yahoo 배당단가 소수점 반올림 오차(±0.0005~0.002) 허용 범위 내에서 정합성 검증
            if (absDpsErr <= 0.0025 || relDpsErr <= 0.015) {
              const diffDays = Math.max(0, (payTs - c.ts) / 86400000);
              const score = absDpsErr * 1000 + diffDays * 0.01;
              if (score < bestLedgerScore) {
                bestLedgerScore = score;
                matchedEx = c;
                matchedShares = sAtEx;
              }
            }
          }
        }

        if (matchedEx && matchedShares) {
          usedExDates.add(matchedEx.iso);
          item.shares = matchedShares;
          item.dividend_per_share = Number((gross / matchedShares).toFixed(4));
          continue;
        }

        const fallbackLedgerShares = getLedgerSharesForDividend(ledgerEntry, null, item.pay_date, false);
        if (fallbackLedgerShares && fallbackLedgerShares > 0) {
          item.shares = fallbackLedgerShares;
          item.dividend_per_share = Number((gross / fallbackLedgerShares).toFixed(4));
          continue;
        }
      }

      // 2순위: 원장 미존재 종목에 대한 Yahoo 배당 이벤트 역산 폴백
      if (candidates.length === 0) continue;

      let best = null;
      let bestScore = Infinity;
      for (const c of candidates) {
        const rawShares = gross / c.amount;
        if (rawShares <= 0.0001) continue;
        const nearestInt = Math.max(1, Math.round(rawShares));
        const relIntErr = Math.abs(rawShares - nearestInt) / nearestInt;
        const diffDays = Math.max(0, (payTs - c.ts) / 86400000);
        const score = relIntErr * 100 + diffDays * 0.015;
        if (score < bestScore) {
          bestScore = score;
          best = { iso: c.iso, amount: c.amount, rawShares, nearestInt, relIntErr };
        }
      }

      if (best) {
        const isWholeShare =
          best.relIntErr <= 0.015 ||
          Math.abs(best.rawShares - best.nearestInt) <= 0.08 ||
          Math.abs(gross - best.nearestInt * best.amount) <= 0.015;
        const inferredShares = isWholeShare ? best.nearestInt : Number(best.rawShares.toFixed(4));
        if (inferredShares > 0) {
          usedExDates.add(best.iso);
          item.shares = inferredShares;
          item.dividend_per_share = Number((gross / inferredShares).toFixed(4));
        }
      }
    }
  }

  return items;
}

/**
 * [Antigravity-Comment]
 * 모듈 단독 import 호환용 비동기 헬퍼 함수 (`fetchOverseasDividendHistory({ startDate, endDate })`)
 * `market_service.mjs`의 공유 싱글턴 `kiwoomClient`(토스 환율 폴백 연결 포함)에 위임합니다.
 */
export async function fetchOverseasDividendHistory({ startDate, endDate }) {
  const { kiwoomClient } = await import('../services/market_service.mjs');
  return kiwoomClient.fetchOverseasDividendHistory({ startDate, endDate });
}

/**
 * [Antigravity-Comment]
 * 모듈 단독 import 호환용 비동기 헬퍼 함수 (`fetchOverseasPurchaseBasis({ startDate, endDate })`)
 */
export async function fetchOverseasPurchaseBasis({ startDate, endDate } = {}) {
  const { kiwoomClient } = await import('../services/market_service.mjs');
  return kiwoomClient.fetchOverseasPurchaseBasis({ startDate, endDate });
}
