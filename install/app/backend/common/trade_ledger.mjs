import { APP_VERSION } from '../config/version.mjs';
/**
 * [Antigravity-Comment]
 * 파일명: backend/common/trade_ledger.mjs
 *
 * [전체 역할]
 * - 한·미 주식 거래 비용 계산(매수/매도 브로커리지 수수료 및 증권거래세)과
 *   SQLite `trades` / `bot_positions` 원장 테이블의 생성·청산 기록을 단일화한 공용 회계/원장 헬퍼입니다.
 * - 가상(VIRTUAL), 실전(REAL), 수동 청산, AI 매매 등 여러 실행 경로에서 동일한 비용 산식과
 *   `buy_reason` / `sell_reason` / `origin_bot_id` 정합성을 유지하기 위해 사용됩니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - 매매 스케줄러, 수동 주문 라우트, 리스크/동기화 모듈에서 호출되며 `better-sqlite3` DB 인스턴스를 주입받아 SQL을 실행합니다.
 */

// [Antigravity-Comment] 국내 주식 위탁 매매 수수료율 (매수/매도 각각 약정 금액의 0.015%)
export const KR_BROKERAGE_FEE_RATE = 0.00015; // 국내 매수/매도 각각 0.015%
// [Antigravity-Comment] 국내 주식 매도 시 부과되는 증권거래세율 (매도 약정 금액의 0.18%)
export const KR_SECURITIES_TAX_RATE = 0.0018; // 국내 매도 증권거래세 0.18%
// [Antigravity-Comment] 미국 주식 위탁 매매 수수료율 (토스증권 소수점/일반 표준 0.25%)
export const US_BROKERAGE_FEE_RATE = 0.0025;  // 미국(토스 소수점/일반 표준) 0.25%
// [Antigravity-Comment] 미국 주식 매도 시 KRX 증권거래세 미적용 (0%)
export const US_SECURITIES_TAX_RATE = 0.0;    // 미국 매도 시 KRX 증권거래세 미적용

/**
 * [Antigravity-Comment]
 * 종목 코드 또는 시장 구분(`market`)을 기준으로 미국 주식 여부를 판별합니다.
 * 1. `market` 인자가 `'US'` 또는 `'KR'`로 명시되어 있으면 최우선 적용합니다.
 * 2. 국내 KRX 코드(숫자 6자리 또는 숫자 5자리+영문자 1자리 우선주/ETN, 예: `005930`, `00088K`)는 false 반환.
 * 3. 영문자로 시작하고 영문/숫자/점(`.`)·하이픈(`-`)으로 구성된 티커(예: `AAPL`, `BRK.B`, `BRK-B`)는 true 반환.
 *
 * @param {string} stockCode - 종목 코드 또는 티커
 * @param {string|null} [market=null] - 명시적 시장 구분 (`'KR' | 'US' | null`)
 * @returns {boolean} 미국 주식이면 true, 국내 주식이면 false
 */
export function isUsSymbol(stockCode, market = null) {
  if (market && String(market).toUpperCase() === 'US') return true;
  if (market && String(market).toUpperCase() === 'KR') return false;
  const clean = String(stockCode || '').trim();
  if (!clean) return false;
  // 국내 KRX 종목코드: 6자리 숫자(005930) 또는 숫자5자리+영문1자리 우선주/ETN(00088K 등)
  if (/^\d{5}[0-9A-Za-z]$/.test(clean)) return false;
  // 미국 티커: 영문으로 시작하며 영문/숫자/점(.)/하이픈(-) 허용 (예: AAPL, BRK.B, BRK-B)
  return /^[A-Za-z][A-Za-z0-9.-]*$/.test(clean);
}

