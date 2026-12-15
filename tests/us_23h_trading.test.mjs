import test from 'node:test';
import assert from 'node:assert/strict';

import { initDatabase, getDb } from '../backend/db/index.mjs';
import {
  getUsMarketSessionStatus,
  isKoreanFxPrimeHours,
  calculateUsLimitPrice,
  loadUs23hSettings,
} from '../backend/common/market_session.mjs';
import { validateUsExtendedLiquidity } from '../backend/common/quant_algorithms.mjs';
import { runRealTradingTrackWithSoftRouting } from '../backend/services/scheduler_service.mjs';
import { pythonBridge } from '../backend/services/trade_service.mjs';
import { resetPreTradeGuardMemoryForTest } from '../backend/common/pre_trade_guard.mjs';

await initDatabase();

test('1. 미국 23시간 세션 판별 (동절기 EST 2026-12-08 & 하절기 서머타임 EDT 2027-07-08)', () => {
  // 동절기 (EST = UTC-5, KST = UTC+9 -> ET+14h = KST)
  const estCases = [
    // 2026-12-08 (화) KST 기준 -> UTC 변환
    ['2026-12-08T00:55:00Z', 'US_BLOCKED_MAINTENANCE', false, false], // 19:55 ET (09:55 KST)
    ['2026-12-08T01:30:00Z', 'US_ATS_ONLY', false, false],            // 20:30 ET (10:30 KST)
    ['2026-12-08T03:00:00Z', 'US_DAY_MARKET', true, false],           // 22:00 ET (12:00 KST)
    ['2026-12-08T08:55:00Z', 'US_BLOCKED_TRANSITION', false, false],  // 03:55 ET (17:55 KST)
    ['2026-12-08T10:00:00Z', 'US_PRE_MARKET', true, false],           // 05:00 ET (19:00 KST)
    ['2026-12-08T15:00:00Z', 'US_REGULAR', true, true],               // 10:00 ET (00:00 KST) 소수점 허용
    ['2026-12-08T20:30:00Z', 'US_REGULAR', true, false],              // 15:30 ET (05:30 KST) 마감 1시간 전 온주 전용
    ['2026-12-08T22:00:00Z', 'US_AFTER_MARKET', true, false],         // 17:00 ET (07:00 KST)
    ['2026-12-12T15:00:00Z', 'US_WEEKEND_CLOSED', false, false],      // 토요일 주말 휴장
  ];
  for (const [iso, expectedSession, expectedBuyUnit, expectedFrac] of estCases) {
    const s = getUsMarketSessionStatus(new Date(iso));
    assert.equal(s.session, expectedSession, `EST ${iso} expected ${expectedSession}, got ${s.session}`);
    assert.equal(s.canBuyUnit, expectedBuyUnit, `EST ${iso} canBuyUnit`);
    assert.equal(s.canTradeFractional, expectedFrac, `EST ${iso} canTradeFractional`);
    assert.equal(s.orderType, 'LIMIT');
  }

  // 하절기 서머타임 (EDT = UTC-4, KST = UTC+9 -> ET+13h = KST)
  const edtCases = [
    ['2027-07-08T23:55:00Z', 'US_BLOCKED_MAINTENANCE', false, false], // 19:55 EDT
    ['2027-07-08T00:30:00Z', 'US_ATS_ONLY', false, false],            // 20:30 EDT (수요일 밤)
    ['2027-07-08T02:00:00Z', 'US_DAY_MARKET', true, false],           // 22:00 EDT
    ['2027-07-08T07:55:00Z', 'US_BLOCKED_TRANSITION', false, false],  // 03:55 EDT
    ['2027-07-08T09:00:00Z', 'US_PRE_MARKET', true, false],           // 05:00 EDT
    ['2027-07-08T14:00:00Z', 'US_REGULAR', true, true],               // 10:00 EDT (소수점 허용)
    ['2027-07-08T19:30:00Z', 'US_REGULAR', true, false],              // 15:30 EDT (소수점 마감)
    ['2027-07-08T21:00:00Z', 'US_AFTER_MARKET', true, false],         // 17:00 EDT
  ];
  for (const [iso, expectedSession, expectedBuyUnit, expectedFrac] of edtCases) {
    const s = getUsMarketSessionStatus(new Date(iso));
    assert.equal(s.session, expectedSession, `EDT ${iso} expected ${expectedSession}, got ${s.session}`);
    assert.equal(s.canBuyUnit, expectedBuyUnit, `EDT ${iso} canBuyUnit`);
    assert.equal(s.canTradeFractional, expectedFrac, `EDT ${iso} canTradeFractional`);
  }

  // 주간 우대 환전 시간 (평일 09:00 ~ 15:30 KST)
  assert.equal(isKoreanFxPrimeHours(new Date('2026-12-08T01:00:00Z')), true);  // 화 10:00 KST
  assert.equal(isKoreanFxPrimeHours(new Date('2026-12-08T07:00:00Z')), false); // 화 16:00 KST
  assert.equal(isKoreanFxPrimeHours(new Date('2026-12-12T01:00:00Z')), false); // 토 10:00 KST
});

