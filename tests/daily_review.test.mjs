import { signalBatch } from '../backend/common/strategy_controls.mjs';
import { evaluatePureQuantAlgorithm } from '../backend/common/quant_algorithms.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initSqliteSchema } from '../backend/db/schema_sqlite.mjs';
import { buildDailyReview, runDailyReview, readDailyReview } from '../backend/services/daily_review.mjs';

const now = Date.parse('2026-12-15T09:00:00+09:00');
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initSqliteSchema(db);
  db.exec(`INSERT INTO bots(bot_id,name,strategy_type,is_real_selected,is_real_running)
    VALUES ('bot_03_bb','반등','MEAN_REVERSION',1,1),('bot_07_cloud','구름','ICHIMOKU_BREAKOUT',0,0)`);
  return db;
}

test('한국 09시부터 생성하고 중복 실행과 재기동에도 기존 보고서를 유지한다', t => {
  const db = setup(t);
  runDailyReview(db, now - 1);
  assert.equal(readDailyReview(db).report, null);
  runDailyReview(db, now);
  const {report} = readDailyReview(db);
  assert.equal(report.day, '2026-12-14');
  assert.equal(report.rows.filter(r => r.mode === 'REAL').length, 1);
  assert.equal(report.rows.filter(r => r.mode === 'VIRTUAL').length, 2);
  assert.equal(report.prompt, '');
  assert.ok(report.rows.every(row => row.markets.every(m => m.status === 'unknown')));
  db.exec("UPDATE bots SET is_real_selected=1");
  runDailyReview(db, now + 60000);
  assert.deepEqual(readDailyReview(db).report, report);
  runDailyReview(db, now + 86400000 + 7200000);
  assert.deepEqual(readDailyReview(db).dates, ['2026-12-16','2026-12-15']);
  assert.deepEqual(readDailyReview(db,'2026-12-15').report, report);
});

test('시장 현지일·실전 구분, 분할 청산과 주문 미확정, 프롬프트에 원문 오류 배제', t => {
  const db = setup(t);
  db.exec(`INSERT INTO trades(bot_id,trade_mode,stock_code,buy_order_no,buy_date,sell_date,profit_krw,status)
    VALUES ('bot_03_bb','REAL','AAPL','a','2026-12-14T15:00:00Z','2026-12-14T17:00:00Z',100,'CLOSED'),
    ('bot_03_bb','REAL','AAPL','a','2026-12-14T15:00:00Z','2026-12-14T18:00:00Z',-40,'CLOSED'),
    ('bot_03_bb','REAL','005930','b','2026-12-14T16:00:00Z',NULL,NULL,'HOLDING');
    INSERT INTO order_intents(client_order_id,bot_id,symbol,side,market,status,error_msg,created_at,updated_at)
    VALUES ('id','bot_03_bb','AAPL','BUY','US','TIMEOUT_UNKNOWN','SECRET','2026-12-14T15:00:00Z','2026-12-14T15:00:00Z')`);
  runDailyReview(db,now);
  const {report} = readDailyReview(db);
  const real = report.rows.find(r => r.mode === 'REAL');
  const us = real.markets.find(m => m.market === 'US');
  assert.equal(us.buys, 1);
  assert.equal(us.pnl, 60);
  assert.equal(us.closed, 2);
  assert.equal(us.status, 'alert');
  assert.equal(real.markets.find(m => m.market === 'KR').buys, 0);
  assert.match(report.prompt, /bot_03_bb/);
  assert.match(report.prompt, /미확정/);
  assert.doesNotMatch(JSON.stringify(report), /SECRET/);
});

