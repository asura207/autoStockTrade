import { verifyVirtualFill } from './quote_safety.mjs';
import { getGuardSettings } from './pre_trade_guard.mjs';
/**
 * [Antigravity-Comment]
 * 파일 역할: 가상 모의투자(Paper Trading) 체결, 자산·성과 집계 및 백테스팅 엔진
 * 아키텍처 위치:
 *   - backend/common 레이어에 위치하며, 가상 매매 스케줄러, 봇 리더보드 API, 백테스트/튜닝 API에서 사용됩니다.
 *   - DB의 `bots`, `bot_positions`, `trades`, `virtual_performance_logs`, `market_regime_filter`, `ohlcv_candles`, `system_settings` 테이블과 연동하며,
 *     `trade_mode = 'VIRTUAL'` 데이터만 격리 조작하여 실전(`REAL`) 계좌/포지션에 영향을 주지 않도록 설계되어 있습니다.
 * 주요 의존 모듈:
 *   - ./kiwoom_client.mjs: 실시간 시세(getCurrentPrice), 과거 일봉(getDailyCandles), KRX 대표 종목 목록(TOP_KR_STOCKS)
 *   - ./indicator_calculator.mjs: 기술적 지표 계산(enrichStockWithIndicators)
 *   - ./quant_algorithms.mjs: 11대 퀀트 전략 진입/청산 평가 및 동적 포지션 사이징
 *   - ./trade_ledger.mjs: 수수료·세금 계산 및 원장/포지션 원자적 개설·종료(openTradeAndPosition, closeTradeAndPosition)
 */
import { adjustKRXTickSize, TOP_KR_STOCKS } from './kiwoom_client.mjs';
import { enrichStockWithIndicators } from './indicator_calculator.mjs';
import { parseBotConfig, evaluatePureQuantAlgorithm, evaluatePureQuantExit, calculateDynamicPositionSize, createMarketBreadthLookup } from './quant_algorithms.mjs';
import { getInvestorStreakAsOf } from '../services/investor_flow_service.mjs';
import {
  KR_BROKERAGE_FEE_RATE,
  KR_SECURITIES_TAX_RATE,
  US_BROKERAGE_FEE_RATE,
  isUsSymbol,
  calculateOrderBuyFee,
  calculateOrderSellCosts,
  openTradeAndPosition,
  closeTradeAndPosition,
} from './trade_ledger.mjs';

// [Antigravity-Comment] 국내주식 표준 수수료/세율 상수 (외부 모듈의 기존 import 하위 호환 유지를 위해 re-export)
// Fee & Tax Constants (국내주식 표준 - 하위 호환 export 유지)
/** @type {number} 국내주식 위탁매매 수수료율 (매수/매도 각각 0.015%) */
export const BROKERAGE_FEE_RATE = KR_BROKERAGE_FEE_RATE; // 0.015% (매수/매도 각각)
/** @type {number} 국내주식 매도 시 증권거래세율 (0.18%) */
export const SECURITIES_TAX_RATE = KR_SECURITIES_TAX_RATE; // 0.18% (매도 시 증권거래세)

export function virtualCooldowns(db, botId, nowMs, settings = getGuardSettings(db)) {
  const stop = settings.guard_stoploss_cooldown_min;
  const normal = settings.guard_normal_exit_cooldown_min;
  const since = new Date(nowMs - Math.max(stop, normal) * 60000).toISOString();
  const rows = db.prepare(`
    SELECT stock_code, sell_date, profit_krw, sell_reason FROM trades
    WHERE trade_mode = 'VIRTUAL' AND bot_id = ? AND status = 'CLOSED' AND sell_date >= ? AND sell_date <= ?
  `).all(botId, since, new Date(nowMs).toISOString());
  const blocked = new Set();
  for (const row of rows) {
    const loss = Number(row.profit_krw) < 0 || /손절|stoploss/i.test(row.sell_reason || '');
    if (nowMs - Date.parse(row.sell_date) < (loss ? stop : normal) * 60000) blocked.add(row.stock_code);
  }
  return blocked;
}

/**
 * [Antigravity-Comment]
 * 가상 모의투자 체결 및 백테스팅 엔진 클래스입니다.
 * 실시간 브로커 시세(Mock 시세 차단)를 기반으로 가상 주문을 체결하고, 봇별 수익률/승률/MDD/샤프 지수를 산출합니다.
 */
export class VirtualPaperTradingEngine {
  /**
   * [Antigravity-Comment]
   * VirtualPaperTradingEngine 인스턴스를 생성합니다.
   * @param {() => import('better-sqlite3').Database} getDb - 활성 SQLite DB 핸들을 반환하는 팩토리 함수
   * @param {Object} kiwoomClient - 실시간/과거 시세 조회 및 priceCache 접근을 위한 브로커 클라이언트 인스턴스
   */
  constructor(getDb, kiwoomClient, clock = Date.now) {
    this.clock = clock;
    /** @type {() => any} DB 인스턴스 획득 콜백 */
    this.getDb = getDb;
    /** @type {Object} 시세 조회용 브로커 클라이언트 (내부적으로 tossClient 참조 가능) */
    this.kiwoomClient = kiwoomClient;
  }