/**
 * [Antigravity-Comment]
 * 전략 익절/손절/청산 판정 시 순수익 계산에 차감해야 할 예상 왕복 거래 비용률(%)을 반환합니다.
 * - 미국 주식: 매수 수수료(0.25%) + 매도 수수료(0.25%) = 0.50%
 * - 국내 주식: 매수 수수료(0.015%) + 매도 수수료(0.015%) + 거래세(0.18%) = 0.21%
 *
 * @param {string} stockCode - 종목 코드 또는 티커
 * @param {string|null} [market=null] - 명시적 시장 구분
 * @returns {number} 예상 왕복 비용률(백분율, 소수 4자리 반올림)
 */
export function getEstimatedRoundTripCostPct(stockCode, market = null) {
  if (isUsSymbol(stockCode, market)) {
    return Number(((US_BROKERAGE_FEE_RATE * 2) * 100).toFixed(4)); // 0.50%
  }
  return Number((((KR_BROKERAGE_FEE_RATE * 2) + KR_SECURITIES_TAX_RATE) * 100).toFixed(4)); // 0.21%
}

/**
 * [Antigravity-Comment]
 * 매수 주문 금액에 대한 예상/적용 위탁 매수 수수료(원 단위 정수 반올림)를 계산합니다.
 *
 * @param {number} buyAmount - 매수 총 약정 금액(KRW)
 * @param {string} stockCode - 종목 코드 또는 티커
 * @param {string|null} [market=null] - 명시적 시장 구분
 * @returns {number} 반올림된 매수 수수료(원)
 */
export function calculateOrderBuyFee(buyAmount, stockCode, market = null) {
  const amt = Math.max(0, Number(buyAmount || 0));
  const rate = isUsSymbol(stockCode, market) ? US_BROKERAGE_FEE_RATE : KR_BROKERAGE_FEE_RATE;
  return Math.round(amt * rate);
}

/**
 * [Antigravity-Comment]
 * 매도 주문 금액에 대한 매도 수수료, 증권거래세 및 합계 비용을 계산합니다.
 *
 * @param {number} sellAmount - 매도 총 약정 금액(KRW)
 * @param {string} stockCode - 종목 코드 또는 티커
 * @param {string|null} [market=null] - 명시적 시장 구분
 * @returns {{ isUs: boolean, sellFee: number, sellTax: number, totalSellCosts: number }} 매도 비용 내역
 */
export function calculateOrderSellCosts(sellAmount, stockCode, market = null) {
  const amt = Math.max(0, Number(sellAmount || 0));
  const isUs = isUsSymbol(stockCode, market);
  const feeRate = isUs ? US_BROKERAGE_FEE_RATE : KR_BROKERAGE_FEE_RATE;
  const taxRate = isUs ? US_SECURITIES_TAX_RATE : KR_SECURITIES_TAX_RATE;
  const sellFee = Math.round(amt * feeRate);
  const sellTax = Math.round(amt * taxRate);
  return {
    isUs,
    sellFee,
    sellTax,
    totalSellCosts: sellFee + sellTax,
  };
}

/**
 * [Antigravity-Comment]
 * 매수 체결 시 `trades` 테이블(status='HOLDING')과 `bot_positions` 테이블(status='OPEN')을
 * 연속으로 INSERT하여 1:1로 연결(`trade_id`)하고 매수 근거(`buy_reason`) 및 최초 봇(`origin_bot_id`)을 영속화합니다.
 * 부수효과: DB `trades`, `bot_positions` 테이블에 각각 1행씩 삽입합니다(호출측 트랜잭션 내에서 사용 권장).
 *
 * @param {object} db - better-sqlite3 DB 인스턴스
 * @param {object} params - 매수 원장 기록 파라미터
 * @returns {{ tradeId: number|bigint, positionId: number|bigint }} 생성된 거래 ID 및 포지션 ID
 */
function runAtomic(db, fn) {
  if (db && typeof db.transaction === 'function') {
    return db.transaction(fn)();
  }
  return fn();
}

