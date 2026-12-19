import './random_gate_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.USE_POSTGRES = 'false';
process.env.DB_MODE = 'SQLITE_ONLY';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { syncPgToSqliteBackup, syncOverseasDividendsDualDb } = await import('../backend/db/pg_sync.mjs');
const {
  buildMonthlyDateChunks,
  isOverseasDividendRecord,
  normalizeOverseasDividendItems,
  buildShareLedgerByTicker,
  enrichDividendSharesAndDps,
  KiwoomClient,
} = await import('../backend/common/kiwoom_client.mjs');
const {
  syncOverseasDividends,
  getOverseasDividendsBoard,
  getMonthlyDividendSeries,
  getTickerDividendBoard,
} = await import('../backend/services/dividend_service.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { createSignedSessionToken, getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');

const db = initDatabase();

test('1. overseas_dividends 스키마·인덱스 및 system_settings 초기 시드 검증', () => {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'overseas_dividends'")
    .all();
  assert.equal(tables.length, 1);

  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'overseas_dividends'")
    .all()
    .map((r) => r.name);
  assert.ok(indexes.includes('idx_overseas_dividends_pay_date'));
  assert.ok(indexes.includes('idx_overseas_dividends_pay_month'));
  assert.ok(indexes.includes('idx_overseas_dividends_ticker'));

  const lastDate = db
    .prepare("SELECT value FROM system_settings WHERE key = 'overseas_dividend_last_sync_date'")
    .get();
  const lastAt = db
    .prepare("SELECT value FROM system_settings WHERE key = 'overseas_dividend_last_sync_at'")
    .get();
  assert.equal(lastDate?.value, '');
  assert.equal(lastAt?.value, '');
});

test('2. 키움 REST API 월별 청크 분할 및 배당 레코드 필터링·정규화 검증', () => {
  const chunks = buildMonthlyDateChunks('2026-01-01', '2026-11-30');
  assert.equal(chunks.length, 11);
  assert.equal(chunks[0].startYmd, '20260101');
  assert.equal(chunks[0].endYmd, '20260131');
  assert.equal(chunks[1].endYmd, '20260228');
  assert.equal(chunks[10].startYmd, '20261101');
  assert.equal(chunks[10].endYmd, '20261130');

  const rawSamples = [
    {
      trde_dt: '20260325',
      stk_cd: 'NAS:SCHD',
      stk_nm: 'Schwab US Dividend Equity ETF',
      rmrk_nm: '외화배당금입금',
      crnc_cd: 'USD',
      hldg_qty: '120',
      frcr_trde_amt: '84.00',
      frcr_tax: '12.60',
      frcr_sttl_amt: '71.40',
      trde_no: '10001',
    },
    {
      trde_dt: '20260326',
      stk_cd: 'AAPL',
      stk_nm: '애플',
      rmrk_nm: '해외주식 보통매수',
      frcr_trde_amt: '500.00',
    },
    {
      trde_dt: '20260428',
      stk_cd: 'TSLY',
      stk_nm: '테슬라옵션배당일드맥스ETF',
      rmrk_nm: '세액추징(배당)출금',
      io_tp: '2',
      io_tp_nm: '출금',
      crnc_cd: 'KRW',
      trde_amt: '000000000093300',
    },
    {
      trde_dt: '20260427',
      stk_cd: 'QDTE',
      stk_nm: 'N-1000DTE커버드콜전략라운드힐ETF',
      rmrk_nm: '외국납부세환급(외화)입금',
      io_tp: '1',
      io_tp_nm: '입금',
      crnc_cd: 'USD',
      fc_trde_amt: '1.20',
    },
    {
      trde_dt: '20260303',
      trde_no: '000000003',
      stk_cd: 'MSTY',
      stk_nm: 'MSTR옵션배당일드맥스ETF',
      rmrk_nm: '배당금(외화)입금',
      io_tp: '1',
      io_tp_nm: '입금',
      crnc_cd: 'USD',
      fc_trde_amt: '12.07',
      frgn_pay_txam: '1.81',
      fc_exct_amt: '10.26',
    },
  ];

  const filtered = rawSamples.filter((r) => isOverseasDividendRecord(r, 'kt00015'));
  assert.equal(filtered.length, 2);

  const normalized = normalizeOverseasDividendItems(filtered, 1380);
  assert.equal(normalized.length, 2);
  const msty = normalized.find((x) => x.ticker === 'MSTY');
  assert.equal(msty.pay_date, '2026-03-03');
  assert.equal(msty.gross_amount, 12.07);
  assert.equal(msty.tax_amount, 1.81);
  assert.equal(msty.net_amount, 10.26);

  const schd = normalized.find((x) => x.ticker === 'SCHD');
  assert.equal(schd.ticker, 'SCHD');
  assert.equal(schd.pay_date, '2026-03-25');
  assert.equal(schd.pay_month, '2026-03');
  assert.equal(schd.gross_amount, 84);
  assert.equal(schd.tax_amount, 12.6);
  assert.equal(schd.net_amount, 71.4);
  assert.equal(schd.dividend_per_share, 0.7);
  assert.equal(schd.net_amount_krw, Math.round(71.4 * 1380));
});

