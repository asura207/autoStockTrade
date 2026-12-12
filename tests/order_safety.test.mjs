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