export function openTradeAndPosition(db, {
  botId,
  tradeMode = 'REAL',
  stockCode,
  stockName,
  orderNo,
  posOrderNo = null,
  price,
  qty,
  amount,
  buyFee = 0,
  buyDate = new Date().toISOString(),
  highestPrice = null,
  buyReason = null,
  originBotId = null,
  strategyEntry = false,
}) {
  return runAtomic(db, () => {
    const resolvedOrigin = originBotId || botId;
    const tradeRes = db.prepare(`
      INSERT INTO trades (
        bot_id, trade_mode, stock_code, stock_name, buy_order_no,
        buy_price, buy_qty, buy_amount, buy_date, fee_and_tax, status, origin_bot_id, buy_reason, algo_version, strategy_entry
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'HOLDING', ?, ?, ?, ?)
    `).run(
      botId,
      tradeMode,
      stockCode,
      stockName,
      orderNo,
      price,
      qty,
      amount,
      buyDate,
      buyFee,
      resolvedOrigin,
      buyReason, APP_VERSION, strategyEntry ? 1 : 0
    );

    const tradeId = tradeRes.lastInsertRowid;
    const posRes = db.prepare(`
      INSERT INTO bot_positions (
        bot_id, trade_mode, stock_code, stock_name, order_no,
        qty, avg_buy_price, buy_amount, buy_fee, trade_id, status,
        highest_price, trailing_active, created_at, origin_bot_id, buy_reason
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, 0, ?, ?, ?)
    `).run(
      botId,
      tradeMode,
      stockCode,
      stockName,
      posOrderNo || orderNo,
      qty,
      price,
      amount,
      buyFee,
      tradeId,
      highestPrice ?? price,
      buyDate,
      resolvedOrigin,
      buyReason
    );

    return {
      tradeId,
      positionId: posRes.lastInsertRowid,
    };
  });
}

/**
 * [Antigravity-Comment]
 * 매도 청산 시 `bot_positions`(status='CLOSED')와 `trades`(status='CLOSED')를 갱신하고 매도 근거(`sell_reason`)를 영속화합니다.
 *
 * [정합성 보정 로직]
 * - `positionId`가 존재하면 먼저 `bot_positions`의 스냅샷(`bot_id`, `origin_bot_id`, `qty`, `avg_buy_price`, `buy_amount`)을 읽어 둔 뒤
 *   포지션을 `CLOSED`로 마감합니다.
 * - 추가 매수(물타기)나 봇 이관/대사로 포지션 수량·평단·담당 봇이 최초 `trades` 레코드와 달라졌을 수 있으므로,
 *   `posSnapshot` 값이 양수(> 0)인 경우 `trades`의 매수 측 컬럼(`buy_price`, `buy_qty`, `buy_amount`, `bot_id`)도 함께 동기화합니다.
 *
 * @param {object} db - better-sqlite3 DB 인스턴스
 * @param {object} params - 매도 청산 원장 파라미터
 */
