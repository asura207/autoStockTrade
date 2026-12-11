/**
 * 키움 해외주식 배당·입출고원장·매수원가 TR 조회 구현체 (kt00015 / kt00018)
 */
import {
  DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID,
  DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_PATH,
  DEFAULT_KIWOOM_OVERSEAS_PURCHASE_API_ID,
  DEFAULT_KIWOOM_OVERSEAS_HOLDING_API_ID,
} from "./stock_universe.mjs";
import {
  normalizeIsoDate,
  buildMonthlyDateChunks,
  isOverseasDividendRecord,
  normalizeOverseasDividendItems,
  buildShareLedgerByTicker,
  enrichDividendSharesAndDps,
} from "./overseas_dividend_parser.mjs";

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
export async function fetchOverseasDividendHistoryImpl({ startDate, endDate }) {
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
export async function fetchOverseasShareLedgerImpl({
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
    let hadFetchFailure = false;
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
            if (!refreshed) {
              hadFetchFailure = true;
              break;
            }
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
            hadFetchFailure = true;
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
    const nextCoveredEnd = hadFetchFailure
      ? (this._shareLedgerCache?.coveredEndIso || null)
      : (!this._shareLedgerCache?.coveredEndIso || endIso > this._shareLedgerCache.coveredEndIso
        ? endIso
        : this._shareLedgerCache.coveredEndIso);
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
export async function fetchOverseasPurchaseBasisImpl({ startDate = '2020-01-01', endDate = '' } = {}) {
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
