import './random_gate_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const require = createRequire(import.meta.url);
const { initDatabase, getDb } = await import('../backend/db/index.mjs');
const { syncPgToSqliteBackup } = await import('../backend/db/pg_sync.mjs');
const { env } = await import('../backend/config/env.mjs');
const { AiService, llmDecisionService } = await import('../backend/services/ai_service.mjs');
const { schedulerService } = await import('../backend/services/scheduler_service.mjs');
const { metricsCollector } = await import('../backend/common/metrics_collector.mjs');
const { NotificationService } = await import('../backend/common/notification_service.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { createSignedSessionToken, getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');

const db = await initDatabase();

async function startMockHttp(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('Track B-1. Ollama fail + Gemini circuit OPEN -> Tier 2.5 OpenAI-Compatible Backup LLM succeeds without leaking API key', async () => {
  db.prepare('DELETE FROM ai_trade_decisions').run();
  db.prepare('DELETE FROM ai_market_briefings').run();

  let capturedAuth = '';
  const { server, baseUrl } = await startMockHttp(async (req, res) => {
    if (req.url === '/chat/completions' && req.method === 'POST') {
      capturedAuth = req.headers.authorization || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              market_regime: 'BEARISH_DEFENSE',
              confidence: 82,
              sentiment_score: -30,
              avoid_tickers: ['005930.KS', 'nvda'],
              focus_sectors: ['방산', '유틸리티'],
              summary: 'Tier 2.5 NVIDIA NIM 호환 백업 분석 성공.',
            }),
          },
        }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const origOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origOllamaUrl = env.OLLAMA_BASE_URL;
  const origBackupProv = env.BACKUP_LLM_PROVIDER;
  const origBackupUrl = env.BACKUP_LLM_BASE_URL;
  const origBackupKey = env.BACKUP_LLM_API_KEY;
  const origBackupModel = env.BACKUP_LLM_MODEL;
  const origCollectFact = AiService.collectRealTimeFactData;
  const origGenMarket = AiService.generateAiMarketAnalysis;
  const origEvalFlash = llmDecisionService.evaluateFlashSignals;
  const origLastFact = schedulerService.lastFlashFactCheck;
  const origLastSlot = schedulerService.lastFlashSlotKey;
  const origNewsSvc = schedulerService.newsService;

  try {
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = 'http://127.0.0.1:19999';
    env.BACKUP_LLM_PROVIDER = 'nvidia_nim';
    env.BACKUP_LLM_BASE_URL = baseUrl;
    env.BACKUP_LLM_API_KEY = 'nvapi-secret-test-key-never-log';
    env.BACKUP_LLM_MODEL = 'meta/llama-3.1-70b-instruct';

    schedulerService.lastFlashFactCheck = null;
    schedulerService.lastFlashSlotKey = '';
    schedulerService.setNewsService({ async fetchAndSaveNews() { return { total: 0, inserted: 0 }; } });
    AiService.collectRealTimeFactData = async () => ({
      krPrice: 2600, kr20Ma: 2590, kr60Ma: 2580, krRegimeStatus: 'NORMAL',
      usPrice: 500, us20Ma: 495, us60Ma: 490, usRegimeStatus: 'NORMAL',
      usdKrwRate: 1345, regimeStatus: 'NORMAL',
      newsCounts: { total: 5, bullish: 1, bearish: 3, neutral: 1 },
    });
    // Gemini Flash가 서킷 OPEN/전체 실패 상태임을 명시 반환
    AiService.generateAiMarketAnalysis = async () => ({ success: true, allModelsFailed: true, usedFallback: true, circuitOpen: true });
    llmDecisionService.evaluateFlashSignals = async () => {
      llmDecisionService.lastEvaluationMeta = { FLASH: { allModelsFailed: true, circuitOpen: true, reason: '429 OPEN' } };
      return [];
    };

    await schedulerService.refreshFlashDecisions({
      triggerType: 'AUTO',
      slotKey: '2026-11-19_10:00_FLASH',
      slotLabel: '10:00',
    });

    assert.equal(capturedAuth, 'Bearer nvapi-secret-test-key-never-log');
    const row = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(row.symbol, 'MARKET');
    assert.equal(row.model_tier, 'BACKUP_LLM_30M');
    assert.equal(row.market_regime, 'BEARISH_DEFENSE');
    assert.deepEqual(JSON.parse(row.avoid_tickers_json), ['005930', 'NVDA']);
    assert.equal(String(row.reasoning).includes('nvapi-secret-test-key'), false);
  } finally {
    env.USE_LOCAL_OLLAMA_NEWS = origOllama;
    env.OLLAMA_BASE_URL = origOllamaUrl;
    env.BACKUP_LLM_PROVIDER = origBackupProv;
    env.BACKUP_LLM_BASE_URL = origBackupUrl;
    env.BACKUP_LLM_API_KEY = origBackupKey;
    env.BACKUP_LLM_MODEL = origBackupModel;
    AiService.collectRealTimeFactData = origCollectFact;
    AiService.generateAiMarketAnalysis = origGenMarket;
    llmDecisionService.evaluateFlashSignals = origEvalFlash;
    schedulerService.lastFlashFactCheck = origLastFact;
    schedulerService.lastFlashSlotKey = origLastSlot;
    schedulerService.setNewsService(origNewsSvc);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Track B-2. Tier 1 + Tier 2 + Tier 2.5 all fail -> Tier 3 applyTier3SafeModeFallback accurately triggers and stores MARKET', async () => {
  db.prepare('DELETE FROM ai_trade_decisions').run();
  db.prepare('DELETE FROM ai_market_briefings').run();

  const origOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origOllamaUrl = env.OLLAMA_BASE_URL;
  const origBackupProv = env.BACKUP_LLM_PROVIDER;
  const origBackupUrl = env.BACKUP_LLM_BASE_URL;
  const origBackupKey = env.BACKUP_LLM_API_KEY;
  const origCollectFact = AiService.collectRealTimeFactData;
  const origGenMarket = AiService.generateAiMarketAnalysis;
  const origEvalFlash = llmDecisionService.evaluateFlashSignals;
  const origLastFact = schedulerService.lastFlashFactCheck;
  const origLastSlot = schedulerService.lastFlashSlotKey;
  const origNewsSvc = schedulerService.newsService;

  try {
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = 'http://127.0.0.1:19999';
    env.BACKUP_LLM_PROVIDER = 'openai_compat';
    env.BACKUP_LLM_BASE_URL = 'http://127.0.0.1:19998';
    env.BACKUP_LLM_API_KEY = 'dummy-key';

    schedulerService.lastFlashFactCheck = null;
    schedulerService.lastFlashSlotKey = '';
    schedulerService.setNewsService({ async fetchAndSaveNews() { return { total: 0, inserted: 0 }; } });
    AiService.collectRealTimeFactData = async () => ({
      krPrice: 2600, kr20Ma: 2590, kr60Ma: 2580, krRegimeStatus: 'NORMAL',
      usPrice: 500, us20Ma: 495, us60Ma: 490, usRegimeStatus: 'NORMAL',
      usdKrwRate: 1345, regimeStatus: 'NORMAL',
      newsCounts: { total: 0, bullish: 0, bearish: 0, neutral: 0 },
    });
    AiService.generateAiMarketAnalysis = async () => ({ success: true, allModelsFailed: true, usedFallback: true, circuitOpen: true });
    llmDecisionService.evaluateFlashSignals = async () => {
      llmDecisionService.lastEvaluationMeta = { FLASH: { allModelsFailed: true, circuitOpen: true } };
      return [];
    };

    await schedulerService.refreshFlashDecisions({
      triggerType: 'AUTO',
      slotKey: '2026-11-19_10:30_FLASH',
      slotLabel: '10:30',
    });

    const row = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(row.symbol, 'MARKET');
    assert.equal(row.market_regime, 'NEUTRAL_BOX');
    assert.equal(row.execution_status, 'FALLBACK_QUANT');
  } finally {
    env.USE_LOCAL_OLLAMA_NEWS = origOllama;
    env.OLLAMA_BASE_URL = origOllamaUrl;
    env.BACKUP_LLM_PROVIDER = origBackupProv;
    env.BACKUP_LLM_BASE_URL = origBackupUrl;
    env.BACKUP_LLM_API_KEY = origBackupKey;
    AiService.collectRealTimeFactData = origCollectFact;
    AiService.generateAiMarketAnalysis = origGenMarket;
    llmDecisionService.evaluateFlashSignals = origEvalFlash;
    schedulerService.lastFlashFactCheck = origLastFact;
    schedulerService.lastFlashSlotKey = origLastSlot;
    schedulerService.setNewsService(origNewsSvc);
  }
});

test('Track B-3. GET /api/metrics enforces 401 auth, serves JSON & Prometheus format, and Watchdog alert debounces 30m', async () => {
  metricsCollector.reset();
  metricsCollector.recordTick({ durationMs: 120, success: true });
  metricsCollector.recordTick({ durationMs: 350, success: false, error: new Error('mock fail') });
  metricsCollector.recordLlmCall('ollama', { success: true, latencyMs: 420 });
  metricsCollector.incrementCounter('rateLimit429', 2);

  // Watchdog 30분 디바운스 검증
  NotificationService._watchdogAlertTimestamps.clear();
  const origBroadcast = NotificationService.broadcast.bind(NotificationService);
  let sentCount = 0;
  NotificationService.broadcast = async () => { sentCount += 1; return []; };
  try {
    const t0 = Date.now();
    const r1 = NotificationService.notifyWatchdogAlert({ alertKey: 'test_wd', title: '장애1', detail: 'd1', nowMs: t0 });
    const r2 = NotificationService.notifyWatchdogAlert({ alertKey: 'test_wd', title: '장애2', detail: 'd2', nowMs: t0 + 60000 });
    const r3 = NotificationService.notifyWatchdogAlert({ alertKey: 'test_wd', title: '장애3', detail: 'd3', nowMs: t0 + 31 * 60 * 1000 });
    assert.equal(r1.sent, true);
    assert.equal(r2.debounced, true);
    assert.equal(r3.sent, true);
    assert.equal(sentCount, 2);
  } finally {
    NotificationService.broadcast = origBroadcast;
  }

  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cookie = `autoStockTrader_session=${createSignedSessionToken(getEffectiveGatePasscode(db))}`;

  try {
    const unauth = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(unauth.status, 401, '비인증 /api/metrics는 401 차단되어야 함');

    const jsonResp = await fetch(`${baseUrl}/api/metrics`, { headers: { Cookie: cookie } });
    assert.equal(jsonResp.status, 200);
    const data = await jsonResp.json();
    assert.equal(data.scheduler.totalTicks, 2);
    assert.equal(data.scheduler.totalTickFailures, 1);
    assert.equal(data.llm.ollama.success, 1);
    assert.equal(data.counters.rateLimit429, 2);

    const promResp = await fetch(`${baseUrl}/api/metrics?format=prometheus`, { headers: { Cookie: cookie } });
    assert.equal(promResp.status, 200);
    const promText = await promResp.text();
    assert.ok(promText.includes('autostock_scheduler_ticks_total 2'));
    assert.ok(promText.includes('autostock_cooldown_events_total{kind="429"} 2'));
    assert.ok(promText.includes('autostock_python_worker_alive'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Track B-4. syncPgToSqliteBackup upgrades schema & mirrors 11 bots to SQLite, and skips cleanly under USE_POSTGRES=false', async () => {
  // 1) USE_POSTGRES=false & pgQueryFn 미주입 -> PG 연결 시도 0건으로 안전 스킵
  const skipped = await syncPgToSqliteBackup();
  assert.equal(skipped.skipped, true);

  // 2) Mock PG 데이터 주입 -> 임시 SQLite 파일에 11봇 + 최신 컬럼 완벽 미러링 검증
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-pgsync-'));
  const targetSqlite = path.join(tmpDir, 'failover.db');
  const pgBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();
  assert.equal(pgBots.length, 11);

  try {
    const result = await syncPgToSqliteBackup({
      sqlitePath: targetSqlite,
      pgQueryFn: async (_sql, table) => {
        if (table === 'bots') return pgBots;
        if (table === 'system_settings') return [{ key: 'real_total_budget', value: '500000', updated_at: new Date().toISOString() }];
        if (table === 'ai_trade_decisions') {
          return [{
            id: 999,
            symbol: 'MARKET',
            stock_name: '한·미 시장종합',
            market: 'GLOBAL',
            action: 'HOLD',
            confidence: 80,
            sentiment_score: 0.2,
            reasoning: '동기화 테스트',
            model_type: 'FLASH',
            model_tier: 'OLLAMA_QWEN3_30M',
            market_regime: 'NEUTRAL_BOX',
            created_at: new Date().toISOString(),
          }];
        }
        return [];
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.syncedCounts.bots, 11);
    assert.equal(result.syncedCounts.ai_trade_decisions, 1);

    const { DatabaseSync } = require('node:sqlite');
    const verifyDb = new DatabaseSync(targetSqlite);
    try {
      const botCnt = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM bots').get().cnt;
      assert.equal(botCnt, 11);
      const posCols = verifyDb.prepare("PRAGMA table_info('bot_positions')").all().map((c) => c.name);
      assert.ok(posCols.includes('highest_price'));
      const decCols = verifyDb.prepare("PRAGMA table_info('ai_trade_decisions')").all().map((c) => c.name);
      assert.ok(decCols.includes('model_tier'));
      const tables = verifyDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
      assert.ok(tables.includes('order_intents'));
      assert.ok(tables.includes('ohlcv_candles'));
    } finally {
      verifyDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. NotificationService 샘플 플레이스홀더 차단 및 테스트 모드 외부 발송 방지 검증', async () => {
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChatId = process.env.TELEGRAM_CHAT_ID;
  const prevTestMode = process.env.AUTOSTOCK_TEST_MODE;
  const prevAllowTest = process.env.ALLOW_TEST_WEBHOOKS;
  const origFetch = globalThis.fetch;

  let fetchCalled = 0;
  globalThis.fetch = async () => {
    fetchCalled += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    process.env.TELEGRAM_BOT_TOKEN = 'your_telegram_bot_token_here';
    process.env.TELEGRAM_CHAT_ID = 'your_telegram_chat_id_here';
    const sampleCfg = NotificationService.getWebhookConfig();
    assert.equal(sampleCfg.tgToken, '', '샘플 토큰 플레이스홀더는 미설정으로 처리되어야 함');
    assert.equal(sampleCfg.tgChatId, '', '샘플 chat_id 플레이스홀더는 미설정으로 처리되어야 함');

    process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_SAMPLE';
    process.env.TELEGRAM_CHAT_ID = '987654321';
    const validCfg = NotificationService.getWebhookConfig();
    assert.equal(validCfg.tgToken, '123456:TEST_TOKEN_SAMPLE');
    assert.equal(validCfg.tgChatId, '987654321');

    process.env.AUTOSTOCK_TEST_MODE = '1';
    delete process.env.ALLOW_TEST_WEBHOOKS;
    const blocked = await NotificationService.sendTelegram('테스트 메시지');
    assert.equal(blocked, false, 'AUTOSTOCK_TEST_MODE=1에서는 외부 텔레그램 발송이 차단되어야 함');
    assert.equal(fetchCalled, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    if (prevChatId === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevChatId;
    if (prevTestMode === undefined) delete process.env.AUTOSTOCK_TEST_MODE;
    else process.env.AUTOSTOCK_TEST_MODE = prevTestMode;
    if (prevAllowTest === undefined) delete process.env.ALLOW_TEST_WEBHOOKS;
    else process.env.ALLOW_TEST_WEBHOOKS = prevAllowTest;
  }
});

test('전략 신호 백업은 모드와 사유를 구분하고 누적 횟수를 최신 값으로 교체한다', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-signals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sqlitePath = path.join(dir, 'backup.db');
  const row = { trade_day: '20261214', algo_version: '0.0.26', bot_id: 'bot_03',
    market: 'US', trade_mode: 'REAL', reason: 'BUY', hits: 1 };
  for (const hits of [2, 5]) {
    const { reason, hits: initial, ...key } = row;
    const result = await syncPgToSqliteBackup({
      sqlitePath,
      pgQueryFn: async (_, table) => {
        if (table === 'strategy_conditions') return [
          { ...key, condition_name: 'RSI 상한', evaluated: hits, passed: initial, missing: 2 },
          { ...key, condition_name: '거래량 배수', evaluated: hits, passed: hits, missing: 0 },
        ];
        if (table === 'strategy_signals') return [
          { ...row, hits }, { ...row, trade_mode: 'VIRTUAL' }, { ...row, reason: '시장 국면 차단' },
        ];
        return [];
      },
    });
    assert.equal(result.syncedCounts.strategy_signals, 3);
    assert.equal(result.syncedCounts.strategy_conditions, 2);
  }
  const backup = new (require('node:sqlite').DatabaseSync)(sqlitePath);
  try {
    assert.deepEqual(backup.prepare("SELECT evaluated,passed,missing FROM strategy_conditions WHERE condition_name='RSI 상한'").all().map(r => Object.values(r)), [[5, 1, 2]]);
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM strategy_signals').get().n, 3);
    assert.equal(backup.prepare("SELECT hits FROM strategy_signals WHERE trade_mode='REAL' AND reason='BUY'").get().hits, 5);
  } finally {
    backup.close();
  }
});