export function closeTradeAndPosition(db, {
  positionId = null,
  tradeId = null,
  sellOrderNo,
  sellPrice,
  sellQty,
  sellAmount,
  sellDate = new Date().toISOString(),
  feeAndTax = 0,
  profitKrw = 0,
  profitPct = 0,
  sellReason = null,
  allowPartial = false,
}) {
  return runAtomic(db, () => {
    let posSnapshot = null;
    if (positionId) {
      try {
        posSnapshot = db.prepare(
          'SELECT bot_id, trade_mode, stock_code, stock_name, order_no, origin_bot_id, qty, avg_buy_price, buy_amount, buy_fee, buy_reason, created_at FROM bot_positions WHERE id = ?'
        ).get(positionId) || null;
      } catch (_) {}

      const posQty = Number(posSnapshot?.qty || 0);
      const numSellQty = Number(sellQty);
      if (posSnapshot && posQty > 0 && Number.isFinite(numSellQty)) {
        if (numSellQty <= 0 || numSellQty > posQty + 1e-6) {
          throw new Error(`유효하지 않은 매도 수량(sellQty=${numSellQty}, posQty=${posQty})`);
        }
        const remainingQty = Number((posQty - numSellQty).toFixed(6));
        if (remainingQty > 1e-6 && !allowPartial) {
          throw new Error(`부분 청산 미허용(allowPartial=false) 상태에서 잔량(${remainingQty})이 남는 매도 수량(sellQty=${numSellQty}, posQty=${posQty})은 거부됩니다.`);
        }
        if (remainingQty > 1e-6 && allowPartial) {
          const soldRatio = numSellQty / posQty;
          const soldBuyAmt = Math.round(Number(posSnapshot.buy_amount || 0) * soldRatio);
          const remBuyAmt = Math.max(0, Math.round(Number(posSnapshot.buy_amount || 0) - soldBuyAmt));
          // 청산분에서 반올림한 수수료를 빼야 양쪽에 같은 1원이 중복되지 않는다.
          const buyFee = Number(posSnapshot.buy_fee || 0);
          const remBuyFee = buyFee - Math.round(buyFee * soldRatio);
          // 잔량 포지션은 OPEN 유지
          db.prepare(`
            UPDATE bot_positions
            SET qty = ?, buy_amount = ?, buy_fee = ?
            WHERE id = ?
          `).run(remainingQty, remBuyAmt, remBuyFee, positionId);
          // 분할 청산분은 별도 CLOSED trade 레코드로 기록
          db.prepare(`
            INSERT INTO trades (
              bot_id, trade_mode, stock_code, stock_name, buy_order_no,
              buy_price, buy_qty, buy_amount, buy_date,
              sell_order_no, sell_price, sell_qty, sell_amount, sell_date,
              fee_and_tax, profit_krw, profit_pct, status, origin_bot_id, buy_reason, sell_reason, algo_version, strategy_entry
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLOSED', ?, ?, ?, (SELECT algo_version FROM trades WHERE id=?), (SELECT strategy_entry FROM trades WHERE id=?))
          `).run(
            posSnapshot.bot_id,
            posSnapshot.trade_mode || 'REAL',
            posSnapshot.stock_code,
            posSnapshot.stock_name,
            posSnapshot.order_no || null,
            Number(posSnapshot.avg_buy_price || 0),
            numSellQty,
            soldBuyAmt,
            posSnapshot.created_at || sellDate,
            sellOrderNo,
            sellPrice,
            numSellQty,
            sellAmount,
            sellDate,
            feeAndTax,
            profitKrw,
            profitPct,
            posSnapshot.origin_bot_id || posSnapshot.bot_id,
            posSnapshot.buy_reason || null,
            sellReason, tradeId, tradeId
          );
          // 기존 HOLDING trade 수량/매수금도 잔량으로 동기화
          if (tradeId) {
            db.prepare(`
              UPDATE trades
              SET buy_qty = ?, buy_amount = ?, fee_and_tax = ?
              WHERE id = ? AND status = 'HOLDING'
            `).run(remainingQty, remBuyAmt, remBuyFee, tradeId);
          }
          return { partial: true, remainingQty };
        }
      }

      db.prepare(`
        UPDATE bot_positions
        SET status = 'CLOSED', closed_at = ?
        WHERE id = ?
      `).run(sellDate, positionId);
    }

    if (tradeId) {
      if (posSnapshot) {
        // [Antigravity-Comment] 포지션 스냅샷이 유효(>0)하면 물타기/이관으로 변경된 평단·수량·봇 ID까지 원장(trades)에 일치시켜 손익 왜곡 방지
        db.prepare(`
          UPDATE trades
          SET bot_id = COALESCE(?, bot_id),
              origin_bot_id = COALESCE(origin_bot_id, ?),
              buy_price = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE buy_price END,
              buy_qty = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE buy_qty END,
              buy_amount = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE buy_amount END,
              sell_order_no = ?,
              sell_price = ?,
              sell_qty = ?,
              sell_amount = ?,
              sell_date = ?,
              fee_and_tax = ?,
              profit_krw = ?,
              profit_pct = ?,
              sell_reason = ?,
              status = 'CLOSED'
          WHERE id = ?
        `).run(
          posSnapshot.bot_id || null,
          posSnapshot.origin_bot_id || null,
          Number(posSnapshot.avg_buy_price || 0),
          Number(posSnapshot.avg_buy_price || 0),
          Number(posSnapshot.qty || 0),
          Number(posSnapshot.qty || 0),
          Number(posSnapshot.buy_amount || 0),
          Number(posSnapshot.buy_amount || 0),
          sellOrderNo,
          sellPrice,
          sellQty,
          sellAmount,
          sellDate,
          feeAndTax,
          profitKrw,
          profitPct,
          sellReason,
          tradeId
        );
      } else {
        db.prepare(`
          UPDATE trades
          SET sell_order_no = ?,
              sell_price = ?,
              sell_qty = ?,
              sell_amount = ?,
              sell_date = ?,
              fee_and_tax = ?,
              profit_krw = ?,
              profit_pct = ?,
              sell_reason = ?,
              status = 'CLOSED'
          WHERE id = ?
        `).run(
          sellOrderNo,
          sellPrice,
          sellQty,
          sellAmount,
          sellDate,
          feeAndTax,
          profitKrw,
          profitPct,
          sellReason,
          tradeId
        );
      }
    }
    return { partial: false, remainingQty: 0 };
  });
}

