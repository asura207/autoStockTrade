/**
 * [Antigravity-Comment]
 * 파일명: backend/common/daily_logger_bootstrap.mjs
 *
 * [전체 역할]
 * - Node.js 프로세스 시작 시 `node --import ./backend/common/daily_logger_bootstrap.mjs` 또는
 *   엔트리포인트 최상단 import를 통해 일별 파일 로거(`daily_logger.mjs`)를 즉시 부트스트랩합니다.
 * - 애플리케이션의 다른 모듈이 `console.log`를 호출하기 전에 `stdout`/`stderr` 리다이렉션을 선점하는 역할을 합니다.
 *
 * [아키텍처 내 위치 및 의존성]
 * - `./daily_logger.mjs`의 `initDailyFileLogger()`만 호출하는 경량 초기화 진입점입니다.
 */
import { initDailyFileLogger } from './daily_logger.mjs';

// [Antigravity-Comment] 모듈 로드 즉시 기본 설정(환경변수 LOG_FILE 또는 /proc/self/fd/1 자동 감지)으로 파일 로거 활성화
initDailyFileLogger();
