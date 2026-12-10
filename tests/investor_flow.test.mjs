import test from 'node:test';
import assert from 'node:assert/strict';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const {
  parseInvestorNetAmount,
  normalizeInvestorFlowRows,
  KiwoomClient,
} = await import('../backend/common/kiwoom_client.mjs');
const {
  getTodayKstDateStr,
  getKstParts,
  isKrRegularSession,
  isAfterKrCloseFinalization,
  saveInvestorFlows,
  loadInvestorFlows,
  computeStreakFromRows,
  computeFinalizedStreak,
  getInvestorStreakAsOf,
  getEffectiveInvestorStreak,
  syncInvestorFlows,
  refreshIntradayProvisional,
  clearInvestorFlowMemoryCacheForTest,
} = await import('../backend/services/investor_flow_service.mjs');
const { evaluatePureQuantAlgorithm } = await import('../backend/common/quant_algorithms.mjs');

const db = await initDatabase();

// 2026-12-10은 목요일이다. KST 시각을 UTC로 환산해 고정한다.
const THU_1000_KST = Date.UTC(2026, 11, 10, 1, 0, 0); // 10:00 KST (장중)
const THU_1630_KST = Date.UTC(2026, 11, 10, 7, 30, 0); // 16:30 KST (마감 후 확정)
const SAT_1000_KST = Date.UTC(2026, 11, 12, 1, 0, 0); // 토요일

function resetFlows() {
  clearInvestorFlowMemoryCacheForTest();
  db.prepare('DELETE FROM investor_daily_flows').run();
}

function flowRow(tradeDate, foreign, institution, individual = 0) {
  return {
    trade_date: tradeDate,
    close_price: 70000,
    foreign_net_amt: foreign,
    institution_net_amt: institution,
    individual_net_amt: individual,
    etc_corp_net_amt: -(foreign + institution + individual),
  };
}

test('IF-1. parseInvestorNetAmount: 부호와 쉼표를 보존하고 파싱 불가면 NaN', () => {
  assert.equal(parseInvestorNetAmount('+1,584'), 1584);
  assert.equal(parseInvestorNetAmount('-61,779'), -61779);
  assert.equal(parseInvestorNetAmount('0'), 0);
  assert.equal(Number.isNaN(parseInvestorNetAmount('')), true);
  assert.equal(Number.isNaN(parseInvestorNetAmount(null)), true);
  assert.equal(Number.isNaN(parseInvestorNetAmount('abc')), true);
});

test('IF-2. normalizeInvestorFlowRows: ka10060 공식 예시 행 파싱 + 중복 제거 + 내림차순', () => {
  const rows = normalizeInvestorFlowRows([
    { dt: '20241107', cur_prc: '+61300', pred_pre: '+4000', acc_trde_prica: '1105968', ind_invsr: '1584', frgnr_invsr: '-61779', orgn: '60195', fnnc_invt: '25514', insrnc: '0', invtrt: '0', etc_fnnc: '34619', bank: '4', penfnd_etc: '-1', samo_fund: '58', natn: '0', etc_corp: '0', natfor: '1' },
    { dt: '20241106', cur_prc: '+74800', pred_pre: '+17200', acc_trde_prica: '448203', ind_invsr: '-639', frgnr_invsr: '-7', orgn: '646', fnnc_invt: '-47', insrnc: '15', invtrt: '-2', etc_fnnc: '730', bank: '-51', penfnd_etc: '1', samo_fund: '0', natn: '0', etc_corp: '0', natfor: '0' },
    { dt: '20241107', cur_prc: '+61300', ind_invsr: '1584', frgnr_invsr: '-61779', orgn: '60195', etc_corp: '0' },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].trade_date, '20241107');
  assert.equal(rows[0].foreign_net_amt, -61779);
  assert.equal(rows[0].institution_net_amt, 60195);
  assert.equal(rows[1].trade_date, '20241106');
  assert.equal(rows[1].foreign_net_amt, -7);
});

test('IF-3. KST 시각 판정: 정규장·마감 확정·오늘 날짜', () => {
  assert.equal(getTodayKstDateStr(THU_1000_KST), '20261210');
  assert.equal(isKrRegularSession(THU_1000_KST), true);
  assert.equal(isKrRegularSession(THU_1630_KST), false);
  assert.equal(isKrRegularSession(SAT_1000_KST), false);
  assert.equal(isAfterKrCloseFinalization(THU_1000_KST), false);
  assert.equal(isAfterKrCloseFinalization(THU_1630_KST), true);
  assert.equal(getKstParts(THU_1000_KST).weekday, 'Thu');
});

