import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getVersion() {
  try {
    const vPath = path.resolve(__dirname, '../version.json');
    if (fs.existsSync(vPath)) {
      return JSON.parse(fs.readFileSync(vPath, 'utf-8')).version;
    }
  } catch {}
  try {
    const pkgPath = path.resolve(__dirname, 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version;
  } catch {}
  return '0.0.7';
}

const APP_VERSION = getVersion();

export default defineConfig(({ mode }) => {
  const rootDir = path.resolve(__dirname, '..');
  const viteEnv = loadEnv(mode, rootDir, 'VITE_');

  const frontendPort = parseInt(process.env.FRONTEND_PORT || viteEnv.VITE_FRONTEND_PORT || '9900', 10);
  const backendPort = parseInt(process.env.PORT || viteEnv.VITE_BACKEND_PORT || '8100', 10);
  const backendHost = process.env.BACKEND_HOST || '127.0.0.1';
  const backendUrl = process.env.BACKEND_URL || `http://${backendHost}:${backendPort}`;
  // 보안 강화: 개발 서버는 기본적으로 로컬 루프백(127.0.0.1)에만 바인딩하여 외부 노출 차단
  const host = process.env.FRONTEND_DEV_HOST || '127.0.0.1';

  return {
    plugins: [react()],
    define: {
      __APP_VERSION__: JSON.stringify(APP_VERSION),
    },
    server: {
      host,
      port: frontendPort,
      allowedHosts: ['localhost', '127.0.0.1'],
      fs: {
        strict: true,
        allow: [__dirname],
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem}',
          '**/.git/**',
          '**/config/**',
          '**/backend/**',
          '**/data/**',
          '**/logs/**',
        ],
      },
      proxy: {
        '/api': {
          target: backendUrl,
          changeOrigin: true,
        },
      },
    },
    preview: {
      host,
      port: frontendPort,
      allowedHosts: ['localhost', '127.0.0.1'],
    },
  };
});