  /**
   * [Antigravity-Comment]
   * 가상 매수 주문을 즉시 체결합니다. (키움/토스 실시간 시세의 매도 1호가 기준)
   * 처리 단계:
   *   1) 봇 존재 여부 확인 및 `market_regime_filter` 테이블의 LLM 거시 리스크 필터(KR/US 분리) 검사
   *   2) 실시간 시세 조회 및 Mock 시세(`isMock`) 차단 -> 매도 1호가(askPrice1)를 체결가로 채택
   *   3) 봇의 가상 예수금(`virtual_krw`) 및 할당 예산 한도(`virtual_initial_capital` - 미청산 `VIRTUAL` 매수금액) 검증
   *   4) 소수점 거래(6자리 반올림) 또는 온주(정수 1주 단위) 수량 및 매수 수수료 산출
   *   5) DB 트랜잭션 내에서 원장/포지션 동시 생성 + `virtual_krw` 차감 (`is_real_selected = 1` 봇의 실전 상태 메시지 보호)
   * @param {Object} params - 매수 주문 파라미터
   * @param {string} params.botId - 매수를 실행할 봇 ID
   * @param {string} params.stockCode - 종목 코드 (국내 6자리 또는 미국 티커)
   * @param {string} [params.stockName] - 종목명 (미지정 시 시세 응답의 종목명 사용)
   * @param {number} [params.requestedBudget] - 요청 주문 예산 (원, 미지정 시 가용 현금 전액 범위 내 계산)
   * @param {boolean} [params.isFractional] - 소수점 주문 강제 여부 (미지정 시 시세 정보의 isFractional 따름)
   * @param {string|null} [params.buyReason=null] - 진입 사유 설명 문자열
   * @returns {Promise<{orderNo: string, tradeId: number, botId: string, stockCode: string, stockName: string, executionPrice: number, qty: number, buyAmount: number, buyFee: number, newBalance: number}>}
   * @throws {Error} DB 미준비, 봇 미존재, 리스크/블랙리스트 차단, Mock 시세, 예수금/예산 부족, 주문 수량 0일 때 예외 발생
   */
  // 가상 매수 체결 (키움/토스 시세의 매도 1호가 기준)
  async executeVirtualBuy({ botId, stockCode, stockName, requestedBudget, isFractional: forceFractional, buyReason = null, strategyEntry = false, automatic = false }) {
    const db = this.getDb();
    if (!db) throw new Error('데이터베이스가 준비되지 않았습니다.');

    // 1. 봇 정보 및 잔고 확인
    const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    if (!bot) throw new Error(`봇 [${botId}]을 찾을 수 없습니다.`);

    // 0. LLM 거시 리스크 관리자 필터 조회 (한국 KR과 미국 US 분리 검사)
    // [Antigravity-Comment] 영문 대문자로 시작하거나 소수점 강제 지정이면 미국 장 필터, 그 외는 국내 장 필터 적용
    const filterRow = db.prepare("SELECT * FROM market_regime_filter WHERE id = 1").get();
    if (filterRow) {
      const isUsStock = /^[A-Z]/.test(stockCode) || !!forceFractional;
      const targetAction = isUsStock
        ? (filterRow.us_recommended_action || filterRow.recommended_action || 'NORMAL')
        : (filterRow.kr_recommended_action || filterRow.recommended_action || 'NORMAL');
      const targetRiskAlert = isUsStock
        ? Number(filterRow.us_risk_alert || 0)
        : Number(filterRow.kr_risk_alert || 0);
      const targetReason = isUsStock
        ? (filterRow.us_reason || filterRow.reason)
        : (filterRow.kr_reason || filterRow.reason);

      if (targetRiskAlert === 1 || targetAction === 'HALT_NEW_BUYS') {
        throw new Error(`[LLM ${isUsStock ? '미국' : '한국'} 방어 작동] ${isUsStock ? '미국' : '국내'} 신규 매수 전면 차단 (사유: ${targetReason})`);
      }

      let blacklist = [];
      try {
        const blJson = isUsStock
          ? (filterRow.us_blacklist_tickers_json || filterRow.blacklist_tickers_json || '[]')
          : (filterRow.kr_blacklist_tickers_json || filterRow.blacklist_tickers_json || '[]');
        blacklist = JSON.parse(blJson);
      } catch (e) {}
      if (blacklist.includes(stockCode)) {
        throw new Error(`[블랙리스트 제외] ${stockCode}는 LLM 지정 위험 종목으로 매수 제외`);
      }
    }

    const virtualKrw = bot.virtual_krw || 0;
    const priceInfo = await this.kiwoomClient.getCurrentPrice(stockCode);
    // [Antigravity-Comment] 왜곡된 가상 백테스트/시뮬레이션 체결을 막기 위해 Mock 시세 상태에서는 매수 거부
    if (!priceInfo || priceInfo.isMock) {
      throw new Error(`[${stockCode}] 가상(Mock) 시세 상태에서는 가상 매수를 집행할 수 없습니다.`);
    }
    const executionPrice = priceInfo.askPrice1 || priceInfo.currentPrice; // 매수 시 매도 1호가로 체결
    const buyFeeRate = isUsSymbol(stockCode) ? US_BROKERAGE_FEE_RATE : KR_BROKERAGE_FEE_RATE;

    // 소수점 거래 여부 확인 (강제 설정 또는 종목 기본 속성)
    // [Antigravity-Comment] 소수점 거래는 최소 1,000원, 온주는 수수료 포함 1주 매수 가능 금액을 최소 필요 금액으로 설정
    const isFractional = forceFractional !== undefined ? forceFractional : !!priceInfo.isFractional;
    const fillMs = await verifyVirtualFill(this.kiwoomClient, stockCode, isUsSymbol(stockCode) ? 'US' : 'KR',
      'BUY', priceInfo, isFractional, this.clock);
    const minRequired = isFractional ? 1000 : Math.ceil(executionPrice * (1 + buyFeeRate));

    if (virtualKrw < minRequired) {
      throw new Error(`가상 예수금이 부족하여 주문할 수 없습니다. (보유: ${virtualKrw.toLocaleString()}원, 필요: ${minRequired.toLocaleString()}원)`);
    }

    // 2. 봇별 할당 예산 한도 검증 및 가용 예산 산출 (가상 모드는 항상 virtual_initial_capital 100만원 기준)
    const openPosRow = db.prepare("SELECT COALESCE(SUM(buy_amount), 0) as used FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'").get(botId);
    const usedBudget = openPosRow ? openPosRow.used : 0;
    const allocatedBudget = Number(bot.virtual_initial_capital || 1000000);
    const remainingBudget = Math.max(0, allocatedBudget - usedBudget);

    if (remainingBudget < minRequired) {
      throw new Error(`봇 [${bot.nickname || bot.name}]에 할당된 가상 예산 한도(${allocatedBudget.toLocaleString()}원)에 도달하였습니다. (현재 보유: ${usedBudget.toLocaleString()}원)`);
    }

    // 3. 가용 예산 산출 (미국 주식은 소수점 수량, 국내 주식은 1주 단위 정수 수량)
    // [Antigravity-Comment] 보유 예수금, 요청 예산, 봇 잔여 한도 중 최솟값을 기준으로 매수 수량 결정
    const maxBudget = Math.min(virtualKrw, requestedBudget || virtualKrw, remainingBudget);
    const rawQty = maxBudget / (executionPrice * (1 + buyFeeRate));
    let qty = isFractional ? parseFloat(rawQty.toFixed(6)) : Math.floor(rawQty);
    if (!isFractional && qty <= 0 && virtualKrw >= minRequired && remainingBudget >= minRequired) {
      qty = 1;
    }
    if (qty <= 0) {
      throw new Error('주문 가능 수량이 0입니다.');
    }

    const buyAmount = executionPrice * qty;
    const buyFee = calculateOrderBuyFee(buyAmount, stockCode);
    const totalDeduction = buyAmount + buyFee;

    const orderNo = `VORD_B_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const nowIso = new Date(fillMs).toISOString();
    const resolvedStockName = stockName || priceInfo.stockName;
    const resolvedBuyReason = buyReason || `[키움시세 가상매수] ${resolvedStockName} ${qty}주`;

    // 원장 & 포지션 동시 생성 + 봇 가상 예수금 차감 (원자적 트랜잭션 & 실전 선택 봇 last_status_msg 보호)
    let tradeId;
    const runBuyTx = () => {
      const settings = getGuardSettings(db);
      const cap = settings.guard_virtual_symbol_krw;
      if ((automatic && settings.guard_virtual_unique) || cap > 0) {
        const held = db.prepare(`SELECT COUNT(*) AS positions, COALESCE(SUM(buy_amount),0) AS principal
          FROM bot_positions WHERE trade_mode='VIRTUAL' AND status='OPEN' AND stock_code=?`).get(stockCode);
        if (automatic && settings.guard_virtual_unique && Number(held.positions) > 0)
          throw new Error(`[${stockCode}] 가상 자동매수 중복 보유 차단`);
        if (cap > 0 && Number(held.principal) + buyAmount > cap)
          throw new Error(`[${stockCode}] 가상 종목 합산 원금 한도 ${cap.toLocaleString()}원 초과`);
      }
      if (virtualCooldowns(db, botId, fillMs, settings).has(stockCode)) {
        throw new Error(`[${stockCode}] 가상 재진입 쿨다운`);
      }
      const opened = openTradeAndPosition(db, {
        botId,
        tradeMode: 'VIRTUAL',
        stockCode,
        stockName: resolvedStockName,
        orderNo,
        price: executionPrice,
        qty,
        amount: buyAmount,
        buyFee,
        buyDate: nowIso,
        highestPrice: executionPrice,
        buyReason: resolvedBuyReason, strategyEntry,
      });
      tradeId = opened.tradeId;

      db.prepare(`
        UPDATE bots
        SET virtual_krw = virtual_krw - ?,
            last_status_msg = CASE WHEN is_real_selected = 1 THEN last_status_msg ELSE ? END,
            updated_at = ?
        WHERE bot_id = ?
      `).run(
        totalDeduction,
        `[키움시세 가상매수] ${resolvedStockName} ${qty}주 @ ${executionPrice.toLocaleString()}원`,
        nowIso,
        botId
      );
    };
    if (typeof db.transaction === 'function') db.transaction(runBuyTx)();
    else runBuyTx();

    const newBalance = virtualKrw - totalDeduction;

    return {
      orderNo,
      tradeId,
      botId,
      stockCode,
      stockName: stockName || priceInfo.stockName,
      executionPrice,
      qty,
      buyAmount,
      buyFee,
      newBalance,
    };
  }

  /**
   * [Antigravity-Comment]
   * 가상 매도 주문을 즉시 체결하여 오픈 포지션을 청산합니다. (시세의 매수 1호가 기준)
   * 처리 단계:
   *   1) `trade_mode = 'VIRTUAL'` AND `status = 'OPEN'` 조건으로 보유 포지션 조회 (모드 격리 보장)
   *   2) 실시간 시세 조회 및 Mock 시세(`isMock`) 차단 -> 매수 1호가(bidPrice1)로 체결가 산출
   *   3) 매도 비용(위탁수수료 + 증권거래세), 순매도대금(netProceeds), 총 왕복 비용 및 손익(KRW, %) 계산
   *   4) DB 트랜잭션 내에서 포지션/원장 종료 + `bots.virtual_krw`에 순매도대금 입금 (`is_real_selected = 1` 메시지 보호)
   * @param {Object} params - 매도 파라미터
   * @param {number} [params.positionId] - 특정 오픈 포지션 ID (미지정 시 botId의 가장 오래된 오픈 포지션 선택)
   * @param {string} [params.botId] - positionId가 없을 때 조회할 봇 ID
   * @param {string} [params.reason='전략 신호'] - 매도 청산 사유
   * @returns {Promise<Object>} 체결 결과(positionId, tradeId, executionPrice, sellQty, feeAndTax, profitKrw, profitPct, newBalance 등)
   * @throws {Error} DB 미준비, 청산할 포지션 없음, Mock 시세 상태 시 예외 발생
   */
  // 가상 매도 체결 (키움증권 시세의 매수 1호가 기준)
  async executeVirtualSell({ positionId, botId, reason = '전략 신호' }) {
    const db = this.getDb();
    if (!db) throw new Error('데이터베이스가 준비되지 않았습니다.');

    // 1. 포지션 조회 및 엄격한 소유권/모드 검증 (자금/포지션 격리)
    let pos;
    if (positionId) {
      pos = db.prepare("SELECT * FROM bot_positions WHERE id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'").get(positionId);
    } else if (botId) {
      pos = db.prepare("SELECT * FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN' ORDER BY id ASC LIMIT 1").get(botId);
    }

    if (!pos) {
      throw new Error('청산할 보유 포지션이 존재하지 않습니다.');
    }

    const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(pos.bot_id);
    const priceInfo = await this.kiwoomClient.getCurrentPrice(pos.stock_code);
    if (!priceInfo || priceInfo.isMock) {
      throw new Error(`[${pos.stock_code}] 가상(Mock) 시세 상태에서는 가상 매도를 집행할 수 없습니다.`);
    }
    const executionPrice = priceInfo.bidPrice1 || priceInfo.currentPrice; // 매도 시 매수 1호가로 체결

    const fillMs = await verifyVirtualFill(this.kiwoomClient, pos.stock_code,
      isUsSymbol(pos.stock_code) ? 'US' : 'KR', 'SELL', priceInfo, !Number.isInteger(Number(pos.qty)), this.clock);
    const sellQty = pos.qty;
    const sellAmount = executionPrice * sellQty;
    const { totalSellCosts } = calculateOrderSellCosts(sellAmount, pos.stock_code);
    const netProceeds = sellAmount - totalSellCosts;

    // [Antigravity-Comment] 왕복 총 비용 = 매수 시 지불한 수수료 + 매도 시 발생한 수수료·거래세
    const totalFeeAndTax = Number(pos.buy_fee || 0) + totalSellCosts;
    const profitKrw = (sellAmount - pos.buy_amount) - totalFeeAndTax;
    const profitPct = pos.buy_amount > 0 ? parseFloat(((profitKrw / pos.buy_amount) * 100).toFixed(2)) : 0;

    const sellOrderNo = `VORD_S_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const nowIso = new Date(fillMs).toISOString();

    // 2~4. 포지션·trades 원장 종료 + 가상 잔고 입금 (원자적 트랜잭션 & 실전 선택 봇 last_status_msg 보호)
    const runSellTx = () => {
      closeTradeAndPosition(db, {
        positionId: pos.id,
        tradeId: pos.trade_id,
        sellOrderNo,
        sellPrice: executionPrice,
        sellQty,
        sellAmount,
        sellDate: nowIso,
        feeAndTax: totalFeeAndTax,
        profitKrw,
        profitPct,
        sellReason: reason,
      });

      db.prepare(`
        UPDATE bots
        SET virtual_krw = virtual_krw + ?,
            last_status_msg = CASE WHEN is_real_selected = 1 THEN last_status_msg ELSE ? END,
            updated_at = ?
        WHERE bot_id = ?
      `).run(
        netProceeds,
        `[키움시세 가상매도] ${pos.stock_name} ${sellQty}주 @ ${executionPrice.toLocaleString()}원 (${profitPct >= 0 ? '+' : ''}${profitPct}%, 이유: ${reason})`,
        nowIso,
        pos.bot_id
      );
    };
    if (typeof db.transaction === 'function') db.transaction(runSellTx)();
    else runSellTx();

    return {
      positionId: pos.id,
      tradeId: pos.trade_id,
      stockCode: pos.stock_code,
      stockName: pos.stock_name,
      executionPrice,
      sellQty,
      sellAmount,
      feeAndTax: totalFeeAndTax,
      profitKrw,
      profitPct,
      newBalance: (bot ? bot.virtual_krw : 0) + netProceeds,
    };
  }

