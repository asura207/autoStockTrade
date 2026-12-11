# autoStockTrader v0.0.22 2차 감사 미작업 및 부분작업 사유서 (`reason.md`)

기준 커밋: `e72be39` (`v0.0.22`, 기준선 `b5fbf48` 대비)  
작성 원칙: P0(0-1~0-3) 전 항목은 완전 수정하였으며, P1(1-1~1-14) 중 기존 운영/테스트 호환성, 다중 런타임(Node+Python) 제약, 최소 변경 원칙(리팩터링 금지) 또는 정책 결정이 필요한 미작업·부분작업 항목을 숨김 없이 구체적 기술 사유와 함께 기록한다.

---

- **[1-1] - [판정: 부분작업]**
  - **[이유]**: `backend/common/indicator_calculator.mjs`의 `calcSMA`/`calcEMA`/`calcWilderRSI`/`calcMACD`/`calcATRAndADX`/`calcStochRSI` 결측 시 `null` 반환, 20봉 미만 합성 캔들 자동 대체 제거, `backend/common/quant_algorithms.mjs`의 `volumeRatio`/`rsi`/`ma5`/`ma20`/`vwap` `NaN` fail-closed 및 `hasInsufficientData` 차단, `virtual_engine.mjs`의 `isSyntheticCandles` 전파까지 완료했다. 다만 `enrichStockWithIndicators`가 20봉 이상에서 명시적 `vwap`이 없을 때 `todayTypicalPrice`를 `vwap`에 채우고 `isVwapApproximate: true`로 표시하는 구조는 유지했다(`scripts/test_quant_indicators.mjs:39`가 60봉 캔들에서 `enrichedStock.vwap`의 유한성을 단언하며, `quant_algorithms.mjs:236-237`이 `isVwapApproximate === true`일 때 VWAP 봇 진입을 차단하기 때문). 또한 `quant_algorithms.mjs` 내부 일부 전략 분기의 `stochK`/`stochD`/`macdLine` 개별 `finiteOr` 폴백은 기존 11대 봇 단위 QA(`scripts/qa_quant_algorithms.mjs`)의 부분 페이로드 테스트와 맞물려 있어 일괄 제거하지 않았다.
  - **[대안/다음 단계]**: `scripts/test_quant_indicators.mjs` 및 `scripts/qa_quant_algorithms.mjs`의 스펙을 `vwap: null` 허용 및 전 지표 필수 주입으로 개정 후 `quant_algorithms.mjs` 각 분기의 잔여 `finiteOr` 기본값을 `NaN`으로 일괄 전환한다.
  - **[위험도: 하]**

- **[1-2] - [판정: 부분작업]**
  - **[이유]**: `backend/common/virtual_engine.mjs`에서 Walk-Forward(`_simulateWindow`)의 다음 봉 시가 진입 + 편도 0.05% 슬리피지 통일 및 FastReplay 65봉 미만 합성 자동 대체 제거(DB `ohlcv_candles` 조회 후 여전히 부족하면 실패)를 적용했다. 그러나 `runFastReplayTest` 실행 시 `bot_positions`/`trades`/`virtual_performance_logs`의 `VIRTUAL` 행을 `DELETE` 후 재기록하는 동작을 별도 백테스트 전용 테이블(`backtest_runs` 등)로 분리하는 작업은 프론트엔드 `LabPanel`·리더보드 API(`/api/performance/leaderboard`) 스키마 및 기존 통합 테스트 계약 변경이 수반되어 최소 변경 원칙(스키마·UI 개편 금지)에 따라 보류했다.
  - **[대안/다음 단계]**: `backtest_runs` / `backtest_trades` 전용 테이블과 조회 API를 신설하고, `runFastReplayTest`가 운영 가상 원장을 건드리지 않도록 옵트인(`persistToVirtualLedger=false`)으로 전환한다.
  - **[위험도: 중]**