test('BUY 이후 차단은 평가에 중복 합산하지 않고 동시 탈락과 자료 누락을 분리한다', t => {
  const db = setup(t);
  db.exec(`INSERT INTO strategy_signals VALUES
    ('20261214','0.0.31','bot_03_bb','REAL','KR','BUY',3),
    ('20261214','0.0.31','bot_03_bb','REAL','KR','시장 국면 차단',3),
    ('20261214','0.0.31','bot_03_bb','REAL','KR','제외 종목',15),
    ('20261214','0.0.31','bot_03_bb','REAL','KR','진입 조건 미충족',97),
    ('20261214','0.0.31','bot_03_bb','VIRTUAL','KR','진입 조건 미충족',100);
    INSERT INTO strategy_conditions VALUES
    ('20261214','0.0.31','bot_03_bb','REAL','KR','RSI 상한',80,20,20),
    ('20261214','0.0.31','bot_03_bb','REAL','KR','양봉 반등',100,5,0)`);
  runDailyReview(db,now);
  const {report} = readDailyReview(db);
  const kr = report.rows.find(r => r.mode === 'REAL').markets.find(m => m.market === 'KR');
  assert.equal(kr.evaluated, 100);
  assert.equal(kr.signals, 3);
  assert.equal(kr.postBlocked, 3);
  assert.equal(kr.conditions[0].name, '양봉 반등');
  assert.equal(kr.conditions[0].failed, 95);
  assert.match(report.prompt, /자료 부족/);
  assert.doesNotMatch(report.prompt, /bot_07_cloud/);
  const virtual = report.rows.find(r => r.mode === 'VIRTUAL' && r.id === 'bot_03_bb');
  assert.equal(virtual.markets.find(m => m.market === 'KR').status, 'watch');
});

test('누락일 보충 시 배치 해제된 실전 봇의 신호율 급감은 관찰로만 표시한다', t => {
  const db = setup(t);
  runDailyReview(db, now);
  db.exec(`INSERT INTO strategy_signals VALUES
    ('20261214','0.0.31','bot_07_cloud','REAL','US','BUY',10),
    ('20261214','0.0.31','bot_07_cloud','REAL','US','대기',90),
    ('20261215','0.0.32','bot_07_cloud','REAL','US','BUY',1),
    ('20261215','0.0.32','bot_07_cloud','REAL','US','대기',19999)`);
  const later = now + 2 * 86400000;
  assert.equal(runDailyReview(db, later), '2026-12-16');
  assert.equal(runDailyReview(db, later), '2026-12-17');
  const {report} = readDailyReview(db, '2026-12-16');
  const us = report.rows.find(r => r.mode === 'REAL' && r.id === 'bot_07_cloud').markets[1];
  assert.equal(us.signalPct, 0.005);
  assert.equal(us.priorPct, 10);
  assert.equal(us.status, 'watch');
  assert.match(us.notes.join(' '), /80% 이상 감소/);
  assert.equal(report.prompt, '');
});

test('이전 버전 가격 누락과 세션 미기록 미국 통계를 최신 결함으로 지목하지 않는다', t => {
  const db = setup(t);
  db.exec(`INSERT INTO strategy_signals VALUES
    ('20261214','0.0.26','bot_03_bb','REAL','KR','전략 필수 시가·고가·저가 데이터 부족',15464),
    ('20261214','0.0.26','bot_03_bb','REAL','KR','대기',27189),
    ('20261214','0.0.33','bot_03_bb','REAL','KR','대기',23924),
    ('20261214','0.0.31','bot_03_bb','REAL','US','미국 정규장 외 일봉 대기 시가·저가 데이터 부족',3413),
    ('20261214','0.0.33','bot_03_bb','REAL','US','미국 정규장 외 일봉 대기 시가·저가 데이터 부족',23984),
    ('20261214','0.0.33','bot_03_bb','REAL','US','대기',33386);
    INSERT INTO strategy_conditions VALUES
    ('20261214','0.0.33','bot_03_bb','REAL','US','최소 거래대금',33386,33386,23984),
    ('20261214','0.0.33','bot_03_bb','REAL','US','시가 자료',33386,33386,23984)`);
  runDailyReview(db, now);
  const {report} = readDailyReview(db);
  const [kr, us] = report.rows[0].markets;
  assert.equal(kr.evaluated, 66577);
  assert.equal(us.evaluated, 60783);
  assert.equal(report.prompt, '');
  assert.match(kr.notes.join(' '), /0\.0\.26.*15464\/42653/);
  assert.match(us.notes.join(' '), /세션 미기록/);
});

