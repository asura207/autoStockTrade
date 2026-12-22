import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { evaluatePureQuantAlgorithm } from '../backend/common/quant_algorithms.mjs';
import { reconcileTimeoutOrderIntents } from '../backend/common/risk_guard.mjs';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';
const { initDatabase } = await import('../backend/db/index.mjs');
const db = await initDatabase();

test('재기동 대사 전후 미확정 주문은 시간 경과만으로 중복 발주를 허용하지 않는다', async () => {
  const { createOrderIntent, hasActiveOrderIntent } = await import('../backend/common/risk_guard.mjs');
  const key = { botId:'bot_03_bb_rsi_reversion', symbol:'MSFT', side:'BUY', market:'US' };
  const start = Date.parse('2026-12-16T16:48:49.855Z');
  const at = seconds => new Date(start + seconds * 1000).toISOString();
  const { clientOrderId } = createOrderIntent(db, { ...key, nowIso:at(0) });
  const active = seconds => hasActiveOrderIntent(db, { ...key, nowMs:start + seconds * 1000 });
  await reconcileTimeoutOrderIntents(db, { nowIso:at(75) });
  assert.equal(active(75)?.status, 'PENDING');
  assert.equal(active(600)?.client_order_id, clientOrderId);
  const result = await reconcileTimeoutOrderIntents(db, {
    nowIso:at(600), orderStatusFn:async () => { throw new Error('offline'); },
  });
  assert.equal(result.pendingSwept, 1);
  assert.equal(active(601)?.status, 'TIMEOUT_UNKNOWN');
  await reconcileTimeoutOrderIntents(db, {
    nowIso:at(602), orderStatusFn:async () => ({ found:true, status:'CANCELLED', filledQty:0 }),
  });
  assert.equal(active(603), null);
});

test('Toss 체결 수량 누락, 부분체결 취소, 취소 불확실', () => {
  const run = spawnSync('python3', ['-B', '-c', `
from backend.python.toss_executor import TossPythonExecutor as T
t = object.__new__(T)
for s,q in [('CANCELLED',2), ('CANCELED',2), ('FILLED',None), ('CANCELLED',0)]:
    t.fetch_with_auth = lambda *a,**k: dict(result=dict(status=s,filledQuantity=q,avgFilledPrice=10000))
    t.get_order_status = lambda *a: dict(found=False)
    r = t.execute_order(dict(symbol='000000',side='SELL',quantity=5))
    if q:
        assert r['success'] and r['filledQty']==2 and r['executionPrice']==10000 and r['orderStatus']=='PARTIAL_CANCELLED',r
    elif q is None:
        assert r['isPendingFill'],r
    else:
        assert not r['success'],r
t.fetch_with_auth = lambda *a,**k: dict(result=dict(status='OPEN'))
t.get_order_status = lambda *a: dict(found=True,status='OPEN')
t.cancel_order = lambda *a: dict(success=False)
r=t.execute_order(dict(symbol='TEST',market='US',quantity=1,orderType='LIMIT',price=5,timeoutSec=1))
assert r['isPendingFill'] and r['orderStatus']=='CANCEL_UNCERTAIN',r
`], {encoding:'utf8'});
  assert.equal(run.status, 0, run.stderr);
});

test('대사 시 부분체결과 미확정 상태 구분', async () => {
  const row = {status:'TIMEOUT_UNKNOWN',client_order_id:'cid',created_at:'2025-01-01',requested_qty:5};
  const db = {prepare:()=>({all:()=>[row],run:()=>{}})};
  for (const [status,filledQty,key] of [['CANCELLED',2,'confirmed'],['OPEN',0,'stillUnknown'],['FILLED',0,'stillUnknown'],['CANCELLED',0,'failed']]) {
    const result=await reconcileTimeoutOrderIntents(db,{orderStatusFn:async()=>({found:true,status,filledQty,avgPrice:100})});
    assert.equal(result[key],1,status);
  }
});

test('MACD 시그널선 결측 시 진입 차단',()=>{
  const quote={price:100,ma20:90,volumeRatio:4,rsi14:55,macdLine:2,macdHistogram:1,prevMacdHistogram:-1};
  const evaluate=stock=>evaluatePureQuantAlgorithm({strategy_type:'MACD_VOLUME'},stock).shouldBuy;
  assert.equal(evaluate({...quote,signalLine:1}),true);
  assert.equal(evaluate(quote),false);
});

