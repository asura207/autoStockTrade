/**
 * [Antigravity-Comment]
 * 파일 역할: Node.js 백엔드 HTTP API 서버의 메인 진입점(엔트리포인트).
 * 아키텍처 위치: backend/node_server.mjs — 일일 로그 부트스트랩, DB 초기화, 뉴스/스케줄러 서비스 기동,
 *                내부 네트워크(Loopback/LAN) 접근 제어, HTTP 서버 바인딩 및 Graceful Shutdown을 총괄한다.
 * 주요 의존 모듈:
 * - ./common/daily_logger_bootstrap.mjs (콘솔 로그 일별 파일 회전 초기화)
 * - ./config/env.mjs (PORT 등 환경설정)
 * - ./db/index.mjs (PostgreSQL/SQLite DB 초기화 및 종료)
 * - ./common/news_service.mjs (뉴스 수집·감성 분석 워커)
 * - ./services/scheduler_service.mjs (실시간 시세·봇 매매 스케줄러)
 * - ./routes/router.mjs (REST/SSE 요청 라우터)
 */
import './common/daily_logger_bootstrap.mjs';
import http from 'node:http';
import { PORT } from './config/env.mjs';
import { initDatabase, getDb, closeDatabase } from './db/index.mjs';
import { NewsService } from './common/news_service.mjs';
import { schedulerService } from './services/scheduler_service.mjs';
import { Router } from './routes/router.mjs';

// 1. Initialize PostgreSQL Database
// [Antigravity-Comment] 라우터 및 서비스들이 DB 커넥션을 참조하기 전에 데이터베이스 스키마/풀을 동기 초기화한다.
initDatabase();

// 2. Initialize Services (서버 포트 바인딩 성공 후에만 스케줄러/뉴스 워커 기동하여 이중 인스턴스 Split-Brain 원천 차단)
// [Antigravity-Comment] 서비스 인스턴스 생성 및 의존성 연결(아직 start()는 호출하지 않고 listen 콜백으로 지연)
const newsService = new NewsService(getDb);
schedulerService.setNewsService(newsService);

// 3. Initialize Router & HTTP Server
// [Antigravity-Comment] 모든 API 엔드포인트 디스패치를 담당하는 Router 인스턴스 생성
const router = new Router({ newsService });

/**
 * [Antigravity-Comment]
 * 역할: 원격 클라이언트 IP가 로컬 루프백 또는 사설 LAN 대역인지 검증한다. (외부 직접 HTTP 접근 차단 목적)
 * 매개변수: remoteAddress(소켓 원격 IP 문자열, IPv4-mapped IPv6 `::ffff:` 포함 가능).
 * 반환값: {boolean} 로컬/사설망 주소면 true, 공인 IP 등 외부 주소면 false.
 */
function isLocalOrLanAddress(remoteAddress = '') {
  // [Antigravity-Comment] IPv4-mapped IPv6 프리픽스(::ffff:)를 제거해 순수 IPv4 형식으로 통일
  const addr = String(remoteAddress).replace(/^::ffff:/, '');
  if (!addr || addr === '127.0.0.1' || addr === '::1' || addr === 'localhost') return true;
  if (addr.startsWith('192.168.') || addr.startsWith('10.')) return true;
  // [Antigravity-Comment] RFC 1918 사설 대역 172.16.0.0 ~ 172.31.255.255 판별
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(addr)) return true;
  // [Antigravity-Comment] IPv6 링크-로컬(fe80:) 및 고유 로컬 주소(ULA: fc/fd) 허용
  if (addr.startsWith('fe80:') || addr.startsWith('fc') || addr.startsWith('fd')) return true;
  return false;
}

// [Antigravity-Comment] HTTP 서버 생성: 모든 수신 요청에 대해 먼저 로컬/LAN IP 검증 후 Router로 위임한다.
const server = http.createServer(async (req, res) => {
  const remoteAddr = req.socket?.remoteAddress || '';
  if (!isLocalOrLanAddress(remoteAddr)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: true, message: 'Forbidden: External direct access blocked' }));
    return;
  }
  await router.handleRequest(req, res);
});

// [Antigravity-Comment] 기본 바인딩 호스트는 '127.0.0.1'로 제한하여 프록시(예: Next.js/Caddy)를 통하지 않은 외부 직결을 차단한다.
const BACKEND_HOST = process.env.BACKEND_HOST || '127.0.0.1';

