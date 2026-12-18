import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const loginCode = randomBytes(24).toString('hex');
const invalidCode = randomBytes(24).toString('hex');
const previousCode = randomBytes(24).toString('hex');
const newCode = randomBytes(24).toString('hex');
const staleCode = randomBytes(24).toString('hex');

process.env.GATE_PASSCODE = 'coin'; // Forbidden legacy value must not seed the database.
process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { resetAuthSessionStateForTest, hashGatePasscode } = await import('../backend/common/auth_session.mjs');

await initDatabase();

test('legacy default cannot initialize a gate or authorize a session', async () => {
  const { GATE_PASSCODE } = await import('../backend/config/env.mjs');
  const { getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');
  assert.equal(GATE_PASSCODE, '');
  assert.throws(() => getEffectiveGatePasscode(getDb()), { code: 'GATE_UNAVAILABLE' });
});

async function createTestServer() {
  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    port,
  };
}

test('1. Auth Gate blocks unauthenticated /api/* requests even from 127.0.0.1 proxy', async () => {
  resetAuthSessionStateForTest();
  const { server, baseUrl } = await createTestServer();
  try {
    assert.equal((await fetch(baseUrl + '/api/daily-reviews/codex?date=2026-12-16', { method: 'POST' })).status, 401);
    assert.equal((await fetch(baseUrl + '/api/daily-reviews/antigravity?date=2026-12-16', { method: 'POST' })).status, 401);
    const protectedEndpoints = [
      '/api/daily-reviews',
      '/api/system/settings',
      '/api/backup/export',
      '/api/bots',
      '/api/account/balance',
    ];
    for (const ep of protectedEndpoints) {
      const resp = await fetch(`${baseUrl}${ep}`);
      assert.equal(resp.status, 401, `${ep} must reject unauthenticated requests with 401`);
    }

    const sessionResp = await fetch(`${baseUrl}/api/auth/session`);
    assert.equal(sessionResp.status, 200);
    const sessionJson = await sessionResp.json();
    assert.equal(sessionJson.authenticated, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('2. Rejects removed hardcoded bypass passcodes and issues real HMAC cookie on valid gate login', async () => {
  resetAuthSessionStateForTest();
  const db = getDb();
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('gate_passcode', ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(hashGatePasscode(loginCode), nowIso);

  const { server, baseUrl, port } = await createTestServer();
  try {
    // Reject obsolete defaults and unrelated credentials.
    for (const badCode of ['coin', invalidCode, randomBytes(24).toString('hex'), staleCode]) {
      const badResp = await fetch(`${baseUrl}/api/auth/gate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.2' },
        body: JSON.stringify({ passcode: badCode }),
      });
      assert.equal(badResp.status, 401, 'Invalid passcode must be rejected');
    }

    // Wait: reset rate limit after 4 failures or test valid code as 5th attempt
    const okResp = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '10.88.0.2',
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ passcode: loginCode }),
    });
    assert.equal(okResp.status, 200);
    const okData = await okResp.json();
    assert.equal(okData.success, true);
    assert.equal(okData.token, undefined, 'Login response body must not expose raw session token');

    const setCookie = okResp.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('autoStockTrader_session='), 'Expected HttpOnly session cookie');
    const cookieVal = decodeURIComponent(setCookie.split(';')[0].split('=').slice(1).join('='));
    assert.notEqual(cookieVal, loginCode);
    assert.ok(cookieVal.includes('.'), 'Expected signed token payload.sig in cookie');
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    const cookieHeader = setCookie.split(';')[0];

    const headers = { Cookie: cookieHeader };
    const daily = await fetch(`${baseUrl}/api/daily-reviews`, { headers });
    assert.equal(daily.status, 200);
    assert.deepEqual(await daily.json(), { dates: [], report: null });
    assert.equal((await fetch(`${baseUrl}/api/daily-reviews?date=invalid`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/daily-reviews?date=2026-01-01`, { headers })).status, 404);

    const analyze = (date, extra = {}) => fetch(baseUrl + '/api/daily-reviews/codex?date=' + date, {
      method: 'POST', headers: { ...headers, 'X-Daily-Review': 'analyze', ...extra },
    });
    assert.equal((await analyze('invalid')).status, 400);
    assert.equal((await analyze('2026-12-16', { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await analyze('2026-12-16', { 'X-Daily-Review': '' })).status, 403);
    assert.equal((await analyze('2026-12-16')).status, 404);

    const agyUrl = baseUrl + '/api/daily-reviews/antigravity?date=2026-12-16';
    assert.equal((await fetch(agyUrl, { method: 'POST', headers })).status, 403);
    assert.equal((await fetch(agyUrl, { method: 'POST', headers: { ...headers, 'X-Daily-Review': 'analyze' } })).status, 404);

    // Cross-origin request must NOT receive wildcard CORS
    const corsEvilResp = await fetch(`${baseUrl}/api/system/settings`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.notEqual(corsEvilResp.headers.get('access-control-allow-origin'), '*');
    assert.equal(corsEvilResp.headers.get('access-control-allow-origin'), null);

    // Authenticated GET /api/system/settings must NOT expose plaintext gate_passcode
    const settingsResp = await fetch(`${baseUrl}/api/system/settings`, {
      headers: {
        Cookie: cookieHeader,
        Origin: `http://127.0.0.1:${port}`,
      },
    });
    assert.equal(settingsResp.status, 200);
    assert.equal(settingsResp.headers.get('access-control-allow-origin'), `http://127.0.0.1:${port}`);
    const settingsJson = await settingsResp.json();
    assert.equal(settingsJson.settings?.gate_passcode, undefined);
    assert.equal(settingsJson.gate_passcode_configured, true);

    // Authenticated backup export must NOT export gate_passcode
    const exportResp = await fetch(`${baseUrl}/api/backup/export`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(exportResp.status, 200);
    assert.notEqual(exportResp.headers.get('access-control-allow-origin'), '*');
    const exportJson = await exportResp.json();
    assert.equal(
      (exportJson.system_settings || []).some((row) => row.key === 'gate_passcode'),
      false
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('3. Triggers 429 rate limiting after 5 failed passcode attempts', async () => {
  resetAuthSessionStateForTest();
  const { server, baseUrl } = await createTestServer();
  try {
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${baseUrl}/api/auth/gate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.99' },
        body: JSON.stringify({ passcode: invalidCode }),
      });
      assert.equal(r.status, 401);
    }
    const locked = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.99' },
      body: JSON.stringify({ passcode: invalidCode }),
    });
    assert.equal(locked.status, 429);
    assert.ok(locked.headers.get('retry-after'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('4. Hashes gate_passcode with scrypt in DB and rejects disallowed system_settings keys', async () => {
  resetAuthSessionStateForTest();
  const db = getDb();
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('gate_passcode', ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(hashGatePasscode(previousCode), nowIso);

  const { server, baseUrl } = await createTestServer();
  try {
    const loginResp = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.50' },
      body: JSON.stringify({ passcode: previousCode }),
    });
    assert.equal(loginResp.status, 200);
    const cookieHeader = (loginResp.headers.get('set-cookie') || '').split(';')[0];

    // Disallowed setting key must be rejected with 400
    const badKeyResp = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ settings: { arbitrary_injected_key: 'malicious' } }),
    });
    assert.equal(badKeyResp.status, 400);

    // Updating gate_passcode must store scrypt$ hash (never plaintext) and rotate session cookie
    const updateResp = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ settings: { gate_passcode: newCode } }),
    });
    assert.equal(updateResp.status, 200);
    const newCookieHeader = (updateResp.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(newCookieHeader.includes('autoStockTrader_session='));

    const storedRow = db.prepare("SELECT value FROM system_settings WHERE key = 'gate_passcode'").get();
    assert.ok(String(storedRow.value || '').startsWith('scrypt$'), 'gate_passcode must be stored as scrypt$ hash');
    assert.notEqual(storedRow.value, newCode);

    // Old cookie must be invalidated; new cookie must work; login with new plaintext passcode must succeed
    const oldSessionCheck = await fetch(`${baseUrl}/api/system/settings`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(oldSessionCheck.status, 401);

    const newSessionCheck = await fetch(`${baseUrl}/api/system/settings`, {
      headers: { Cookie: newCookieHeader },
    });
    assert.equal(newSessionCheck.status, 200);

    const reLoginResp = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.51' },
      body: JSON.stringify({ passcode: newCode }),
    });
    assert.equal(reLoginResp.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('DB 조회 실패나 잘못된 응답을 입장 코드로 사용하지 않는다', async () => {
  const { getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');
  for (const get of [() => { throw new Error('offline'); }, () => ({key:'other',value:'wrong'}), () => undefined]) {
    assert.throws(() => getEffectiveGatePasscode({prepare: () => ({get})}), {code:'GATE_UNAVAILABLE'});
  }
});

test('PostgreSQL 이전 요청의 늦은 깨움과 남은 응답을 다음 조회에 사용하지 않는다', async t => {
  const { Worker, MessageChannel } = await import('node:worker_threads');
  const { PostgresSyncAdapter } = await import('../backend/db/adapters.mjs');
  const {port1,port2} = new MessageChannel();
  const sab = new SharedArrayBuffer(4);
  const adapter = Object.assign(Object.create(PostgresSyncAdapter.prototype), {
    port1, int32:new Int32Array(sab), requestId:0,
  });
  const worker = new Worker(`
    const {workerData:{port,sab}}=require('node:worker_threads');
    const flag=new Int32Array(sab);
    let count=0;
    port.on('message', ({requestId,sql})=>{
      count++;
      const id=requestId ?? count;
      if(count===2) Atomics.notify(flag,0);
      if(count===3) port.postMessage({requestId:id-1,ok:true,rows:[{value:'stale'}]});
      setTimeout(()=>{
        port.postMessage({requestId:id,ok:true,rows:[{value:sql}]});
        Atomics.store(flag,0,id);
        Atomics.notify(flag,0);
      },15);
    });
  `, {eval:true,workerData:{port:port2,sab},transferList:[port2]});
  t.after(async()=>{port1.close();await worker.terminate();});
  for (const sql of ['first','auth','review','health']) {
    assert.equal(adapter.query(sql).rows[0].value,sql);
  }
});

test('입장 코드 조회 장애는 503으로 응답하며 로그인 실패 횟수에 포함하지 않는다', async t => {
  resetAuthSessionStateForTest();
  const db = getDb();
  const original = db.prepare.bind(db);
  t.mock.method(db, 'prepare', sql => {
    if (sql.includes('gate_passcode')) throw new Error('DB unavailable');
    return original(sql);
  });
  const {server,baseUrl} = await createTestServer();
  t.after(() => server.close());
  for (let i=0;i<6;i++) {
    const resp = await fetch(baseUrl+'/api/auth/gate', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({passcode: invalidCode}),
    });
    assert.equal(resp.status,503);
    assert.equal(resp.headers.get('set-cookie'),null);
  }
});

test('restarting without an initial code preserves the account hash', async () => {
  const { seedInitialData } = await import('../backend/db/seed_and_migrate.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const { initSqliteSchema } = await import('../backend/db/schema_sqlite.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    initSqliteSchema(db);
    seedInitialData(db);
    const read = db.prepare("SELECT value FROM system_settings WHERE key = 'gate_passcode'");
    assert.equal(read.get(), undefined);
    const stored = hashGatePasscode(randomBytes(24).toString('hex'));
    db.prepare("INSERT INTO system_settings (key, value, updated_at) VALUES ('gate_passcode', ?, CURRENT_TIMESTAMP)").run(stored);
    seedInitialData(db);
    assert.equal(read.get().value, stored);
  } finally {
    db.close();
  }
});
