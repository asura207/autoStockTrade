import { evaluatePureQuantAlgorithm } from './quant_algorithms.mjs';
import { APP_VERSION } from '../config/version.mjs';
import { isUsSymbol } from './trade_ledger.mjs';
import { marketDate } from './quote_safety.mjs';

const limits = { reentry_min: 1440, loss_exit_pct: 20, downtrend_bars: 20, max_hold_min: 10080,
  loss_streak_limit: 50, daily_entry_limit: 100 };
export const controlKeys = Object.keys(limits);

export function validateControls(input, allowed) {
  function validate(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('전략 설정 객체 필요');
    for (const [key, value] of Object.entries(obj)) {
      if (!allowed.has(key) || key === 'markets') throw new Error(`허용되지 않은 config_json 키: ${key}`);
      if (Object.hasOwn(limits, key) && (!Number.isFinite(value) || value < 0 || value > limits[key] ||
          (key !== 'loss_exit_pct' && !Number.isInteger(value)))) throw new Error(`전략 설정 범위 오류: ${key}`);
    }
  }
  const { markets = {}, ...common } = input;
  validate(common);
  if (!markets || typeof markets !== 'object' || Array.isArray(markets)) throw new Error('시장 설정 오류');
  for (const [market, fields] of Object.entries(markets)) {
    if (!['KR', 'US'].includes(market)) throw new Error('시장 설정 오류');
    validate(fields);
    if (!Object.values(fields).every(Number.isFinite)) throw new Error('시장별 파라미터는 숫자만 허용');
  }
}

// 매수일의 현지 거래일 기준. 분할 청산 행은 동일 매수로 묶는다.
export function entryLimits(db, botId, mode, now, configs) {
  const blocked = new Map();
  // 청산 시점 기준으로 전일 매수분도 포함한다. 기존 위험관리 대기는 별도로 유지한다.
  const maxWait = Math.max(0, ...Object.values(configs).map(c => c.reentry_min || 0));
  if (maxWait > 0 && maxWait <= limits.reentry_min) {
    const exits = db.prepare(`SELECT stock_code,sell_date FROM trades
      WHERE bot_id=? AND trade_mode=? AND status='CLOSED' AND sell_date>? AND sell_date<=?`)
      .all(botId, mode, new Date(now - maxWait * 60000).toISOString(), new Date(now).toISOString());
    for (const { stock_code: code, sell_date } of exits) {
      const wait = configs[isUsSymbol(code) ? 'US' : 'KR']?.reentry_min;
      if (now - Date.parse(sell_date) < wait * 60000) blocked.set(code, '재진입 대기');
    }
  }
  if (!Object.values(configs).some(c => c.daily_entry_limit > 0 || c.loss_streak_limit > 0)) return blocked;
  const rows = db.prepare(`SELECT stock_code,buy_date,buy_order_no,status,profit_krw,sell_date
    FROM trades WHERE bot_id=? AND trade_mode=? AND buy_date>=? ORDER BY sell_date DESC`)
    .all(botId, mode, new Date(now - 26 * 3600000).toISOString());
  const byCode = new Map();
  for (const row of rows) {
    const code = row.stock_code;
    const market = isUsSymbol(code) ? 'US' : 'KR';
    const ms = Date.parse(row.buy_date);
    if (!(ms <= now) || marketDate(market, ms) !== marketDate(market, now)) continue;
    if (!byCode.has(code)) byCode.set(code, new Map());
    const trades = byCode.get(code);
    const id = row.buy_order_no || row.buy_date;
    const t = trades.get(id) || { pnl: 0, closed: true };
    t.pnl += Number(row.profit_krw);
    t.closed &&= row.status === 'CLOSED';
    trades.set(id, t);
  }
  for (const [code, trades] of byCode) {
    const cfg = configs[isUsSymbol(code) ? 'US' : 'KR'];
    let streak = 0;
    for (const t of trades.values()) {
      if (!t.closed || !(t.pnl < 0)) break;
      streak++;
    }
    if (cfg.daily_entry_limit > 0 && trades.size >= cfg.daily_entry_limit) blocked.set(code, '일일 진입 한도');
    if (cfg.loss_streak_limit > 0 && streak >= cfg.loss_streak_limit) blocked.set(code, '당일 연속 손실');
  }
  return blocked;
}

