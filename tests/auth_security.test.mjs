import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { resetAuthSessionStateForTest, hashGatePasscode } = await import('../backend/common/auth_session.mjs');

await initDatabase();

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
  `).run(hashGatePasscode('custom-secret-99'), nowIso);

  const { server, baseUrl, port } = await createTestServer();
  try {
    // Hardcoded legacy backdoors & stale 'coin' default must fail with 401
    for (const badCode of ['sws@2129', '!@#sws2129', 'coin', 'AUTH_GATE_PASSED_2026']) {
      const badResp = await fetch(`${baseUrl}/api/auth/gate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.2' },
        body: JSON.stringify({ passcode: badCode }),
      });
      assert.equal(badResp.status, 401, `Legacy/invalid passcode "${badCode}" must be rejected`);
    }

    // Wait: reset rate limit after 4 failures or test valid code as 5th attempt
    const okResp = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '10.88.0.2',
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ passcode: 'custom-secret-99' }),
    });
    assert.equal(okResp.status, 200);
    const okData = await okResp.json();
    assert.equal(okData.success, true);
    assert.equal(okData.token, undefined, 'Login response body must not expose raw session token');

    const setCookie = okResp.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('autoStockTrader_session='), 'Expected HttpOnly session cookie');
    const cookieVal = decodeURIComponent(setCookie.split(';')[0].split('=').slice(1).join('='));
    assert.notEqual(cookieVal, 'AUTH_GATE_PASSED_2026');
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
        body: JSON.stringify({ passcode: 'wrong-passcode' }),
      });
      assert.equal(r.status, 401);
    }
    const locked = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.99' },
      body: JSON.stringify({ passcode: 'wrong-passcode' }),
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
  `).run(hashGatePasscode('initial-pass-123'), nowIso);

  const { server, baseUrl } = await createTestServer();
  try {
    const loginResp = await fetch(`${baseUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.88.0.50' },
      body: JSON.stringify({ passcode: 'initial-pass-123' }),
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
      body: JSON.stringify({ settings: { gate_passcode: 'new-hashed-pass-777' } }),
    });
    assert.equal(updateResp.status, 200);
    const newCookieHeader = (updateResp.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(newCookieHeader.includes('autoStockTrader_session='));

    const storedRow = db.prepare("SELECT value FROM system_settings WHERE key = 'gate_passcode'").get();
    assert.ok(String(storedRow.value || '').startsWith('scrypt$'), 'gate_passcode must be stored as scrypt$ hash');
    assert.notEqual(storedRow.value, 'new-hashed-pass-777');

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
      body: JSON.stringify({ passcode: 'new-hashed-pass-777' }),
    });
    assert.equal(reLoginResp.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