test('2. 지정가 호가 계산 (±20% 가격제한 방어·틱 보정) 및 시간외 유동성 필터 검증', () => {
  // 매수 버퍼 +0.35% 및 $0.01 반올림
  const buyLimit = calculateUsLimitPrice('BUY', { currentPriceUsd: 100.0, prev_close_usd: 100.0, ask_price_usd: 100.1 }, 0.35);
  assert.equal(buyLimit, 100.45);

  // 기준가 대비 +20% 상한 방어 (119.5 캡)
  const clampedBuy = calculateUsLimitPrice('BUY', { currentPriceUsd: 125.0, prev_close_usd: 100.0, ask_price_usd: 125.0 }, 0.35);
  assert.equal(clampedBuy, 119.5);

  // 기준가 대비 -20% 하한 방어 (80.5 캡)
  const clampedSell = calculateUsLimitPrice('SELL', { currentPriceUsd: 75.0, prev_close_usd: 100.0, bid_price_usd: 75.0 }, 0.5);
  assert.equal(clampedSell, 80.5);

  // 시간외 호가 스프레드 > 0.45% 차단
  const daySession = { session: 'US_DAY_MARKET', label: '미국 데이마켓(통합)', isExtended: true, sizeMultiplier: 0.65 };
  const botBreakout = { bot_id: 'bot_01_volatility_breakout', nickname: 'VB #1', strategy_type: 'VOLATILITY_BREAKOUT' };
  const wideSpread = validateUsExtendedLiquidity(
    botBreakout,
    { currentPriceUsd: 100, ask_price_usd: 100.6, bid_price_usd: 100.0, volume: 10000 },
    daySession,
    { score: 92 }
  );
  assert.equal(wideSpread.passed, false);
  assert.match(wideSpread.reason, /시간외스프레드차단/);

  // BREAKOUT 봇 데이마켓 점수 < 88 차단
  const lowScoreBreakout = validateUsExtendedLiquidity(
    botBreakout,
    { currentPriceUsd: 100, ask_price_usd: 100.1, bid_price_usd: 100.0, volume: 10000 },
    daySession,
    { score: 85 }
  );
  assert.equal(lowScoreBreakout.passed, false);
  assert.match(lowScoreBreakout.reason, /데이마켓허수방어/);

  // 정상 스프레드 + 90점 통과
  const validDay = validateUsExtendedLiquidity(
    botBreakout,
    { currentPriceUsd: 100, ask_price_usd: 100.1, bid_price_usd: 100.0, volume: 10000 },
    daySession,
    { score: 90 }
  );
  assert.equal(validDay.passed, true);
  assert.equal(validDay.sizeMultiplier, 0.65);
});