test('시간외 전일 봉 대기는 분리하고 정규장 누락은 동일 버전 분모로 경고한다', t => {
  const db = setup(t);
  const bot = { bot_id: 'bot_03_bb', strategy_type: 'MEAN_REVERSION', min_volume_krw: 1 };
  const q = { code: 'AAPL', market: 'US', price: 100, ma20: 100, lastBarDate: '20261211', volume: 0 };
  for (const session of ['US_PRE_MARKET', 'US_REGULAR']) {
    const batch = signalBatch(db, bot, 'REAL', now - 36000000);
    for (let i = 0; i < 5; i++) {
      const quote = { ...q, usSessionAtQuote: session };
      assert.deepEqual(batch.evaluate(quote, 1), evaluatePureQuantAlgorithm(bot, quote, { marketBreadth: 1 }));
    }
    batch.flush();
    const report = buildDailyReview(db, '2026-12-15', now);
    const us = report.rows[0].markets[1];
    assert.match(us.notes.join(' '), /시간외 일봉 대기/);
    if (session === 'US_PRE_MARKET') assert.equal(report.prompt, '');
    else {
      assert.match(report.prompt, /5\/5회/);
      assert.equal(us.conditions.find(c => c.name === '최소 거래대금').missing, 5);
    }
  }
});

test('미국 미지원 수급과 정규장 필수 가격 결함을 구분한다', t => {
  const db = setup(t);
  db.exec(`INSERT INTO strategy_conditions VALUES
    ('20261214','0.0.34','bot_03_bb','REAL','US','외인·기관 수급 자료',0,0,100);
    INSERT INTO strategy_signals VALUES
    ('20261214','0.0.33','bot_03_bb','REAL','US','대기',1000),
    ('20261214','0.0.34','bot_03_bb','REAL','US','미국 정규장 중 시가 데이터 부족',5)`);
  runDailyReview(db, now);
  const {report} = readDailyReview(db);
  assert.match(report.rows[0].markets[1].notes.join(' '), /미지원/);
  assert.match(report.prompt, /필수 가격 5\/5회/);
});

import { analysisInput, antigravityResult, createReviewAnalyzer, createDailyAnalysisSchedule } from '../backend/services/review_codex.mjs';
import { setImmediate as nextTick } from 'node:timers/promises';

test('Codex에 저장된 점검만 전달하고 중복 실행 없이 날짜별 완료본을 재사용한다', async t => {
  const db = setup(t);
  runDailyReview(db, now);
  const { report } = readDailyReview(db);
  report.prompt = '분석 요청 원문';
  report.account = 'PRIVATE';
  report.rows[0].name = 'PRIVATE';
  let calls = 0, finish, input;
  const analyzer = createReviewAnalyzer(async value => {
    calls++;
    input = value;
    return new Promise(resolve => { finish = resolve; });
  });
  assert.equal(analyzer.start(db, report).state, 'running');
  assert.equal(analyzer.start(db, report).state, 'running');
  assert.equal(analyzer.start(db, { ...report, date: '2026-12-14' }).state, 'busy');
  await nextTick();
  assert.match(input, /분석 요청 원문/);
  assert.match(input, /VIRTUAL/);
  assert.doesNotMatch(input, /PRIVATE/);
  finish('진단 결과');
  await nextTick();
  assert.equal(analyzer.start(db, report).text, '진단 결과');
  assert.equal(calls, 1);
  const restarted = createReviewAnalyzer();
  assert.equal(restarted.status(db, report.date).text, '진단 결과');
  assert.equal(restarted.status(db, '2026-12-14').state, 'idle');
});