  /**
   * [Antigravity-Comment]
   * 단일 봇의 가상 계좌를 초기 시드머니로 리셋합니다.
   * 부수효과:
   *   - 해당 봇의 `VIRTUAL` 포지션·체결원장·성과 로그(`virtual_performance_logs`) 영구 삭제
   *   - `virtual_krw`, `virtual_initial_capital`을 seedCapital로 재설정 (`is_real_selected = 1`이면 `allocated_capital`은 보존)
   * @param {string} botId - 초기화할 봇 ID
   * @param {number} [seedCapital=1000000] - 초기 가상 자본금 (기본 100만원)
   * @returns {{botId: string, seedCapital: number}|undefined}
   */
  // 가상 계좌 단일 봇 초기화 (포지션, 체결내역, 성과로그 완전 삭제 후 초기화)
  resetVirtualBalance(botId, seedCapital = 1000000) {
    const db = this.getDb();
    if (!db) return;

    const nowIso = new Date().toISOString();

    // 해당 봇의 가상 포지션, 가상 체결내역, 성과 로그 완전 삭제
    db.prepare("DELETE FROM bot_positions WHERE bot_id = ? AND trade_mode = 'VIRTUAL'").run(botId);
    db.prepare("DELETE FROM trades WHERE bot_id = ? AND trade_mode = 'VIRTUAL'").run(botId);
    db.prepare("DELETE FROM virtual_performance_logs WHERE bot_id = ?").run(botId);

    db.prepare(`
      UPDATE bots
      SET virtual_krw = ?,
          virtual_initial_capital = ?,
          allocated_capital = CASE WHEN is_real_selected = 1 THEN allocated_capital ELSE ? END,
          is_virtual_running = 1,
          virtual_status_msg = '가상 리셋 완료 - 초기 자본금 100만원으로 신규 경쟁 시작',
          last_status_msg = '가상 리셋 완료 - 초기 자본금 100만원으로 신규 경쟁 시작',
          updated_at = ?
      WHERE bot_id = ?
    `).run(seedCapital, seedCapital, seedCapital, nowIso, botId);

    return { botId, seedCapital };
  }

