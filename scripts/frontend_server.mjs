#!/usr/bin/env node
/**
 * frontend_server.mjs - 독립형 프로덕션 프론트엔드 정적 파일 서버 & API 리버스 프록시
 * - 포트: FRONTEND_PORT (기본 9900)
 * - /api/* 요청: BACKEND_URL (http://127.0.0.1:8100)로 투명 리버스 프록시 (SSE 스트리밍 완벽 지원)
 * - 정적 파일 요청: frontend_dist/ 디렉터리 파일 서빙 (SPA 지원: 미일치 경로는 index.html 반환)
 * - 의존성: Node.js 내장 모듈(http, fs, path, url)만 사용 (무설치 경량 구동)
 */

import '../backend/common/daily_logger_bootstrap.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// app 디렉터리 내부 또는 프로젝트 루트에 위치할 때 모두 대응
const APP_DIR = path.resolve(__dirname, '..');
const DIST_DIR = fs.existsSync(path.join(__dirname, 'frontend_dist'))
  ? path.join(__dirname, 'frontend_dist')
  : fs.existsSync(path.join(APP_DIR, 'frontend_dist'))
  ? path.join(APP_DIR, 'frontend_dist')
  : fs.existsSync(path.join(APP_DIR, 'frontend', 'dist'))
  ? path.join(APP_DIR, 'frontend', 'dist')
  : path.join(__dirname, 'dist');

const FRONTEND_PORT = parseInt(process.env.FRONTEND_PORT || '9900', 10);
const FRONTEND_HOST = process.env.FRONTEND_HOST || '127.0.0.1';
const BACKEND_PORT = parseInt(process.env.PORT || '8100', 10);
const BACKEND_HOST =
  !process.env.BACKEND_HOST || process.env.BACKEND_HOST === '0.0.0.0'
    ? '127.0.0.1'
    : process.env.BACKEND_HOST;
const RESOLVED_DIST_DIR = path.resolve(DIST_DIR);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

function isSuspiciousRequest(rawUrl = '') {
  const lower = String(rawUrl).toLowerCase();
  if (
    lower.includes('\0') ||
    lower.includes('..') ||
    lower.includes('%2e%2e') ||
    lower.includes('@fs') ||
    lower.includes('vite:import-glob') ||
    lower.includes('.env') ||
    lower.includes('.git') ||
    lower.includes('.session_secret') ||
    lower.includes('.toss_token') ||
    lower.includes('id_rsa') ||
    lower.includes('id_ed25519') ||
    lower.includes('broker_config') ||
    lower.includes('kis_config') ||
    lower.includes('/proc/')
  ) {
    return true;
  }
  return false;
}

function isLoopbackRemote(addr = '') {
  const raw = String(addr || '');
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}

function proxyApiRequest(req, res) {
  if (isSuspiciousRequest(req.url)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('403 Forbidden');
    return;
  }

  const remoteIp = req.socket?.remoteAddress || '127.0.0.1';
  const trustedHop = isLoopbackRemote(remoteIp);
  const originalHost = req.headers.host || '';
  const forwardedHeaders = {
    ...req.headers,
    host: `${BACKEND_HOST}:${BACKEND_PORT}`,
    'x-forwarded-for': trustedHop
      ? String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || remoteIp)
      : remoteIp,
    'x-forwarded-proto':
      trustedHop && req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']) : 'http',
  };
  if (originalHost) {
    forwardedHeaders['x-forwarded-host'] =
      trustedHop && req.headers['x-forwarded-host'] ? String(req.headers['x-forwarded-host']) : originalHost;
  }

  const options = {
    hostname: BACKEND_HOST,
    port: BACKEND_PORT,
    path: req.url,
    method: req.method,
    headers: forwardedHeaders,
  };

  const proxyReq = http.request(options, (proxyRes) => {
    // SSE 또는 일반 응답 헤더 복사
    res.writeHead(proxyRes.statusCode, { ...proxyRes.headers, ...SECURITY_HEADERS });
    proxyRes.pipe(res);
  });

  // SSE 등 장기 스트리밍 연결에서 클라이언트 종료 시 업스트림 소켓 즉시 정리
  res.on('close', () => {
    if (!res.writableEnded) {
      proxyReq.destroy();
    }
  });

  proxyReq.on('error', (err) => {
    console.error(`[Frontend Proxy Error] 백엔드(${BACKEND_HOST}:${BACKEND_PORT}) 연결 실패:`, err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      res.end(JSON.stringify({
        error: 'Bad Gateway',
        message: '백엔드 서버(8100)와 통신할 수 없습니다. 백엔드가 구동 중인지 확인하세요.',
      }));
    }
  });

  req.pipe(proxyReq);
}

function serveStaticFile(req, res) {
  if (isSuspiciousRequest(req.url)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('403 Forbidden');
    return;
  }

  let pathname = '/';
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(urlObj.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('400 Bad Request');
    return;
  }

  // 숨김 파일(/.env, /.git 등) 접근 원천 차단
  const segments = pathname.split('/').filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.') || seg === '..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('403 Forbidden');
    return;
  }

  let filePath = path.resolve(RESOLVED_DIST_DIR, '.' + pathname);

  // Directory Traversal 엄격 방지
  if (filePath !== RESOLVED_DIST_DIR && !filePath.startsWith(RESOLVED_DIST_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('403 Forbidden');
    return;
  }

  // 다른 PC 브라우저에 이전 Vite 개발 서버 index.html(/src/main.jsx, /@vite/client)이나 구버전 해시 번들이 캐시된 경우 자동 새로고침 유도
  if (
    pathname === '/@vite/client' ||
    pathname.startsWith('/src/') ||
    (pathname.startsWith('/assets/') && pathname.endsWith('.js') && !fs.existsSync(filePath))
  ) {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      ...SECURITY_HEADERS,
    });
    res.end("if (typeof window !== 'undefined' && !window.location.search.includes('_reload=')) { window.location.replace('/?_reload=' + Date.now()); }");
    return;
  }

  // 디렉터리 접근 시 index.html
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  // 파일이 없으면 SPA 폴백(index.html)
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    filePath = path.join(RESOLVED_DIST_DIR, 'index.html');
  }

  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('404 Not Found (dist directory not found)');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  const headers = { 'Content-Type': contentType, ...SECURITY_HEADERS };
  if (ext === '.html') {
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
  } else {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  if (req.url && req.url.startsWith('/api')) {
    return proxyApiRequest(req, res);
  }
  return serveStaticFile(req, res);
});

const onFrontendListen = () => {
  console.log('========================================================');
  console.log(`[Frontend] AutoStockTrader 프로덕션 정적 대시보드 서버 가동 (Vite Dev 노출 차단됨)`);
  console.log(`• Listening  : http://${FRONTEND_HOST}:${FRONTEND_PORT} (IPv4 + IPv6 듀얼스택)`);
  console.log(`• Static Dir : ${RESOLVED_DIST_DIR}`);
  console.log(`• API Proxy  : http://${BACKEND_HOST}:${BACKEND_PORT}`);
  console.log('========================================================');
};

if (!FRONTEND_HOST || FRONTEND_HOST === '0.0.0.0') {
  server.listen(FRONTEND_PORT, onFrontendListen);
} else {
  server.listen(FRONTEND_PORT, FRONTEND_HOST, onFrontendListen);
}

function handleShutdown(signal) {
  console.log(`[Frontend] ${signal} 수신, 서버 종료`);
  server.close(() => process.exit(0));
}
process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
