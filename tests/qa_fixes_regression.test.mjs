import './random_gate_env.mjs';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb, migrateAndSeedTenBots } = await import('../backend/db/index.mjs');
const {
  calcWilderRSI,
  enrichStockWithIndicators,
  generateSyntheticCandles,
} = await import('../backend/common/indicator_calculator.mjs');
const { evaluatePureQuantAlgorithm } = await import('../backend/common/quant_algorithms.mjs');
const { VirtualPaperTradingEngine } = await import('../backend/common/virtual_engine.mjs');
const { NewsService } = await import('../backend/common/news_service.mjs');
const { TradeService, pythonBridge } = await import('../backend/services/trade_service.mjs');
const { BudgetService } = await import('../backend/services/budget_service.mjs');
const { kiwoomClient, tossClient } = await import('../backend/services/market_service.mjs');
const {
  runRealTradingTrackWithSoftRouting,
  clearRealOrderCooldownsForTest,
} = await import('../backend/services/scheduler_service.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { createSignedSessionToken, getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');

const db = await initDatabase();

function resetState() {
  clearRealOrderCooldownsForTest();
  db.prepare('DELETE FROM bot_positions').run();
  db.prepare('DELETE FROM trades').run();
  db.prepare('UPDATE bots SET is_real_selected = 0, is_real_running = 0, real_allocated_capital = 0, real_available_krw = 0, real_status_msg = NULL').run();
  db.prepare("UPDATE market_regime_filter SET kr_recommended_action = 'NORMAL', us_recommended_action = 'NORMAL', recommended_action = 'NORMAL', kr_risk_alert = 0, us_risk_alert = 0, kr_position_size_multiplier = 1.0, us_position_size_multiplier = 1.0, position_size_multiplier = 1.0, kr_blacklist_tickers_json = '[]', us_blacklist_tickers_json = '[]', blacklist_tickers_json = '[]' WHERE id = 1").run();
}

test('QA-1. Indicator NaN/Infinity/0-price/flat-price defense', () => {
  // Flat closes -> RSI must be neutral 50, not 100
  const flatCloses = Array.from({ length: 30 }, () => 50000);
  assert.equal(calcWilderRSI(flatCloses, 14), 50);

  // Corrupted / NaN / zero candles & stock must never emit NaN or Infinity
  const badCandles = Array.from({ length: 25 }, (_, i) => ({
    open: i % 5 === 0 ? NaN : 10000,
    high: i % 4 === 0 ? undefined : 10200,
    low: i % 3 === 0 ? null : 9800,
    close: i === 5 ? 0 : (i === 6 ? NaN : 10000),
    volume: i === 2 ? NaN : 50000,
  }));
  const enriched = enrichStockWithIndicators(
    { code: '005930', current_price: NaN, change_pct: undefined, volume: NaN },
    badCandles
  );

  for (const [k, v] of Object.entries(enriched)) {
    if (typeof v === 'number') {
      assert.equal(Number.isFinite(v), true, `Field ${k} must be finite, got ${v}`);
    }
  }
  const syn = generateSyntheticCandles(NaN, Infinity, 60);
  assert.equal(syn.length, 60);
  assert.ok(syn.every((c) => Number.isFinite(c.close) && c.close > 0 && c.high >= c.low));
});