- **[1-4] - [판정: 부분작업]**
  - **[이유]**: `backend/common/pre_trade_guard.mjs`에 시장가 기준가 대비 이탈 한도(`MARKET_SLIPPAGE_EXCEEDED`) 및 지정가 대비 불리한 체결가 이탈(`LIMIT_EXECUTION_SLIPPAGE`/`LIMIT_PRICE_OUTLIER`)을 검사하는 `validateOrderPriceDeviation()` 함수를 신설하고 단위 테스트를 추가했다. 다만 브로커 체결 직후 실제 주문 경로(`real_buy_executor.mjs`·`real_trading_track.mjs`·`toss_executor.py`)에 자동 주문 취소/경고 후크로 전면 배선하는 것은 호가(`askPrice1`/`bidPrice1`) 실데이터 부재(키움 `ka10001`/토스 API가 1호가를 반환하지 않아 `1-6`에서 `null` 처리됨)로 인해 직전가 대비 사후 로깅/알림 정책 결정이 선행되어야 한다.
  - **[대안/다음 단계]**: 키움 호가 TR(예: `ka10004`) 연동으로 실제 매도/매수 1호가를 확보한 뒤, `executeProtectedRealOrder` 전/후 단계에 `validateOrderPriceDeviation`을 연결해 주문 전 사전 차단 및 체결 후 슬리피지 경보를 활성화한다.
  - **[위험도: 중]**

- **[1-6] - [판정: 부분작업]**
  - **[이유]**: `kiwoom_client.mjs`의 일봉 캐시 키 `count` 포함(`symbol:count`, `US:symbol:count`), `getUsMeta()` 10분 TTL 적용, `getMockPrice()` 및 `toss_client.mjs`의 `askPrice1`/`bidPrice1` 현재가 날조 제거(`null`), `overseas_ledger_tr.mjs`의 `_shareLedgerCache.coveredEndIso` 실패 시 전진 차단을 완료했다. 다만 일봉 마지막 봉 날짜가 오늘이 아니면 사용을 금지하는 강제 차단과 네이버 실시간 응답 시각 파싱 검증은 휴장일·주말·야간 장외 시간대 및 기존 가상 아레나/백테스트 동작을 전면 중단시킬 수 있어 장 운영 상태별 허용 오차(영업일 캘린더) 정책 정의가 선행되어야 한다.
  - **[대안/다음 단계]**: KRX/US 영업일 캘린더 기준 직전 영업일과 비교하는 신선도 검증기(`isCandleFreshForSession`)를 추가해 정규장 실전 매수 경로에만 선택적으로 적용한다.
  - **[위험도: 중]**

- **[1-7] - [판정: 미작업]**
  - **[이유]**: `config/broker_config.json`, `.env`, DB `system_settings`에 저장된 키움/토스/Gemini/텔레그램/디스코드 비밀정보를 AES-256-GCM으로 암호화하고 3개 설정 파일(`broker_config.json`, `kis_config.json`, `stock_config.json`)을 단일 원천으로 통합하려면, Node 백엔드(`backend/config/env.mjs`, `kiwoom_client.mjs`, `toss_client.mjs`, `settings_controller.mjs`, `onboarding_controller.mjs`)뿐 아니라 Python 워커 2종(`backend/python/toss_executor.py`, `backend/python/llm_filter_worker.py`)과 독립 설치 마법사(`install/setup_wizard/wizard_server.mjs`)까지 동일한 마스터 키 관리(KMS/OS 키체인/환경변수 주입) 및 복호화 모듈을 동시에 구현·마이그레이션해야 한다. 마스터 키 보관 위치·기존 평문 운영 환경 무중단 마이그레이션 정책이 합의되지 않은 상태에서 단독 변경 시 실전 주문 브릿지(`toss_executor.py`)와 LLM 워커가 즉시 인증 실패할 위험이 크다.
  - **[대안/다음 단계]**: 마스터 키 주입 방식(`AUTOSTOCK_MASTER_KEY` 환경변수 또는 호스트 키파일 `0600`)을 확정한 뒤, Node(`node:crypto`)·Python(`cryptography` AESGCM) 공용 암호화 포맷(`enc:v1:<iv>:<tag>:<ciphertext>`)을 도입하고 기존 평문 파일 자동 마이그레이션 스크립트를 함께 배포한다.
  - **[위험도: 상]**