test('3. 한·미 슬롯 분리(국내 2종목 보유 시 3번째 슬롯 미국 데이마켓 온주 LIMIT 허용) 및 키움 HOLD_CASH 격리 검증', async () => {
  const db = getDb();
  const origExec = pythonBridge.executeOrder;
  const executedCalls = [];

  try {
    resetPreTradeGuardMemoryForTest();
    db.prepare('DELETE FROM bot_positions').run();
    db.prepare('DELETE FROM trades').run();
    db.prepare('DELETE FROM order_intents').run();
    db.prepare("UPDATE bots SET is_real_selected = 0, is_real_running = 0").run();

    const settings = loadUs23hSettings(db);
    assert.equal(settings.max_total_positions_per_bot, 3);
    assert.equal(settings.max_kr_positions_per_bot, 2);
    assert.equal(settings.max_us_positions_per_bot, 2);

    const botId = 'bot_06_envelope_sniper';
    db.prepare("UPDATE bots SET is_real_selected = 1, is_real_running = 1, real_allocated_capital = 1000000, real_available_krw = 500000 WHERE bot_id = ?").run(botId);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('purchase_priority', '[\"KR_UNIT\", \"US_UNIT\", \"US_FRACTIONAL\"]')").run();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('us_23h_trading_enabled', 'true')").run();
    db.prepare("UPDATE market_regime_filter SET kr_recommended_action = 'NORMAL', us_recommended_action = 'NORMAL', kr_risk_alert = 0, us_risk_alert = 0, kr_position_size_multiplier = 1.0, us_position_size_multiplier = 1.0 WHERE id = 1").run();

    // 국내 종목 2개 이미 보유 상태 (max_kr_positions_per_bot = 2 만석, 전체 2/3)
    for (const [code, name] of [['005930', '삼성전자'], ['000660', 'SK하이닉스']]) {
      const tr = db.prepare("INSERT INTO trades (bot_id, trade_mode, stock_code, stock_name, buy_order_no, buy_price, buy_qty, buy_amount, buy_date, status) VALUES (?, 'REAL', ?, ?, ?, 70000, 1, 70000, '2026-12-08T01:00:00.000Z', 'HOLDING')").run(botId, code, name, `ORD_${code}`);
      db.prepare("INSERT INTO bot_positions (bot_id, trade_mode, stock_code, stock_name, order_no, qty, avg_buy_price, buy_amount, buy_fee, trade_id, status, created_at) VALUES (?, 'REAL', ?, ?, ?, 1, 70000, 70000, 10, ?, 'OPEN', '2026-12-08T01:00:00.000Z')").run(botId, code, name, `ORD_${code}`, tr.lastInsertRowid);
    }

    pythonBridge.executeOrder = async (req) => {
      executedCalls.push(req);
      return {
        success: true,
        orderId: `ORD_US_${Date.now()}`,
        orderStatus: 'FILLED',
        filledQty: 1,
        executionPrice: 269000,
      };
    };

    const usQuote = {
      code: 'AAPL',
      name: '애플',
      market: 'US',
      current_price: 269000,
      price: 269000,
      currentPriceUsd: 200,
      exchangeRate: 1345,
      open: 265000,
      high: 270000,
      low: 264000,
      ma20: 300000,
      rsi14: 28,
      volume: 100000,
      volume_krw: 26900000000,
      ask_price_usd: 200.1,
      bid_price_usd: 200.0,
      prev_close_usd: 200.0,
      isMock: false,
      isSyntheticCandles: false,
    };

    // 키움 국내 장세가 HOLD_CASH여도 미국 데이마켓 온주(US_UNIT)는 지정가(LIMIT)로 정상 체결되어야 함
    const res = await runRealTradingTrackWithSoftRouting({
      db,
      allBots: db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all(),
      candidateQuotes: [{ ...usQuote, timestamp: '2026-12-08T03:00:00Z' }],
      tossBal: { isMock: false, availableCash: 500000, availableUsd: 400, holdings: [] },
      marketStatus: { kr: { phase: 'REGULAR' }, phase: 'REGULAR' },
      regimeInfo: { regime: 'HOLD_CASH', isKrHalt: true },
      usMarket: { isOpen: true, phase: 'DAY_MARKET', isFractionalOrderable: false, exchangeRate: 1345 },
      evaluateGateFn: async () => ({ allowNewBuy: true, regime: 'BULLISH_MOMENTUM', regimeMultiplier: 1.0, reason: '미국 데이마켓 진입' }),
      nowIso: '2026-12-08T03:00:00.000Z', // 12:00 KST (데이마켓)
    });

    assert.equal(res.entryCount, 1);
    assert.equal(executedCalls.length, 1);
    assert.equal(executedCalls[0].symbol, 'AAPL');
    assert.equal(executedCalls[0].orderType, 'LIMIT');
    assert.equal(executedCalls[0].sessionCode, 'US_DAY_MARKET');
    assert.equal(executedCalls[0].timeoutSec, 20);
    assert.ok(executedCalls[0].limitPrice > 200 && executedCalls[0].limitPrice < 202);
  } finally {
    pythonBridge.executeOrder = origExec;
  }
});