test('QA-2. Dynamic config_json parameter binding for MEAN_REVERSION, SUPERTREND, KELTNER_SQUEEZE', () => {
  const candles = generateSyntheticCandles(100000, 1.5, 60);
  const base = enrichStockWithIndicators(
    {
      code: '005930',
      name: '삼성전자',
      market: 'KR',
      isMock: false,
      current_price: 100000,
      price: 100000,
      open: 99000,
      high: 100500,
      low: 98500,
      change_pct: 1.5,
      volume_ratio: 2.5,
      candles,
    },
    candles
  );

  // MEAN_REVERSION: bb_std=0.5 (wider band near MA) vs bb_std=4.0 (far lower band)
  const bbBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_03_bb_rsi_reversion'").get();
  const bbStock = {
    ...base,
    ma20: 100000,
    std20: 1000,
    bbLower: 98000, // precomputed 2.0 sigma
    low: 99200,
    open: 99300,
    current_price: 99600,
    price: 99600,
    rsi14: 28,
  };
  const bbTight = evaluatePureQuantAlgorithm({ ...bbBot, config_json: JSON.stringify({ bb_period: 20, bb_std: 0.5, rsi_low: 30 }) }, bbStock);
  const bbWide = evaluatePureQuantAlgorithm({ ...bbBot, config_json: JSON.stringify({ bb_period: 20, bb_std: 4.0, rsi_low: 30 }) }, bbStock);
  assert.equal(bbTight.shouldBuy, true, 'bb_std=0.5 (bbLower=99500) must trigger when low=99200 & close=99600');
  assert.equal(bbWide.shouldBuy, false, 'bb_std=4.0 (bbLower=96000) must not trigger when low=99200');

  // SUPERTREND: min_adx=35 must NOT be silently clamped to 22; multiplier must shift supertrendUpper
  const stBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_05_supertrend_atr'").get();
  const stStock = {
    ...base,
    candles: null,
    ma20: 95000,
    open: 99000,
    high: 101000,
    low: 99000,
    current_price: 101200,
    price: 101200,
    atr: 2000,
    supertrendUpper: 100500,
    adx: 28,
  };
  const stPass = evaluatePureQuantAlgorithm({ ...stBot, config_json: JSON.stringify({ atr_period: 10, multiplier: 2.0, min_adx: 25 }) }, stStock);
  const stBlockedAdx = evaluatePureQuantAlgorithm({ ...stBot, config_json: JSON.stringify({ atr_period: 10, multiplier: 2.0, min_adx: 35 }) }, stStock);
  const stBlockedMult = evaluatePureQuantAlgorithm({ ...stBot, config_json: JSON.stringify({ atr_period: 10, multiplier: 5.0, min_adx: 25 }) }, stStock);
  assert.equal(stPass.shouldBuy, true);
  assert.equal(stBlockedAdx.shouldBuy, false, 'min_adx=35 must block when adx=28');
  assert.equal(stBlockedMult.shouldBuy, false, 'multiplier=5.0 must raise supertrendUpper above current_price');

  // KELTNER_SQUEEZE: atr_mult must shift kcUpper
  const kcBot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_09_keltner_squeeze'").get();
  const kcStock = {
    ...base,
    ema20: 100000,
    atr: 1000,
    kcUpper: 101500,
    bbUpper: 101200,
    wasSqueezed: true,
    macdHistogram: 5,
    volume_ratio: 2.0,
    current_price: 101800,
    price: 101800,
  };
  const kcLowMult = evaluatePureQuantAlgorithm({ ...kcBot, config_json: JSON.stringify({ ema_period: 20, atr_mult: 1.0 }) }, kcStock);
  const kcHighMult = evaluatePureQuantAlgorithm({ ...kcBot, config_json: JSON.stringify({ ema_period: 20, atr_mult: 3.0 }) }, kcStock);
  assert.equal(kcLowMult.shouldBuy, true);
  assert.equal(kcHighMult.shouldBuy, false, 'atr_mult=3.0 (kcUpper=103000) must block breakout at 101800');
});