test('Codex 실패 원문은 숨기고 재시도하며 수정 후보 없는 날도 분석한다', async t => {
  const db = setup(t);
  runDailyReview(db, now);
  const { report } = readDailyReview(db);
  let fail = true;
  const analyzer = createReviewAnalyzer(async input => {
    if (fail) throw new Error('SECRET');
    return input;
  });
  analyzer.start(db, report);
  await nextTick();
  const result = analyzer.status(db, report.date);
  assert.equal(result.state, 'failed');
  assert.doesNotMatch(result.message, /SECRET/);
  fail = false;
  analyzer.start(db, report);
  await nextTick();
  assert.match(analyzer.status(db, report.date).text, /수정 후보가 없는 날/);
});

test('같은 날짜의 두 도구는 독립적으로 실행하고 재기동 후에도 결과가 뒤섞이지 않는다', async t => {
  const db = setup(t);
  runDailyReview(db, now);
  const {report} = readDailyReview(db);
  const codex = createReviewAnalyzer(async () => '기존 리포트');
  const agy = createReviewAnalyzer(async () => '추가 리포트', 'antigravity');
  assert.equal(codex.start(db, report).state, 'running');
  assert.equal(agy.start(db, report).state, 'running');
  await nextTick();
  assert.equal(createReviewAnalyzer().status(db, report.date).text, '기존 리포트');
  assert.equal(createReviewAnalyzer(undefined, 'antigravity').status(db, report.date).text, '추가 리포트');
});

test('Antigravity는 승인 모드와 최종 성공 결과를 확인하고 중간 출력과 실패 응답은 제외한다', () => {
  const events = [
    {event:'init',init:{permission_mode:'request-review'}},
    {event:'step_update',step_update:{text_delta:'중간 출력'}},
    {event:'result',result:{status:'SUCCESS',response:'완료\n'}},
  ];
  const parse = () => antigravityResult(events.map(e => JSON.stringify(e)).join('\n'));
  assert.equal(parse(), '완료');
  events[0].init.permission_mode = 'always-proceed';
  assert.throws(parse);
  events[0].init.permission_mode = 'request-review';
  events[2].result.status = 'ERROR';
  assert.throws(parse);
  events.pop();
  assert.throws(parse);
});

test('명시적 수동 재분석만 실행하고 실패 시 이전 리포트 유지, 성공 후 오래된 요청 무시', async t => {
  const db = setup(t);
  runDailyReview(db, now);
  const { report } = readDailyReview(db);
  const old = '2026-12-16T03:05:15.937Z';
  db.prepare('INSERT INTO daily_codex_reports VALUES (?,?,?)').run(report.date, old, '기존');
  let calls = 0;
  const analyzer = createReviewAnalyzer(async () => {
    if (++calls === 1) throw new Error('TIMEOUT');
    return '갱신';
  });
  assert.equal(analyzer.start(db, report).state, 'done');
  assert.equal(analyzer.start(db, report, old).state, 'running');
  assert.equal(analyzer.start(db, report, old).text, '기존');
  await nextTick();
  assert.equal(analyzer.status(db, report.date).state, 'failed');
  assert.equal(analyzer.status(db, report.date).text, '기존');
  analyzer.start(db, report, old);
  await nextTick();
  assert.equal(analyzer.start(db, report, old).text, '갱신');
  await nextTick();
  assert.equal(calls, 2);
});

test('오전 9시 당일 저장된 점검을 자동 분석하고 재기동 시 완료본을 보존한다', async t => {
  const db = setup(t);
  runDailyReview(db, now);
  const { report } = readDailyReview(db);
  let calls = 0;
  const codex = createReviewAnalyzer(async () => { calls++; return '보고서'; });
  const check = createDailyAnalysisSchedule({codex});
  assert.equal(check(db, report, now - 1), false);
  assert.equal(codex.status(db, report.date).state, 'idle');
  check(db, report, now);
  check(db, report, now + 10000);
  await nextTick();
  assert.equal(createDailyAnalysisSchedule({codex})(db, report, now + 60000), true);
  assert.equal(calls, 1);
  assert.equal(codex.status(db,report.date).text, '보고서');
});

