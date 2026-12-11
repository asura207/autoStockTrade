/**
 * 해외주식 배당·주식원장 정규화 및 배당락일 기준 보유수량/DPS 추론 유틸리티
 */
import { DEFAULT_KIWOOM_OVERSEAS_DIVIDEND_API_ID, TOP_US_STOCKS } from "./stock_universe.mjs";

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