test('IF-4. computeStreakFromRows: 양매수 연속만 세고, 한쪽 매도·결측에서 멈춘다', () => {
  const bothBuy3 = [
    flowRow('20261209', 100, 200),
    flowRow('20261208', 50, 30),
    flowRow('20261207', 10, 5),
    flowRow('20261204', 10, 5),
  ];
  assert.equal(computeStreakFromRows(bothBuy3, '20261210'), 4);
  const recentSell = [flowRow('20261209', -10, 200), ...bothBuy3.slice(1)];
  assert.equal(computeStreakFromRows(recentSell, '20261210'), 0);
  const middleBreak = [
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
    flowRow('20261207', 100, -5),
    flowRow('20261204', 100, 200),
  ];
  assert.equal(computeStreakFromRows(middleBreak, '20261210'), 2);
  const missingValue = [
    flowRow('20261209', 100, 200),
    { trade_date: '20261208', foreign_net_amt: NaN, institution_net_amt: 200 },
  ];
  assert.equal(computeStreakFromRows(missingValue, '20261210'), 1);
  assert.equal(computeStreakFromRows([], '20261210'), null);
  // 기준일 이후 행은 보지 않는다 (백테스트 as-of): 20261208 기준이면 07·04일 2일 연속
  assert.equal(computeStreakFromRows(bothBuy3, '20261208'), 2);
});

test('IF-5. save/load: 오늘 행은 장중 잠정, 16:00 이후 확정. 확정 행은 잠정치로 덮지 않는다', () => {
  resetFlows();
  const rows = [
    flowRow('20261210', 100, 200),
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
  ];
  saveInvestorFlows('005930', rows, { nowMs: THU_1000_KST, dbOverride: db });
  let loaded = loadInvestorFlows('005930', { dbOverride: db });
  assert.equal(loaded.length, 3);
  assert.equal(Number(loaded.find((r) => r.trade_date === '20261210').is_finalized), 0);
  assert.equal(Number(loaded.find((r) => r.trade_date === '20261209').is_finalized), 1);

  // 16:30에 다시 저장하면 오늘 행이 확정으로 바뀐다
  saveInvestorFlows('005930', rows, { nowMs: THU_1630_KST, dbOverride: db });
  loaded = loadInvestorFlows('005930', { dbOverride: db });
  assert.equal(Number(loaded.find((r) => r.trade_date === '20261210').is_finalized), 1);

  // 확정된 뒤 잠정치(다른 금액)로 다시 저장해도 확정값이 유지된다
  saveInvestorFlows('005930', [flowRow('20261210', 999, 888)], { nowMs: THU_1000_KST, dbOverride: db });
  loaded = loadInvestorFlows('005930', { dbOverride: db });
  assert.equal(Number(loaded.find((r) => r.trade_date === '20261210').foreign_net_amt), 100);
  assert.equal(Number(loaded.find((r) => r.trade_date === '20261210').is_finalized), 1);
});

test('IF-6. getEffectiveInvestorStreak: 확정 2 + 오늘 장중 양매수 = 유효 3 (잠정)', () => {
  resetFlows();
  saveInvestorFlows('005930', [
    flowRow('20261210', 100, 200),
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
    flowRow('20261207', -10, 200),
  ], { nowMs: THU_1000_KST, dbOverride: db });
  const eff = getEffectiveInvestorStreak('005930', { nowMs: THU_1000_KST, dbOverride: db });
  assert.equal(eff.finalizedStreak, 2);
  assert.equal(eff.effectiveStreak, 3);
  assert.equal(eff.provisional, true);
  assert.equal(eff.provisionalSource, 'ka10060');

  // 오늘 한쪽이 순매도면 유효 streak는 확정 그대로다
  resetFlows();
  saveInvestorFlows('005930', [
    flowRow('20261210', 100, -50),
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
  ], { nowMs: THU_1000_KST, dbOverride: db });
  const eff2 = getEffectiveInvestorStreak('005930', { nowMs: THU_1000_KST, dbOverride: db });
  assert.equal(eff2.finalizedStreak, 2);
  assert.equal(eff2.effectiveStreak, 2);
  assert.equal(eff2.provisional, false);

  // 데이터가 없으면 null (bot_02 차단)
  resetFlows();
  assert.equal(getEffectiveInvestorStreak('005930', { nowMs: THU_1000_KST, dbOverride: db }), null);
});

