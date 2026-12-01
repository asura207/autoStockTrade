/**
 * [Antigravity-Comment]
 * 파일 역할: 애플리케이션 버전 문자열을 `version.json`에서 읽어오는 유틸리티 모듈.
 * 아키텍처 위치: backend/config/version.mjs — 헬스체크 API(HealthController.getHealth) 등에 앱 버전을 제공한다.
 * 주요 의존 모듈: node:fs, node:path, node:url.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// [Antigravity-Comment] 현재 모듈 파일의 절대 경로 및 디렉터리 경로 계산
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * [Antigravity-Comment]
 * 역할: 프로젝트 루트, backend 상위 또는 실행 CWD 순으로 `version.json`을 탐색해 버전 문자열을 반환한다.
 * 매개변수: 없음.
 * 반환값: {string} `version.json`의 `version` 필드 값. 탐색 실패 또는 JSON 파싱 오류 시 기본 폴백 버전 `'0.0.7'` 반환.
 */
export function getAppVersion() {
  try {
    // [Antigravity-Comment] 개발/빌드/배포 실행 위치 차이를 모두 포괄하기 위한 후보 경로 목록
    const candidatePaths = [
      path.resolve(__dirname, '../../version.json'),
      path.resolve(__dirname, '../version.json'),
      path.resolve(process.cwd(), 'version.json'),
    ];

    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf-8');
        const data = JSON.parse(raw);
        if (data.version) {
          return data.version;
        }
      }
    }
  } catch (err) {
    // Ignore and fallback
    // [Antigravity-Comment] 파일 읽기/파싱 실패 시 서버 기동을 막지 않기 위해 예외를 삼키고 기본 버전으로 폴백
  }
  return '0.0.7';
}

// [Antigravity-Comment] 모듈 로드 시점에 1회 산출해 캐시하는 애플리케이션 버전 상수
export const APP_VERSION = getAppVersion();
