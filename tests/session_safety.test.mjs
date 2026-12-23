import test from 'node:test';
import assert from 'node:assert/strict';
process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';
const {initDatabase} = await import('../backend/db/index.mjs');
const db = await initDatabase();
const {VirtualPaperTradingEngine} = await import('../backend/common/virtual_engine.mjs');
const {MarketService} = await import('../backend/services/market_service.mjs');
const {executeAiRealBuyWithIntent} = await import('../backend/services/ai/ai_real_buy_executor.mjs');
const {registerSymbolCooldown} = await import('../backend/common/pre_trade_guard.mjs');
const botId = 'bot_01_volatility_breakout';
const stockCode = '005930';
const buy = {botId, stockCode, stockName:'test', requestedBudget:100000};
const now = Date.parse('2026-12-08T10:00:00+09:00');
const client = {
  getCurrentPrice: async () => ({currentPrice:50000, fetchedAt:now}),
  getDailyCandles: async () => [{date:'20261208',volume:100}],
};

test('시장별 정규장 및 거래일, 지연·미래 시세 검증', async () => {
  const {virtualSessionOpen, freshQuote} = await import('../backend/common/quote_safety.mjs');
  for (const [kst,kr,us] of [
    ['08T00:00',false,true],['08T09:00',true,false],['08T15:30',false,false],
    ['08T15:31',false,false],['08T18:44',false,false],['08T23:30',false,false],
    ['08T23:40',false,true],['13T10:00',false,false],
  ]) {
    const ms=Date.parse('2026-12-'+kst+':00+09:00');
    assert.equal(virtualSessionOpen('KR','BUY',ms),kr,kst);
    assert.equal(virtualSessionOpen('US','BUY',ms),us,kst);
  }
  assert.equal(virtualSessionOpen('US','SELL',Date.parse('2026-12-08T23:30:00+09:00')),true);
  assert.equal(virtualSessionOpen('US','BUY',Date.parse('2026-07-08T22:41:00+09:00')),true);
  for (const q of [{},{timestamp:'bad'},{timestamp:now-61000,fetchedAt:now},
    {timestamp:now+10000},{fetchedAt:now,tradeDate:'20261207'}]) {
    assert.equal(freshQuote(q,'KR',now),false);
  }
  assert.equal(freshQuote({timestamp:now/1000},'KR',now),true);
});

test('시세 보강 시 누락된 OHLC와 시각을 생성하지 않는다', async () => {
  const candles=Array.from({length:25},(_,i)=>({date:'202611'+String(i+1).padStart(2,'0'),open:100,high:120,low:90,close:110,volume:100}));
  const q=await MarketService.buildEnrichedQuote({code:'TEST',market:'US'}, {candles,currentPrice:115,changeRate:2},{nowMs:now});
  assert.deepEqual([q.open,q.high,q.low,q.fetchedAt],[null,null,null,null]);
});

test('실전 쿨다운은 주문 의도 생성 전에 차단', async () => {
  registerSymbolCooldown(stockCode,'손절',botId,60,{db,isStopLoss:true,nowMs:now});
  await assert.rejects(executeAiRealBuyWithIntent({db,bot:{bot_id:botId},stock:{code:stockCode},
    market:'KR',price:50000,qty:1,orderBudgetKrw:50000,nowIso:new Date(now).toISOString()}),/쿨다운/);
  assert.equal(db.prepare('SELECT count(*) n FROM order_intents').get().n,0);
});

test('가상 주문은 휴장·지연 시세를 거부하고 손절 쿨다운을 재시작 후에도 보존', async () => {
  let ms=now;
  const make = (extra={}) => new VirtualPaperTradingEngine(()=>db,
    {...client,getCurrentPrice:async()=>({currentPrice:50000,fetchedAt:ms}),...extra},()=>ms);
  await assert.rejects(make({getDailyCandles:async()=>[{date:'20261207'}]}).executeVirtualBuy(buy),/거래일/);
  await assert.rejects(make({getCurrentPrice:async()=>({currentPrice:50000,timestamp:ms-61000})}).executeVirtualBuy(buy),/시세/);
  await make().executeVirtualBuy(buy);
  ms=Date.parse('2026-12-08T15:31:00+09:00');
  await assert.rejects(make().executeVirtualSell({botId}),/정규장/);
  ms=now+60000;
  await make().executeVirtualSell({botId,reason:'원칙손절'});
  ms+=3599000;
  await assert.rejects(make().executeVirtualBuy(buy),/쿨다운/);
  ms+=1000;
  await make().executeVirtualBuy(buy);
});