test('QA-3. migrateAndSeedTenBots preserves user-tuned config_json & normalizes stop_loss_pct to negative', () => {
  const customCfg = JSON.stringify({ k_factor: 0.75, vol_surge_ratio: 3.5 });
  db.prepare(`
    UPDATE bots
    SET stop_loss_pct = 2.8, take_profit_pct = 9.5, config_json = ?
    WHERE bot_id = 'bot_01_volatility_breakout'
  `).run(customCfg);

  migrateAndSeedTenBots(db);

  const bot01 = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
  assert.equal(bot01.config_json, customCfg, 'Restart seed must NOT wipe user config_json');
  assert.equal(bot01.take_profit_pct, 9.5, 'Restart seed must NOT wipe user take_profit_pct');
  assert.equal(bot01.stop_loss_pct, -2.8, 'Positive legacy stop_loss_pct must normalize to negative');

  // Restore default for clean test DB
  db.prepare(`
    UPDATE bots
    SET stop_loss_pct = -2.0, take_profit_pct = 4.0, config_json = '{"k_factor":0.5,"vol_surge_ratio":2.0}'
    WHERE bot_id = 'bot_01_volatility_breakout'
  `).run();
});

test('QA-4. US_FRACTIONAL closed-market does NOT block KR_UNIT fallback & compound profit/zero-loss budget works', async () => {
  resetState();
  const origExec = pythonBridge.executeOrder.bind(pythonBridge);
  const origGetMinFrac = tossClient.getMinFractionalOrderBudgetKrw.bind(tossClient);
  const origGetFxRate = tossClient.getExchangeRate.bind(tossClient);
  const calls = [];
  tossClient.getExchangeRate = async () => 1345;
  tossClient.getMinFractionalOrderBudgetKrw = async () => 1345;
  pythonBridge.executeOrder = async (req) => {
    calls.push(req);
    return { success: true, orderId: `ORD_${calls.length}`, filledQty: Number(req.quantity || req.qty || 1), executionPrice: 110000 };
  };

  try {
    const bot1 = 'bot_01_volatility_breakout';
    // Live DB pattern: US_FRACTIONAL listed BEFORE KR_UNIT, while US market is CLOSED and KR REGULAR is OPEN
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"US_UNIT\",\"US_FRACTIONAL\",\"KR_UNIT\"]')").run();
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 100000, real_available_krw = 120000 WHERE bot_id = ?").run(bot1);
    // Add +20,000 KRW realized profit so compound budget = 120,000 KRW (enough for 110,000 KRW KR stock even though allocated_capital = 100,000!)
    db.prepare(`
      INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, sell_order_no, buy_price, buy_qty, buy_amount, buy_date, sell_price, sell_qty, sell_amount, sell_date, profit_krw, profit_pct, status)
      VALUES (?, 'REAL', '000660', 'SK하이닉스', 'TORD_1', 'TORD_2', 100000, 1, 100000, '2026-11-10T01:00:00Z', 120000, 1, 120000, '2026-11-11T01:00:00Z', 20000, 20.0, 'CLOSED')
    `).run(bot1);

    const candles = generateSyntheticCandles(110000, 2.0, 60);
    const krQuote = enrichStockWithIndicators(
      {
        code: '005930',
        symbol: '005930',
        name: '삼성전자',
        market: 'KR',
        isDomestic: true,
        isMock: false,
        isSyntheticCandles: false,
        current_price: 110000,
        price: 110000,
        open: 108000,
        prev_range: 1000,
        volume_ratio: 3.0,
        rsi14: 60,
        hhmm: 1030,
      },
      candles
    );
    const usQuote = enrichStockWithIndicators(
      {
        code: 'AAPL',
        symbol: 'AAPL',
        name: '애플',
        market: 'US',
        isDomestic: false,
        isFractional: true,
        isMock: false,
        isSyntheticCandles: false,
        current_price: 300000,
        price: 300000,
        currentPriceUsd: '223.05',
        exchangeRate: 1345,
        open: 295000,
        prev_range: 1000,
        volume_ratio: 3.0,
        rsi14: 60,
      },
      candles
    );

    const res = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [usQuote, krQuote].map(q => ({ ...q, timestamp: '2026-11-19T01:30:00Z' })),
      marketStatus: { isOpen: true, phase: 'REGULAR', kr: { isOpen: true, phase: 'REGULAR' } },
      tossBal: { isMock: false, availableCash: 200000, availableUsd: 20, holdings: [] },
      usMarket: { isOpen: false, phase: 'AFTER_MARKET', isFractionalOrderable: false, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '테스트 통과' }),
      nowIso: '2026-11-19T01:30:00.000Z',
    });

    assert.equal(calls.length, 1, 'Closed US_FRACTIONAL must fall through to KR_UNIT during KR hours');
    assert.equal(calls[0].symbol, '005930', 'Must buy 110,000 KRW KR stock using 120,000 KRW compound budget');
    assert.equal(res.entryCount, 1);

    // Zero real_available_krw (exhausted by losses) must NOT fall back to remainingCap
    resetState();
    calls.length = 0;
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 200000, real_available_krw = 0 WHERE bot_id = ?").run(bot1);
    await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...krQuote, timestamp: '2026-11-19T01:31:00Z' }],
      marketStatus: { isOpen: true, phase: 'REGULAR', kr: { isOpen: true, phase: 'REGULAR' } },
      tossBal: { isMock: false, availableCash: 200000, availableUsd: 0, holdings: [] },
      usMarket: { isOpen: false, phase: 'CLOSED', isFractionalOrderable: false, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '0원 한도 검증' }),
      nowIso: '2026-11-19T01:31:00.000Z',
    });
    assert.equal(calls.length, 0, 'Bot with real_available_krw=0 must not place orders');
  } finally {
    pythonBridge.executeOrder = origExec;
    tossClient.getMinFractionalOrderBudgetKrw = origGetMinFrac;
    tossClient.getExchangeRate = origGetFxRate;
  }
});