test('자동 분석 실패 시 5분 간격 1회만 재시도한다', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const db = setup(t);
  runDailyReview(db, now);
  const { report } = readDailyReview(db);
  let calls = 0;
  const codex = createReviewAnalyzer(async () => { calls++; throw new Error('TIMEOUT'); });
  const check = createDailyAnalysisSchedule({codex});
  for (const delay of [0, 30000, 299999, 300000, 700000]) {
    check(db,report,now + delay);
    await nextTick();
    assert.equal(calls, delay < 300000 ? 1 : 2);
    assert.equal(log.mock.callCount(), calls);
  }
});

test('추가 질문은 리포트와 최근 문답을 전달하고 날짜·도구·재분석 시각별로 분리한다', async t => {
  const db = setup(t);
  runDailyReview(db, now);
  const { report } = readDailyReview(db);
  const completedAt = '2026-12-15T00:00:01Z';
  db.prepare('INSERT INTO daily_codex_reports VALUES (?,?,?)').run(report.date,completedAt,'원본 보고서');
  db.prepare('INSERT INTO daily_antigravity_reports VALUES (?,?,?)').run(report.date,completedAt,'별도 보고서');
  const prompts = [];
  const analyzer = createReviewAnalyzer(async input => { prompts.push(input); return '답변' + prompts.length; });
  const ask = (turn, question) => analyzer.ask(db, report, {question, completedAt, turn});
  assert.equal(ask(0,'   ').state,'invalid');
  assert.equal(ask(0,'a'.repeat(2001)).state,'invalid');
  assert.equal(ask(0,'첫 질문').state,'running');
  assert.equal(ask(0,'중복').state,'busy');
  await nextTick();
  assert.equal(ask(0,'중복').state,'stale');
  assert.equal(ask(1,'후속 질문').state,'running');
  await nextTick();
  assert.match(prompts[1], /원본 보고서.*첫 질문.*답변1.*후속 질문/);
  assert.doesNotMatch(prompts[1], /별도 보고서/);
  assert.equal(createReviewAnalyzer().status(db,report.date).turns.length, 2);
  assert.equal(createReviewAnalyzer(undefined,'antigravity').status(db,report.date).turns.length, 0);
  analyzer.start(db,report,completedAt);
  await nextTick();
  assert.equal(analyzer.status(db,report.date).turns.length,0);
  assert.equal(ask(2,'이전 리포트').state,'stale');
});

test('점검 이후 확정된 주문은 상태만 재조회하고 저장된 미확정 기록을 보존한다', async t => {
  const db=setup(t);
  db.exec(`INSERT INTO order_intents(client_order_id,bot_id,symbol,side,market,status,error_msg,created_at,updated_at)
    VALUES ('id','bot_03_bb','MSFT','BUY','US','TIMEOUT_UNKNOWN','SECRET','2026-12-14T16:00:00Z','2026-12-14T16:00:00Z')`);
  runDailyReview(db,now);
  db.exec("UPDATE order_intents SET status='CONFIRMED'");
  const {report} = readDailyReview(db);
  const analyzer=createReviewAnalyzer(async text => text);
  analyzer.start(db,report);
  await nextTick();
  const input=analyzer.status(db,report.date).text;
  assert.match(input,/"counts":\{"CONFIRMED":1\}/);
  assert.doesNotMatch(input,/SECRET/);
  assert.equal(readDailyReview(db).report.rows[0].markets[1].pending,1);
});

test('일별 보고서와 추가 답변은 주식 전문가가 개인 투자자에게 쉽게 설명하는 문체를 공유한다', () => {
  const report = { rows: [] };
  const full = analysisInput(report);
  const reply = analysisInput(report, null, true);
  for (const input of [full, reply]) {
    assert.match(input, /주식 전문가.*개인 투자자.*해요체/);
    assert.match(input, /전문 용어/);
    assert.match(input, /20거래일 평균 주가/);
    assert.doesNotMatch(input, /코인 전문가/);
  }
  assert.match(full, /질문형 소제목/);
  assert.match(reply, /전체 리포트를 반복하지 마세요/);
  assert.doesNotMatch(reply, /질문형 소제목/);
});

