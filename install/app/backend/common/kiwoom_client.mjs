/**
 * backend/common/kiwoom_client.mjs — 키움증권 REST 시세·수급·해외원장 통합 게이트웨이 (Facade)
 */
import fs from "node:fs";
import path from "node:path";
import {
  adjustKRXTickSize,
  TOP_KR_STOCKS,
  TOP_US_STOCKS,
  ALL_CANDIDATE_STOCKS,
  DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID,
  DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
  DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID,
  DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID,
} from "./kiwoom/stock_universe.mjs";
import {
  normalizeIsoDate,
  buildMonthlyDateChunks,
  isOverseasDividendRecord,
  normalizeOverseasDividendItems,
  buildShareLedgerByTicker,
  getLedgerSharesForDividend,
  enrichDividendSharesAndDps,
} from "./kiwoom/overseas_dividend_parser.mjs";
import {
  parseInvestorNetAmount,
  normalizeInvestorFlowRows,
} from "./kiwoom/investor_flow_parser.mjs";
import {
  fetchOverseasDividendHistoryImpl,
  fetchOverseasShareLedgerImpl,
  fetchOverseasPurchaseBasisImpl,
} from "./kiwoom/overseas_ledger_tr.mjs";

export {
  adjustKRXTickSize,
  TOP_KR_STOCKS,
  TOP_US_STOCKS,
  ALL_CANDIDATE_STOCKS,
  DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID,
  DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
  DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID,
  DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID,
  normalizeIsoDate,
  buildMonthlyDateChunks,
  isOverseasDividendRecord,
  normalizeOverseasDividendItems,
  parseInvestorNetAmount,
  normalizeInvestorFlowRows,
  buildShareLedgerByTicker,
  getLedgerSharesForDividend,
  enrichDividendSharesAndDps,
};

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

  async fetchOverseasDividendHistory(params) {
    return fetchOverseasDividendHistoryImpl.call(this, params);
  }

  async fetchOverseasShareLedger(params) {
    return fetchOverseasShareLedgerImpl.call(this, params);
  }

  async fetchOverseasPurchaseBasis(params = {}) {
    return fetchOverseasPurchaseBasisImpl.call(this, params);
  }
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