test('AI 장애 연속 횟수와 복구 및 장기 장애 차단',async()=>{
  const {createAiHealth}=await import('../backend/common/ai_health.mjs');
  const health=createAiHealth();
  health.record('PRO','quant_fallback',['Gemini','Ollama'],100);
  health.record('PRO','quant_fallback',['Gemini','Ollama'],200);
  assert.equal(health.snapshot(60200,1).PRO.failures.Ollama,2);
  assert.equal(health.snapshot(60200,1).blocked,true);
  health.record('PRO','Gemini',[],60300);
  assert.equal(health.snapshot(60400,1).blocked,false);
  assert.equal(health.snapshot(60400,1).PRO.failures.Gemini,0);
});

test('시간 초과 후 확인된 부분 매도는 원장에 한 번만 기록', async () => {
  const { openTradeAndPosition } = await import('../backend/common/trade_ledger.mjs');
  const { createOrderIntent, updateOrderIntentStatus } = await import('../backend/common/risk_guard.mjs');
  const { syncRealHoldingsWithDbImpl } = await import('../backend/services/scheduler/broker_position_sync.mjs');
  const botId = 'bot_01_volatility_breakout';
  const symbol = '005930';
  const nowIso = new Date().toISOString();
  openTradeAndPosition(db, {
    botId, tradeMode:'REAL', stockCode:symbol, stockName:'test', orderNo:'buy',
    price:10000, qty:5, amount:50000, buyDate:nowIso,
  });
  const { clientOrderId } = createOrderIntent(db, { botId, symbol, side:'SELL', requestedQty:5, nowIso });
  updateOrderIntentStatus(db, clientOrderId, {status:'TIMEOUT_UNKNOWN'});
  const tossBal = {isMock:false, holdingsVerified:true, holdings:[{stockCode:symbol,qty:3,avgBuyPrice:10000}]};
  await reconcileTimeoutOrderIntents(db, { tossBal, nowIso, orderStatusFn:async()=>({
    found:true, status:'CANCELLED', filledQty:2, avgPrice:11000, orderId:'partial',
  }) });
  for (let i=0;i<2;i++) syncRealHoldingsWithDbImpl(db,[],tossBal,nowIso);
  const sales = db.prepare("SELECT * FROM trades WHERE sell_order_no = 'partial'").all();
  assert.equal(sales.length,1);
  assert.equal(sales[0].sell_qty,2);
  assert.equal(sales[0].sell_amount,22000);
  assert.equal(db.prepare("SELECT qty FROM bot_positions WHERE order_no = 'buy'").get().qty,3);
});

test('매도 FILLED 수량 누락과 지정가 취소 불확실은 대사 대기', async () => {
  const { executeProtectedRealOrder } = await import('../backend/services/trade_service.mjs');
  for (const [symbol, response] of [
    ['000660', {success:true, orderStatus:'FILLED'}],
    ['000270', {success:false, orderStatus:'CANCEL_UNCERTAIN', filledQty:1}],
  ]) {
    const res = await executeProtectedRealOrder({
      db, bot:{bot_id:'bot_01_volatility_breakout'}, symbol, side:'SELL', market:'KR',
      qty:5, price:70000, orderBudgetKrw:350000,
      brokerBalance:{isMock:false, holdingsVerified:true, holdings:[{stockCode:symbol, qty:5}]},
      executeFn:async()=>({...response, orderId:'pending-id'}),
    });
    assert.equal(res.success,false);
    assert.equal(res.isPendingFill,true);
    assert.equal(res.orderId,'pending-id');
  }
});

