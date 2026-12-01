#!/usr/bin/env node
/**
 * [Antigravity-Comment]
 * 파일명: backend/common/pg_sync.mjs
 *
 * [전체 역할]
 * - `backend/db/pg_sync.mjs` 구현 모듈을 실행하기 위한 `backend/common/` 하위 호환 진입점(래퍼)입니다.
 * - SQLite ⨉ PostgreSQL 격리 및 동기화 로직을 수행하며, `USE_POSTGRES=false` 환경에서는
 *   PostgreSQL 연결을 전혀 시도하지 않고 즉시 안전 종료합니다.
 *
 * [아키텍처 내 위치 및 의존성]
 * - 실제 동기화 구현은 `../db/pg_sync.mjs`에 위임되어 있으며, 본 파일은 CLI 또는 기존 경로 참조 호환을 위해 import만 수행합니다.
 */

import '../db/pg_sync.mjs';
