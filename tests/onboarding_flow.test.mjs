import './random_gate_env.mjs';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const setupCode = randomBytes(24).toString('hex');
const secondCode = randomBytes(24).toString('hex');

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { BROKER_CONFIG_PATH, PROJECT_ROOT } = await import('../backend/config/env.mjs');
const { resetAuthSessionStateForTest } = await import('../backend/common/auth_session.mjs');

await initDatabase();

async function createTestServer() {
  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}`, port };
}

test('Onboarding flow: uninitialized state -> validation -> step-by-step completion -> post-init 403 lock', async () => {
  resetAuthSessionStateForTest();
  const db = getDb();

  // Back up real host config files if present so tests never touch live host files
  const backupFiles = [
    BROKER_CONFIG_PATH,
    path.join(PROJECT_ROOT, 'config', 'kis_config.json'),
    path.join(PROJECT_ROOT, 'config', 'stock_config.json'),
    path.join(PROJECT_ROOT, 'config', '.setup_completed'),
  ];
  const savedBuffers = new Map();
  for (const fp of backupFiles) {
    if (fs.existsSync(fp)) {
      savedBuffers.set(fp, fs.readFileSync(fp));
    }
  }
  const envBackup = fs.existsSync(path.join(PROJECT_ROOT, '.env'))
    ? fs.readFileSync(path.join(PROJECT_ROOT, '.env'))
    : null;

  // Force uninitialized state in DB
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('onboarding_completed', 'false', ?)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `).run(new Date().toISOString());

  const { server, baseUrl } = await createTestServer();

  try {
    // 1. Uninitialized status check
    const statusResp1 = await fetch(`${baseUrl}/api/onboarding/status`);
    assert.equal(statusResp1.status, 200);
    const statusJson1 = await statusResp1.json();
    assert.equal(statusJson1.initialized, false);
    assert.equal(statusJson1.onboardingRequired, true);

    const sessResp1 = await fetch(`${baseUrl}/api/auth/session`);
    const sessJson1 = await sessResp1.json();
    assert.equal(sessJson1.onboardingRequired, true);

    // 2. Reject short passcode (< 4 chars)
    const badPassResp = await fetch(`${baseUrl}/api/onboarding/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_mode: 'VIRTUAL',
        security: { gate_passcode: setupCode.slice(0, 3) },
      }),
    });
    assert.equal(badPassResp.status, 400);

    // 3. Reject REAL mode without Toss credentials
    const badRealResp = await fetch(`${baseUrl}/api/onboarding/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_mode: 'REAL',
        security: { gate_passcode: setupCode },
        toss: { skip: true },
      }),
    });
    assert.equal(badRealResp.status, 400);

    // 4. Complete 5-step onboarding cleanly
    const okResp = await fetch(`${baseUrl}/api/onboarding/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_mode: 'VIRTUAL',
        security: { gate_passcode: setupCode },
        kiwoom: { skip: true },
        toss: { skip: true },
        ai: {
          gemini_api_key: '',
          use_local_ollama_news: true,
          ollama_base_url: 'http://127.0.0.1:11434',
          ollama_news_model: 'qwen3-news',
        },
        notifications: {
          telegram_bot_token: '',
          telegram_chat_id: '',
          discord_webhook_url: '',
        },
        budget: {
          real_total_budget: 15000000,
          virtual_seed_per_bot: 2000000,
        },
      }),
    });
    assert.equal(okResp.status, 200);
    const okJson = await okResp.json();
    assert.equal(okJson.success, true);
    assert.equal(okJson.initialized, true);
    const cookieHeader = (okResp.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookieHeader.includes('autoStockTrader_session='));

    // 5. Status is now initialized and session cookie works immediately
    const statusResp2 = await fetch(`${baseUrl}/api/onboarding/status`);
    const statusJson2 = await statusResp2.json();
    assert.equal(statusJson2.initialized, true);
    assert.equal(statusJson2.onboardingRequired, false);

    const settingsResp = await fetch(`${baseUrl}/api/system/settings`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(settingsResp.status, 200);
    const settingsJson = await settingsResp.json();
    assert.equal(settingsJson.settings.real_total_budget, '15000000');
    assert.equal(settingsJson.settings.virtual_seed_money, '2000000');
    assert.equal(settingsJson.gate_passcode_is_default, false);

    // 6. Second call to /api/onboarding/complete MUST be blocked with 403 Forbidden
    const replayResp = await fetch(`${baseUrl}/api/onboarding/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_mode: 'VIRTUAL',
        security: { gate_passcode: secondCode },
      }),
    });
    assert.equal(replayResp.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    // Restore host files untouched
    for (const fp of backupFiles) {
      if (savedBuffers.has(fp)) {
        fs.writeFileSync(fp, savedBuffers.get(fp), { mode: 0o600 });
      } else if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
      }
    }
    if (envBackup !== null) {
      fs.writeFileSync(path.join(PROJECT_ROOT, '.env'), envBackup, { mode: 0o600 });
    }
  }
});