test('부분 매도 시 홀수 매수 수수료를 청산분과 두 잔량 원장에 중복 배분하지 않는다', async t => {
  const { openTradeAndPosition, closeTradeAndPosition } = await import('../backend/common/trade_ledger.mjs');
  const db = setup(t);
  const ids = openTradeAndPosition(db, {
    botId:'bot_03_bb', tradeMode:'REAL', stockCode:'MSFT', stockName:'Microsoft',
    orderNo:'buy', price:1000, qty:2, amount:2000, buyFee:5,
  });
  closeTradeAndPosition(db, {
    ...ids, allowPartial:true, sellOrderNo:'half', sellPrice:1100, sellQty:1,
    sellAmount:1100, feeAndTax:6, profitKrw:94, profitPct:9.4,
  });
  assert.equal(db.prepare('SELECT buy_fee FROM bot_positions').get().buy_fee, 2);
  assert.equal(db.prepare("SELECT fee_and_tax FROM trades WHERE status='HOLDING'").get().fee_and_tax, 2);
});

test('일별 거래비용은 청산분만 모드별로 집계하고 비용으로 손실 전환된 건을 구분한다', t => {
  const db = setup(t);
  const insert = db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,buy_date,sell_date,buy_amount,sell_amount,fee_and_tax,profit_krw,status)
    VALUES ('bot_03_bb',?,'MSFT','2026-12-11T16:00:00Z',?,10000,?,?,?,?)`);
  const day = '2026-12-14T17:00:00Z';
  insert.run('REAL', day, 10020, 50, -30, 'CLOSED');
  insert.run('REAL', day, 10010, 50, -40, 'CLOSED');
  insert.run('REAL', null, null, 25, null, 'HOLDING');
  insert.run('VIRTUAL', day, 10100, 50, 50, 'CLOSED');
  const report = buildDailyReview(db, '2026-12-15', now);
  const us = report.rows.find(r => r.mode === 'REAL').markets.find(m => m.market === 'US');
  assert.deepEqual([us.grossPnl, us.costs, us.pnl, us.costLosses], [30,100,-70,2]);
  assert.equal(us.status,'watch');
  assert.equal(report.costSummary.REAL.costs,100);
  assert.equal(report.costSummary.VIRTUAL.pnl,50);
  assert.equal(report.costSummary.VIRTUAL.costLosses,0);
});

test('MSFT 원장 비용과 현행 왕복 추정 비용을 분리하고 과거 순손익을 유지한다', t => {
  const db = setup(t);
  db.exec(`INSERT INTO trades(bot_id,trade_mode,stock_code,buy_date,sell_date,buy_amount,sell_amount,fee_and_tax,profit_krw,status)
    VALUES ('bot_03_bb','REAL','MSFT','2026-12-11T16:00:00Z','2026-12-14T17:00:00Z',3112,3237,8,117,'CLOSED')`);
  const { REAL } = buildDailyReview(db, '2026-12-15', now).costSummary;
  assert.deepEqual([REAL.grossPnl, REAL.costs, REAL.estimatedCosts, REAL.pnl], [125,8,16,117]);
});

test('장중 분봉은 신선한 정규장 관측치만 반영하고 중복·역순·근사 VWAP을 배제한다', async t => {
  const { recordMinutes } = await import('../backend/services/intraday_review.mjs');
  const db = setup(t);
  const start = Date.parse('2026-12-14T15:30:00Z');
  function tick(seconds,price,extra={}) {
    const fetchedAt = start + seconds*1000;
    recordMinutes(db,[{code:'AAPL',market:'US',current_price:price,vwap:105,volume:100+seconds,fetchedAt,...extra}],Math.max(fetchedAt,start+30000));
  }
  tick(0,100);
  tick(10,112);
  tick(20,95);
  tick(30,108,{isVwapApproximate:true});
  tick(30,200);
  tick(25,300);
  tick(61,100,{isMock:true});
  tick(65,100,{isSyntheticCandles:true});
  tick(120,100,{fetchedAt:start});
  tick(6*3600,100);
  const rows=db.prepare('SELECT * FROM intraday_minutes').all();
  assert.equal(rows.length,1);
  const x=rows[0];
  assert.deepEqual([x.open,x.high,x.low,x.close,x.samples,x.vwap,x.cumulative_volume],[100,112,95,108,4,null,130]);
});

test('종료 후 5·15·30분 관측과 BOT 08 대안 청산은 원장을 바꾸지 않고 누락 구간을 건너뛰지 않는다',async t=>{
  const { recordMinutes, captureVwapExit }=await import('../backend/services/intraday_review.mjs');
  const db=setup(t);
  const start=Date.parse('2026-12-14T15:30:00Z');
  const bot={bot_id:'bot_08_stoch_vwap_scalp',strategy_type:'VWAP_STOCH_SCALP',stop_loss_pct:-1.2,take_profit_pct:2.5};
  const id=db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,buy_date,sell_date,buy_price,sell_price,buy_amount,sell_amount,sell_qty,fee_and_tax,profit_krw,status,sell_reason)
    VALUES (?,'VIRTUAL','AAPL','2026-12-14T15:00:00Z','2026-12-14T15:30:00Z',10000,9945,10000,9945,1,50,-105,'CLOSED','[VWAP이탈청산]')`).run(bot.bot_id).lastInsertRowid;
  const q={code:'AAPL',market:'US',current_price:9945,vwap:10000};
  captureVwapExit(db,bot,{trade_id:id,avg_buy_price:10000,highest_price:10000,stock_code:'AAPL'},q,start);
  const tick=(i,price)=>recordMinutes(db,[{...q,current_price:price,bidPrice1:price-1,fetchedAt:start+i*60000}],start+i*60000);
  tick(1,10000);
  tick(3,9930);
  tick(5,10100);
  tick(16,10200);
  tick(30,10300);
  const read=()=>buildDailyReview(db,'2026-12-15',now).exitReview[0];
  assert.deepEqual(read().prices,[10100,null,10300]);
  assert.equal(read().alternative,null);
  tick(2,10000);
  const result=read();
  assert.equal(result.alternative.price,9929);
  assert.equal(result.alternative.pnl,-121);
  assert.equal(result.alternative.delta,-16);
  assert.equal(db.prepare('SELECT profit_krw FROM trades WHERE id=?').get(id).profit_krw,-105);
});