- **[1-8] - [판정: 부분작업]**
  - **[이유]**: `backend/controllers/onboarding_controller.mjs`에서 `'coin'` 패스코드 거부, `.env.example`의 `GATE_PASSCODE=coin` 제거, `docker-compose.yml`의 `:-coin` 기본값 제거를 완료했다. 그러나 `backend/config/env.mjs:64`, `backend/common/auth_session.mjs:224`, `backend/db/seed_and_migrate.mjs:68`의 런타임 폴백 `'coin'`을 즉시 제거하여 기동 실패(crash)로 바꾸면 `tests/auth_security.test.mjs`, `tests/onboarding_flow.test.mjs` 등 기존 자동화 테스트와 온보딩 미완료 신규 설치 기동 흐름이 영향을 받는다.
  - **[대안/다음 단계]**: `isDefaultGatePasscode()`가 `true`인 경우 `AUTOSTOCK_TEST_MODE !== '1'` 환경에서 실전 주문(`/api/orders`, `real_buy_executor.mjs`) 및 민감 설정 열람을 403으로 차단하는 정책 게이트를 추가하고, 기존 테스트 픽스처를 명시적 `GATE_PASSCODE` 주입으로 전환한 뒤 폴백 문자열을 완전 삭제한다.
  - **[위험도: 중]**

- **[1-9] - [판정: 부분작업]**
  - **[이유]**: `backend/controllers/onboarding_controller.mjs`에 `onboardingCompleteInFlight` 동시성 락(TOCTOU 방어) 및 `ONBOARDING_BOOTSTRAP_TOKEN` 설정 시 `X-Onboarding-Token` 헤더 검증을 추가했다. 다만 토큰 미설정 환경에서도 강제 필수로 전환하면 프론트엔드 `OnboardingWizard.jsx` UI 입력 흐름 및 기존 `tests/onboarding_flow.test.mjs`가 중단되므로, 환경변수 기반 옵트인으로 구현했다.
  - **[대안/다음 단계]**: 서버 최초 기동 시 1회성 부트스트랩 토큰을 콘솔/로컬 파일(`0600`)에 출력하고 `OnboardingWizard.jsx` Step 1에 토큰 입력 필드를 추가해 필수 검증으로 전환한다.
  - **[위험도: 중]**

- **[1-11] - [판정: 부분작업]**
  - **[이유]**: `backend/db/pg_sync.mjs`의 `ohlcv_candles`/`investor_daily_flows` 복합키 UPSERT 및 `ORDER BY` 수정(단위 테스트 포함), `backend/db/schema_pg.mjs`의 `ledger_audit_logs`(`SERIAL`) 및 `schema_migrations` 테이블 추가, `backend/db/seed_and_migrate.mjs`의 누락 컬럼 3종(`related_news`, `model_type`, `analysis_type`) 보강 및 `schema_migrations`/`PRAGMA user_version` 기록을 완료했다. 다만 기존 운영 DB 테이블(`trades`, `bot_positions`)에 `FOREIGN KEY`/`CHECK` 제약을 추가하고 `PRAGMA foreign_keys = ON`을 전역 활성화하는 작업은 SQLite에서 테이블 재생성(`CREATE TABLE ... AS SELECT`)이 필요하며 기존 레거시 행(예: 삭제된 봇 참조·과거 보정 행)으로 인해 기동 시 마이그레이션 실패 위험이 있어 보류했다. 또한 고스트 보유 감지 시 원장 자동 보정(청산) 범위는 브로커 API 일시 누락 시 오청산 위험이 있어 감사 로그 우선 정책을 유지했다.
  - **[대안/다음 단계]**: 운영 DB 사전 정합성 점검 스크립트(`scripts/check_db_integrity.mjs`)로 고아 행/제약 위반 행을 먼저 정리한 뒤, 버전 3 마이그레이션으로 `PRAGMA foreign_keys = ON`과 테이블별 `CHECK`/`FK` 제약을 단계적 도입한다.
  - **[위험도: 중]**