test('IF-7. getEffectiveInvestorStreak: 16:30 이후 오늘 확정 행은 잠정 +1 없이 확정 streak에 포함', () => {
  resetFlows();
  saveInvestorFlows('005930', [
    flowRow('20261210', 100, 200),
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
  ], { nowMs: THU_1630_KST, dbOverride: db });
  const eff = getEffectiveInvestorStreak('005930', { nowMs: THU_1630_KST, dbOverride: db });
  assert.equal(eff.finalizedStreak, 3);
  assert.equal(eff.effectiveStreak, 3);
  assert.equal(eff.provisional, false);
});

test('IF-8. getInvestorStreakAsOf: 백테스트 날짜 기준 streak (백필 데이터)', () => {
  resetFlows();
  saveInvestorFlows('005930', [
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
    flowRow('20261207', 100, 200),
    flowRow('20261204', -10, 200),
    flowRow('20261203', 100, 200),
  ], { nowMs: THU_1000_KST, dbOverride: db });
  assert.equal(getInvestorStreakAsOf('005930', '20261210', { dbOverride: db }), 3);
  assert.equal(getInvestorStreakAsOf('005930', '2026-12-08', { dbOverride: db }), 1);
  assert.equal(getInvestorStreakAsOf('005930', '20261205', { dbOverride: db }), 0);
  assert.equal(getInvestorStreakAsOf('000660', '20261210', { dbOverride: db }), null);
});

test('IF-9. bot_02 진입: 서비스 streak 3이면 진입, 2면 차단, 없으면 차단', () => {
  const bot02 = db.prepare("SELECT * FROM bots WHERE bot_id = 'bot_02_inst_dual_momentum'").get();
  assert.ok(bot02, 'bot_02 시드 존재');
  const base = {
    code: '005930', current_price: 105000, price: 105000,
    ma20: 100000, ma60: 98000, ret20d: 5.0, rsi14: 60,
    open: 103000, high: 106000, low: 102000, volume: 1000000, volume_ratio: 1.5,
  };
  const withStreak3 = evaluatePureQuantAlgorithm(bot02, { ...base, inst_net_buy_streak: 3 });
  assert.equal(withStreak3.shouldBuy, true);
  const withStreak2 = evaluatePureQuantAlgorithm(bot02, { ...base, inst_net_buy_streak: 2 });
  assert.equal(withStreak2.shouldBuy, false);
  const noStreak = evaluatePureQuantAlgorithm(bot02, { ...base });
  assert.equal(noStreak.shouldBuy, false);
  assert.match(noStreak.reason, /데이터 없음/);
});

function makeKiwoomClientWithStub(fetchImpl) {
  const client = new KiwoomClient(process.cwd());
  client.loadConfig = () => ({
    app_key: 'test-key',
    app_secret: 'test-secret',
    base_url: 'https://api.kiwoom.com',
    is_mock: false,
  });
  client.token = 'test-token';
  client.tokenExpiresAt = Date.now() + 3600_000;
  client.minIntervalMs = 0;
  client.lastRequestTime = 0;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  return { client, restore: () => { globalThis.fetch = prevFetch; } };
}

function fakeResp(body, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    json: async () => body,
  };
}

test('IF-10. fetchInvestorFlowChart: ka10060 페이지네이션(cont-yn/next-key) + 요청 규격', async () => {
  const calls = [];
  const { client, restore } = makeKiwoomClientWithStub(async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (calls.length === 1) {
      return fakeResp({
        return_code: 0,
        stk_invsr_orgn_chart: [
          { dt: '20261209', cur_prc: '+70000', ind_invsr: '0', frgnr_invsr: '100', orgn: '200', etc_corp: '-300' },
          { dt: '20261208', cur_prc: '+69000', ind_invsr: '0', frgnr_invsr: '50', orgn: '30', etc_corp: '-80' },
        ],
      }, { 'cont-yn': 'Y', 'next-key': 'KEY1' });
    }
    return fakeResp({
      return_code: 0,
      stk_invsr_orgn_chart: [
        { dt: '20261207', cur_prc: '+68000', ind_invsr: '0', frgnr_invsr: '10', orgn: '5', etc_corp: '-15' },
      ],
    }, { 'cont-yn': 'N' });
  });
  try {
    const rows = await client.fetchInvestorFlowChart('005930', { asOfDate: '20261210', maxPages: 10 });
    assert.equal(rows.length, 3);
    assert.equal(rows[0].trade_date, '20261209');
    assert.equal(rows[0].foreign_net_amt, 100);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://api.kiwoom.com/api/dostk/chart');
    assert.equal(calls[0].headers['api-id'], 'ka10060');
    assert.equal(calls[0].body.stk_cd, '005930');
    assert.equal(calls[0].body.amt_qty_tp, '1');
    assert.equal(calls[0].body.trde_tp, '0');
    assert.equal(calls[1].headers['cont-yn'], 'Y');
    assert.equal(calls[1].headers['next-key'], 'KEY1');
    // 미국 종목은 null
    assert.equal(await client.fetchInvestorFlowChart('AAPL'), null);
  } finally {
    restore();
  }
});