  /**
   * [Antigravity-Comment]
   * 전체 봇의 가상 계좌 및 가상 거래 이력을 일괄 초기화합니다.
   * 부수효과:
   *   - 모든 `VIRTUAL` 포지션/거래/성과로그 삭제 (`REAL` 데이터는 유지)
   *   - `system_settings.virtual_total_budget`을 `seedCapital * 봇 수`로 UPSERT
   *   - 모든 봇을 `is_virtual_running = 1` 및 초기 자본금 상태로 갱신
   * @param {number} [seedCapital=1000000] - 봇당 초기 자본금 (기본 100만원)
   * @returns {{success?: boolean, count: number}}
   */
  // 가상 계좌 전체 봇 및 거래내역 일괄 초기화 (완전 삭제 후 0부터 재시작)
  resetAllVirtual(seedCapital = 1000000) {
    const db = this.getDb();
    if (!db) return { count: 0 };

    const nowIso = new Date().toISOString();

    // 1. 모든 가상 포지션, 가상 체결내역, 시뮬레이션 로그 완전 삭제
    db.prepare("DELETE FROM bot_positions WHERE trade_mode = 'VIRTUAL'").run();
    db.prepare("DELETE FROM trades WHERE trade_mode = 'VIRTUAL'").run();
    db.prepare("DELETE FROM virtual_performance_logs").run();

    // 2. 전체 등록 봇(11대) 기준 가상 총 예산 갱신 (N개 봇 * 시드머니)
    const bots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
    const totalVirtBudget = seedCapital * Math.max(1, bots.length);
    db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES ('virtual_total_budget', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `).run(String(totalVirtBudget), nowIso);

    // 3. 등록된 봇 전원의 가상 잔고 및 지표를 초기 자본금과 0으로 완벽 초기화
    for (const b of bots) {
      db.prepare(`
        UPDATE bots
        SET virtual_krw = ?,
            virtual_initial_capital = ?,
            allocated_capital = CASE WHEN is_real_selected = 1 THEN allocated_capital ELSE ? END,
            is_virtual_running = 1,
            virtual_status_msg = '가상 전체 초기화 완료 - 초기 자본금 100만원으로 신규 경쟁 시작',
            last_status_msg = '가상 전체 초기화 완료 - 초기 자본금 100만원으로 신규 경쟁 시작',
            updated_at = ?
        WHERE bot_id = ?
      `).run(seedCapital, seedCapital, seedCapital, nowIso, b.bot_id);
    }

    return { success: true, count: bots.length };
  }

  /**
   * [Antigravity-Comment]
   * 전체 봇 합산 기준 가상 계좌 자산 현황(가용 예수금, 주식 평가액, 총자산, 총손익, 수익률, 보유 종목 목록)을 조회합니다.
   * 동작 설명:
   *   - 오픈된 `VIRTUAL` 포지션의 고유 종목 목록에 대해 병렬로 현재가를 조회합니다. (실패 시 평균 매수가 폴백)
   *   - 총손익 = 실현손익(`CLOSED` 거래 합계) + 미실현손익(`평가금액 - 매수금액 - 매수수수료`)
   *   - 수익률 분모는 봇별 `virtual_initial_capital` 합계 우선, 0이면 `system_settings.virtual_total_budget` 또는 11,000,000원 사용
   * @returns {Promise<{availableCash: number, stockEvalAmount: number, totalAssetAmount: number, totalProfitKrw: number, profitRate: number, holdings: Array<Object>, provider: string}>}
   */
  // 가상 계좌 전체 자산 요약
  async getVirtualAccountSummary() {
    const db = this.getDb();
    if (!db) {
      return {
        availableCash: 10000000,
        stockEvalAmount: 0,
        totalAssetAmount: 10000000,
        totalProfitKrw: 0,
        profitRate: 0.0,
        holdings: [],
        provider: '가상체결엔진 (키움 시세)',
      };
    }

    const cashRow = db.prepare('SELECT COALESCE(SUM(virtual_krw), 0) AS total_cash FROM bots').get();
    const availableCash = Number(cashRow?.total_cash || 0);

    const openPositions = db.prepare("SELECT * FROM bot_positions WHERE status = 'OPEN' AND trade_mode = 'VIRTUAL'").all();
    let stockEvalAmount = 0;
    let totalBuyAmount = 0;
    let totalOpenBuyFees = 0;
    const holdings = [];

    // [Antigravity-Comment] 동일 종목을 여러 봇이 보유할 수 있으므로 중복 제거 후 병렬 시세 조회
    const uniqueSymbols = [...new Set(openPositions.map((p) => p.stock_code))];
    const priceMap = new Map();
    await Promise.all(
      uniqueSymbols.map(async (sym) => {
        try {
          const p = await this.kiwoomClient.getCurrentPrice(sym);
          if (p) priceMap.set(sym, p);
        } catch (e) {}
      })
    );

    for (const pos of openPositions) {
      const priceInfo = priceMap.get(pos.stock_code);
      const currentPrice = Number(priceInfo?.currentPrice || pos.avg_buy_price || 0);
      const qty = Number(pos.qty || 0);
      const buyAmt = Number(pos.buy_amount || 0);
      const buyFee = Number(pos.buy_fee || 0);
      const evalAmt = Math.round(currentPrice * qty);
      stockEvalAmount += evalAmt;
      totalBuyAmount += buyAmt;
      totalOpenBuyFees += buyFee;
      holdings.push({
        stockCode: pos.stock_code,
        stockName: pos.stock_name,
        qty,
        avgBuyPrice: Number(pos.avg_buy_price || 0),
        currentPrice,
        evalAmount: evalAmt,
        unrealizedProfitKrw: evalAmt - buyAmt - buyFee,
        unrealizedProfitPct: buyAmt > 0 ? parseFloat((((evalAmt - buyAmt - buyFee) / buyAmt) * 100).toFixed(2)) : 0,
      });
    }

    const realizedRow = db.prepare("SELECT COALESCE(SUM(profit_krw), 0) AS total_realized FROM trades WHERE status = 'CLOSED' AND trade_mode = 'VIRTUAL'").get();
    const realizedProfit = Number(realizedRow?.total_realized || 0);
    const unrealizedProfit = stockEvalAmount - totalBuyAmount - totalOpenBuyFees;
    const totalProfitKrw = realizedProfit + unrealizedProfit;
    const totalAssetAmount = availableCash + stockEvalAmount;

    const initSumRow = db.prepare('SELECT COALESCE(SUM(virtual_initial_capital), 0) AS init_sum FROM bots').get();
    const seedSetting = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_total_budget'").get();
    const initialSeed = Number(initSumRow?.init_sum || 0) > 0
      ? Number(initSumRow.init_sum)
      : (seedSetting ? parseInt(seedSetting.value, 10) : 11000000);
    const profitRate = initialSeed > 0 ? parseFloat(((totalProfitKrw / initialSeed) * 100).toFixed(2)) : 0.0;

    return {
      availableCash,
      stockEvalAmount,
      totalAssetAmount,
      totalProfitKrw,
      profitRate,
      holdings,
      provider: '가상체결엔진 (키움 시세)',
    };
  }

  /**
   * [Antigravity-Comment]
   * 특정 봇의 가상 매매 성과 지표를 실시간으로 산출합니다.
   * 계산 지표:
   *   - 누적 실현손익 + 오픈 포지션 시가평가 미실현손익 (Mark-to-Market)
   *     * 국내(키움 priceCache)와 미국(토스 tossClient.priceCache) 캐시를 모두 조회해 현재가 반영
   *   - 승률(winRate), 손익비(profitFactor: 총이익/총손실, 손실 0 & 이익>0 시 99.9)
   *   - 최대 낙폭(MDD, %): 거래 종료 시점마다 누적 자산 곡선(equity curve)의 고점 대비 하락률 추적
   *   - 샤프 지수(sharpeRatio): 거래별 수익률 배열의 표본 표준편차 기반 계산 (무위험 수익률 근사치 0.01% 차감)
   * @param {string} botId - 지표를 계산할 봇 ID
   * @returns {Object|null} 봇 성과 지표 객체 (DB 미준비 또는 봇 미존재 시 null)
   */
  // 봇별 성능 검증 지표 자동 산출 (누적 수익률, 승률, 손익비, MDD, 샤프 지수)
  calculateBotMetrics(botId) {
    const db = this.getDb();
    if (!db) return null;

    const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    if (!bot) return null;

    const trades = db.prepare(`
      SELECT * FROM trades
      WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'CLOSED'
      ORDER BY id ASC
    `).all(botId);

    const openPositions = db.prepare(`
      SELECT * FROM bot_positions
      WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'
    `).all(botId);

    const initialCapital = Number(bot.virtual_initial_capital || 1000000);
    const totalTrades = trades.length;

    let totalProfitKrw = 0;
    let winningTrades = 0;
    let losingTrades = 0;
    let grossProfit = 0;
    let grossLoss = 0;
    const returns = [];

    // Equity curve tracking for MDD
    let currentEquity = initialCapital;
    let peakEquity = initialCapital;
    let maxDrawdownPct = 0;

    for (const t of trades) {
      const pKrw = t.profit_krw || 0;
      totalProfitKrw += pKrw;
      currentEquity += pKrw;

      if (currentEquity > peakEquity) {
        peakEquity = currentEquity;
      }
      const ddPct = ((peakEquity - currentEquity) / peakEquity) * 100;
      if (ddPct > maxDrawdownPct) {
        maxDrawdownPct = ddPct;
      }

      if (pKrw > 0) {
        winningTrades++;
        grossProfit += pKrw;
      } else if (pKrw < 0) {
        losingTrades++;
        grossLoss += Math.abs(pKrw);
      }

      returns.push(t.profit_pct || 0);
    }

    const winRate = totalTrades > 0 ? parseFloat(((winningTrades / totalTrades) * 100).toFixed(1)) : 0;
    const profitFactor = grossLoss > 0
      ? parseFloat((grossProfit / grossLoss).toFixed(2))
      : grossProfit > 0
      ? 99.9
      : 0.0;

    // Sharpe Ratio
    let sharpeRatio = 0.0;
    if (returns.length >= 2) {
      const avgReturn = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) / (returns.length - 1);
      const stdDev = Math.sqrt(variance);
      if (stdDev > 0) {
        sharpeRatio = parseFloat(((avgReturn - 0.01) / stdDev).toFixed(2));
      }
    }

    // 2.2 가상 평가자산(virtual_total_assets)의 실시간 시가 평가(Mark-to-Market) 반영 (국내 키움 + 미국 토스 캐시 모두 조회)
    let openPositionsEvalSum = 0;
    let openUnrealizedProfitKrw = 0;
    for (const pos of openPositions) {
      const quote =
        this.kiwoomClient?.priceCache?.get(pos.stock_code)?.data ||
        this.kiwoomClient?.tossClient?.priceCache?.get(pos.stock_code)?.data;
      const curPrice = Number(quote?.currentPrice || pos.avg_buy_price || 0);
      const qty = Number(pos.qty || 0);
      const buyAmt = Number(pos.buy_amount || 0);
      const buyFee = Number(pos.buy_fee || 0);
      const evalAmt = Math.round(curPrice * qty);
      openPositionsEvalSum += evalAmt;
      openUnrealizedProfitKrw += (evalAmt - buyAmt - buyFee);
    }

    const currentTotalAssets = Number(bot.virtual_krw || 0) + openPositionsEvalSum;
    const totalMarkToMarketProfitKrw = totalProfitKrw + openUnrealizedProfitKrw;
    const cumulativeReturnPct = initialCapital > 0
      ? parseFloat((((currentTotalAssets - initialCapital) / initialCapital) * 100).toFixed(2))
      : 0;

    return {
      botId: bot.bot_id,
      name: bot.name,
      nickname: bot.nickname,
      strategyType: bot.strategy_type,
      tradeMode: bot.trade_mode,
      isRunning: bot.is_running,
      virtualKrw: bot.virtual_krw,
      initialCapital,
      currentEquity: currentTotalAssets,
      virtualTotalAssets: currentTotalAssets,
      virtual_total_assets: currentTotalAssets,
      totalProfitKrw: totalMarkToMarketProfitKrw,
      realizedProfitKrw: totalProfitKrw,
      unrealizedProfitKrw: openUnrealizedProfitKrw,
      cumulativeReturnPct,
      virtual_return_pct: cumulativeReturnPct,
      winRate,
      profitFactor,
      mddPct: parseFloat(maxDrawdownPct.toFixed(2)),
      sharpeRatio,
      totalTrades,
      winningTrades,
      losingTrades,
      winTrades: winningTrades,
      lossTrades: losingTrades,
      openPositionsCount: openPositions.length,
      lastStatusMsg: bot.last_status_msg,
    };
  }

  /**
   * [Antigravity-Comment]
   * 전체 봇의 실시간 가상 매매 성과 리더보드(순위표)를 반환합니다.
   * 정렬 우선순위: 누적 수익률 내림차순 -> 샤프 지수 내림차순 -> 총 거래 횟수 내림차순 -> botId 오름차순
   * @returns {Array<Object>} `rank` 필드가 1부터 부여된 봇 성과 목록
   */
  // Top 10 알고리즘 실시간 리더보드
  getLeaderboard() {
    const db = this.getDb();
    if (!db) return [];

    const bots = db.prepare('SELECT bot_id FROM bots').all();
    const metricsList = bots.map((b) => this.calculateBotMetrics(b.bot_id)).filter(Boolean);

    // Rank by cumulativeReturnPct DESC, then Sharpe Ratio DESC, then totalTrades DESC
    metricsList.sort((a, b) => {
      if (b.cumulativeReturnPct !== a.cumulativeReturnPct) {
        return b.cumulativeReturnPct - a.cumulativeReturnPct;
      }
      if (b.sharpeRatio !== a.sharpeRatio) {
        return b.sharpeRatio - a.sharpeRatio;
      }
      if (b.totalTrades !== a.totalTrades) {
        return b.totalTrades - a.totalTrades;
      }
      return (a.botId || '').localeCompare(b.botId || '');
    });

    return metricsList.map((item, index) => ({
      ...item,
      rank: index + 1,
    }));
  }

  /**
   * [Antigravity-Comment]
   * 최근 30영업일 KRX 실제 일봉 데이터를 기반으로 11대 퀀트 알고리즘을 일괄 백테스팅하고 DB 원장을 재생성합니다.
   * 주의(부수효과):
   *   - 기존 `VIRTUAL` 포지션·거래·성과 로그를 모두 삭제한 뒤 백테스트 결과로 덮어씁니다.
   * 처리 흐름:
   *   1) `TOP_KR_STOCKS` 각 종목의 최근 95영업일 일봉 조회 (앞 65봉 지표 워밍업 + 뒤 30봉 리플레이; 부족 시 합성 캔들 폴백)
   *   2) 각 봇별로 offset 30 -> 1 순차 루프를 돌며 보유 중이면 `evaluatePureQuantExit` 청산 판정(또는 5일 만기/종료일 청산),
   *      미보유면 `evaluatePureQuantAlgorithm` 최고 점수 종목 선정 후 `calculateDynamicPositionSize`로 가상 진입
   *   3) 결과를 `trades`, `bots`, `virtual_performance_logs`에 저장하고 수익률 순 리더보드 반환
   * @param {number} [seedCapital=1000000] - 봇별 백테스트 초기 자본금
   * @returns {Promise<{evaluatedAt: string, topAlgorithm: Object, leaderboard: Array<Object>, recommendation: string}>}
   */
  // ⚡ 실제 과거 30영업일 KRX 일봉 데이터 기반 11대 알고리즘 정밀 백테스팅 (Real Historical 30-Day Backtest)
  async runFastReplayTest(seedCapital = 1000000) {
    const db = this.getDb();
    if (!db) throw new Error('DB가 초기화되지 않았습니다.');

    const now = new Date();
    const nowIso = now.toISOString();
    const replayResults = [];
    const allBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();

    // 1. 종목별 실제 최근 95영업일(사전 65봉 지표 워밍업 + 최근 30영업일 백테스팅) KRX 일봉 시계열 조회
    // 65봉 미만이면 합성 캔들로 자동 대체하지 않고 DB ohlcv_candles 확인 후 여전히 부족하면 해당 종목 제외 (fail-closed)
    const stockSeriesMap = new Map();
    for (let sIdx = 0; sIdx < TOP_KR_STOCKS.length; sIdx++) {
      const stk = TOP_KR_STOCKS[sIdx];
      let candles = null;
      if (this.kiwoomClient && typeof this.kiwoomClient.getDailyCandles === 'function') {
        try {
          candles = await this.kiwoomClient.getDailyCandles(stk.code, 95);
        } catch (_) {}
      }
      if (!Array.isArray(candles) || candles.length < 65) {
        try {
          const dbRows = db.prepare(`
            SELECT candle_date AS date, open, high, low, close, volume
            FROM ohlcv_candles
            WHERE symbol = ? AND timeframe = '1d'
            ORDER BY candle_date DESC
            LIMIT 95
          `).all(stk.code);
          if (Array.isArray(dbRows) && dbRows.length >= 65) {
            candles = dbRows.reverse().map((r) => ({
              date: String(r.date),
              open: Number(r.open),
              high: Number(r.high),
              low: Number(r.low),
              close: Number(r.close),
              volume: Number(r.volume),
            }));
          }
        } catch (_) {}
      }
      if (!Array.isArray(candles) || candles.length < 65) {
        continue;
      }
      stockSeriesMap.set(stk.code, { stock: stk, candles, isSynthetic: false });
    }
    if (stockSeriesMap.size === 0) {
      throw new Error('백테스트용 실제 일봉 캔들(최소 65봉)이 부족해 FastReplay를 실행할 수 없습니다.');
    }

    // [Antigravity-Comment] 캔들의 YYYYMMDD 날짜 문자열을 ISO 타임스탬프로 정규화 (포맷 불일치 시 offsetDays 기준 추정)
    const toIsoFromCandleDate = (rawDate, offsetDays = 1, hourUtc = 6) => {
      const s = String(rawDate || '').replace(/[^0-9]/g, '');
      if (s.length === 8) {
        return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T0${hourUtc}:15:00.000Z`;
      }
      const d = new Date(now.getTime() - offsetDays * 24 * 3600 * 1000);
      return d.toISOString();
    };

