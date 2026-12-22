import { freshQuote, quoteTime, virtualSessionOpen } from '../common/quote_safety.mjs';
import { evaluatePureQuantExit } from '../common/quant_algorithms.mjs';
import { calculateOrderSellCosts } from '../common/trade_ledger.mjs';
import { APP_VERSION } from '../config/version.mjs';

const MIN = 60000;
const number = x => x != null && Number.isFinite(Number(x)) ? Number(x) : null;
const positive = x => number(x) > 0 ? Number(x) : null;
const lastCleanup = new WeakMap();

// 정규장에 수신한 시세의 분별 OHLC. 거래량은 당일 누적값이며 추정 VWAP은 저장하지 않는다.
export function recordMinutes(db, quotes, now = Date.now()) {
  const rows = new Map();
  for (const q of quotes) {
    const ms = quoteTime(q.fetchedAt);
    const price = positive(q.current_price);
    if (q.isSyntheticCandles || !price || !q.code || !['KR','US'].includes(q.market) || !Number.isFinite(ms) || !freshQuote(q, q.market, now)
        || !virtualSessionOpen(q.market, 'SELL', ms) || !virtualSessionOpen(q.market, 'SELL', now)) continue;
    const key = q.market + '/' + q.code;
    if (rows.get(key)?.[3] >= ms) continue;
    rows.set(key, [q.market,q.code,Math.floor(ms/MIN)*MIN,ms,price,price,price,price,
      positive(q.volume),q.isVwapApproximate ? null : positive(q.vwap),positive(q.bidPrice1),
      positive(q.atr_pct),number(q.stochK),number(q.stochD)]);
  }
  if (!rows.size) return;
  const values = [...rows.values()];
  const tuples = values.map(row => '(' + row.map(() => '?').join(',') + ')').join(',');
  db.prepare(`INSERT INTO intraday_minutes
    (market,symbol,minute_ms,observed_ms,open,high,low,close,cumulative_volume,vwap,bid,atr_pct,stoch_k,stoch_d)
    VALUES ${tuples} ON CONFLICT(market,symbol,minute_ms) DO UPDATE SET
    high=CASE WHEN excluded.high>intraday_minutes.high THEN excluded.high ELSE intraday_minutes.high END,
    low=CASE WHEN excluded.low<intraday_minutes.low THEN excluded.low ELSE intraday_minutes.low END,
    close=excluded.close,observed_ms=excluded.observed_ms,cumulative_volume=excluded.cumulative_volume,
    vwap=excluded.vwap,bid=excluded.bid,atr_pct=excluded.atr_pct,stoch_k=excluded.stoch_k,stoch_d=excluded.stoch_d,
    samples=intraday_minutes.samples+1 WHERE excluded.observed_ms>intraday_minutes.observed_ms`).run(...values.flat());
  if (now - (lastCleanup.get(db) ?? 0) >= 3600000) {
    const cutoff = now - 30 * 86400000;
    db.prepare('DELETE FROM intraday_minutes WHERE minute_ms<?').run(cutoff);
    db.prepare('DELETE FROM vwap_exit_context WHERE observed_ms<?').run(cutoff);
    lastCleanup.set(db,now);
  }
}

// 청산 확정 뒤 분석에 필요한 값만 보존한다. 주문 또는 잔고를 변경하지 않는다.
export function captureVwapExit(db,bot,pos,quote,ms) {
  const {bot_id,strategy_type,config_json,stop_loss_pct,take_profit_pct} = bot;
  const {avg_buy_price,highest_price,created_at,stock_code} = pos;
  const context = {
    version:APP_VERSION, bot:{bot_id,strategy_type,config_json,stop_loss_pct,take_profit_pct},
    pos:{avg_buy_price,highest_price:Math.max(highest_price || 0,quote.current_price),created_at,stock_code},
    price:quote.current_price, vwap:quote.vwap,
  };
  db.prepare(`INSERT INTO vwap_exit_context(trade_id,observed_ms,context_json) VALUES (?,?,?)
    ON CONFLICT(trade_id) DO NOTHING`).run(pos.trade_id,ms,JSON.stringify(context));
}

function alternativeExit(t,market,bars,context) {
  const {bot,pos,price,vwap,version} = context;
  if (!(price > 0 && vwap > 0 && t.sell_qty > 0 && t.sell_amount > 0)) return null;
  if (price < vwap * 0.994) return {price:Number(t.sell_price),pnl:Number(t.profit_krw),delta:0,reason:'동일 시점',version};
  const sold = Date.parse(t.sell_date);
  let minute = Math.floor(sold/MIN)*MIN;
  const oldCosts = calculateOrderSellCosts(t.sell_amount,t.stock_code,market).totalSellCosts;
  for (const b of bars) {
    if (Number(b.minute_ms) === minute) continue;
    minute += MIN;
    if (Number(b.minute_ms) !== minute || !(b.vwap > 0)) return null;
    const nowMs = Number(b.observed_ms);
    if (!virtualSessionOpen(market,'SELL',nowMs,!Number.isInteger(Number(t.sell_qty)))) return null;
    const quote = {market,current_price:b.close,vwap:b.vwap,atr_pct:b.atr_pct,stochK:b.stoch_k,stochD:b.stoch_d};
    const result = evaluatePureQuantExit(bot,pos,quote,{nowMs,adaptiveAtrStop:true,vwapExitPct:0.6});
    pos.highest_price = result.highestPrice;
    if (!result.shouldExit && nowMs < sold + 30*MIN) continue;
    const fill = Number(b.bid ?? b.close);
    const amount = fill * Number(t.sell_qty);
    const newCosts = calculateOrderSellCosts(amount,t.stock_code,market).totalSellCosts;
    const delta = amount - Number(t.sell_amount) + oldCosts - newCosts;
    return {price:fill,delta,pnl:Number(t.profit_krw)+delta,version,
      reason:result.shouldExit ? result.reason.split(']')[0].slice(1) : '30분 평가', observedAt:nowMs};
  }
  return null;
}

export function reviewExit(db,t,market,cutoff) {
  const sold = Date.parse(t.sell_date);
  const soldMin = Math.floor(sold/MIN)*MIN;
  const maxBarMin = Math.ceil((sold + 30*MIN)/MIN)*MIN;
  const bars = db.prepare(`SELECT * FROM intraday_minutes WHERE market=? AND symbol=?
    AND minute_ms>=? AND minute_ms<=? AND observed_ms>? AND observed_ms<? ORDER BY minute_ms`)
    .all(market,t.stock_code,soldMin,maxBarMin,sold,cutoff);
  const prices = [5,15,30].map(n => {
    const target = sold + n*MIN;
    const maxMin = Math.ceil(target/MIN)*MIN;
    return bars.find(b => Number(b.observed_ms) >= target && Number(b.minute_ms) <= maxMin)?.close ?? null;
  });
  const paired = t.trade_mode==='VIRTUAL' && t.bot_id==='bot_08_stoch_vwap_scalp' && t.sell_reason?.startsWith('[VWAP이탈청산]');
  const row = paired && db.prepare('SELECT context_json FROM vwap_exit_context WHERE trade_id=?').get(t.id);
  return {id:t.id,bot:t.bot_id,mode:t.trade_mode,code:t.stock_code,market,sold,price:Number(t.sell_price),
    pnl:Number(t.profit_krw),prices,paired,alternative:row ? alternativeExit(t,market,bars,JSON.parse(row.context_json)) : null};
}
