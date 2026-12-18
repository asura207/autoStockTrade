import './random_gate_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase } = await import('../backend/db/index.mjs');
const { syncPgToSqliteBackup } = await import('../backend/db/pg_sync.mjs');
const { env, normalizeOllamaKeepAlive } = await import('../backend/config/env.mjs');
const {
  callLocalOllamaNewsAnalyzer,
  normalizeTickerSymbol,
} = await import('../backend/common/llm_decision_service.mjs');
const {
  AiService,
  llmDecisionService,
  evaluateRegimeGateForNewEntry,
} = await import('../backend/services/ai_service.mjs');
const { schedulerService } = await import('../backend/services/scheduler_service.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { createSignedSessionToken, getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');

const db = await initDatabase();

function resetAiTables() {
  db.prepare('DELETE FROM ai_trade_decisions').run();
  db.prepare('DELETE FROM ai_news_briefings').run();
  db.prepare('DELETE FROM ai_market_briefings').run();
  db.prepare('DELETE FROM stock_news').run();
  db.prepare("DELETE FROM system_settings WHERE key IN ('ai_regime_snapshot_flash', 'ai_regime_snapshot_pro', 'ai_latest_analysis_json', 'ai_flash_last_auto_slot', 'ai_briefing_last_auto_slot')").run();
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('1. Ollama qwen3-news call sends think:false & format:json, normalizes tickers, and inserts MARKET + OLLAMA_QWEN3_30M', async () => {
  resetAiTables();
  const capturedBodies = [];
  const { server, baseUrl } = await startMockServer(async (req, res) => {
    if (req.url === '/api/chat' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      capturedBodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: {
          content: JSON.stringify({
            market_regime: 'BEARISH_DEFENSE',
            confidence: 88,
            sentiment_score: -42,
            avoid_tickers: ['005930.KS', 'tsla', '엔비디아(NVDA)'],
            focus_sectors: ['방산', '에너지', '유틸리티', '여분제외'],
            summary: '중동 지정학 리스크로 한·미 증시 동반 약세 및 방어적 현금 확보 필요.',
          }),
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const origUseOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origBaseUrl = env.OLLAMA_BASE_URL;
  const origModel = env.OLLAMA_NEWS_MODEL;
  const origTimeout = env.OLLAMA_TIMEOUT_MS;
  const origKeepAlive = env.OLLAMA_KEEP_ALIVE;

  try {
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = baseUrl;
    env.OLLAMA_NEWS_MODEL = 'qwen3-news';
    env.OLLAMA_TIMEOUT_MS = 25000;
    env.OLLAMA_KEEP_ALIVE = '-1';

    assert.equal(normalizeTickerSymbol('005930.KS'), '005930');
    assert.equal(normalizeTickerSymbol('nvda'), 'NVDA');

    const newsItems = [
      { title: '삼성전자 반도체 감산 우려 확대', summary: '단기 수급 위축 전망', market: 'KR' },
      { title: 'Tesla deliveries miss consensus estimates', summary: 'EV demand slows in Q4', market: 'US' },
    ];
    const marketSnapshot = {
      kospiChangePct: -1.45,
      kosdaqChangePct: -1.8,
      sp500ChangePct: -0.9,
      nasdaqChangePct: -1.6,
    };

    const directRes = await callLocalOllamaNewsAnalyzer(newsItems, marketSnapshot);
    assert.equal(directRes.provider, 'OLLAMA_LOCAL');
    assert.equal(directRes.model, 'qwen3-news');
    assert.equal(directRes.market_regime, 'BEARISH_DEFENSE');
    assert.equal(directRes.confidence, 88);
    assert.equal(directRes.sentiment_score, -42);
    assert.deepEqual(directRes.avoid_tickers, ['005930', 'TSLA', 'NVDA']);
    assert.deepEqual(directRes.focus_sectors, ['방산', '에너지', '유틸리티']);

    assert.equal(capturedBodies.length, 1);
    assert.equal(capturedBodies[0].model, 'qwen3-news');
    assert.equal(capturedBodies[0].stream, false);
    assert.equal(capturedBodies[0].think, false);
    assert.equal(capturedBodies[0].format, 'json');
    assert.strictEqual(capturedBodies[0].keep_alive, -1);

    env.OLLAMA_KEEP_ALIVE = '1h';
    await callLocalOllamaNewsAnalyzer(newsItems, marketSnapshot);
    assert.strictEqual(capturedBodies[1].keep_alive, '1h');

    await callLocalOllamaNewsAnalyzer(newsItems, marketSnapshot, { keepAlive: '300' });
    assert.strictEqual(capturedBodies[2].keep_alive, 300);

    env.OLLAMA_KEEP_ALIVE = '-1';

    const runRes = await llmDecisionService.run30MinFlashMarketAnalysis({
      newsItems,
      marketSnapshot,
    });
    assert.equal(runRes.provider, 'OLLAMA_LOCAL');
    assert.equal(runRes.modelTier, 'OLLAMA_QWEN3_30M');

    const row = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(row.symbol, 'MARKET');
    assert.equal(row.stock_name, '한·미 시장종합');
    assert.equal(row.model_type, 'FLASH');
    assert.equal(row.model_tier, 'OLLAMA_QWEN3_30M');
    assert.equal(row.market_regime, 'BEARISH_DEFENSE');
    assert.deepEqual(JSON.parse(row.avoid_tickers_json), ['005930', 'TSLA', 'NVDA']);

    const newsBrief = db.prepare('SELECT * FROM ai_news_briefings ORDER BY id DESC LIMIT 1').get();
    assert.equal(newsBrief.provider, 'ollama');
    assert.equal(newsBrief.model, 'qwen3-news');
    assert.match(newsBrief.briefing_text, /분석 시각.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(KST\)/);

    // Soft Regime Router가 OLLAMA_QWEN3_30M 레짐 및 avoid_tickers를 정상 인식하는지 검증
    const botBreakout = { bot_id: 'bot_01_volatility_breakout', strategy_type: 'VOLATILITY_BREAKOUT' };
    const blockedGate = evaluateRegimeGateForNewEntry(botBreakout, { code: '005930', market: 'KR' }, { score: 95 }, { db });
    assert.equal(blockedGate.allowNewBuy, false);
    assert.ok(blockedGate.reason.includes('RegimeBlock'));
  } finally {
    env.USE_LOCAL_OLLAMA_NEWS = origUseOllama;
    env.OLLAMA_BASE_URL = origBaseUrl;
    env.OLLAMA_NEWS_MODEL = origModel;
    env.OLLAMA_TIMEOUT_MS = origTimeout;
    env.OLLAMA_KEEP_ALIVE = origKeepAlive;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('2. Scheduler 30m loop prioritizes Ollama and avoids Gemini Flash API calls when Ollama succeeds', async () => {
  resetAiTables();
  const { server, baseUrl } = await startMockServer(async (req, res) => {
    if (req.url === '/api/chat' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: {
          content: JSON.stringify({
            market_regime: 'BULLISH_MOMENTUM',
            confidence: 84,
            sentiment_score: 65,
            avoid_tickers: [],
            focus_sectors: ['반도체', 'AI'],
            summary: '한·미 반도체 및 빅테크 실적 기대감으로 동반 강세 흐름.',
          }),
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const origUseOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origBaseUrl = env.OLLAMA_BASE_URL;
  const origCollectFact = AiService.collectRealTimeFactData;
  const origGenMarket = AiService.generateAiMarketAnalysis;
  const origEvalFlash = llmDecisionService.evaluateFlashSignals;
  const origNewsService = schedulerService.newsService;
  const origLastFlashFact = schedulerService.lastFlashFactCheck;
  const origLastFlashSlot = schedulerService.lastFlashSlotKey;

  let geminiMarketCalls = 0;
  let geminiSignalCalls = 0;

  try {
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = baseUrl;
    schedulerService.lastFlashFactCheck = null;
    schedulerService.lastFlashSlotKey = '';
    schedulerService.setNewsService({ async fetchAndSaveNews() { return { total: 5, inserted: 5 }; } });

    db.prepare(`
      INSERT INTO stock_news (title, link, source, published_at, summary, sentiment, keywords, created_at)
      VALUES ('SK하이닉스 HBM4 양산 앞당긴다', 'https://example.com/news/1', '한국경제', ?, 'AI 수요 급증', 'BULLISH', '#반도체', ?)
    `).run(new Date().toISOString(), new Date().toISOString());

    AiService.collectRealTimeFactData = async () => ({
      krPrice: 2650,
      kr20Ma: 2610,
      kr60Ma: 2600,
      kr20Diff: '1.53',
      kr60Diff: '1.92',
      isKrHoldCash: false,
      krRegimeStatus: 'NORMAL',
      usPrice: 512,
      us20Ma: 500,
      us60Ma: 498,
      us20Diff: '2.40',
      us60Diff: '2.81',
      isUsHoldCash: false,
      usRegimeStatus: 'NORMAL',
      usdKrwRate: 1350,
      usOrderable: '100.00',
      regimeStatus: 'NORMAL',
      newsCounts: { total: 1, bullish: 1, bearish: 0, neutral: 0 },
      llmAlgoStatus: {},
    });
    AiService.generateAiMarketAnalysis = async () => { geminiMarketCalls += 1; };
    llmDecisionService.evaluateFlashSignals = async () => { geminiSignalCalls += 1; return []; };

    await schedulerService.refreshFlashDecisions({
      triggerType: 'AUTO',
      slotKey: '2026-11-17_10:00_FLASH',
      slotLabel: '10:00',
    });

    assert.equal(geminiMarketCalls, 0, 'Ollama 성공 시 Gemini 마켓 분석 API를 호출하지 않아야 함');
    assert.equal(geminiSignalCalls, 0, 'Ollama 성공 시 Gemini Flash 시그널 API를 호출하지 않아야 함');

    const decisionRow = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(decisionRow.symbol, 'MARKET');
    assert.equal(decisionRow.model_tier, 'OLLAMA_QWEN3_30M');
    assert.equal(decisionRow.market_regime, 'BULLISH_MOMENTUM');

    const mBrief = db.prepare('SELECT * FROM ai_market_briefings ORDER BY id DESC LIMIT 1').get();
    assert.equal(mBrief.provider, 'ollama');
    assert.equal(mBrief.model, 'qwen3-news');
    assert.equal(mBrief.analysis_type, 'FLASH_30M');
    assert.match(mBrief.briefing_text, /분석 시각.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(KST\)/);

    const nBriefCount = db.prepare('SELECT COUNT(*) AS cnt FROM ai_news_briefings').get().cnt;
    assert.equal(nBriefCount, 1, 'ai_news_briefings가 중복 없이 정확히 1건 저장되어야 함');
  } finally {
    env.USE_LOCAL_OLLAMA_NEWS = origUseOllama;
    env.OLLAMA_BASE_URL = origBaseUrl;
    AiService.collectRealTimeFactData = origCollectFact;
    AiService.generateAiMarketAnalysis = origGenMarket;
    llmDecisionService.evaluateFlashSignals = origEvalFlash;
    schedulerService.setNewsService(origNewsService);
    schedulerService.lastFlashFactCheck = origLastFlashFact;
    schedulerService.lastFlashSlotKey = origLastFlashSlot;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('3. Unreachable or timed-out OLLAMA_BASE_URL falls back smoothly to Tier 2 Gemini Flash and Tier 3 Neutral Quant Safe Mode', async () => {
  resetAiTables();
  const origUseOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origBaseUrl = env.OLLAMA_BASE_URL;
  const origTimeout = env.OLLAMA_TIMEOUT_MS;
  const origCallDefense = llmDecisionService.callGeminiApiWithDefense;

  let geminiCalls = 0;

  try {
    // 3-A. 잘못된 OLLAMA_BASE_URL -> 2순위 Gemini Flash 백업 전환
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = 'http://127.0.0.1:19999';
    env.OLLAMA_TIMEOUT_MS = 25000;

    llmDecisionService.callGeminiApiWithDefense = async (_prompt, modelType) => {
      geminiCalls += 1;
      assert.equal(modelType, 'FLASH');
      return {
        success: true,
        usedModel: 'gemini-flash-lite-latest',
        parsed: {
          market_regime: 'NEUTRAL_BOX',
          confidence: 76,
          sentiment_score: 12,
          avoid_tickers: ['000660.KQ'],
          focus_sectors: ['바이오'],
          summary: 'Gemini Flash 백업 분석 정상 완료.',
        },
      };
    };

    const startedAt = Date.now();
    const fallbackRes = await llmDecisionService.run30MinFlashMarketAnalysis({
      newsItems: [{ title: '테스트 뉴스', summary: '요약' }],
      marketSnapshot: { kospiChangePct: 0.1, nasdaqChangePct: 0.2 },
    });
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 25000, `25초 이내 예외 포착 및 폴백 완료 (${elapsedMs}ms)`);
    assert.equal(geminiCalls, 1);
    assert.equal(fallbackRes.provider, 'GEMINI_FLASH');
    assert.equal(fallbackRes.modelTier, 'GEMINI_FLASH_30M');
    assert.deepEqual(fallbackRes.avoid_tickers, ['000660']);

    const geminiRow = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(geminiRow.symbol, 'MARKET');
    assert.equal(geminiRow.stock_name, '한·미 시장종합');
    assert.equal(geminiRow.model_tier, 'GEMINI_FLASH_30M');

    // 3-B. 타임아웃 테스트 (느린 서버 + 150ms 타임아웃)
    const { server: slowServer, baseUrl: slowUrl } = await startMockServer((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 1500);
    });
    try {
      env.OLLAMA_BASE_URL = slowUrl;
      env.OLLAMA_TIMEOUT_MS = 150;
      const timeoutFallback = await llmDecisionService.run30MinFlashMarketAnalysis({
        newsItems: [{ title: '지연 테스트', summary: '' }],
        marketSnapshot: {},
      });
      assert.equal(timeoutFallback.provider, 'GEMINI_FLASH');
      assert.equal(geminiCalls, 2);
    } finally {
      await new Promise((resolve) => slowServer.close(resolve));
    }

    // 3-C. 1순위 Ollama + 2순위 Gemini 모두 실패 시 3순위 캐시/순수 퀀트 NEUTRAL_BOX 안전 모드 전환
    resetAiTables();
    env.OLLAMA_BASE_URL = 'http://127.0.0.1:19999';
    env.OLLAMA_TIMEOUT_MS = 25000;
    llmDecisionService.callGeminiApiWithDefense = async () => {
      throw new Error('Simulated 429 Rate Limit');
    };

    const tier3Res = await llmDecisionService.run30MinFlashMarketAnalysis({
      newsItems: [],
      marketSnapshot: {},
    });
    assert.equal(tier3Res.provider, 'PURE_QUANT_FALLBACK');
    assert.equal(tier3Res.market_regime, 'NEUTRAL_BOX');
    assert.equal(tier3Res.fallbackLevel, 3);

    const tier3Row = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(tier3Row.symbol, 'MARKET');
    assert.equal(tier3Row.market_regime, 'NEUTRAL_BOX');
  } finally {
    env.USE_LOCAL_OLLAMA_NEWS = origUseOllama;
    env.OLLAMA_BASE_URL = origBaseUrl;
    env.OLLAMA_TIMEOUT_MS = origTimeout;
    llmDecisionService.callGeminiApiWithDefense = origCallDefense;
  }
});

test('4. GET /api/health reports real-time ollama { enabled, url, reachable, model } status', async () => {
  const { server: ollamaServer, baseUrl: ollamaUrl } = await startMockServer((req, res) => {
    if (req.url === '/api/tags' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3-news' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const router = new Router({ newsService: null });
  const apiServer = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const { port: apiPort } = apiServer.address();
  const apiBase = `http://127.0.0.1:${apiPort}`;

  const origUseOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origBaseUrl = env.OLLAMA_BASE_URL;
  const origModel = env.OLLAMA_NEWS_MODEL;

  try {
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = ollamaUrl;
    env.OLLAMA_NEWS_MODEL = 'qwen3-news';

    const okResp = await fetch(`${apiBase}/api/health`);
    assert.equal(okResp.status, 200);
    const okJson = await okResp.json();
    assert.deepEqual(okJson.ollama, {
      enabled: true,
      url: ollamaUrl,
      reachable: true,
      model: 'qwen3-news',
    });

    env.OLLAMA_BASE_URL = 'http://127.0.0.1:19999';
    const downResp = await fetch(`${apiBase}/api/health`);
    assert.equal(downResp.status, 200);
    const downJson = await downResp.json();
    assert.deepEqual(downJson.ollama, {
      enabled: true,
      url: 'http://127.0.0.1:19999',
      reachable: false,
      model: 'qwen3-news',
    });

    env.USE_LOCAL_OLLAMA_NEWS = false;
    const offResp = await fetch(`${apiBase}/api/health`);
    assert.equal(offResp.status, 200);
    const offJson = await offResp.json();
    assert.equal(offJson.ollama.enabled, false);
    assert.equal(offJson.ollama.reachable, false);
  } finally {
    env.USE_LOCAL_OLLAMA_NEWS = origUseOllama;
    env.OLLAMA_BASE_URL = origBaseUrl;
    env.OLLAMA_NEWS_MODEL = origModel;
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => ollamaServer.close(resolve));
  }
});

test('5. GET /api/system/settings exposes Ollama config and POST /api/system/settings validates ollama_base_url', async () => {
  const router = new Router({ newsService: null });
  const apiServer = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const { port: apiPort } = apiServer.address();
  const apiBase = `http://127.0.0.1:${apiPort}`;

  const token = createSignedSessionToken(getEffectiveGatePasscode(db));
  const cookieHeader = `autoStockTrader_session=${token}`;

  try {
    const getResp = await fetch(`${apiBase}/api/system/settings`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(getResp.status, 200);
    const getJson = await getResp.json();
    assert.equal(typeof getJson.brokerConfig.use_local_ollama_news, 'boolean');
    assert.ok(String(getJson.brokerConfig.ollama_base_url || '').startsWith('http'));
    assert.ok(String(getJson.brokerConfig.ollama_news_model || '').length > 0);
    assert.ok(
      typeof getJson.brokerConfig.ollama_keep_alive === 'number' ||
      typeof getJson.brokerConfig.ollama_keep_alive === 'string'
    );

    assert.strictEqual(normalizeOllamaKeepAlive('-1'), -1);
    assert.strictEqual(normalizeOllamaKeepAlive('0'), 0);
    assert.strictEqual(normalizeOllamaKeepAlive(' 1H '), '1h');
    assert.strictEqual(normalizeOllamaKeepAlive('invalid', -1), -1);

    const badResp = await fetch(`${apiBase}/api/system/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        brokerConfig: {
          use_local_ollama_news: true,
          ollama_base_url: 'not-a-valid-url',
        },
      }),
    });
    assert.equal(badResp.status, 400);

    const badKeepAliveResp = await fetch(`${apiBase}/api/system/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        brokerConfig: {
          ollama_keep_alive: 'invalid-duration',
        },
      }),
    });
    assert.equal(badKeepAliveResp.status, 400);
  } finally {
    await new Promise((resolve) => apiServer.close(resolve));
  }
});

test('6. Gemini 429 Retry-After: 50376 aborts wait within <1s, trips Circuit Breaker OPEN, and falls back 60m Pro to Ollama (OLLAMA_QWEN3_60M_FALLBACK)', async () => {
  resetAiTables();
  const { server: ollamaServer, baseUrl: ollamaUrl } = await startMockServer(async (req, res) => {
    if (req.url === '/api/chat' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: {
          content: JSON.stringify({
            market_regime: 'BEARISH_DEFENSE',
            confidence: 82,
            sentiment_score: -35,
            avoid_tickers: ['TSLA'],
            focus_sectors: ['반도체', '방산'],
            summary: 'Gemini Pro 429 한도 소진으로 로컬 Ollama 60분 거시 백업 분석 완료.',
          }),
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const origFetch = global.fetch;
  const origUseOllama = env.USE_LOCAL_OLLAMA_NEWS;
  const origBaseUrl = env.OLLAMA_BASE_URL;
  const origMaxWait = env.GEMINI_MAX_RETRY_WAIT_MS;
  const origLoadConfig = llmDecisionService.loadGeminiConfig;
  const origGetKeyInfo = AiService.getGeminiKeyInfo;
  const origCollectFact = AiService.collectRealTimeFactData;
  const origNewsService = schedulerService.newsService;
  const origLastProFact = schedulerService.lastProFactCheck;
  const origLastProSlot = schedulerService.lastProSlotKey;

  llmDecisionService.getCircuitBreaker('PRO').reset();

  try {
    env.USE_LOCAL_OLLAMA_NEWS = true;
    env.OLLAMA_BASE_URL = ollamaUrl;
    env.GEMINI_MAX_RETRY_WAIT_MS = 30000;

    llmDecisionService.loadGeminiConfig = () => ({
      geminiApiKey: 'test-key-429',
      candidateChain: ['gemini-3-flash-preview', 'gemini-pro-latest'],
      modelType: 'PRO',
    });
    AiService.getGeminiKeyInfo = () => ({ apiKey: 'test-key-429', hasKey: true, maskedKey: 'test***429' });

    // Gemini 호출에는 429 + Retry-After: 50376 주입, 로컬 Ollama 호출은 정상 통과
    global.fetch = async (url, init) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'Retry-After': '50376' }),
          async text() {
            return JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded for metric: generate_requests_per_model_per_day',
              },
            });
          },
        };
      }
      return origFetch(url, init);
    };

    // 6-A) callGeminiApiWithDefense 직접 호출 시 1초 이내 포기 + 서킷 브레이커 즉시 OPEN
    const t0 = Date.now();
    let caught = null;
    try {
      await llmDecisionService.callGeminiApiWithDefense('60m pro test prompt', 'PRO');
    } catch (e) {
      caught = e;
    }
    const elapsedMs = Date.now() - t0;
    assert.ok(caught, '429 장기 대기 예외가 발생해야 함');
    assert.equal(caught.code, 'GEMINI_DAILY_QUOTA_EXHAUSTED');
    assert.ok(elapsedMs < 1000, `Retry-After: 50376 대기 없이 1초 이내 즉시 실패해야 함 (${elapsedMs}ms)`);
    assert.equal(llmDecisionService.isCircuitOpen('PRO'), true, '일일 할당량 소진 시 Pro 서킷 브레이커 즉시 OPEN');

    // 6-B) 1시간 Pro 스케줄러(refreshProAnalysis) -> 1순위 Gemini Pro 429 즉시 포기 -> 2순위 로컬 Ollama 백업 저장
    llmDecisionService.getCircuitBreaker('PRO').reset();
    schedulerService.lastProFactCheck = null;
    schedulerService.lastProSlotKey = '';
    schedulerService.setNewsService({ async fetchAndSaveNews() { return { total: 3, inserted: 3 }; } });
    AiService.collectRealTimeFactData = async () => ({
      krPrice: 2550,
      kr20Ma: 2600,
      kr60Ma: 2580,
      kr20Diff: '-1.92',
      kr60Diff: '-1.16',
      isKrHoldCash: false,
      krRegimeStatus: 'NORMAL',
      usPrice: 495,
      us20Ma: 500,
      us60Ma: 498,
      us20Diff: '-1.00',
      us60Diff: '-0.60',
      isUsHoldCash: false,
      usRegimeStatus: 'NORMAL',
      usdKrwRate: 1360,
      usOrderable: '50.00',
      regimeStatus: 'NORMAL',
      newsCounts: { total: 2, bullish: 0, bearish: 2, neutral: 0 },
      llmAlgoStatus: {},
    });

    const tPro = Date.now();
    await schedulerService.refreshProAnalysis({
      triggerType: 'AUTO',
      slotKey: '2026-11-19_16:00_PRO',
      slotLabel: '16:00',
    });
    const proElapsedMs = Date.now() - tPro;
    assert.ok(proElapsedMs < 1500, `Pro 429->Ollama 백업 전환이 1.5초 이내 완료되어야 함 (${proElapsedMs}ms)`);
    assert.equal(llmDecisionService.isCircuitOpen('PRO'), true);

    const proRow = db.prepare("SELECT * FROM ai_trade_decisions WHERE model_tier = 'OLLAMA_QWEN3_60M_FALLBACK' ORDER BY id DESC LIMIT 1").get();
    assert.ok(proRow, 'OLLAMA_QWEN3_60M_FALLBACK 레코드가 저장되어야 함');
    assert.equal(proRow.symbol, 'MARKET');
    assert.equal(proRow.stock_name, '한·미 시장종합');
    assert.equal(proRow.model_type, 'PRO');
    assert.equal(proRow.market_regime, 'BEARISH_DEFENSE');

    const proBrief = db.prepare("SELECT * FROM ai_market_briefings WHERE analysis_type = 'DEEP_PRO_60M' ORDER BY id DESC LIMIT 1").get();
    assert.equal(proBrief.provider, 'ollama');

    // 6-C) 양쪽(Gemini Pro + Ollama) 모두 불가 시 3순위 순수 퀀트 안전 모드(NEUTRAL_BOX) 유지
    resetAiTables();
    env.OLLAMA_BASE_URL = 'http://127.0.0.1:19999';
    const proSafeRes = await llmDecisionService.run60MinProMarketAnalysis({
      db,
      newsItems: [],
      marketSnapshot: {},
    });
    assert.equal(proSafeRes.provider, 'PURE_QUANT_FALLBACK');
    assert.equal(proSafeRes.market_regime, 'NEUTRAL_BOX');
    assert.equal(proSafeRes.modelType, 'PRO');
    assert.equal(proSafeRes.modelTier, 'FALLBACK_QUANT_60M');
    const safeRow = db.prepare('SELECT * FROM ai_trade_decisions ORDER BY id DESC LIMIT 1').get();
    assert.equal(safeRow.symbol, 'MARKET');
    assert.equal(safeRow.stock_name, '한·미 시장종합');
  } finally {
    global.fetch = origFetch;
    env.USE_LOCAL_OLLAMA_NEWS = origUseOllama;
    env.OLLAMA_BASE_URL = origBaseUrl;
    env.GEMINI_MAX_RETRY_WAIT_MS = origMaxWait;
    llmDecisionService.loadGeminiConfig = origLoadConfig;
    AiService.getGeminiKeyInfo = origGetKeyInfo;
    AiService.collectRealTimeFactData = origCollectFact;
    schedulerService.setNewsService(origNewsService);
    schedulerService.lastProFactCheck = origLastProFact;
    schedulerService.lastProSlotKey = origLastProSlot;
    llmDecisionService.getCircuitBreaker('PRO').reset();
    await new Promise((resolve) => ollamaServer.close(resolve));
  }
});

test('7. Null symbol/stock_name market analysis inserts safely as MARKET in both SQLite and PG sync', async () => {
  resetAiTables();

  const saved = llmDecisionService.saveMarketAnalysisToDb(
    {
      symbol: null,
      stock_name: '',
      provider: 'GEMINI_FLASH',
      market_regime: 'NEUTRAL_BOX',
      confidence: 72,
      sentiment_score: 5,
      summary: 'symbol null 입력 방어 검증',
    },
    { db, modelTier: 'GEMINI_FLASH_30M', persistNewsBriefing: false }
  );
  assert.equal(saved.symbol, 'MARKET');
  assert.equal(saved.stock_name, '한·미 시장종합');
  assert.equal(saved.modelTier, 'GEMINI_FLASH_30M');

  const row = db.prepare('SELECT * FROM ai_trade_decisions WHERE id = ?').get(saved.decisionId);
  assert.equal(row.symbol, 'MARKET');
  assert.equal(row.stock_name, '한·미 시장종합');
  assert.equal(row.model_tier, 'GEMINI_FLASH_30M');

  // PostgreSQL -> SQLite 페일오버 백업 시 레거시 symbol=null 행도 NOT NULL 위반 없이 보정 검증
  const syncRes = await syncPgToSqliteBackup({
    sqlitePath: ':memory:',
    pgQueryFn: async (_sql, tableName) => {
      if (tableName === 'ai_trade_decisions') {
        return [
          {
            id: 9001,
            symbol: null,
            stock_name: null,
            market: 'GLOBAL',
            action: 'HOLD',
            confidence: 70,
            sentiment_score: 0,
            reasoning: 'PG 레거시 NULL symbol 동기화 테스트',
            model_type: 'FLASH',
            model_tier: 'GEMINI_FLASH_30M',
            market_regime: 'NEUTRAL_BOX',
            created_at: new Date().toISOString(),
          },
        ];
      }
      return [];
    },
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.syncedCounts.ai_trade_decisions, 1);
});

test('8. 1순위 Gemini 모델이 429 RPD 소진 시 즉시 서킷을 열지 않고 2순위 모델로 폴백 성공', async () => {
  const origFetch = global.fetch;
  const origLoadConfig = llmDecisionService.loadGeminiConfig;
  const calledModels = [];

  llmDecisionService.getCircuitBreaker('PRO').reset();

  try {
    llmDecisionService.loadGeminiConfig = () => ({
      geminiApiKey: 'test-key-fallback',
      candidateChain: ['gemini-3-flash-preview', 'gemini-flash-lite-latest'],
      modelType: 'PRO',
    });

    global.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('gemini-3-flash-preview')) {
        calledModels.push('gemini-3-flash-preview');
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'Retry-After': '32000' }),
          async text() {
            return JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded for metric: generate_requests_per_model_per_day',
              },
            });
          },
        };
      }
      if (urlStr.includes('gemini-flash-lite-latest')) {
        calledModels.push('gemini-flash-lite-latest');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              candidates: [{ content: { parts: [{ text: JSON.stringify({ market_regime: 'NEUTRAL_BOX', confidence: 80 }) }] } }],
            };
          },
        };
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const res = await llmDecisionService.callGeminiApiWithDefense('fallback test prompt', 'PRO');
    assert.equal(res.success, true);
    assert.equal(res.usedModel, 'gemini-flash-lite-latest');
    assert.deepEqual(calledModels, ['gemini-3-flash-preview', 'gemini-flash-lite-latest']);
    assert.equal(llmDecisionService.isCircuitOpen('PRO'), false);
  } finally {
    global.fetch = origFetch;
    llmDecisionService.loadGeminiConfig = origLoadConfig;
    llmDecisionService.getCircuitBreaker('PRO').reset();
  }
});