test('같은 사이클의 손절 종목은 재매수하지 않고 다음 후보를 평가한다', async t => {
  const {schedulerService} = await import('../backend/services/scheduler_service.mjs');
  const {virtualEngine} = await import('../backend/services/bot_service.mjs');
  const {openTradeAndPosition} = await import('../backend/common/trade_ledger.mjs');
  const bot = {...db.prepare('SELECT * FROM bots WHERE bot_id=?').get(botId),min_volume_krw:0, virtual_krw:1000000};
  const sym='000660';
  openTradeAndPosition(db,{botId,tradeMode:'VIRTUAL',stockCode:sym,stockName:sym,orderNo:'reentry-test',
    price:12000,qty:1,amount:12000,buyDate:new Date(now-3600000).toISOString()});
  const actions=[];
  t.mock.method(Date,'now',()=>now);
  t.mock.method(virtualEngine,'executeVirtualSell',async({positionId})=>{
    actions.push('sell');
    db.prepare("UPDATE bot_positions SET status='CLOSED' WHERE id=?").run(positionId);
  });
  t.mock.method(virtualEngine,'executeVirtualBuy',async({stockCode})=>actions.push(stockCode));
  const q={code:sym,market:'KR',hhmm:1000,current_price:10000,price:10000,prev_range:100,
    open:9800,volume_ratio:4,ma20:9300,rsi14:55,fetchedAt:now,volume:10000000};
  await schedulerService.runPureVirtualArenaCycle(db,bot,[q,{...q,code:'000270',volume_ratio:3}]);
  assert.deepEqual(actions,['sell','000270']);
});

test('미국 휴장·캘린더 장애·소수점 마감은 모두 가상 체결을 차단한다', async () => {
  const {verifyVirtualFill} = await import('../backend/common/quote_safety.mjs');
  const ms = Date.parse('2026-12-08T16:00:00Z');
  for (const state of [{isOpen:false},{calendarVerified:false},{isFractionalOrderable:false}]) {
    const tossClient = {getUsMarketStatus:async()=>({phase:'REGULAR',calendarVerified:true,isOpen:true,isFractionalOrderable:true,...state})};
    await assert.rejects(verifyVirtualFill({tossClient},'AAPL','US','BUY',
      {currentPrice:100,fetchedAt:ms},true,()=>ms),/거래일/);
  }
});

test('시세 확인 도중 장이 닫히면 체결하지 않는다', async () => {
  const {verifyVirtualFill} = await import('../backend/common/quote_safety.mjs');
  let ms = Date.parse('2026-12-08T15:29:59+09:00');
  await assert.rejects(verifyVirtualFill(client,stockCode,'KR','SELL',{currentPrice:100,fetchedAt:ms},
    false,()=>{const current=ms; ms+=1000; return current;}),/정규장 종료/);
});

test('실전과 가상은 동일한 신선 시세만 후보와 시장 강도 표본으로 사용한다', async () => {
  const { selectEntryQuotes } = await import('../backend/common/quote_safety.mjs');
  const valid = { code: '005930', market: 'KR', current_price: 100, fetchedAt: now - 60000 };
  const quotes = [valid, null, { ...valid, isMock: true }, { ...valid, isSyntheticCandles: true },
    { ...valid, fetchedAt: undefined }, { ...valid, fetchedAt: now - 60001 },
    { ...valid, timestamp: now + 1 }, { ...valid, tradeDate: '20261207' }, { ...valid, current_price: 0 }];
  assert.deepEqual(selectEntryQuotes(quotes, now), [valid]);
  assert.deepEqual(selectEntryQuotes(quotes, now, { krPhase: 'REGULAR' }), [valid]);
  assert.deepEqual(selectEntryQuotes(quotes, now, { krPhase: 'CLOSED' }), []);
});