test('최근 30일 매수 버전 성과는 현지 청산일·봇·모드를 구분하고 미래와 보유분을 제외한다', t=>{
  const db=setup(t);
  const insert=db.prepare(`INSERT INTO trades(bot_id,trade_mode,stock_code,buy_date,sell_date,algo_version,profit_krw,buy_amount,status)
    VALUES ('bot_03_bb',?,'AAPL','2026-11-01T15:00:00Z',?,?,?,10000,?)`);
  for(const [date,version,pnl,mode] of [
    ['2026-11-14','0.0.48',300],['2026-11-15','0.0.49',200],['2026-12-14','0.0.49',-100],
    ['2026-12-14','0.0.50',50],['2026-12-14','0.0.50',20,'REAL'],['2026-12-15','0.0.51',500],
  ]) insert.run(mode||'VIRTUAL',date+'T16:00:00Z',version,pnl,'CLOSED');
  insert.run('VIRTUAL',null,'0.0.51',null,'HOLDING');
  const stats=buildDailyReview(db,'2026-12-15',now).versionPerformance;
  assert.equal(stats.length,3);
  const v=stats.find(r=>r.version==='0.0.49');
  assert.deepEqual([v.closed,v.wins,v.pnl,v.returnPct],[2,1,100,0.5]);
});