test('IF-11. fetchInvestorFlowChart: 토큰 없으면 null (호출 안 함)', async () => {
  const client = new KiwoomClient(process.cwd());
  client.loadConfig = () => ({ app_key: '', app_secret: '', base_url: 'https://api.kiwoom.com' });
  let called = 0;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => { called += 1; return fakeResp({}); };
  try {
    assert.equal(await client.fetchInvestorFlowChart('005930'), null);
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('IF-12. fetchIntradayInvestorRanking: ka10063 동시순매수 랭킹 맵', async () => {
  const calls = [];
  const { client, restore } = makeKiwoomClientWithStub(async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return fakeResp({
      return_code: 0,
      opmr_invsr_trde: [
        { stk_cd: '005930', stk_nm: '삼성전자', netprps_amt: '+12345' },
        { stk_cd: '000660', stk_nm: 'SK하이닉스', netprps_amt: '-999' },
      ],
    });
  });
  try {
    const ranking = await client.fetchIntradayInvestorRanking({ investor: '6', simultaneous: true });
    assert.equal(calls[0].url, 'https://api.kiwoom.com/api/dostk/mrkcond');
    assert.equal(calls[0].headers['api-id'], 'ka10063');
    assert.equal(calls[0].body.invsr, '6');
    assert.equal(calls[0].body.smtm_netprps_tp, '1');
    assert.equal(ranking.get('005930'), 12345);
    assert.equal(ranking.get('000660'), -999);
  } finally {
    restore();
  }
});

test('IF-13. syncInvestorFlows: 목 클라이언트로 동기화 + 저장', async () => {
  resetFlows();
  const mockClient = {
    fetchInvestorFlowChart: async (code) => [
      flowRow('20261209', 100, 200),
      flowRow('20261208', 50, 30),
    ],
  };
  const res = await syncInvestorFlows({
    codes: ['005930', '000660'],
    kiwoomClient: mockClient,
    nowMs: THU_1000_KST,
    dbOverride: db,
  });
  assert.equal(res.synced, 2);
  assert.equal(res.failed, 0);
  assert.equal(res.rowsSaved, 4);
  assert.equal(loadInvestorFlows('000660', { dbOverride: db }).length, 2);

  const noClient = await syncInvestorFlows({ codes: ['005930'], kiwoomClient: null, dbOverride: db });
  assert.equal(noClient.reason, 'NO_CLIENT');
  assert.equal(noClient.synced, 0);
});

test('IF-14. refreshIntradayProvisional: 확정 2인 종목만 갱신, 장외면 스킵', async () => {
  resetFlows();
  saveInvestorFlows('005930', [
    flowRow('20261209', 100, 200),
    flowRow('20261208', 100, 200),
  ], { nowMs: THU_1000_KST, dbOverride: db });
  saveInvestorFlows('000660', [
    flowRow('20261209', 100, 200),
  ], { nowMs: THU_1000_KST, dbOverride: db });

  let fetchCalls = [];
  const mockClient = {
    fetchInvestorFlowChart: async (code) => {
      fetchCalls.push(code);
      return [flowRow('20261210', 100, 200), flowRow('20261209', 100, 200)];
    },
    fetchIntradayInvestorRanking: async () => new Map(),
  };
  const res = await refreshIntradayProvisional({
    codes: ['005930', '000660'],
    kiwoomClient: mockClient,
    nowMs: THU_1000_KST,
    minStreak: 3,
    dbOverride: db,
  });
  assert.equal(res.refreshed, 1);
  assert.deepEqual(fetchCalls, ['005930']);
  const eff = getEffectiveInvestorStreak('005930', { nowMs: THU_1000_KST, dbOverride: db });
  assert.equal(eff.effectiveStreak, 3);
  assert.equal(eff.provisional, true);

  // 장 마감 후에는 OUTSIDE_SESSION
  fetchCalls = [];
  const res2 = await refreshIntradayProvisional({
    codes: ['005930'],
    kiwoomClient: mockClient,
    nowMs: THU_1630_KST,
    minStreak: 3,
    dbOverride: db,
  });
  assert.equal(res2.reason, 'OUTSIDE_SESSION');
  assert.deepEqual(fetchCalls, []);
});
