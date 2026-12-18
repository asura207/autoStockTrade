import './random_gate_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.USE_POSTGRES = 'false';
process.env.SQLITE_DB_PATH = ':memory:';
process.env.AUTOSTOCK_TEST_MODE = '1';

const { initDatabase } = await import('../backend/db/index.mjs');
const { Router } = await import('../backend/routes/router.mjs');
const { dashboardEventBus } = await import('../backend/common/event_bus.mjs');
const { createSignedSessionToken, getEffectiveGatePasscode } = await import('../backend/common/auth_session.mjs');

const db = await initDatabase();

test('Track C-1. GET /api/events/stream rejects unauthenticated with 401, streams live SSE events when authenticated, and cleans up listeners on disconnect', async () => {
  const router = new Router({ newsService: null });
  const server = http.createServer((req, res) => router.handleRequest(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cookie = `autoStockTrader_session=${createSignedSessionToken(getEffectiveGatePasscode(db))}`;

  try {
    // 1) 비인증 요청은 401 차단
    const unauth = await fetch(`${baseUrl}/api/events/stream`);
    assert.equal(unauth.status, 401);

    // 2) 인증 연결 -> connected 이벤트 + 발행된 trade_executed / bots_updated 수신 + 연결 종료 시 리스너 정리
    const baselineSubs = dashboardEventBus.getSubscriberCount();
    const receivedChunks = [];

    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/events/stream',
          method: 'GET',
          headers: { Cookie: cookie },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers['content-type'] || '').includes('text/event-stream'));

          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            receivedChunks.push(chunk);
            const joined = receivedChunks.join('');
            if (joined.includes('event: connected') && !joined.includes('event: trade_executed')) {
              dashboardEventBus.publish('trade_executed', { mode: 'VIRTUAL', side: 'BUY', symbol: '005930' });
              dashboardEventBus.publish('bots_updated', { action: 'toggle' });
            }
            if (joined.includes('event: trade_executed') && joined.includes('event: bots_updated')) {
              req.destroy();
              resolve();
            }
          });
        }
      );
      req.on('error', (err) => {
        if (err.code === 'ECONNRESET') resolve();
        else reject(err);
      });
      req.end();
    });

    const fullStream = receivedChunks.join('');
    assert.ok(fullStream.includes('event: connected'));
    assert.ok(fullStream.includes('event: trade_executed'));
    assert.ok(fullStream.includes('"symbol":"005930"'));
    assert.ok(fullStream.includes('event: bots_updated'));

    // 연결 종료 후 구독자 리스너가 정확히 원복(누수 0건)되었는지 확인
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(dashboardEventBus.getSubscriberCount(), baselineSubs, 'SSE disconnect 시 이벤트 리스너가 완전히 해제되어야 함');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