/**
 * [Antigravity-Comment]
 * 역할: HTTP 서버 포트 바인딩 완료 직후 호출되는 기동 콜백.
 * 부수효과: 뉴스 수집기 및 매매 스케줄러를 시작하고, 활성 DB 백엔드(PostgreSQL 또는 SQLite) 정보를 콘솔에 출력한다.
 */
const onBackendListen = () => {
  // [Antigravity-Comment] 포트 점유가 확정된 시점에 백그라운드 워커를 가동하여 중복 프로세스에 의한 이중 매매 방지
  newsService.start();
  schedulerService.start();

  const db = getDb();
  const dbLabel = db?.dbConfig?.type === 'postgres'
    ? `PostgreSQL 16 (${db.dbConfig.user}@${db.dbConfig.host}:${db.dbConfig.port}/${db.dbConfig.database})`
    : `SQLite WAL (${db?.dbConfig?.filePath || 'data/auto_stock_trade.db'})`;
  console.log(`========================================================`);
  console.log(`[Backend] 키움증권(시세조회) ⨉ 토스증권(주문체결) AI 퀀트 시스템 가동`);
  console.log(`• Listening: http://${BACKEND_HOST}:${PORT} (로컬 바인딩 / 외부 직접 노출 차단)`);
  console.log(`• Node Version: ${process.version}`);
  console.log(`• Database: ${dbLabel}`);
  console.log(`========================================================`);
};

// [Antigravity-Comment] 포트 충돌(EADDRINUSE) 등 바인딩 실패 시 이미 초기화된 자원을 정리하고 프로세스를 즉시 종료한다.
server.on('error', (err) => {
  console.error(`[Backend] 포트(${BACKEND_HOST}:${PORT}) 바인딩 실패 — 이중 실행 방지를 위해 즉시 종료합니다:`, err?.message || err);
  try { schedulerService.stop(); } catch (_) {}
  try { newsService.stop(); } catch (_) {}
  try { closeDatabase(); } catch (_) {}
  process.exit(1);
});

// [Antigravity-Comment] BACKEND_HOST가 '0.0.0.0'이거나 미지정이면 모든 인터페이스 바인딩, 그렇지 않으면 특정 호스트에만 바인딩
if (!BACKEND_HOST || BACKEND_HOST === '0.0.0.0') {
  server.listen(PORT, onBackendListen);
} else {
  server.listen(PORT, BACKEND_HOST, onBackendListen);
}

// Graceful Shutdown (활성 SSE/Keep-Alive 연결로 인한 좀비 프로세스 잔류 방지)
// [Antigravity-Comment] 중복 시그널 수신 시 종료 절차가 2회 이상 실행되지 않도록 막는 가드 플래그
let isShuttingDown = false;

/**
 * [Antigravity-Comment]
 * 역할: SIGINT/SIGTERM 수신 시 스케줄러, 뉴스 워커, DB, HTTP 소켓을 안전하게 종료한다.
 * 매개변수: signal(수신된 OS 시그널 명, 예: 'SIGINT', 'SIGTERM').
 * 부수효과: 3초 이내 소켓 정리가 끝나지 않으면 강제 종료(`process.exit(0)`)를 보장한다.
 */
function handleShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Backend] ${signal} 수신, 안전하게 종료 중...`);
  try { schedulerService.stop(); } catch (_) {}
  try { newsService.stop(); } catch (_) {}
  try { closeDatabase(); } catch (_) {}
  // [Antigravity-Comment] SSE/Keep-Alive 연결이 3초 이상 닫히지 않을 때 프로세스 행(Hang)을 방지하는 안전 타임아웃
  const forceExitTimer = setTimeout(() => {
    console.warn('[Backend] 종료 타임아웃(3초) 도달 — 잔여 연결 강제 정리 후 종료');
    process.exit(0);
  }, 3000);
  if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();
  try {
    server.close(() => {
      clearTimeout(forceExitTimer);
      console.log('[Backend] 서버 정상 종료 완료');
      process.exit(0);
    });
    // [Antigravity-Comment] Node 18.2+에서 제공하는 메서드로 유휴/활성 소켓 연결을 즉시 정리해 빠른 재시작 지원
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  } catch (_) {
    clearTimeout(forceExitTimer);
    process.exit(0);
  }
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