test('토스 소수점 매수의 execution에서 실제 수량과 평균가를 읽고 주문 수량을 대신 사용하지 않는다', () => {
  const run = spawnSync('python3', ['-B', '-c', `
from backend.python.toss_executor import TossPythonExecutor as T
t = object.__new__(T)
item = dict(orderId='ms', symbol='MSFT', side='BUY', status='FILLED', quantity='0.00544', orderAmount='2.31',
            execution=dict(filledQuantity='0.005439', averageFilledPrice='424.65', filledAmount='2.3'))
t.fetch_with_auth = lambda *a, **k: dict(result=item)
params = dict(symbol='MSFT',side='BUY',market='US',orderAmount=2.31,exchangeRate=1350,sessionCode='US_REGULAR')
st = t.get_order_status(dict(orderId='ms'))
assert st['filledQty']==0.005439 and st['avgPrice']==424.65, st
r = t.execute_order(params)
assert not r['isPendingFill'] and r['filledQty']==0.005439 and r['executionPriceRaw']==424.65, r
assert r['executionPrice']==round(424.65*1350),r
item['execution'] = None
assert t.execute_order(params)['isPendingFill']
item['execution'] = dict(filledQuantity='0', averageFilledPrice='424.65')
assert t.get_order_status(dict(orderId='ms'))['filledQty']==0
`], {encoding:'utf8'});
  assert.equal(run.status, 0, run.stderr);
});

test('매수 체결 지연 대사에서 동시 조회와 반복 조회에도 알림은 한 번만 발송한다', async t => {
  const { NotificationService } = await import('../backend/common/notification_service.mjs');
  const { createOrderIntent, updateOrderIntentStatus } = await import('../backend/common/risk_guard.mjs');
  const notify = t.mock.method(NotificationService, 'notifyRealTrade', () => {});
  const {clientOrderId} = createOrderIntent(db, {botId:'bot_03_bb_rsi_reversion',symbol:'MSFT',side:'BUY',market:'US'});
  updateOrderIntentStatus(db,clientOrderId,{status:'TIMEOUT_UNKNOWN',brokerOrderId:'ms',errorMsg:'미확정'});
  const check = filledQty => reconcileTimeoutOrderIntents(db,{orderStatusFn:async()=>({
    found:true,orderId:'ms',status:'FILLED',filledQty,avgPrice:424.65,
  })});
  await check(0);
  assert.equal(notify.mock.callCount(),0);
  await Promise.all([check(0.005439),check(0.005439)]);
  await check(0.005439);
  assert.equal(notify.mock.callCount(),1);
  const p = notify.mock.calls[0].arguments[0];
  assert.deepEqual([p.side,p.stockCode,p.qty,p.price,p.currency],['BUY','MSFT',0.005439,424.65,'USD']);
  const row = db.prepare('SELECT * FROM order_intents WHERE client_order_id=?').get(clientOrderId);
  assert.deepEqual([row.status,row.filled_qty,row.avg_fill_price,row.error_msg],['CONFIRMED',0.005439,424.65,null]);

  const { syncRealHoldingsWithDbImpl } = await import('../backend/services/scheduler/broker_position_sync.mjs');
  const balance = { isMock:false, holdingsVerified:true, holdings:[
    { stockCode:'MSFT', stockName:'Microsoft', qty:0.005439, avgBuyPrice:572215 },
  ] };
  for (let i = 0; i < 2; i++) syncRealHoldingsWithDbImpl(db, [], balance, row.updated_at);
  const trades = db.prepare("SELECT * FROM trades WHERE buy_order_no='ms'").all();
  const positions = db.prepare("SELECT * FROM bot_positions WHERE order_no='ms'").all();
  assert.equal(trades.length, 1);
  assert.equal(positions.length, 1);
  assert.equal(positions[0].trade_id, trades[0].id);
  assert.equal(positions[0].qty, row.filled_qty);
  assert.deepEqual([trades[0].bot_id, trades[0].buy_qty, trades[0].buy_price, trades[0].buy_amount],
    [row.bot_id, 0.005439, 572215, 3112]);
});

test('지연 체결 알림의 달러 단가·수량과 채널별 전송 로그를 확인한다', async t => {
  const { NotificationService } = await import('../backend/common/notification_service.mjs');
  const broadcast = t.mock.method(NotificationService, 'broadcast', async () =>
    [{status:'fulfilled',value:true},{status:'fulfilled',value:false}]);
  const log = t.mock.method(console, 'log', () => {});
  NotificationService.notifyRealTrade({side:'BUY',stockCode:'MSFT',price:424.65,qty:0.005439,amount:2.3,currency:'USD'});
  await new Promise(resolve => setImmediate(resolve));
  for (const text of broadcast.mock.calls[0].arguments) {
    assert.match(text,/424\.65달러/);
    assert.match(text,/0\.005439주/);
  }
  assert.match(log.mock.calls[0].arguments[0],/BUY MSFT Telegram=API 수락 Discord=미전송 또는 실패/);
});