test('QA-5. Manual REAL SELL rejects already-CLOSED or VIRTUAL positionId (duplicate live sell guard)', async () => {
  resetState();
  const bot1 = 'bot_01_volatility_breakout';
  db.prepare("UPDATE bots SET trade_mode = 'REAL', is_real_selected = 1 WHERE bot_id = ?").run(bot1);
  const closedPos = db.prepare(`
    INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, status)
    VALUES (?, 'REAL', '005930', '삼성전자', 'ORD_CLOSED', 1, 70000, 70000, 'CLOSED')
  `).run(bot1);
  const virtualPos = db.prepare(`
    INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, status)
    VALUES (?, 'VIRTUAL', '005930', '삼성전자', 'VORD_1', 1, 70000, 70000, 'OPEN')
  `).run(bot1);

  await assert.rejects(
    () => TradeService.executeManualTrade({ botId: bot1, side: 'SELL', positionId: closedPos.lastInsertRowid }),
    /미청산 실전 포지션이 없습니다/
  );
  await assert.rejects(
    () => TradeService.executeManualTrade({ botId: bot1, side: 'SELL', positionId: virtualPos.lastInsertRowid }),
    /미청산 실전 포지션이 없습니다/
  );
});

test('QA-6. VirtualEngine resetAllVirtual sets 11-bot budget (11,000,000) & calculateBotMetrics reads US tossClient.priceCache MTM', () => {
  resetState();
  const fakeToss = { priceCache: new Map([['AAPL', { data: { currentPrice: 330000 } }]]) };
  const fakeKiwoom = { priceCache: new Map(), tossClient: fakeToss };
  const ve = new VirtualPaperTradingEngine(getDb, fakeKiwoom);

  const resetRes = ve.resetAllVirtual(1000000);
  assert.equal(resetRes.count, 11);
  const virtBudget = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_total_budget'").get();
  assert.equal(virtBudget.value, '11000000');

  // Insert an OPEN US virtual position and verify MTM picks up 330,000 from tossClient.priceCache
  db.prepare(`
    INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, status)
    VALUES ('bot_01_volatility_breakout', 'VIRTUAL', 'AAPL', '애플', 'VORD_AAPL', 1, 300000, 300000, 750, 'OPEN')
  `).run();
  db.prepare("UPDATE bots SET virtual_krw = 699250 WHERE bot_id = 'bot_01_volatility_breakout'").run();

  const metrics = ve.calculateBotMetrics('bot_01_volatility_breakout');
  assert.equal(metrics.virtualTotalAssets, 699250 + 330000);
  assert.equal(metrics.unrealizedProfitKrw, 330000 - 300000 - 750);
});