test('3. 최초(2026-01-01~오늘) 동기화 -> 증분(last_sync_date~오늘) 동기화 -> unique_key 중복 방지 -> 50건 페이징 & 12개월 시계열 검증', async () => {
  const fetchCalls = [];

  // 65건 샘플 생성 (1페이지 50건 + 2페이지 15건 검증용)
  const initialBatch = Array.from({ length: 64 }, (_, i) => {
    const monthNum = (i % 10) + 1; // 1월~10월 분포 (11월, 12월 중 일부 빈 달 확인 가능)
    const dayNum = (i % 27) + 1;
    const payDate = `2026-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    const ticker = i % 2 === 0 ? 'SCHD' : 'JEPI';
    const gross = Number((10 + i * 0.5).toFixed(4));
    const tax = Number((gross * 0.15).toFixed(4));
    const net = Number((gross - tax).toFixed(4));
    return {
      unique_key: `${payDate}|${ticker}|USD|${gross.toFixed(4)}|SEQ_${i + 1}`,
      pay_date: payDate,
      pay_month: payDate.slice(0, 7),
      ticker,
      stock_name: ticker === 'SCHD' ? 'Schwab US Dividend Equity ETF' : 'JPMorgan Equity Premium Income ETF',
      currency: 'USD',
      shares: 50,
      dividend_per_share: Number((gross / 50).toFixed(4)),
      gross_amount: gross,
      tax_amount: tax,
      net_amount: net,
      fx_rate: 1380,
      net_amount_krw: Math.round(net * 1380),
      raw_json: JSON.stringify({ seq: i + 1 }),
    };
  });

  // ① 최초 동기화: 시작일 2025-01-01 확인 (2025~현재 일괄 초기 수집)
  const firstSync = await syncOverseasDividends({
    todayOverride: '2026-11-15',
    fetcherOverride: async ({ startDate, endDate }) => {
      fetchCalls.push({ startDate, endDate });
      return initialBatch;
    },
  });

  assert.equal(firstSync.syncType, 'INITIAL');
  assert.equal(firstSync.startDate, '2025-01-01');
  assert.equal(firstSync.endDate, '2026-11-15');
  assert.equal(firstSync.insertedCount, 64);
  assert.equal(firstSync.updatedCount, 0);

  const savedLastSync = db
    .prepare("SELECT value FROM system_settings WHERE key = 'overseas_dividend_last_sync_date'")
    .get()?.value;
  assert.equal(savedLastSync, '2026-11-15');

  // ② 2차 증분 동기화 + ③ 동일 unique_key 재입력 시 중복 생성 없음 검증
  const duplicateFromFirst = { ...initialBatch[63], net_amount_krw: 99999 };
  const brandNewItem = {
    unique_key: '2026-11-30|AAPL|USD|24.0000|SEQ_65',
    pay_date: '2026-11-30',
    pay_month: '2026-11',
    ticker: 'AAPL',
    stock_name: '애플',
    currency: 'USD',
    shares: 100,
    dividend_per_share: 0.24,
    gross_amount: 24,
    tax_amount: 3.6,
    net_amount: 20.4,
    fx_rate: 1390,
    net_amount_krw: Math.round(20.4 * 1390),
    raw_json: JSON.stringify({ seq: 65 }),
  };

  const secondSync = await syncOverseasDividends({
    todayOverride: '2026-11-30',
    fetcherOverride: async ({ startDate, endDate }) => {
      fetchCalls.push({ startDate, endDate });
      return [duplicateFromFirst, brandNewItem];
    },
  });

  assert.equal(secondSync.syncType, 'INCREMENTAL');
  assert.equal(secondSync.startDate, '2026-11-15');
  assert.equal(secondSync.endDate, '2026-11-30');
  assert.equal(secondSync.insertedCount, 1);
  assert.equal(secondSync.updatedCount, 1);
  assert.equal(fetchCalls.length, 2);

  // 총 건수는 64 + 1 = 65건 (중복 적재 0건)
  const totalInDb = db.prepare('SELECT COUNT(*) AS cnt FROM overseas_dividends').get().cnt;
  assert.equal(Number(totalInDb), 65);

  // ④ 페이징 검증: page=1 (50건), page=2 (나머지 15건)
  const page1 = getOverseasDividendsBoard({ year: '2026', page: 1, pageSize: 50 });
  assert.equal(page1.pagination.totalCount, 65);
  assert.equal(page1.pagination.totalPages, 2);
  assert.equal(page1.items.length, 50);
  assert.equal(page1.items[0].pay_date, '2026-11-30');
  assert.equal(page1.items[0].ticker, 'AAPL');
  assert.equal(page1.items[0].row_no, 65);
  assert.equal(page1.items[49].row_no, 16);
  assert.equal(page1.syncMeta.isInitialized, true);
  assert.equal(page1.syncMeta.lastSyncDate, '2026-11-30');
  assert.equal(page1.syncMeta.nextSyncFrom, '2026-11-30');

  const page2 = getOverseasDividendsBoard({ year: '2026', page: 2, pageSize: 50 });
  assert.equal(page2.items.length, 15);
  assert.equal(page2.items[0].row_no, 15);
  assert.equal(page2.items[14].row_no, 1);

  // 검색 필터 검증 (AAPL 1건)
  const searchRes = getOverseasDividendsBoard({ year: '2026', page: 1, pageSize: 50, search: 'aapl' });
  assert.equal(searchRes.pagination.totalCount, 1);
  assert.equal(searchRes.items[0].ticker, 'AAPL');

  // 티커 SELECT BOX 목록 및 티커별 게시판·월별 차트 연동 필터 검증
  assert.deepEqual(
    searchRes.availableTickers.map((t) => t.ticker),
    ['AAPL', 'JEPI', 'SCHD']
  );
  const tickerBoard = getOverseasDividendsBoard({ year: '2026', page: 1, pageSize: 50, ticker: 'AAPL' });
  assert.equal(tickerBoard.pagination.totalCount, 1);
  assert.equal(tickerBoard.items[0].ticker, 'AAPL');

  const tickerMonthly = getMonthlyDividendSeries({ year: '2026', ticker: 'AAPL' });
  assert.equal(tickerMonthly.ticker, 'AAPL');
  assert.equal(tickerMonthly.months[0].count, 0); // 1월 AAPL 0건
  assert.equal(tickerMonthly.months[10].count, 1); // 11월 AAPL 1건
  assert.equal(tickerMonthly.months[10].netUsd, 20.4);

  // 월별 시계열 1월~12월 전체 반환 및 0 채움 검증
  const monthly = getMonthlyDividendSeries({ year: '2026' });
  assert.equal(monthly.months.length, 12);
  assert.equal(monthly.months[0].month, '2026-01');
  assert.equal(monthly.months[10].month, '2026-11');
  assert.equal(monthly.months[10].count, 1);
  assert.equal(monthly.months[11].month, '2026-12');
  assert.equal(monthly.months[11].count, 0);
  assert.equal(monthly.months[11].netUsd, 0);

  // 동시 중복 클릭 락(409) 검증
  let releaseLock;
  const blockerPromise = syncOverseasDividends({
    todayOverride: '2026-11-30',
    fetcherOverride: () => new Promise((resolve) => {
      releaseLock = () => resolve([]);
    }),
  });
  await assert.rejects(
    () => syncOverseasDividends({ todayOverride: '2026-11-30', fetcherOverride: async () => [] }),
    (err) => err.statusCode === 409
  );
  releaseLock();
  await blockerPromise;
});

test('4. PostgreSQL 격리(USE_POSTGRES=false) 및 백업 미러링(overseas_dividends) 호환 검증, HTTP 라우트 인증·조회 검증', async () => {
  const dualSkipped = await syncOverseasDividendsDualDb({ rows: [] });
  assert.equal(dualSkipped.skipped, true);

  const backupRes = await syncPgToSqliteBackup({
    sqlitePath: ':memory:',
    pgQueryFn: async (_sql, table) => {
      if (table === 'overseas_dividends') {
        return [
          {
            unique_key: '2026-05-01|MSFT|USD|30.0000|1',
            pay_date: '2026-05-01',
            pay_month: '2026-05',
            ticker: 'MSFT',
            stock_name: '마이크로소프트',
            currency: 'USD',
            shares: 40,
            dividend_per_share: 0.75,
            gross_amount: 30,
            tax_amount: 4.5,
            net_amount: 25.5,
            fx_rate: 1370,
            net_amount_krw: 34935,
            raw_json: '{}',
            synced_at: '2026-05-01 10:00:00',
            created_at: '2026-05-01 10:00:00',
          },
        ];
      }
      return [];
    },
  });
  assert.equal(backupRes.ok, true);
  assert.equal(backupRes.syncedCounts.overseas_dividends, 1);

  // HTTP 라우터 검증 (/api/dividends, /api/dividends/monthly)
  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cookie = `autoStockTrader_session=${createSignedSessionToken(getEffectiveGatePasscode(db))}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/dividends`);
    assert.equal(unauth.status, 401);

    const boardResp = await fetch(`${baseUrl}/api/dividends?year=2026&page=1&pageSize=50`, {
      headers: { Cookie: cookie },
    });
    assert.equal(boardResp.status, 200);
    const boardJson = await boardResp.json();
    assert.equal(boardJson.pagination.totalCount, 65);
    assert.equal(boardJson.items.length, 50);

    const monthlyResp = await fetch(`${baseUrl}/api/dividends/monthly?year=2026`, {
      headers: { Cookie: cookie },
    });
    assert.equal(monthlyResp.status, 200);
    const monthlyJson = await monthlyResp.json();
    assert.equal(monthlyJson.months.length, 12);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('5. KiwoomClient.fetchOverseasDividendHistory: cont-yn 연속조회·401 토큰 자동 재발급·키 미설정/모의투자 에러 검증', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-kiwoom-div-'));
  const cfgDir = path.join(tmpRoot, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });

  const origFetch = globalThis.fetch;
  try {
    // (a) 키 미설정 에러 확인
    fs.writeFileSync(path.join(cfgDir, 'broker_config.json'), JSON.stringify({ kiwoom: {} }));
    const emptyClient = new KiwoomClient(tmpRoot);
    emptyClient.minIntervalMs = 1;
    await assert.rejects(
      () => emptyClient.fetchOverseasDividendHistory({ startDate: '2026-11-01', endDate: '2026-11-30' }),
      (err) => err.statusCode === 400 && err.message.includes('키움증권 REST API 키')
    );

    // (b) 모의투자 서버 차단 에러 확인
    fs.writeFileSync(
      path.join(cfgDir, 'broker_config.json'),
      JSON.stringify({
        kiwoom: {
          app_key: 'test_key',
          app_secret: 'test_sec',
          base_url: 'https://mockapi.kiwoom.com',
        },
      })
    );
    const mockClient = new KiwoomClient(tmpRoot);
    mockClient.minIntervalMs = 1;
    await assert.rejects(
      () => mockClient.fetchOverseasDividendHistory({ startDate: '2026-11-01', endDate: '2026-11-30' }),
      (err) => err.statusCode === 400 && err.message.includes('모의투자')
    );

    // (c) 401 자동 재발급 + cont-yn=Y / next-key 연속조회 확인
    fs.writeFileSync(
      path.join(cfgDir, 'broker_config.json'),
      JSON.stringify({
        kiwoom: {
          app_key: 'real_key',
          app_secret: 'real_sec',
          base_url: 'https://api.kiwoom.com',
        },
      })
    );

    let tokenIssueCount = 0;
    let acntCallCount = 0;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).endsWith('/oauth2/token')) {
        tokenIssueCount += 1;
        return new Response(JSON.stringify({ token: `TOKEN_${tokenIssueCount}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      acntCallCount += 1;
      // 첫 호출에서 401 만료 시뮬레이션 -> 재발급 유도
      if (acntCallCount === 1) {
        return new Response(JSON.stringify({ return_msg: 'expired token' }), { status: 401 });
      }
      // 두 번째 호출(재시도 1페이지): cont-yn=Y 반환
      if (acntCallCount === 2) {
        assert.equal(opts.headers.authorization, 'Bearer TOKEN_2');
        assert.equal(opts.headers['cont-yn'], 'N');
        return new Response(
          JSON.stringify({
            return_code: 0,
            output: [
              {
                trde_dt: '20261110',
                stk_cd: 'O',
                stk_nm: 'Realty Income',
                rmrk_nm: '해외주식 배당금 입금',
                crnc_cd: 'USD',
                frcr_trde_amt: '10.00',
                frcr_tax: '1.50',
                frcr_sttl_amt: '8.50',
                trde_no: 'PG1',
              },
            ],
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'cont-yn': 'Y',
              'next-key': 'NEXT_CURSOR_2',
            },
          }
        );
      }
      // 세 번째 호출(2페이지): cont-yn=N 종료
      assert.equal(opts.headers['cont-yn'], 'Y');
      assert.equal(opts.headers['next-key'], 'NEXT_CURSOR_2');
      return new Response(
        JSON.stringify({
          return_code: 0,
          output: [
            {
              trde_dt: '20261125',
              stk_cd: 'NVDA',
              stk_nm: '엔비디아',
              rmrk_nm: '외화배당금입금',
              crnc_cd: 'USD',
              frcr_trde_amt: '2.00',
              frcr_tax: '0.30',
              frcr_sttl_amt: '1.70',
              trde_no: 'PG2',
            },
          ],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'cont-yn': 'N',
            'next-key': '',
          },
        }
      );
    };

    const realClient = new KiwoomClient(tmpRoot);
    realClient.minIntervalMs = 1;
    realClient.setTossClient({ getExchangeRate: async () => 1400 });

    const history = await realClient.fetchOverseasDividendHistory({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

    assert.equal(tokenIssueCount, 2);
    assert.equal(history.length, 2);
    assert.equal(history[0].ticker, 'O');
    assert.equal(history[0].net_amount_krw, Math.round(8.5 * 1400));
    assert.equal(history[1].ticker, 'NVDA');
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('6. 키움 유가잔고 원장(tp=2,3) 및 배당 주기 검증으로 TSLY 반올림 오차(701->700) 및 JEPQ 전월 배당 오매칭(728->614) 차단 검증', async () => {
  const ledgerByTicker = buildShareLedgerByTicker([
    // TSLY: 2025-12-02 1:5 액면병합 (3,500주 -> 700주)
    { _tp: '2', trde_dt: '20251202', trde_no: '1', stk_cd: 'TSLY', rmrk_nm: '액면병합출고', trde_qty_jwa_cnt: '3,500', vlbl_nowrm: '' },
    { _tp: '2', trde_dt: '20251202', trde_no: '2', stk_cd: 'TSLY', rmrk_nm: '액면분할병합입고', trde_qty_jwa_cnt: '700', vlbl_nowrm: '700' },
    // JEPQ: 기존 613주 -> 2026-11-30(결제 2026-12-02) 1주 매수로 614주
    { _tp: '3', trde_dt: '20250825', cntr_dt: '20250821', trde_no: '1', stk_cd: 'JEPQ', rmrk_nm: '매수', trde_qty_jwa_cnt: '3', vlbl_nowrm: '613' },
    { _tp: '3', trde_dt: '20261202', cntr_dt: '20261130', trde_no: '1', stk_cd: 'JEPQ', rmrk_nm: '매수', trde_qty_jwa_cnt: '1', vlbl_nowrm: '614' },
    // XDTE: 배당락일(2026-07-16) 당일 매수분(cntr_dt=2026-07-16 -> 100주)은 직전 배당(pay_date=2026-07-20) 수량(99주)에서 제외되어야 함
    { _tp: '3', trde_dt: '20260710', cntr_dt: '20260708', trde_no: '1', stk_cd: 'XDTE', rmrk_nm: '매수', trde_qty_jwa_cnt: '1', vlbl_nowrm: '99' },
    { _tp: '3', trde_dt: '20260718', cntr_dt: '20260716', trde_no: '1', stk_cd: 'XDTE', rmrk_nm: '매수', trde_qty_jwa_cnt: '1', vlbl_nowrm: '100' },
  ]);

  // Yahoo가 배당단가를 소수점 3자리로 반올림하고, JEPQ 12월 배당(2026-12-01)은 아직 미등재된 상황 재현
  const dividendEventsByTicker = new Map([
    [
      'TSLY',
      [
        { ts: Date.parse('2026-11-19T00:00:00Z'), iso: '2026-11-19', amount: 0.231 }, // 실제 $0.2313
        { ts: Date.parse('2026-11-27T00:00:00Z'), iso: '2026-11-27', amount: 0.182 }, // 실제 $0.1816
      ],
    ],
    [
      'JEPQ',
      [
        { ts: Date.parse('2026-09-01T00:00:00Z'), iso: '2026-09-01', amount: 0.683 },
        { ts: Date.parse('2026-10-01T00:00:00Z'), iso: '2026-10-01', amount: 0.567 },
        { ts: Date.parse('2026-11-02T00:00:00Z'), iso: '2026-11-02', amount: 0.54 }, // 12월 배당 미등재 상태
      ],
    ],
    [
      'XDTE',
      [
        { ts: Date.parse('2026-07-16T00:00:00Z'), iso: '2026-07-16', amount: 0.166 },
      ],
    ],
  ]);

  const sampleItems = [
    { ticker: 'TSLY', pay_date: '2025-12-01', shares: 0, dividend_per_share: 0, gross_amount: 334.6 },
    { ticker: 'TSLY', pay_date: '2026-11-23', shares: 0, dividend_per_share: 0, gross_amount: 161.91 },
    { ticker: 'TSLY', pay_date: '2026-11-30', shares: 0, dividend_per_share: 0, gross_amount: 127.12 },
    { ticker: 'JEPQ', pay_date: '2026-11-05', shares: 0, dividend_per_share: 0, gross_amount: 330.54 },
    { ticker: 'JEPQ', pay_date: '2026-12-04', shares: 0, dividend_per_share: 0, gross_amount: 393.21 },
    { ticker: 'XDTE', pay_date: '2026-07-20', shares: 0, dividend_per_share: 0, gross_amount: 16.44 },
  ];

  await enrichDividendSharesAndDps(sampleItems, { ledgerByTicker, dividendEventsByTicker });

  // 병합 전(3,500주) 및 병합 후(700주) 정확히 복원 (701주/698주 오차 차단)
  assert.equal(sampleItems[0].shares, 3500);
  assert.equal(sampleItems[0].dividend_per_share, 0.0956);
  assert.equal(sampleItems[1].shares, 700);
  assert.equal(sampleItems[1].dividend_per_share, 0.2313);
  assert.equal(sampleItems[2].shares, 700);
  assert.equal(sampleItems[2].dividend_per_share, 0.1816);

  // JEPQ: 11월 613주(612주 오차 차단), 12월 614주(전월 $0.54 오매칭으로 인한 728주 오차 차단)
  assert.equal(sampleItems[3].shares, 613);
  assert.equal(sampleItems[3].dividend_per_share, 0.5392);
  assert.equal(sampleItems[4].shares, 614);
  assert.equal(sampleItems[4].dividend_per_share, 0.6404);

  // XDTE: 배당락일 당일 체결분 제외, 99주 정확히 반영
  assert.equal(sampleItems[5].shares, 99);
  assert.equal(sampleItems[5].dividend_per_share, 0.1661);

  // 원장 미제공(Yahoo 단독 폴백) 시에도 월배당 종목이 32일 전 전월 배당을 재사용해 728주로 부풀리지 않는지 검증
  const fallbackOnlyItems = [
    { ticker: 'JEPQ', pay_date: '2026-12-04', shares: 0, dividend_per_share: 0, gross_amount: 393.21 },
    { ticker: 'HYT', pay_date: '2024-06-03', shares: 0, dividend_per_share: 0, gross_amount: 0.32 },
  ];
  dividendEventsByTicker.set('HYT', [{ ts: Date.parse('2024-05-20T00:00:00Z'), iso: '2024-05-20', amount: 0.0777 }]);
  await enrichDividendSharesAndDps(fallbackOnlyItems, { ledgerByTicker: null, dividendEventsByTicker });
  assert.equal(fallbackOnlyItems[0].shares, 0);
  // 소액 배당($0.32)의 센트 반올림 오차($0.0092)도 정수 수량(4주)으로 정확히 보정(4.119 오차 차단)
  assert.equal(fallbackOnlyItems[1].shares, 4);
  assert.equal(fallbackOnlyItems[1].dividend_per_share, 0.08);
});

test('7. 해외 주식 배당 전체화면 스크린샷 유틸리티(파일명·안전 배율·필터·폴백·DOM 원복) 검증', async () => {
  const {
    buildDividendScreenshotFilename,
    computeSafePixelRatio,
    shouldIncludeInScreenshot,
    captureElementToPngBlob,
  } = await import('../frontend/src/utils/dividendScreenshot.js');

  const fixedNow = new Date('2026-12-19T12:34:56.000Z'); // KST 2026-12-19 21:34:56
  assert.equal(
    buildDividendScreenshotFilename({
      activeTab: 'history',
      selectedYear: '2026',
      selectedTicker: '',
      currency: 'USD',
      now: fixedNow,
    }),
    'overseas-dividends_history_2026_USD_20261219-213456.png'
  );
  assert.equal(
    buildDividendScreenshotFilename({
      activeTab: 'history',
      selectedYear: '2026',
      selectedTicker: 'SCHD',
      currency: 'KRW',
      now: fixedNow,
    }),
    'overseas-dividends_history_2026_SCHD_KRW_20261219-213456.png'
  );
  assert.equal(
    buildDividendScreenshotFilename({
      activeTab: 'tickers',
      tickerBoardYear: 'ALL',
      currency: 'KRW',
      now: fixedNow,
    }),
    'overseas-dividends_tickers_all_KRW_20261219-213456.png'
  );

  // 안전 pixelRatio 계산
  assert.equal(computeSafePixelRatio(1200, 2200, 2), 2);
  const clampedRatio = computeSafePixelRatio(1200, 12000, 2);
  assert.ok(clampedRatio < 2 && clampedRatio >= 1, `expected clamped ratio between 1 and 2, got ${clampedRatio}`);
  assert.equal(computeSafePixelRatio(0, 500, 2), 1);

  // 캡처 제외 필터
  assert.equal(shouldIncludeInScreenshot({ nodeType: 3 }), true);
  assert.equal(shouldIncludeInScreenshot({ getAttribute: (k) => (k === 'data-screenshot-ignore' ? 'true' : null) }), false);
  assert.equal(shouldIncludeInScreenshot({ getAttribute: () => null }), true);

  // 가로 스크롤 테이블 확장·폼 속성 동기화·원복 및 폰트 오류 시 skipFonts 폴백 검증
  const optionA = {
    selected: false,
    _selectedAttr: true,
    hasAttribute: (k) => (k === 'selected' ? optionA._selectedAttr : false),
    setAttribute: (k) => { if (k === 'selected') optionA._selectedAttr = true; },
    removeAttribute: (k) => { if (k === 'selected') optionA._selectedAttr = false; },
  };
  const optionB = {
    selected: true,
    _selectedAttr: false,
    hasAttribute: (k) => (k === 'selected' ? optionB._selectedAttr : false),
    setAttribute: (k) => { if (k === 'selected') optionB._selectedAttr = true; },
    removeAttribute: (k) => { if (k === 'selected') optionB._selectedAttr = false; },
  };
  const fakeSelect = { options: [optionA, optionB] };
  const fakeInput = {
    value: 'SCHD',
    _attr: null,
    getAttribute: (k) => (k === 'value' ? fakeInput._attr : null),
    setAttribute: (k, v) => { if (k === 'value') fakeInput._attr = v; },
    removeAttribute: (k) => { if (k === 'value') fakeInput._attr = null; },
  };
  const fakeWrapper = {
    scrollWidth: 1400,
    clientWidth: 960,
    scrollLeft: 120,
    style: { overflow: '', overflowX: 'auto' },
  };
  const fakeRoot = {
    scrollWidth: 1440,
    scrollHeight: 2400,
    style: { width: '', minWidth: '' },
    getBoundingClientRect: () => ({ width: 1000, height: 2400 }),
    querySelectorAll: (sel) => {
      if (sel === 'select') return [fakeSelect];
      if (sel === 'input') return [fakeInput];
      if (sel === '.table-wrapper') return [fakeWrapper];
      return [];
    },
  };

  const calls = [];
  const fakeBlob = new Blob(['fake-png'], { type: 'image/png' });
  const result = await captureElementToPngBlob(fakeRoot, {
    toBlobImpl: async (_el, opts) => {
      calls.push({
        skipFonts: Boolean(opts.skipFonts),
        width: opts.width,
        height: opts.height,
        wrapperOverflowX: fakeWrapper.style.overflowX,
        optionBSelectedAttr: optionB._selectedAttr,
        inputValueAttr: fakeInput._attr,
      });
      if (!opts.skipFonts) {
        throw new Error('Failed to fetch remote font stylesheet');
      }
      return fakeBlob;
    },
  });

  assert.equal(result.blob, fakeBlob);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].skipFonts, false);
  assert.equal(calls[1].skipFonts, true);
  assert.equal(calls[0].wrapperOverflowX, 'visible');
  assert.equal(calls[0].optionBSelectedAttr, true);
  assert.equal(calls[0].inputValueAttr, 'SCHD');
  assert.equal(result.width, 1440 + 48);
  assert.equal(result.height, 2400 + 48);

  // 캡처 종료 후 모든 임시 DOM 스타일·속성이 원복되었는지 확인
  assert.equal(fakeRoot.style.width, '');
  assert.equal(fakeRoot.style.minWidth, '');
  assert.equal(fakeWrapper.style.overflowX, 'auto');
  assert.equal(fakeWrapper.scrollLeft, 120);
  assert.equal(optionA._selectedAttr, true);
  assert.equal(optionB._selectedAttr, false);
  assert.equal(fakeInput._attr, null);
});

test('8. getTickerDividendBoard 올해 누적 배당금(currentYear*) 집계 및 연도/검색 필터 독립성 검증', () => {
  const curYear = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
  }).format(new Date());
  const prevYear = String(Number(curYear) - 1);

  db.prepare('DELETE FROM overseas_dividends').run();
  const insertStmt = db.prepare(`
    INSERT INTO overseas_dividends (
      unique_key, pay_date, pay_month, ticker, stock_name, shares, dividend_per_share,
      gross_amount, tax_amount, net_amount, currency, fx_rate,
      gross_amount_krw, tax_amount_krw, net_amount_krw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD', 1400, ?, ?, ?)
  `);

  // 작년 배당 (SCHD $100 세전 / $85 세후)
  insertStmt.run('cy_prev_1', `${prevYear}-06-15`, `${prevYear}-06`, 'SCHD', 'Schwab Dividend', 100, 1.0, 100, 15, 85, 140000, 21000, 119000);
  // 올해 배당 (SCHD $200 세전 / $170 세후, JEPQ $300 세전 / $255 세후)
  insertStmt.run('cy_cur_1', `${curYear}-03-20`, `${curYear}-03`, 'SCHD', 'Schwab Dividend', 100, 2.0, 200, 30, 170, 280000, 42000, 238000);
  insertStmt.run('cy_cur_2', `${curYear}-06-20`, `${curYear}-06`, 'JEPQ', 'JPMorgan Nasdaq', 150, 2.0, 300, 45, 255, 420000, 63000, 357000);

  // 1) 전체 누적 조회 시: total은 작년+올해 합계, currentYear*는 올해만 합산
  const allBoard = getTickerDividendBoard({ year: 'ALL', database: db });
  assert.equal(allBoard.summary.currentYear, curYear);
  assert.equal(allBoard.summary.totalNetUsd, 510);
  assert.equal(allBoard.summary.currentYearGrossUsd, 500);
  assert.equal(allBoard.summary.currentYearNetUsd, 425);
  assert.equal(allBoard.summary.currentYearGrossKrw, 700000);
  assert.equal(allBoard.summary.currentYearNetKrw, 595000);
  assert.equal(allBoard.summary.currentYearDividendCount, 2);

  // 2) 과거 연도(prevYear) 조회 시에도 올해 누적 배당금은 올해 전체 기준으로 유지
  const prevBoard = getTickerDividendBoard({ year: prevYear, database: db });
  assert.equal(prevBoard.summary.totalNetUsd, 85);
  assert.equal(prevBoard.summary.currentYearNetUsd, 425);
  assert.equal(prevBoard.summary.currentYearNetKrw, 595000);

  // 3) 검색 필터 적용 시 검색된 티커의 올해 누적 배당금만 집계
  const filteredBoard = getTickerDividendBoard({ year: 'ALL', search: 'JEPQ', database: db });
  assert.equal(filteredBoard.summary.currentYearGrossUsd, 300);
  assert.equal(filteredBoard.summary.currentYearNetUsd, 255);
  assert.equal(filteredBoard.summary.currentYearNetKrw, 357000);
  assert.equal(filteredBoard.summary.currentYearDividendCount, 1);
});