export function signalBatch(db, bot, mode, now) {
  const counts = new Map();
  const conditions = new Map();
  return {
    evaluate(stock, marketBreadth) {
      const market = isUsSymbol(stock.code, stock.market) ? 'US' : 'KR';
      const result = evaluatePureQuantAlgorithm(bot, stock, {
        marketBreadth,
        onCondition(name, passed) {
          // 원천 거래량·가격이 없고 당일 실봉도 아직 없는 시간외 표본만 별도 집계한다.
          if (passed === null && market === 'US' && stock.usSessionAtQuote &&
              stock.usSessionAtQuote !== 'US_REGULAR' &&
              ['최소 거래대금', '시가 자료', '고가 자료', '저가 자료'].includes(name) &&
              (stock.isSyntheticCandles || String(stock.lastBarDate || '').replaceAll('-', '') !== marketDate('US', now))) {
            name = '시간외 일봉 대기 · ' + name;
          }
          const key = market + name;
          const row = conditions.get(key) || { market, name, evaluated: 0, passed: 0, missing: 0 };
          if (passed === null) row.missing++;
          else {
            row.evaluated++;
            if (passed) row.passed++;
          }
          conditions.set(key, row);
        },
      });
      this.add(stock, result.shouldBuy ? 'BUY' : result.reason);
      return result;
    },
    add(stock, reason) {
      const market = isUsSymbol(stock.code, stock.market) ? 'US' : 'KR';
      // 가격·시각 등 매 틱 달라지는 수치는 통계 키에서 제외한다.
      reason = reason.replace(/\([^)]*\)/g, '').replace(/[0-9.,]+/g, '#').trim();
      const key = market + reason;
      const row = counts.get(key) || { market, reason, count: 0 };
      row.count++;
      counts.set(key, row);
    },
    flush() {
      if (!counts.size) return;
      const rows = [...counts.values()];
      const params = rows.flatMap(r => [marketDate(r.market, now), APP_VERSION, bot.bot_id, mode, r.market, r.reason, r.count]);
      try {
        db.prepare(`INSERT INTO strategy_signals (trade_day,algo_version,bot_id,trade_mode,market,reason,hits)
          VALUES ${rows.map(() => '(?,?,?,?,?,?,?)').join(',')}
          ON CONFLICT (trade_day,algo_version,bot_id,trade_mode,market,reason)
          DO UPDATE SET hits=strategy_signals.hits+excluded.hits`).run(...params);
        counts.clear();
      } catch (e) { console.warn('[전략 통계 저장 실패]', e.message); }
      if (!conditions.size) return;
      const details = [...conditions.values()];
      try {
        db.prepare(`INSERT INTO strategy_conditions
          (trade_day,algo_version,bot_id,trade_mode,market,condition_name,evaluated,passed,missing)
          VALUES ${details.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')}
          ON CONFLICT (trade_day,algo_version,bot_id,trade_mode,market,condition_name)
          DO UPDATE SET evaluated=strategy_conditions.evaluated+excluded.evaluated,
            passed=strategy_conditions.passed+excluded.passed,
            missing=strategy_conditions.missing+excluded.missing`)
          .run(...details.flatMap(r => [marketDate(r.market, now), APP_VERSION, bot.bot_id, mode,
            r.market, r.name, r.evaluated, r.passed, r.missing]));
        conditions.clear();
      } catch (e) { console.warn('[진입 조건 통계 저장 실패]', e.message); }
    },
  };
}

export function strategyStats(db) {
  return {
    version: APP_VERSION,
    conditions: db.prepare(`SELECT *, evaluated-passed AS failed FROM strategy_conditions
      WHERE trade_day IN (SELECT DISTINCT trade_day FROM strategy_conditions ORDER BY trade_day DESC LIMIT 7)
      ORDER BY trade_day DESC, algo_version DESC, trade_mode, market, bot_id, condition_name`).all()
      .map(row => ({ ...row, failure_pct: row.evaluated ? 100 * row.failed / row.evaluated : null })),
    signals: db.prepare('SELECT * FROM strategy_signals ORDER BY trade_day DESC, hits DESC LIMIT 3000').all(),
    performance: db.prepare(`SELECT COALESCE(algo_version,'legacy') AS version, bot_id, trade_mode,
      COUNT(*) AS trades, SUM(profit_krw) AS net_krw, SUM(CASE WHEN profit_krw>0 THEN 1 ELSE 0 END) AS wins
      FROM trades WHERE status='CLOSED' GROUP BY algo_version,bot_id,trade_mode`).all(),
  };
}

export function qualifiedBots(db, now) {
  const rows = db.prepare(`SELECT bot_id, COUNT(*) AS samples, SUM(profit_krw) AS net
    FROM trades WHERE trade_mode='VIRTUAL' AND status='CLOSED' AND algo_version=?
      AND strategy_entry=1 AND sell_date>=? AND sell_date<=?
    GROUP BY bot_id HAVING COUNT(*)>=5 AND SUM(profit_krw)>0`)
    .all(APP_VERSION, new Date(now - 7 * 86400000).toISOString(), new Date(now).toISOString());
  return new Map(rows.map(row => [row.bot_id, Number(row.net)]));
}