test('0.6% 비교는 손절을 우선하고 신호가 없으면 30분에 평가하며 장 종료 후로 이월하지 않는다',async t=>{
  const {recordMinutes,captureVwapExit,reviewExit}=await import('../backend/services/intraday_review.mjs');
  const db=setup(t);
  const start=Date.parse('2026-12-14T15:30:00Z');
  const bot={bot_id:'bot_08_stoch_vwap_scalp',strategy_type:'VWAP_STOCH_SCALP',stop_loss_pct:-1.2,take_profit_pct:2.5};
  const trade={id:1,bot_id:bot.bot_id,trade_mode:'VIRTUAL',stock_code:'AAPL',sell_reason:'[VWAP이탈청산]',
    sell_date:new Date(start).toISOString(),sell_amount:9945,sell_price:9945,sell_qty:1,profit_krw:-105};
  const q={code:'AAPL',market:'US',current_price:9945,vwap:10000};
  captureVwapExit(db,bot,{trade_id:1,avg_buy_price:10000,stock_code:'AAPL'},q,start);
  const read=()=>reviewExit(db,trade,'US',now);
  for(let i=1;i<=30;i++){
    const fetchedAt=start+i*60000;
    recordMinutes(db,[{...q,fetchedAt}],fetchedAt);
  }
  assert.equal(read().alternative.reason,'30분 평가');
  assert.equal(read().alternative.delta,0);
  recordMinutes(db,[{...q,current_price:9700,fetchedAt:start+61000}],start+61000);
  assert.equal(read().alternative.reason,'원칙손절');
  assert.equal(read().alternative.price,9700);
  assert.equal(reviewExit(db,{...trade,trade_mode:'REAL'},'US',now).alternative,null);
  const later=start+31*86400000;
  recordMinutes(db,[{...q,fetchedAt:later}],later);
  assert.deepEqual(read().prices,[null,null,null]);
  assert.equal(db.prepare('SELECT count(*) n FROM vwap_exit_context').get().n,0);
});

test('청산 시각이 분 말미(:58)여도 연속 분봉의 5·15·30분 가격과 30분 대안 평가가 누락되지 않는다', async t => {
  const { recordMinutes, captureVwapExit, reviewExit } = await import('../backend/services/intraday_review.mjs');
  const db = setup(t);
  const baseMin = Date.parse('2026-12-14T15:30:00Z');
  const soldMs = baseMin + 58000; // 15:30:58Z
  const bot = { bot_id: 'bot_08_stoch_vwap_scalp', strategy_type: 'VWAP_STOCH_SCALP', stop_loss_pct: -1.2, take_profit_pct: 2.5 };
  const trade = {
    id: 2, bot_id: bot.bot_id, trade_mode: 'VIRTUAL', stock_code: 'AAPL', sell_reason: '[VWAP이탈청산]',
    sell_date: new Date(soldMs).toISOString(), sell_amount: 9945, sell_price: 9945, sell_qty: 1, profit_krw: -105,
  };
  const q = { code: 'AAPL', market: 'US', current_price: 9945, vwap: 10000 };
  captureVwapExit(db, bot, { trade_id: 2, avg_buy_price: 10000, stock_code: 'AAPL' }, q, soldMs);
  for (let i = 1; i <= 31; i++) {
    // 1~30분은 :55초(sold의 :58초보다 이름), 31분은 :59초(sold+31분보다 1초 늦음) 관측 시뮬레이션
    const secOffset = i === 31 ? 59000 : 55000;
    const fetchedAt = baseMin + i * 60000 + secOffset;
    recordMinutes(db, [{ ...q, current_price: 10000 + i, bidPrice1: 10000 + i, fetchedAt }], fetchedAt);
  }
  const reviewed = reviewExit(db, trade, 'US', now);
  assert.deepEqual(reviewed.prices, [10006, 10016, 10031]);
  assert.equal(reviewed.alternative.reason, '30분 평가');
  assert.equal(reviewed.alternative.price, 10031);
});
