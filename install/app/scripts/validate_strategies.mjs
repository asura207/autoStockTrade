// Node 22+, 저장된 일봉만 읽는 시장별 순차 검증. 브로커 연결과 DB 초기화를 하지 않는다.
import { DatabaseSync } from 'node:sqlite';
import { VirtualPaperTradingEngine } from '../backend/common/virtual_engine.mjs';
import { isUsSymbol } from '../backend/common/trade_ledger.mjs';
import { APP_VERSION } from '../backend/config/version.mjs';

const db = new DatabaseSync(process.argv[2] || 'data/auto_stock_trade.db', { readOnly: true });
const engine = new VirtualPaperTradingEngine(() => db);
const bots = db.prepare('SELECT * FROM bots ORDER BY bot_id').all();
const dates = db.prepare("SELECT DISTINCT symbol,candle_date FROM ohlcv_candles WHERE timeframe='1d' ORDER BY candle_date DESC").all();
const results = [];
for (const market of ['KR', 'US']) {
  const days = [...new Set(dates.filter(row => isUsSymbol(row.symbol) === (market === 'US')).map(row => row.candle_date))];
  for (const offset of [30, 20, 10, 0]) {
    for (const bot of bots) {
      const row = { market, bot: bot.bot_id, through: days[offset] };
      results.push(row);
      if (!row.through) { row.excluded = '일봉 없음'; continue; }
      if (['VWAP_STOCH_SCALP', 'JACK_KELLOGG_VWAP'].includes(bot.strategy_type)) {
        row.excluded = '장중 VWAP 필요';
        continue;
      }
      if (market === 'US' && bot.strategy_type === 'DUAL_MOMENTUM') {
        row.excluded = '국내 투자자 수급 필요';
        continue;
      }
      const config = ['MEAN_REVERSION','ENVELOPE_REVERSAL'].includes(bot.strategy_type)
        ? { downtrend_bars: 3 } : { loss_exit_pct: 0.8 };
      const result = await engine.runWalkForwardBacktest({
        botId: bot.bot_id, trainDays: 10, testDays: 10, throughDate: row.through, market,
        seedCapital: 10000000, configOverride: { config_json: config },
      });
      const { test, baseline } = result;
      Object.assign(row, { symbols: result.symbols.length, start: test.equityCurve[0].date,
        trainTrades: result.train.totalTrades, testTrades: test.totalTrades, pnl: test.profitKrw,
        basePnl: baseline.test.profitKrw, costs: test.executionCostsKrw, insufficient: result.insufficient });
    }
  }
}
db.close();
console.log(JSON.stringify({ version: APP_VERSION, results }, null, 2));