// 잔고 감소와 대사 체결량이 일치하는 미반영 매도만 복원한다. 호출자가 트랜잭션을 제공한다.
export function recoverPartialSell(db, pos, remaining, usdRate) {
  const sold = Number(pos.qty) - Number(remaining);
  if (!(sold > 0 && remaining > 0 && pos.trade_id)) return false;
  const intent = db.prepare(`
    SELECT i.* FROM order_intents i
    WHERE i.bot_id = ? AND i.symbol = ? AND i.side = 'SELL' AND i.status = 'CONFIRMED'
      AND i.created_at >= ? AND ABS(i.filled_qty - ?) < 0.0000005
      AND NOT EXISTS (SELECT 1 FROM trades t
        WHERE t.sell_order_no = i.broker_order_id OR t.sell_order_no = i.client_order_id)
    ORDER BY i.id DESC LIMIT 1
  `).get(pos.bot_id, pos.stock_code, pos.created_at, sold);
  if (!intent) return false;
  const rate = intent.market === 'US' ? Number(usdRate) : 1;
  const sellPrice = Math.round(Number(intent.avg_fill_price) * rate);
  // 가격이 확인되기 전에는 일반 수량 보정으로 거래 이력을 소실하지 않는다.
  if (!(sellPrice > 0 && Number.isFinite(sellPrice))) return true;
  const sellQty = Number(intent.filled_qty);
  const ratio = sellQty / Number(pos.qty);
  const cost = Math.round(Number(pos.buy_amount) * ratio);
  const sellAmount = Math.round(sellPrice * sellQty);
  const { totalSellCosts } = calculateOrderSellCosts(sellAmount, pos.stock_code, intent.market);
  const feeAndTax = totalSellCosts + Math.round(Number(pos.buy_fee || 0) * ratio);
  const profitKrw = sellAmount - cost - feeAndTax;
  closeTradeAndPosition(db, {
    positionId: pos.id, tradeId: pos.trade_id, allowPartial: true,
    sellOrderNo: intent.broker_order_id || intent.client_order_id,
    sellPrice, sellQty, sellAmount, sellDate: intent.updated_at, feeAndTax, profitKrw,
    profitPct: cost > 0 ? Number((profitKrw * 100 / cost).toFixed(2)) : 0,
    sellReason: '[원장복원] 부분 매도 체결 확인',
  });
  return true;
}