test('가상 전용 모드에서 실전 봇은 주문 없이 대기 상태를 갱신한다', async t => {
  const {SchedulerService} = await import('../backend/services/scheduler_service.mjs');
  const previous = process.env.ACCOUNT_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.ACCOUNT_MODE;
    else process.env.ACCOUNT_MODE = previous;
  });
  process.env.ACCOUNT_MODE = 'VIRTUAL';
  const bot = {bot_id:'bot_03_bb_rsi_reversion'};
  const res = await new SchedulerService().runRealTradingCycle(db,[bot],[],{},null);
  assert.equal(res.skippedByAccountMode,true);
  assert.match(bot.real_status_msg,/실전 주문이 보류/);
});

test('실계좌 대사는 로컬 동기화 완료·브로커 미보유 LEDGER_SYNC_FAILED 잠금을 해소하고 미등록 보유분은 유지한다', async () => {
  const { createOrderIntent, updateOrderIntentStatus, hasActiveOrderIntent } = await import('../backend/common/risk_guard.mjs');
  const { reconcileLocalWithBroker } = await import('../backend/common/pre_trade_guard.mjs');
  const { openTradeAndPosition } = await import('../backend/common/trade_ledger.mjs');
  db.exec("DELETE FROM order_intents; DELETE FROM bot_positions; DELETE FROM trades; DELETE FROM symbol_cooldowns;");
  const oldIso = '2026-12-14T00:00:00.000Z';
  const nowIso = '2026-12-14T01:00:00.000Z';

  // 1) 이미 로컬 포지션이 동기화된 종목(AAPL) -> 대사 시 해소되어야 함
  openTradeAndPosition(db, {
    botId: 'bot_01', tradeMode: 'REAL', stockCode: 'AAPL', stockName: 'Apple',
    orderNo: 'TOSS_SYNC_AAPL', price: 10000, qty: 1, amount: 10000, buyDate: oldIso,
  });
  const aaplIntent = createOrderIntent(db, {
    botId: 'bot_01', market: 'US', symbol: 'AAPL', side: 'BUY', qty: 1, amountKrw: 10000, nowIso: oldIso,
  });
  updateOrderIntentStatus(db, aaplIntent.clientOrderId, { status: 'LEDGER_SYNC_FAILED', nowIso: oldIso });

  // 2) 브로커에도 없고 2분 이상 경과한 종목(MSFT) -> 대사 시 해소되어야 함
  const msftIntent = createOrderIntent(db, {
    botId: 'bot_01', market: 'US', symbol: 'MSFT', side: 'BUY', qty: 1, amountKrw: 10000, nowIso: oldIso,
  });
  updateOrderIntentStatus(db, msftIntent.clientOrderId, { status: 'LEDGER_SYNC_FAILED', nowIso: oldIso });

  // 3) 브로커에는 보유 중이나 로컬 미등록인 종목(NVDA) -> 원장 복원 전까지 차단 유지
  const nvdaIntent = createOrderIntent(db, {
    botId: 'bot_01', market: 'US', symbol: 'NVDA', side: 'BUY', qty: 1, amountKrw: 10000, nowIso: oldIso,
  });
  updateOrderIntentStatus(db, nvdaIntent.clientOrderId, { status: 'LEDGER_SYNC_FAILED', nowIso: oldIso });

  const result = await reconcileLocalWithBroker({
    db,
    nowIso,
    tossBal: {
      isMock: false,
      holdingsVerified: true,
      holdings: [
        { stockCode: 'AAPL', stockName: 'Apple', qty: 1, avgBuyPrice: 10000 },
        { stockCode: 'NVDA', stockName: 'NVIDIA', qty: 1, avgBuyPrice: 10000 },
      ],
    },
  });

  assert.equal(result.success, true);
  assert.equal(hasActiveOrderIntent(db, { botId: 'bot_02', symbol: 'AAPL', side: 'BUY' }), null);
  assert.equal(hasActiveOrderIntent(db, { botId: 'bot_02', symbol: 'MSFT', side: 'BUY' }), null);
  assert.ok(hasActiveOrderIntent(db, { botId: 'bot_02', symbol: 'NVDA', side: 'BUY' }));
});