test('QA-7. API health reports SQLite accurately, /api/stats honors mode param, importBackup strips gate_passcode & preserves config_json', async () => {
  resetState();
  db.prepare(`
    INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, sell_order_no, buy_price, buy_qty, buy_amount, buy_date, sell_price, sell_qty, sell_amount, sell_date, profit_krw, profit_pct, status)
    VALUES ('bot_01_volatility_breakout', 'VIRTUAL', '005930', '삼성전자', 'V_B1', 'V_S1', 70000, 2, 0, '2026-11-18T01:00:00Z', 75000, 2, 150000, '2026-11-18T02:00:00Z', 9700, 6.93, 'CLOSED')
  `).run();

  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = createSignedSessionToken(getEffectiveGatePasscode(db));
  const cookieHeader = `autoStockTrader_session=${token}`;

  try {
    const healthResp = await fetch(`${baseUrl}/api/health`);
    const healthJson = await healthResp.json();
    assert.equal(healthJson.dbType, 'sqlite');
    assert.equal(healthJson.pgConnected, false);
    assert.equal(healthJson.pgLocation, 'sqlite');

    const statsVirtResp = await fetch(`${baseUrl}/api/stats?mode=VIRTUAL&period=daily`, {
      headers: { Cookie: cookieHeader },
    });
    const statsVirt = await statsVirtResp.json();
    assert.equal(statsVirt.totalTrades, 1, '/api/stats?mode=VIRTUAL must honor mode query parameter');
    assert.equal(statsVirt.totalProfitKrw, 9700);

    // BudgetService compound profit preservation (with mocked Toss balance, zero live API calls)
    const origGetBal = tossClient.getAccountBalance.bind(tossClient);
    tossClient.getAccountBalance = async () => ({
      isMock: false,
      availableCash: 1000000,
      availableUsd: 0,
      totalCashKrw: 1000000,
      totalAssetAmount: 1000000,
      holdings: [],
    });
    try {
      db.prepare("UPDATE bots SET is_real_selected = 1 WHERE bot_id = 'bot_01_volatility_breakout'").run();
      await BudgetService.saveBudgetSettings({
        virtualTotalBudget: 11000000,
        realTotalBudget: 900000,
        botAllocations: [{ bot_id: 'bot_01_volatility_breakout', ratio: 50 }],
      });
      const b1AfterBudget = db.prepare("SELECT allocated_capital, real_allocated_capital FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get();
      // 90% of 1,000,000 = 900,000; 50% share = 450,000 (must NOT be overwritten by 50% of virtual 11,000,000)
      assert.equal(b1AfterBudget.allocated_capital, 450000, 'Selected real bot allocated_capital must not be overwritten by virtual budget');
      assert.equal(b1AfterBudget.real_allocated_capital, 450000);
    } finally {
      tossClient.getAccountBalance = origGetBal;
    }

    // importBackup must ignore gate_passcode injection and restore config_json
    const prevPass = db.prepare("SELECT value FROM system_settings WHERE key = 'gate_passcode'").get()?.value;
    const importResp = await fetch(`${baseUrl}/api/backup/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        system_settings: [{ key: 'gate_passcode', value: randomBytes(24).toString('hex') }],
        bots: [
          {
            ...db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get(),
            config_json: JSON.stringify({ k_factor: 0.65, vol_surge_ratio: 2.2 }),
          },
        ],
      }),
    });
    assert.equal(importResp.status, 200);
    const afterPass = db.prepare("SELECT value FROM system_settings WHERE key = 'gate_passcode'").get()?.value;
    assert.equal(afterPass, prevPass, 'importBackup must never overwrite gate_passcode');
    const afterCfg = db.prepare("SELECT config_json FROM bots WHERE bot_id = 'bot_01_volatility_breakout'").get()?.config_json;
    assert.ok(afterCfg.includes('0.65'), 'importBackup must restore config_json');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('QA-8. NewsService parses Naver Finance HTML & Python init_db.py respects USE_POSTGRES=false', () => {
  const ns = new NewsService(getDb);
  const sampleHtml = `
    <dl class="newsList">
      <dd class="articleSubject"><a href="/news/news_read.naver?article_id=1234&office_id=018">삼성전자 차세대 HBM4 조기 양산 돌입 전망</a></dd>
      <dd class="articleSubject"><a href="https://finance.naver.com/news/read.naver?article_id=5678">SK하이닉스 AI 메모리 수주 확대 지속</a></dd>
    </dl>
  `;
  const parsed = ns.parseNaverFinanceHtml(sampleHtml, '네이버 금융');
  assert.equal(parsed.length, 2);
  assert.ok(parsed[0].link.startsWith('https://finance.naver.com/'));

  const pyOut = execFileSync(
    'python3',
    [
      '-c',
      'import sys; sys.path.insert(0, "backend/python"); import init_db; conn = init_db.get_db_connection(":memory:"); print(type(conn).__name__); conn.close()',
    ],
    {
      env: { ...process.env, USE_POSTGRES: 'false', LOCAL_PG_PASSWORD: randomBytes(24).toString('hex') },
      encoding: 'utf8',
    }
  ).trim();
  assert.equal(pyOut, 'SqliteConnectionWrapper', 'init_db.py must honor USE_POSTGRES=false even when LOCAL_PG_PASSWORD is set');
});

test('QA-9. US candle fallback without usMetaCache, intraday RVOL sessionProgress, ENVELOPE wick rebound & NEUTRAL_BOX gate', async () => {
  const { MarketService, computeRegularSessionProgress, kiwoomClient } = await import('../backend/services/market_service.mjs');
  const { evaluateRegimeGateForNewEntry } = await import('../backend/services/ai_service.mjs');

  // 1) 정규장 경과 시간 비율(RVOL 보정 계수) 검증: 평일 장중(0.25~1.0), 장외(1.0)
  // 2026-12-01T16:45:00Z = 2026-12-01 11:45 EST (미국 정규장 135분/390분 ≈ 0.3462)
  const usMidProgress = computeRegularSessionProgress('US', Date.parse('2026-12-01T16:45:00Z'));
  assert.ok(usMidProgress > 0.34 && usMidProgress < 0.36, `Expected ~0.3462, got ${usMidProgress}`);
  // 2026-12-02T03:15:00Z = 2026-12-02 12:15 KST (국내 정규장 195분/390분 = 0.5)
  assert.equal(computeRegularSessionProgress('KR', Date.parse('2026-12-02T03:15:00Z')), 0.5);
  // 장 종료 후는 1.0
  assert.equal(computeRegularSessionProgress('KR', Date.parse('2026-12-02T09:00:00Z')), 1.0);

  // 2) usMetaCache가 비어 있어도(재기동 직후) 실캔들에서 거래량·고저·등락률을 복원하고 장중 RVOL을 보정해야 함
  if (kiwoomClient.usMetaCache) kiwoomClient.usMetaCache.delete('AMZN');
  const realUsCandles = Array.from({ length: 30 }, (_, idx) => ({
    date: new Date(Date.UTC(2026, 10, 2 + idx)).toISOString().slice(0, 10),
    currency: 'KRW',
    open: 338000,
    high: 344000,
    low: 334000,
    close: idx === 28 ? 335000 : 341000,
    volume: idx === 29 ? 21000000 : 48000000,
  }));

  const amznQuote = await MarketService.buildEnrichedQuote(
    { code: 'AMZN', name: '아마존', market: 'US', isFractional: true },
    {
      stockCode: 'AMZN',
      market: 'US',
      currentPrice: 341000,
      currentPriceUsd: 253.5,
      exchangeRate: 1345,
      volume: null,
      changeRate: 0,
      isMock: false,
      candles: realUsCandles,
    },
    { nowMs: Date.parse('2026-12-01T16:45:00Z') }
  );
  assert.equal(amznQuote.volume, 21000000, '누락 시 실캔들 거래량 복원 필수');
  assert.equal(amznQuote.open, 338000);
  assert.equal(amznQuote.low, 334000);
  assert.ok(amznQuote.change_pct > 1.5, '전일 종가 대비 등락률 역산 복원 필수');
  assert.ok(amznQuote.volume_ratio >= 1.2, `장중 RVOL 보정 후 1.2 이상이어야 함 (실제: ${amznQuote.volume_ratio})`);

  // 3) ENVELOPE_REVERSAL: 급락 음봉이어도 저점 대비 +0.5% 이상 아랫꼬리 반등 시 진입 허용, 저가 무반등 칼날은 차단
  const bot06 = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_06_envelope_sniper'").get();
  const msftRebound = evaluatePureQuantAlgorithm(bot06, {
    ...amznQuote,
    code: 'MSFT',
    ma20: 680723,
    open: 644083,
    high: 644585,
    low: 627513,
    current_price: 632832,
    price: 632832,
    rsi14: 34.1,
  });
  assert.equal(msftRebound.shouldBuy, true, '아랫꼬리 +0.85% 반등 & 이격 -7.04% & RSI 34.1은 진입되어야 함');

  const msftFallingKnife = evaluatePureQuantAlgorithm(bot06, {
    ...amznQuote,
    code: 'MSFT',
    ma20: 680723,
    open: 644083,
    high: 644585,
    low: 627513,
    current_price: 627513,
    price: 627513,
    rsi14: 34.1,
  });
  assert.equal(msftFallingKnife.shouldBuy, false, '당일 최저가 무반등 음봉(하락 칼날)은 차단 유지');

  // 4) NEUTRAL_BOX에서 BREAKOUT 89점 유효 시그널은 0.6배 제한 진입 허용, 83점 약한 시그널은 차단
  db.prepare(`
    INSERT INTO ai_trade_decisions (
      symbol, stock_name, market, action, confidence, sentiment_score,
      reasoning, model_type, model_tier, market_regime, created_at
    ) VALUES ('MARKET', '한·미 시장종합', 'GLOBAL', 'HOLD', 80, 10, '박스권 테스트', 'PRO', 'GEMINI_PRO_60M', 'NEUTRAL_BOX', ?)
  `).run(new Date().toISOString());
  db.prepare(`
    INSERT INTO ai_trade_decisions (
      symbol, stock_name, market, action, confidence, sentiment_score,
      reasoning, model_type, model_tier, market_regime, created_at
    ) VALUES ('MARKET', '한·미 시장종합', 'GLOBAL', 'HOLD', 80, 10, '박스권 테스트', 'FLASH', 'OLLAMA_QWEN3_30M', 'NEUTRAL_BOX', ?)
  `).run(new Date().toISOString());

  const bot09 = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_09_keltner_squeeze'").get();
  const gateAllow89 = evaluateRegimeGateForNewEntry(bot09, { code: 'GOOGL', market: 'US' }, { score: 89, shouldBuy: true }, { db });
  assert.equal(gateAllow89.allowNewBuy, true);
  assert.equal(gateAllow89.regimeMultiplier, 0.6);

  const gateBlock83 = evaluateRegimeGateForNewEntry(bot09, { code: 'GOOGL', market: 'US' }, { score: 83, shouldBuy: true }, { db });
  assert.equal(gateBlock83.allowNewBuy, false);
});