test('미국 개장 유예는 공통 적용하고 실전 시간외 온주만 설정에 따라 허용한다', async () => {
  const { selectEntryQuotes } = await import('../backend/common/quote_safety.mjs');
  const read = (time, real) => {
    const ms = Date.parse(time);
    return selectEntryQuotes([{ code: 'AAPL', current_price: 100, fetchedAt: ms, isFractional: true }], ms, real).length;
  };
  const unit = { usSession: { canBuyUnit: true, session: 'US_REGULAR' } };
  for (const mode of [undefined, unit]) {
    assert.equal(read('2026-12-14T14:39:59Z', mode), 0);
    assert.equal(read('2026-12-14T14:40:00Z', mode), 1);
  }
  const late = '2026-12-14T20:30:00Z';
  assert.equal(read(late), 0);
  assert.equal(read(late, unit), 1);
  assert.equal(read(late, { ...unit, priorityList: ['US_FRACTIONAL'] }), 0);
  const pre = '2026-12-14T13:00:00Z';
  assert.equal(read(pre, unit), 0);
  assert.equal(read(pre), 0);
  assert.equal(read(pre, { usSession: { session: 'US_PRE_MARKET', canBuyUnit: false } }), 0);
  assert.equal(read(pre, { usSession: { session: 'US_PRE_MARKET', canBuyUnit: true } }), 1);
});

test('실전 매수 미확정은 다른 봇의 동일 종목 매수만 차단한다', async () => {
  const {createOrderIntent,hasActiveOrderIntent,updateOrderIntentStatus}=await import('../backend/common/risk_guard.mjs');
  const key={botId,symbol:'TSLA',side:'BUY',market:'US'};
  const {clientOrderId}=createOrderIntent(db,key);
  const second={...key,botId:'bot_11'};
  for (const status of ['PENDING','TIMEOUT_UNKNOWN','LEDGER_SYNC_FAILED']) {
    updateOrderIntentStatus(db,clientOrderId,{status});
    assert.equal(hasActiveOrderIntent(db,second)?.client_order_id,clientOrderId);
    assert.equal(hasActiveOrderIntent(db,{...second,side:'SELL'}),null);
    assert.equal(hasActiveOrderIntent(db,{...second,symbol:'AMD'}),null);
  }
  updateOrderIntentStatus(db,clientOrderId,{status:'FAILED'});
  assert.equal(hasActiveOrderIntent(db,second),null);
});

test('가상 자동매수 경합과 종목 합산 한도는 원장 기록 전에 검사한다',async()=>{
  const {saveGuardSettings}=await import('../backend/common/pre_trade_guard.mjs');
  const engine=new VirtualPaperTradingEngine(()=>db,client,()=>now);
  const a={...buy,stockCode:'005380',automatic:true,requestedBudget:51000};
  const b={...a,botId:'bot_06_envelope_sniper'};
  const orders=await Promise.allSettled([engine.executeVirtualBuy(a),engine.executeVirtualBuy(b)]);
  assert.equal(orders.filter(o=>o.status==='fulfilled').length,1);
  assert.match(orders.find(o=>o.status==='rejected').reason.message,/중복/);
  const other=orders[0].status==='fulfilled'?b:a;
  const balance=()=>db.prepare('SELECT virtual_krw FROM bots WHERE bot_id=?').get(other.botId).virtual_krw;
  const before=balance();
  assert.throws(()=>saveGuardSettings({guard_virtual_symbol_krw:-1},db));
  const settings=saveGuardSettings({guard_virtual_unique:false,guard_virtual_symbol_krw:99999},db);
  assert.equal(settings.guard_virtual_unique,false);
  await assert.rejects(engine.executeVirtualBuy(other),/종목.*한도/);
  assert.equal(balance(),before);
  saveGuardSettings({guard_virtual_symbol_krw:100000},db);
  await engine.executeVirtualBuy(other);
  assert.equal(db.prepare("SELECT SUM(buy_amount) n FROM bot_positions WHERE stock_code='005380' AND trade_mode='VIRTUAL' AND status='OPEN'").get().n,100000);
});