    // 2. 기존 가상 포지션/거래내역 초기화 후 실제 과거 30영업일 백테스팅 원장 기록 준비
    db.prepare("DELETE FROM bot_positions WHERE trade_mode = 'VIRTUAL'").run();
    db.prepare("DELETE FROM trades WHERE trade_mode = 'VIRTUAL'").run();
    db.prepare("DELETE FROM virtual_performance_logs").run();

    const insertTradeStmt = db.prepare(`
      INSERT INTO trades (
        bot_id, trade_mode, stock_code, stock_name,
        buy_order_no, sell_order_no,
        buy_price, buy_qty, buy_amount, buy_date,
        sell_price, sell_qty, sell_amount, sell_date,
        fee_and_tax, profit_krw, profit_pct, buy_reason, sell_reason, status
      ) VALUES (?, 'VIRTUAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLOSED')
    `);

    const updateBotStmt = db.prepare(`
      UPDATE bots
      SET virtual_krw = ?,
          virtual_initial_capital = ?,
          virtual_status_msg = ?,
          last_status_msg = ?,
          updated_at = ?
      WHERE bot_id = ?
    `);

    for (const bot of allBots) {
      let cash = seedCapital;
      let peak = seedCapital;
      let maxDd = 0;
      let wins = 0;
      let grossGain = 0;
      let grossLoss = 0;
      const tradeList = [];
      const returns = [];
      let openPos = null;

      // 최근 30영업일(offset 30 -> 1) 순차 리플레이
      for (let offset = 30; offset >= 1; offset--) {
        // 1) 보유 포지션이 있으면 enrichStockWithIndicators + evaluatePureQuantExit로 청산 판정
        if (openPos) {
          const series = stockSeriesMap.get(openPos.stockCode);
          const idx = series.candles.length - offset;
          const slice = series.candles.slice(0, idx + 1);
          const curCandle = slice[slice.length - 1];
          const prevCandle = slice[slice.length - 2] || curCandle;
          const changePct = prevCandle.close > 0 ? ((curCandle.close - prevCandle.close) / prevCandle.close) * 100 : 0;
          const enriched = enrichStockWithIndicators(
            {
              code: openPos.stockCode,
              symbol: openPos.stockCode,
              name: openPos.stockName,
              market: series.stock.market || 'KR',
              isMock: false,
              isSyntheticCandles: Boolean(series.isSynthetic),
              current_price: curCandle.close,
              price: curCandle.close,
              open: curCandle.open,
              high: curCandle.high,
              low: curCandle.low,
              volume: curCandle.volume,
              change_pct: changePct,
              hhmm: offset === 1 ? 1520 : 1400,
              candles: slice,
            },
            slice
          );

          const exitEval = evaluatePureQuantExit(bot, openPos, enriched, { fastCycleEnabled: false, adaptiveAtrStop: true });
          openPos.highest_price = exitEval.highestPrice;
          openPos.trailing_active = exitEval.trailingActive ? 1 : 0;
          const heldDays = openPos.entryOffset - offset;

          // [Antigravity-Comment] 알고리즘 청산 시그널, 백테스트 마지막 날(offset === 1), 또는 최대 보유 5영업일 도달 시 강제 청산 (편도 0.05% 슬리피지 적용)
          if (exitEval.shouldExit || offset === 1 || heldDays >= 5) {
            const REPLAY_SLIPPAGE_RATE = 0.0005;
            const sellPrice = Math.max(1, Math.round(curCandle.close * (1 - REPLAY_SLIPPAGE_RATE)));
            const sellAmount = sellPrice * openPos.qty;
            const sellCosts = Math.round(sellAmount * (BROKERAGE_FEE_RATE + SECURITIES_TAX_RATE));
            const feeAndTax = sellCosts + openPos.buy_fee;
            const profitKrw = Math.round(sellAmount - openPos.buy_amount - feeAndTax);
            const returnPct = openPos.buy_amount > 0 ? parseFloat(((profitKrw / openPos.buy_amount) * 100).toFixed(2)) : 0;

            cash += (sellAmount - sellCosts);
            if (cash > peak) peak = cash;
            const dd = peak > 0 ? ((peak - cash) / peak) * 100 : 0;
            if (dd > maxDd) maxDd = dd;

            if (profitKrw > 0) {
              wins++;
              grossGain += profitKrw;
            } else {
              grossLoss += Math.abs(profitKrw);
            }
            returns.push(returnPct);

            const sellDateIso = toIsoFromCandleDate(curCandle.date, offset, 6);
            const tradeNo = tradeList.length + 1;
            const buyOrderNo = `BT_B_${bot.bot_id.slice(0, 6)}_${openPos.entryOffset}_${tradeNo}`;
            const sellOrderNo = `BT_S_${bot.bot_id.slice(0, 6)}_${offset}_${tradeNo}`;

            const sellReasonText = exitEval.shouldExit
              ? (exitEval.reason || '[백테스트] 알고리즘 청산')
              : (offset === 1 ? '[백테스트] 기간 종료 청산' : '[백테스트] 5거래일 만기 청산');
            insertTradeStmt.run(
              bot.bot_id,
              openPos.stockCode,
              openPos.stockName,
              buyOrderNo,
              sellOrderNo,
              openPos.avg_buy_price,
              openPos.qty,
              openPos.buy_amount,
              openPos.buyDateIso,
              sellPrice,
              openPos.qty,
              sellAmount,
              sellDateIso,
              feeAndTax,
              profitKrw,
              returnPct,
              openPos.buyReason || `[백테스트] ${bot.nickname || bot.name} 진입`,
              sellReasonText
            );

            tradeList.push({
              tradeNo,
              stockCode: openPos.stockCode,
              stockName: openPos.stockName,
              buyPrice: openPos.avg_buy_price,
              sellPrice,
              buyDate: openPos.buyDateIso.slice(0, 10),
              sellDate: sellDateIso.slice(0, 10),
              returnPct,
              profitKrw,
              equity: Math.round(cash),
              reason: sellReasonText,
            });
            openPos = null;
          }
        }

        // 2) 미보유 시 11대 봇 고유 진입 수식(evaluatePureQuantAlgorithm) + 시장 브레드스 방어 + 동적 사이징(calculateDynamicPositionSize) 평가
        if (!openPos && offset > 1) {
          const dayEnriched = [];
          for (const [, series] of stockSeriesMap.entries()) {
            const idx = series.candles.length - offset;
            // [Antigravity-Comment] 최소 20봉 이상의 지표 워밍업 구간이 확보된 시점부터 진입 평가
            if (idx < 20) continue;
            const slice = series.candles.slice(0, idx + 1);
            const curCandle = slice[slice.length - 1];
            // [Antigravity-Comment] 1주 가격이 현재 가용 현금의 95%를 초과하는 고가 종목은 수수료 포함 매수 불가하므로 스킵
            if (curCandle.close > cash * 0.95) continue;
            const prevCandle = slice[slice.length - 2] || curCandle;
            const changePct = prevCandle.close > 0 ? ((curCandle.close - prevCandle.close) / prevCandle.close) * 100 : 0;
            const enriched = enrichStockWithIndicators(
              {
                code: series.stock.code,
                symbol: series.stock.code,
                name: series.stock.name,
                market: series.stock.market || 'KR',
                isMock: false,
                isSyntheticCandles: Boolean(series.isSynthetic),
                current_price: curCandle.close,
                price: curCandle.close,
                open: curCandle.open,
                high: curCandle.high,
                low: curCandle.low,
                volume: curCandle.volume,
                change_pct: changePct,
                candles: slice,
              },
              slice
            );
            dayEnriched.push({ enriched, date: curCandle.date });
          }

          const breadthFor = createMarketBreadthLookup(dayEnriched.map((d) => d.enriched));
          let bestCandidate = null;
          for (const { enriched, date } of dayEnriched) {
            // 백테스트 날짜 기준 수급 streak 주입 (백필된 investor_daily_flows가 있을 때만).
            // 데이터가 없으면 필드가 비어 있어 bot_02는 차단된다 (추정 금지).
            try {
              const streakAsOf = getInvestorStreakAsOf(enriched.code, date);
              if (streakAsOf !== null && streakAsOf !== undefined) enriched.inst_net_buy_streak = streakAsOf;
            } catch (e) { /* 수급 조회 실패는 백테스트를 멈추지 않는다 */ }
            // 일봉 리플레이에서는 장중 틱 VWAP이 없어 Typical Price 근사값을 쓴다.
            // allowApproximateVwap=true로 명시해 통과시키되, 이 백테스트 결과는
            // 장중 VWAP 스캘프(bot_08/11) 검증이 아니라는 점을 알아야 한다.
            const sig = evaluatePureQuantAlgorithm(bot, enriched, { marketBreadth: breadthFor(enriched), allowApproximateVwap: true });
            if (sig.shouldBuy && (!bestCandidate || sig.score > bestCandidate.sig.score)) {
              bestCandidate = { enriched, sig, date };
            }
          }

          // 해당 일자에 조건 부합 시그널이 발생하면 다음 봉 시가 + 편도 0.05% 슬리피지로 가상 진입 (당일 종가 룩어헤드 바이어스 제거)
          if (bestCandidate) {
            const { enriched, sig, date } = bestCandidate;
            const REPLAY_SLIPPAGE_RATE = 0.0005;
            const candCandles = stockSeriesMap.get(enriched.code)?.candles ?? [];
            const nextIdx = candCandles.length - offset + 1;
            const nextCandle = nextIdx >= 0 && nextIdx < candCandles.length ? candCandles[nextIdx] : null;
            const baseEntryPrice = (nextCandle && Number(nextCandle.open) > 0) ? Number(nextCandle.open) : enriched.current_price;
            const dayBreadth = breadthFor(enriched);
            const breadthRegimeMult = (dayBreadth !== null && dayBreadth < 0.35) ? 0.5 : 1.0;
            const orderBudget = calculateDynamicPositionSize(bot, sig.score, enriched, cash, breadthRegimeMult);
            const buyPrice = Math.max(1, Math.round(baseEntryPrice * (1 + REPLAY_SLIPPAGE_RATE)));
            const qty = Math.max(1, Math.floor(orderBudget / buyPrice));
            const buyAmount = buyPrice * qty;
            const buyFee = Math.round(buyAmount * BROKERAGE_FEE_RATE);
            if (cash >= buyAmount + buyFee) {
              cash -= (buyAmount + buyFee);
              openPos = {
                stockCode: enriched.code,
                stockName: enriched.name,
                symbol: enriched.code,
                qty,
                avg_buy_price: buyPrice,
                buy_amount: buyAmount,
                buy_fee: buyFee,
                highest_price: buyPrice,
                entryOffset: offset,
                buyDateIso: toIsoFromCandleDate(date, offset, 1),
                buyReason: sig.reason || `[백테스트] ${bot.nickname || bot.name} 진입`,
              };
            }
          }
        }
      }

      const totalTrades = tradeList.length;
      const equity = Math.round(cash);
      const winRate = totalTrades > 0 ? parseFloat(((wins / totalTrades) * 100).toFixed(1)) : 0;
      const cumReturnPct = parseFloat((((equity - seedCapital) / seedCapital) * 100).toFixed(2));
      const profitFactor = grossLoss > 0 ? parseFloat((grossGain / grossLoss).toFixed(2)) : (grossGain > 0 ? 99.9 : 1.0);

      let sharpe = 0.0;
      if (returns.length >= 2) {
        const avgRet = returns.reduce((a, b) => a + b, 0) / returns.length;
        const varRet = returns.reduce((s, r) => s + Math.pow(r - avgRet, 2), 0) / (returns.length - 1);
        sharpe = varRet > 0 ? parseFloat(((avgRet - 0.01) / Math.sqrt(varRet)).toFixed(2)) : 1.2;
      }

      const statusMsg = `[30일 실데이터 백테스팅 완료] 총 ${totalTrades}회 체결 · 수익률 ${cumReturnPct >= 0 ? '+' : ''}${cumReturnPct}% (승률 ${winRate}%)`;
      updateBotStmt.run(equity, seedCapital, statusMsg, statusMsg, nowIso, bot.bot_id);

      const evalDate = nowIso.slice(0, 10);
      db.prepare(`
        INSERT INTO virtual_performance_logs (
          bot_id, eval_date, initial_capital, eval_assets,
          cumulative_return_pct, win_rate, profit_factor, mdd_pct, sharpe_ratio, total_trades, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        bot.bot_id,
        evalDate,
        seedCapital,
        equity,
        cumReturnPct,
        winRate,
        profitFactor,
        parseFloat(maxDd.toFixed(2)),
        sharpe,
        totalTrades,
        nowIso
      );

      replayResults.push({
        botId: bot.bot_id,
        name: bot.name,
        nickname: bot.nickname,
        strategyType: bot.strategy_type,
        initialCapital: seedCapital,
        finalEquity: equity,
        totalProfitKrw: equity - seedCapital,
        cumulativeReturnPct: cumReturnPct,
        winRate,
        profitFactor,
        mddPct: parseFloat(maxDd.toFixed(2)),
        sharpeRatio: sharpe,
        totalTrades,
        recentTrades: tradeList.slice(-5),
      });
    }

    // Rank by cumulativeReturnPct DESC
    replayResults.sort((a, b) => b.cumulativeReturnPct - a.cumulativeReturnPct);
    const topAlgorithm = replayResults[0];

    return {
      evaluatedAt: nowIso,
      topAlgorithm,
      leaderboard: replayResults,
      recommendation: `🏆 1위: [${topAlgorithm.name}] - 실제 과거 30영업일 KRX 일봉 백테스팅 수익률 ${topAlgorithm.cumulativeReturnPct >= 0 ? '+' : ''}${topAlgorithm.cumulativeReturnPct}% / 승률 ${topAlgorithm.winRate}% / 손익비 ${topAlgorithm.profitFactor} 달성`,
    };
  }

  /**
   * [Antigravity-Comment]
   * 순수 인메모리 구간 시뮬레이션 헬퍼 (DB 변경 없음 — Walk-Forward & Dry-Run 전용)
   * runFastReplayTest와 달리 실제 슬리피지(`SLIPPAGE_RATE = 0.05%`), 최대 보유 기간 7거래일,
   * 일별 시가평가 자산 곡선(`equityCurve`) 및 드로우다운(`drawdownPct`)을 기록하며 DB를 전혀 수정하지 않습니다.
   * @param {Object} simBot - 시뮬레이션 대상 봇 설정 객체 (오버라이드 파라미터 포함 가능)
   * @param {Map<string, {stock: Object, candles: Array<Object>}>} stockSeriesMap - 종목별 캔들 시계열 맵
   * @param {number} startOffset - 시뮬레이션 시작 오프셋 (끝에서부터 N일 전)
   * @param {number} endOffset - 시뮬레이션 종료 오프셋 (끝에서부터 M일 전, `startOffset >= endOffset`)
   * @param {number} [seedCapital=1000000] - 구간 시작 자본금
   * @returns {Object} 수익률, 승률, 손익비, MDD, 샤프 지수, 일별 equityCurve 포함 성과 요약
   */
  _simulateWindow(simBot, stockSeriesMap, startOffset, endOffset, seedCapital = 1000000) {
    let pending = null;
    let costs = 0;
    let cash = Number(seedCapital || 1000000);
    let peak = cash;
    let maxDd = 0;
    let wins = 0;
    let losses = 0;
    let grossGain = 0;
    let grossLoss = 0;
    const returns = [];
    const equityCurve = [];
    let openPos = null;
    // [Antigravity-Comment] 현실적 체결 오차를 반영하기 위한 편도 슬리피지 0.05% (매수 시 +0.05%, 매도 시 -0.05%)
    const SLIPPAGE_RATE = 0.0005; // 0.05% 편도 슬리피지 반영

    for (let offset = startOffset; offset >= endOffset; offset--) {
      const calendar = stockSeriesMap.values().next().value.candles;
      const refDate = calendar[calendar.length - offset].date;
      // 전일 종가 신호는 오늘 시가에만 체결한다. 전일 평가금에 미래 시가를 반영하지 않는다.
      if (pending) {
        const { enriched, sig, market, breadth } = pending;
        pending = null;
        const candCandles = stockSeriesMap.get(enriched.code)?.candles ?? [];
        const nextCandle = candCandles.at(-offset);
        const baseEntryPrice = Number(nextCandle.open);
        const breadthRegimeMult = (breadth !== null && breadth < 0.35) ? 0.5 : 1.0;
        const orderBudget = calculateDynamicPositionSize(simBot, sig.score, enriched, cash, breadthRegimeMult);
        const buyPrice = baseEntryPrice * (1 + SLIPPAGE_RATE);
        const qty = market === 'US'
          ? parseFloat((orderBudget / buyPrice).toFixed(4))
          : Math.max(0, Math.floor(orderBudget / buyPrice));
        const buyAmount = buyPrice * qty;
        const buyFee = calculateOrderBuyFee(buyAmount, enriched.code, market);
        if (qty > 0 && cash >= buyAmount + buyFee) {
          cash -= (buyAmount + buyFee);
          costs += buyFee + (buyPrice - baseEntryPrice) * qty;
          openPos = {
            stockCode: enriched.code,
            stockName: enriched.name,
            symbol: enriched.code,
            qty,
            avg_buy_price: buyPrice,
            buy_amount: buyAmount,
            buy_fee: buyFee,
            highest_price: buyPrice,
            entryOffset: offset,
            created_at: nextCandle.date + 'T00:00:00Z',
          };
        }
      }

      if (openPos) {
        const series = stockSeriesMap.get(openPos.stockCode);
        const idx = series.candles.length - offset;
        if (idx >= 1 && idx < series.candles.length) {
          const slice = series.candles.slice(0, idx + 1);
          const curCandle = slice[slice.length - 1];
          const prevCandle = slice[slice.length - 2] || curCandle;

          const changePct = prevCandle.close > 0 ? ((curCandle.close - prevCandle.close) / prevCandle.close) * 100 : 0;
          const enriched = enrichStockWithIndicators(
            {
              code: openPos.stockCode,
              symbol: openPos.stockCode,
              name: openPos.stockName,
              market: series.stock.market || 'KR',
              isMock: false,
              isSyntheticCandles: Boolean(series.isSynthetic),
              current_price: curCandle.close,
              price: curCandle.close,
              open: curCandle.open,
              high: curCandle.high,
              low: curCandle.low,
              volume: curCandle.volume,
              change_pct: changePct,
              hhmm: offset === endOffset ? 1520 : 1400,
              candles: slice,
            },
            slice
          );

          const exitEval = evaluatePureQuantExit(simBot, openPos, enriched, { fastCycleEnabled: false, adaptiveAtrStop: true, dailyReplay: true, nowMs: Date.parse(refDate + 'T06:30:00Z') });
          openPos.highest_price = exitEval.highestPrice;
          openPos.trailing_active = exitEval.trailingActive ? 1 : 0;
          const heldDays = openPos.entryOffset - offset;

          // [Antigravity-Comment] 청산 시그널 발생, 검증 구간 종료일 도달, 또는 최대 보유 7거래일 초과 시 매도 청산
          if (openPos.sellNextOpen || offset === endOffset || heldDays >= 7) {
            const reference = openPos.sellNextOpen ? curCandle.open : curCandle.close;
            const sellPrice = reference * (1 - SLIPPAGE_RATE);
            const sellAmount = sellPrice * openPos.qty;
            const { totalSellCosts } = calculateOrderSellCosts(sellAmount, openPos.stockCode, series.stock.market);
            costs += totalSellCosts + (reference - sellPrice) * openPos.qty;
            const feeAndTax = totalSellCosts + openPos.buy_fee;
            const profitKrw = Math.round(sellAmount - openPos.buy_amount - feeAndTax);
            const retPct = openPos.buy_amount > 0 ? parseFloat(((profitKrw / openPos.buy_amount) * 100).toFixed(2)) : 0;

            cash += (sellAmount - totalSellCosts);
            if (profitKrw > 0) {
              wins += 1;
              grossGain += profitKrw;
            } else {
              losses += 1;
              grossLoss += Math.abs(profitKrw);
            }
            returns.push(retPct);
            openPos = null;
          } else if (exitEval.shouldExit) openPos.sellNextOpen = true;
        }
      }

      if (!openPos && offset > endOffset) {
        const dayEnriched = [];
        for (const [, series] of stockSeriesMap.entries()) {
          const idx = series.candles.length - offset;
          if (idx < 20 || idx >= series.candles.length) continue;
          const slice = series.candles.slice(0, idx + 1);
          const curCandle = slice[slice.length - 1];

          if (curCandle.close <= 0 || (series.stock.market === 'KR' && curCandle.close > cash * 0.95)) continue;
          const prevCandle = slice[slice.length - 2] || curCandle;
          const changePct = prevCandle.close > 0 ? ((curCandle.close - prevCandle.close) / prevCandle.close) * 100 : 0;
          const enriched = enrichStockWithIndicators(
            {
              code: series.stock.code,
              symbol: series.stock.code,
              name: series.stock.name,
              market: series.stock.market || 'KR',
              isMock: false,
              isSyntheticCandles: Boolean(series.isSynthetic),
              current_price: curCandle.close,
              price: curCandle.close,
              open: curCandle.open,
              high: curCandle.high,
              low: curCandle.low,
              volume: curCandle.volume,
              change_pct: changePct,
              hhmm: 1100,
              candles: slice,
            },
            slice
          );
          dayEnriched.push({ enriched, market: series.stock.market || 'KR' });
        }

        const breadthFor = createMarketBreadthLookup(dayEnriched.map((d) => d.enriched));
        let bestCandidate = null;
        for (const { enriched, market } of dayEnriched) {
          // Walk-Forward 리플레이 날짜(refDate) 기준 수급 streak 주입 (백필 데이터가 있을 때만).
          try {
            const streakAsOf = simBot.strategy_type === 'DUAL_MOMENTUM' ? getInvestorStreakAsOf(enriched.code, refDate, { dbOverride: this.getDb() }) : null;
            if (streakAsOf !== null && streakAsOf !== undefined) enriched.inst_net_buy_streak = streakAsOf;
          } catch (e) { /* 수급 조회 실패는 백테스트를 멈추지 않는다 */ }
          const sig = evaluatePureQuantAlgorithm(simBot, enriched, { marketBreadth: breadthFor(enriched) });
          if (sig.shouldBuy && (!bestCandidate || sig.score > bestCandidate.sig.score)) {
            bestCandidate = { enriched, sig, market };
          }
        }

        if (bestCandidate) pending = { ...bestCandidate, breadth: breadthFor(bestCandidate.enriched) };
      }

      let markEquity = cash;
      if (openPos) {
        const s = stockSeriesMap.get(openPos.stockCode);
        const idx = s ? (s.candles.length - offset) : -1;
        const markP = (idx >= 0 && idx < s.candles.length) ? s.candles[idx].close : openPos.avg_buy_price;
        markEquity += markP * openPos.qty;
      }
      if (markEquity > peak) peak = markEquity;
      const ddPct = peak > 0 ? ((peak - markEquity) / peak) * 100 : 0;
      if (ddPct > maxDd) maxDd = ddPct;
      equityCurve.push({
        date: refDate || `D-${offset}`,
        equity: Math.round(markEquity),
        drawdownPct: parseFloat((-ddPct).toFixed(2)),
      });
    }

    const totalTrades = wins + losses;
    const finalEquity = Math.round(cash);
    const profitKrw = finalEquity - seedCapital;
    const returnPct = seedCapital > 0 ? parseFloat(((profitKrw / seedCapital) * 100).toFixed(2)) : 0;
    const winRate = totalTrades > 0 ? parseFloat(((wins / totalTrades) * 100).toFixed(1)) : 0;
    const profitFactor = grossLoss > 0
      ? parseFloat((grossGain / grossLoss).toFixed(2))
      : (grossGain > 0 ? 99.9 : 0);

    let sharpeRatio = 0;
    if (returns.length >= 2) {
      const avg = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((s, r) => s + Math.pow(r - avg, 2), 0) / (returns.length - 1);
      const sd = Math.sqrt(Math.max(0, variance));
      if (sd > 0) sharpeRatio = parseFloat(((avg - 0.01) / sd).toFixed(2));
    }

    return {
      initialCapital: seedCapital,
      executionCostsKrw: Math.round(costs),
      finalEquity,
      profitKrw,
      returnPct: Number.isFinite(returnPct) ? returnPct : 0,
      winRate: Number.isFinite(winRate) ? winRate : 0,
      profitFactor: Number.isFinite(profitFactor) ? profitFactor : 0,
      mddPct: Number.isFinite(maxDd) ? parseFloat(maxDd.toFixed(2)) : 0,
      sharpeRatio: Number.isFinite(sharpeRatio) ? sharpeRatio : 0,
      totalTrades,
      winningTrades: wins,
      losingTrades: losses,
      equityCurve,
    };
  }

  /**
   * [Antigravity-Comment]
   * Walk-Forward (학습/검증 분할) 백테스팅 및 파라미터 튜닝 Dry-Run 미리보기 엔진
   * - DB 거래 원장을 일절 변경하지 않는 순수 시뮬레이션
   * 동작 순서:
   *   1) 파라미터 경계 클램핑: trainDays [10, 120], testDays [5, 60], seedCapital >= 100,000원
   *   2) 시장별 저장 일봉만 사용하고 대상 날짜를 정렬한다.
   *   3) `configOverride` 병합 후 학습 구간(`train`)과 검증 구간(`test`)을 독립적으로 `_simulateWindow` 실행
   *   4) WFE(Walk-Forward Efficiency), 안정도 점수(`stabilityScore`), 과최적화 경고(`overfitWarning`) 및
   *      기존 설정 대비 성과 변화량(`baseline`, `delta`) 산출
   * @param {Object} [params={}]
   * @param {string|null} [params.botId=null] - 대상 봇 ID (생략 시 첫 번째 봇 사용)
   * @param {Object|null} [params.configOverride=null] - 미리보기 테스트할 파라미터 오버라이드(익절/손절/최소거래대금/config_json)
   * @param {number} [params.trainDays=40] - 학습(In-Sample) 영업일 수
   * @param {number} [params.testDays=20] - 검증(Out-of-Sample) 영업일 수
   * @param {number} [params.seedCapital=1000000] - 구간별 시뮬레이션 초기 자본금
   * @returns {Promise<Object>} 학습/검증 결과, 과최적화 진단, 변경 전후 delta 리포트
   */
  async runWalkForwardBacktest({
    botId = null,
    market = 'KR',
    throughDate = '9999-12-31',
    configOverride = null,
    trainDays = 40,
    testDays = 20,
    seedCapital = 1000000,
  } = {}) {
    const db = this.getDb();
    if (!db) throw new Error('DB 인스턴스가 초기화되지 않았습니다.');

    const baseBot = botId
      ? db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId)
      : db.prepare('SELECT * FROM bots ORDER BY bot_id ASC LIMIT 1').get();
    if (!baseBot) throw new Error(`봇을 찾을 수 없습니다: ${botId}`);

    const safeTrainDays = Math.max(10, Math.min(120, Math.floor(Number(trainDays) || 40)));
    const safeTestDays = Math.max(5, Math.min(60, Math.floor(Number(testDays) || 20)));
    const safeSeed = Math.max(100000, Math.floor(Number(seedCapital) || 1000000));
    // [Antigravity-Comment] 지표 계산 워밍업용 30봉을 더해 전체 필요 봉 수 산정
    if (!['KR', 'US'].includes(market)) throw new Error('시장 설정 오류');
    const windowDays = safeTrainDays + safeTestDays;
    const symbols = db.prepare("SELECT DISTINCT symbol FROM ohlcv_candles WHERE timeframe='1d' ORDER BY symbol").all()
      .map(row => row.symbol).filter(code => isUsSymbol(code) === (market === 'US'));
    const stockSeriesMap = new Map();
    const rowsFor = db.prepare(`SELECT candle_date AS date, open, high, low, close, volume FROM ohlcv_candles
      WHERE symbol=? AND timeframe='1d' AND candle_date<=? ORDER BY candle_date DESC LIMIT ?`);
    const dates = new Set();
    for (const code of symbols) {
      const candles = rowsFor.all(code, throughDate, windowDays + 120).reverse().map(row => ({
        date: row.date, open: Number(row.open), high: Number(row.high),
        low: Number(row.low), close: Number(row.close), volume: Number(row.volume),
      })).filter(c => c.open > 0 && c.close > 0 && c.high >= c.low && c.low > 0 && c.volume > 0);
      if (candles.length < windowDays + 20) continue;
      for (const candle of candles) dates.add(candle.date);
      stockSeriesMap.set(code, { stock: { code, name: code, market }, candles });
    }
    const calendar = [...dates].sort().slice(-windowDays);
    for (const [code, series] of stockSeriesMap) {
      if (!series.candles.slice(-windowDays).every((c, i) => c.date === calendar[i])) stockSeriesMap.delete(code);
    }
    if (!stockSeriesMap.size) throw new Error(`${market} 동일 기간 저장 일봉 부족 (최소 ${windowDays + 20}봉)`);

    // 2) 파라미터 오버라이드 병합 (DB 무변경)
    const simBot = { ...baseBot };
    if (configOverride && typeof configOverride === 'object') {
      if (configOverride.take_profit_pct !== undefined) {
        simBot.take_profit_pct = Number(configOverride.take_profit_pct);
      }
      if (configOverride.stop_loss_pct !== undefined) {
        // [Antigravity-Comment] 손절률은 양수로 입력되어도 음수(%) 규칙으로 정규화
        simBot.stop_loss_pct = -Math.abs(Number(configOverride.stop_loss_pct));
      }
      if (configOverride.min_volume_krw !== undefined) {
        simBot.min_volume_krw = Number(configOverride.min_volume_krw);
      }
      if (configOverride.config_json !== undefined) {
        const override = typeof configOverride.config_json === 'string'
          ? JSON.parse(configOverride.config_json) : configOverride.config_json;
        simBot.config_json = { ...parseBotConfig(baseBot), ...override };
      }
    }

    // 분 단위 청산은 일봉에서 체결 시점을 알 수 없어 일봉 모의 평가에서 제외한다.
    const train = this._simulateWindow(simBot, stockSeriesMap, safeTrainDays + safeTestDays, safeTestDays + 1, safeSeed);
    const test = this._simulateWindow(simBot, stockSeriesMap, safeTestDays, 1, safeSeed);

    // Walk-Forward Efficiency (wfePct), 안정도(stabilityScore) 및 과최적화(Overfitting) 진단 지표 산출
    // [Antigravity-Comment] WFE = (검증 수익률 / 학습 수익률) * 100 ([-200, 200] 범위 클램프), 학습 수익률이 0 근처일 때는 차이 기반 보정
    let wfePct = 100.0;
    if (Math.abs(train.returnPct) > 0.1) {
      wfePct = parseFloat(Math.max(-200, Math.min(200, (test.returnPct / train.returnPct) * 100)).toFixed(1));
    } else if (test.returnPct < train.returnPct) {
      wfePct = parseFloat(Math.max(-100, (test.returnPct - train.returnPct) * 20).toFixed(1));
    }

    // [Antigravity-Comment] 학습 대비 검증 구간의 수익률/승률 하락폭 및 MDD 악화폭을 감점하여 0~100 안정도 점수 산출
    const returnGap = Math.max(0, train.returnPct - test.returnPct);
    const winRateGap = Math.max(0, train.winRate - test.winRate);
    const mddPenalty = Math.max(0, test.mddPct - Math.max(train.mddPct, 2.0));
    const insufficient = train.totalTrades < 5 || test.totalTrades < 5;
    if (insufficient) wfePct = 0;
    const stabilityScore = insufficient ? 0 : Math.round(
      Math.max(0, Math.min(100, 100 - returnGap * 6 - winRateGap * 0.6 - mddPenalty * 4))
    );
    const overfitWarning = Boolean(train.returnPct > 3.0 && test.returnPct < 0);
    const overfitReason = insufficient ? '학습 또는 검증 구간 청산 5건 미만으로 안정도 판정 보류' : overfitWarning
      ? `학습 구간(+${train.returnPct}%) 고수익 대비 검증 구간(${test.returnPct}%) 손실 역전 — 파라미터 과최적화(Overfitting) 위험`
      : `학습·검증 구간 성과 일관성 양호 (안정도 ${stabilityScore}점 · WFE ${wfePct}%)`;

    let baseline = null;
    let delta = null;
    if (configOverride && typeof configOverride === 'object') {
      const baseTest = this._simulateWindow(baseBot, stockSeriesMap, safeTestDays, 1, safeSeed);
      baseline = { test: baseTest };
      delta = {
        returnPctDiff: parseFloat((test.returnPct - baseTest.returnPct).toFixed(2)),
        winRateDiff: parseFloat((test.winRate - baseTest.winRate).toFixed(1)),
        mddPctDiff: parseFloat((test.mddPct - baseTest.mddPct).toFixed(2)),
        totalTradesDiff: test.totalTrades - baseTest.totalTrades,
      };
    }

    return {
      botId: baseBot.bot_id, market, symbols: [...stockSeriesMap.keys()],
      insufficient, slippageBpsPerSide: 5, dataSource: 'ohlcv_candles',
      botName: baseBot.name,
      nickname: baseBot.nickname,
      strategyType: baseBot.strategy_type,
      seedCapital: safeSeed,
      trainDays: safeTrainDays,
      testDays: safeTestDays,
      train,
      test,
      wfePct,
      stabilityScore,
      overfitWarning,
      overfitReason,
      baseline,
      delta,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * [Antigravity-Comment]
   * 가상 검증을 통과한 봇의 거래 모드를 실전(`REAL`)으로 공식 승격합니다.
   * 부수효과: `bots` 테이블의 `trade_mode = 'REAL'`, `last_status_msg`, `updated_at`을 갱신합니다.
   * @param {string} botId - 실전 매매로 승격할 봇 ID
   * @returns {{botId: string, name: string, newTradeMode: 'REAL', msg: string}}
   * @throws {Error} DB 오류 또는 해당 봇 미존재 시 예외 발생
   */
  // 실전 매매 승격 (Promotion)
  promoteToReal(botId) {
    const db = this.getDb();
    if (!db) throw new Error('DB 오류');

    const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    if (!bot) throw new Error('해당 봇을 찾을 수 없습니다.');

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE bots
      SET trade_mode = 'REAL',
          last_status_msg = '🚀 가상 검증 완료 후 실전매매(REAL) 모드로 공식 승격됨',
          updated_at = ?
      WHERE bot_id = ?
    `).run(nowIso, botId);

    return {
      botId,
      name: bot.name,
      newTradeMode: 'REAL',
      msg: `[${bot.name}]이(가) 실전 매매 모드로 공식 승격되었습니다.`,
    };
  }
}