- **[1-12] - [판정: 부분작업]**
  - **[이유]**: `frontend/src/App.jsx`의 `realTotalBudget` 초기값 `10000000` → `0` 변경 및 `frontend/src/hooks/useSettingsHandlers.js`의 백업 복원 `.json` 확장자·10MB 크기 검사를 적용했다. 반면 수동 매수 버튼/종목 선택기 추가, AI 즉시매매 `executeTrade=true` 버튼 분리, `StatsPanel` 가상 통계 토글 UI, `LabPanel` `handlePromoteBot` 연결, 온보딩 실시간 연결 테스트 UI, Gemini 키 저장 위치 1곳 통합, `App.jsx` 전체 `catch {}` → `apiError` 배너 연동은 UI 컴포넌트 구조 및 다수 패널 props 개편이 필요해 최소 변경 원칙(UI 개편 금지)에 따라 이번 패치에서 제외했다.
  - **[대안/다음 단계]**: 별도 UI 마이너 릴리스에서 프론트엔드 컴포넌트 단위로 수동 매매·통계 토글·에러 배너·온보딩 연결 테스트를 구현하고 브라우저 E2E 스모크 테스트로 검증한다.
  - **[위험도: 하]**

- **[1-13] - [판정: 부분작업]**
  - **[이유]**: `package.json` `test` 스크립트 `TZ=Asia/Seoul` 고정, `backend/services/scheduler_service.mjs`의 `_stopped` 플래그 `start()`/`runCycle()` 실연동 및 `investor_daily_flows` 컬럼명(`stock_code` → `symbol`) 버그 수정을 완료했다. 반면 `parseJsonBody`의 손상된 JSON 예외(throw) 전환, `updateBot`/`updateBotStrategyConfig`/`trade_controller` 수동 매매 검증 강화, `ai_service.mjs` 확신도 폴백(65) 제거, 주간 로테이션 하한/군별 누락 보강, `bot_02` 장중 잠정치 DB 영속화는 각각 컨트롤러 에러 핸들링 및 기존 API 응답 스펙 변경을 수반하므로 별도 단위 테스트와 함께 분리 적용이 필요하다.
  - **[대안/다음 단계]**: `router_helpers.mjs` `parseJsonBody` 400 응답 처리, `bot_controller`/`trade_controller` 입력 스키마 검증, `ai_service` 확신도 검증 및 `bot_02` 잠정치 DB 영속화를 다음 패치에서 전담 회귀 테스트와 함께 적용한다.
  - **[위험도: 중]**

- **[1-14] - [판정: 부분작업]**
  - **[이유]**: `scripts/bump_version.mjs`의 `backend/config/version.mjs` 폴백 자동 갱신 및 주석 정리, `scripts/build_installer.mjs`의 루트↔`install/app` `backend/` SHA-256 해시·파일 수·`version.json` 무결성 대조 검증, `Dockerfile`의 `npm ci` 고정·`USER node`·`HEALTHCHECK` 추가, `docker-compose.yml` 및 `.env.example`의 약한 기본 패스코드·DB 비밀번호 제거를 완료했다(`.github/workflows/ci.yml`은 기존 저장소에 이미 구성되어 있음). 다만 `README.md` 내 세부 절(구버전 수급 정책 문구) 및 `prompt.md`의 Flash 주기 표기 정리, `config/kis_config.example.json` 복사 정책 확정은 문서 전면 대조가 필요해 부분 반영으로 남겼다.
  - **[대안/다음 단계]**: `README.md`·`prompt.md` 문서 전수 대조 및 `.github/workflows/ci.yml`에 `build_installer` 동기화 검증 스텝을 추가한다.
  - **[위험도: 하]**