test('보유 원금 비중은 모드별로 분리하고 ALL 모드와 동일 종목의 여러 봇을 합산한다',async()=>{
  const {summarizeExposure}=await import('../frontend/src/utils/exposure.mjs');
  const row={trade_mode:'VIRTUAL',stock_code:'AAPL',bot_id:'a',buy_amount:'100'};
  const list=[row,{...row,bot_id:'b'},{...row,stock_code:'TSLA'},
    {...row,trade_mode:'REAL'},{...row,status:'CLOSED'}];
  const result=summarizeExposure(list,'VIRTUAL');
  assert.equal(result.total,300);
  assert.equal(result.rows[0].amount,200);
  assert.equal(result.rows[0].owners.size,2);
  assert.equal(result.rows[0].code,'AAPL');
  assert.equal(result.duplicates,1);
  const allResult=summarizeExposure(list,'ALL');
  assert.equal(allResult.total,400);
  assert.equal(allResult.rows[0].amount,300);
});

test('getGuardSettings는 소수 저장된 종목 한도를 정수로 보정해 후속 저장 실패를 막는다', async () => {
  const { getGuardSettings, saveGuardSettings } = await import('../backend/common/pre_trade_guard.mjs');
  db.prepare(`INSERT INTO system_settings(key,value,updated_at) VALUES ('guard_virtual_symbol_krw','12345.6',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(new Date().toISOString());
  assert.equal(getGuardSettings(db).guard_virtual_symbol_krw, 12346);
  const saved = saveGuardSettings({ guard_virtual_unique: true }, db);
  assert.equal(saved.guard_virtual_symbol_krw, 12346);
});

test('TossClient.getApiHealth는 403 IP차단·점검·API오류를 배지 상태에 반영하고 정상 응답 시 복구한다', async () => {
  const { TossClient } = await import('../backend/common/toss_client.mjs');
  const client = new TossClient(process.cwd());
  client.loadConfig = () => ({ api_key: 'k', api_secret: 's', account_no: '1234', base_url: 'https://openapi.tossinvest.com' });
  client.getAuthToken = async () => 'valid-cached-token';

  // 초기 정상 상태
  let health = await client.getApiHealth();
  assert.equal(health.status, 'green');
  assert.equal(health.badgeText, '실시간연동');

  // 403 ip-not-allowed 발생 시 빨간색 IP차단
  client.recordApiHttpError(403, '{"error":{"code":"ip-not-allowed","message":"허용되지 않은 IP 주소입니다."}}', '/api/v1/buying-power');
  health = await client.getApiHealth();
  assert.equal(health.status, 'red');
  assert.equal(health.code, 'ip-not-allowed');
  assert.equal(health.badgeText, 'IP차단');

  // 정기점검 발생 시 노란색 점검중
  client.recordApiHttpError(500, '{"error":{"code":"maintenance"}}', '/api/v1/buying-power');
  health = await client.getApiHealth();
  assert.equal(health.status, 'yellow');
  assert.equal(health.code, 'maintenance');
  assert.equal(health.badgeText, '점검중');

  // 일반 403 권한 오류 시 빨간색 인증오류
  client.recordApiHttpError(403, '{"error":{"code":"forbidden"}}', '/api/v1/orders');
  health = await client.getApiHealth();
  assert.equal(health.status, 'red');
  assert.equal(health.code, 'auth-error');
  assert.equal(health.badgeText, '인증오류');

  // 정상 응답으로 복구 시 다시 녹색 실시간연동
  client.clearApiError();
  health = await client.getApiHealth();
  assert.equal(health.status, 'green');
  assert.equal(health.code, 'ok');
  assert.equal(health.badgeText, '실시간연동');
});

test('resolveWeeklyBotCountByBalance 및 rotateWeeklyTopBotsByFamily는 예수금 구간별 봇 수를 자동 선택한다', async () => {
  const { BotService, resolveWeeklyBotCountByBalance } = await import('../backend/services/bot_service.mjs');
  assert.equal(resolveWeeklyBotCountByBalance(0), 1);
  assert.equal(resolveWeeklyBotCountByBalance(96825), 1);
  assert.equal(resolveWeeklyBotCountByBalance(199999), 1);
  assert.equal(resolveWeeklyBotCountByBalance(200000), 2);
  assert.equal(resolveWeeklyBotCountByBalance(1499999), 2);
  assert.equal(resolveWeeklyBotCountByBalance(1500000), 3);
  assert.equal(resolveWeeklyBotCountByBalance(5000000), 3);

  // 1) 9.7만원 실계좌 -> 1개 봇 선출 (비중 100%)
  const res1 = await BotService.rotateWeeklyTopBotsByFamily([], {
    db,
    skipTossSync: true,
    tossBal: { isMock: false, availableCash: 8, availableUsd: 72.29, usdRate: 1339.3, totalAssetAmount: 96825 },
  });
  assert.equal(res1.targetBotCount, 1);
  assert.equal(res1.winners.length, 1);
  assert.equal(res1.winners[0].ratio, 100);

  // 2) 50만원 실계좌 -> 2개 봇 선출 (비중 합계 100%)
  const res2 = await BotService.rotateWeeklyTopBotsByFamily([], {
    db,
    skipTossSync: true,
    tossBal: { isMock: false, availableCash: 500000, availableUsd: 0, usdRate: 1350, totalAssetAmount: 500000 },
  });
  assert.equal(res2.targetBotCount, 2);
  assert.equal(res2.winners.length, 2);
  assert.equal(Number(res2.winners.reduce((s, w) => s + w.ratio, 0).toFixed(1)), 100);

  // 3) 200만원 실계좌 -> 3개 봇 선출 (비중 합계 100%)
  const res3 = await BotService.rotateWeeklyTopBotsByFamily([], {
    db,
    skipTossSync: true,
    tossBal: { isMock: false, availableCash: 2000000, availableUsd: 0, usdRate: 1350, totalAssetAmount: 2000000 },
  });
  assert.equal(res3.targetBotCount, 3);
  assert.equal(res3.winners.length, 3);
  assert.equal(Number(res3.winners.reduce((s, w) => s + w.ratio, 0).toFixed(1)), 100);
});

test('kr_real_trading_enabled=false이면 실전 자동매수가 KR_UNIT을 건너뛰고 미국장만 대상으로 유지한다', async () => {
  const { executeDefaultPriorityRealBuy } = await import('../backend/services/scheduler/real_buy_executor.mjs');
  const nowIso = new Date().toISOString();
  db.prepare(`INSERT INTO system_settings (key, value, updated_at) VALUES ('kr_real_trading_enabled', 'false', ?)
    ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`).run(nowIso);
  const bot = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_03_bb_rsi_reversion'").get();
  const executed = await executeDefaultPriorityRealBuy({
    db,
    realBot: bot,
    entryCandidates: [{
      market: 'KR',
      stock: { code: '005930', name: '삼성전자', current_price: 70000, isMock: false, isSyntheticCandles: false },
      quantSig: { action: 'BUY', score: 95, reason: 'KR 테스트' },
      gate: { regime: 'NORMAL', regimeMultiplier: 1.0, reason: 'OK' },
    }],
    priorityList: ['KR_UNIT'],
    remainingCap: 200000,
    krHalt: false,
    krMult: 1.0,
    krHeldCount: 0,
    MAX_KR_SLOTS: 2,
    usHalt: false,
    usMult: 1.0,
    usHeldCount: 0,
    MAX_US_SLOTS: 2,
    tossBal: { isMock: false, availableCash: 200000, krwCashVerified: true, availableUsd: 0, usdCashVerified: true },
    marketStatus: { kr: { phase: 'REGULAR' } },
    usMarket: { phase: 'CLOSED' },
    defaultUsdRate: 1350,
    minFractionalKrw: 1000,
    pendingBotSellMsgs: new Map(),
    reservedSymbolsInCycle: new Set(),
    nowIso,
  });
  assert.equal(executed, false);
  db.prepare("DELETE FROM system_settings WHERE key = 'kr_real_trading_enabled'").run();
});
