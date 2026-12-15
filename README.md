# 🇰🇷 키움증권(시세조회) ⨉ 토스증권(주문체결) 기반 다중 전략 국내주식 자동매매 & 가상매매 AI 퀀트 시스템

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![Version](https://img.shields.io/badge/Version-v0.0.31-orange.svg)](history.md)
[![Changelog](https://img.shields.io/badge/Changelog-history.md-blueviolet.svg)](history.md)
[![Node.js](https://img.shields.io/badge/Node.js-v20%2B-green.svg)](https://nodejs.org/)
[![Python](https://img.shields.io/badge/Python-3.10%2B-blue.svg)](https://www.python.org/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ED.svg)](https://www.docker.com/)

> **국내주식 시세 및 호가 조회는 키움증권 Open API**, **실전 주문 및 잔고 관리는 토스증권 Open API**를 연동한 하이브리드 고성능 국내주식 실전/가상 자동매매 & 실시간 AI 증시 인텔리전스 시스템  
> *(Backend + Frontend + Dual DB + Virtual Paper Trading Engine + Gemini LLM Risk Filter + Multi-Channel Notification + Network Tunnel)*

---

## 🚀 0. [비개발자용] 크로스 플랫폼(Windows / Linux) Docker 원클릭 배포 패키지 (`/install`)

복잡한 런타임(Node.js, Python, PostgreSQL) 설치 없이 **`/install` 폴더 하나만 전달받으면 Docker 환경에서 4개 컨테이너 스택(`PostgreSQL 16 + Backend + LLM Worker + Frontend`)을 원클릭으로 빌드·기동**할 수 있습니다. 개인 API 키와 DB 데이터는 비워진 클린 상태로 패키징되며, **최초 실행 시 Step-by-Step 초기 설정 마법사**가 단계적으로 안내합니다.

```text
autoStockTrader/
└── install/                                  # [완전 독립형 배포 패키지] 이 폴더만 압축해서 전달하면 즉시 구동 가능
    ├── AutoStockTrader_Windows_Run.bat       # Windows 원클릭 빌드·실행 및 초기화(--reset) 런처
    ├── AutoStockTrader_Windows_Stop.bat      # Windows 서비스 일괄 안전 종료 스크립트 (데이터 보존)
    ├── AutoStockTrader_Linux_Run.sh          # Linux 원클릭 빌드·실행 및 초기화(--reset) 런처
    ├── AutoStockTrader_Linux_Stop.sh         # Linux 서비스 일괄 안전 종료 스크립트 (데이터 보존)
    ├── Dockerfile                            # Multi-stage 컨테이너 이미지 빌드 정의 (Backend / LLM Worker / Frontend)
    ├── docker-compose.yml                    # 4개 컨테이너 통합 오케스트레이션 (PostgreSQL 16 영구 볼륨 포함)
    ├── .env.example                          # Docker 인프라 환경변수 템플릿
    ├── README_INSTALL.txt                    # 비개발자용 요약 안내서
    └── app/                                  # 자급자족(Self-Contained) 코어 애플리케이션 번들
        ├── backend/                          # 백엔드 코어, 온보딩 API & Python 토스 주문/리스크 워커
        ├── frontend_dist/                    # 프로덕션 빌드된 React 웹 대시보드 & 5단계 온보딩 UI
        ├── scripts/frontend_server.mjs       # 정적 대시보드 서빙(기본 19900) 및 /api 리버스 프록시 서버
        ├── config/                           # broker_config.json 및 .setup_completed 마운트 위치
        ├── data/                             # 보조 데이터 영구 마운트 위치
        └── logs/                             # 컨테이너 실행 로그 영구 마운트 위치
```

### 📋 1) 사전 준비 사항
1. **Docker 설치 (필수 — 별도의 Node.js · Python · PostgreSQL 설치 불필요)**
   - **Windows / macOS**: [Docker Desktop 공식 다운로드](https://www.docker.com/products/docker-desktop/) 설치 후 실행
   - **Linux**: [Docker Engine + Docker Compose v2](https://docs.docker.com/engine/install/) 설치 및 데몬 실행 (`sudo systemctl start docker`)
2. **증권사 및 AI API 키 발급처 (최초 실행 웹 마법사 또는 대시보드 `[환경설정]`에서 등록 가능)**
   - **키움증권 Open API (국내 실시간 시세/호가용)**: [키움 Open API 서비스 포털](https://openapi.kiwoom.com) *(미보유 시 무료 대체 시세 폴백으로 즉시 시작 가능)*
   - **토스증권 Open API (국내/미국 실전 주문 및 잔고용)**: [토스 개발자 센터](https://openapi.tossinvest.com) *(미보유 시 가상 경쟁 아레나 모드로 시작 가능)*
   - **Google Gemini API Key (뉴스 감성 분석 & 거시 리스크 제어용)**: [Google AI Studio](https://aistudio.google.com) *(선택 사항 — 로컬 Ollama 또는 순수 퀀트 폴백 지원)*

### 🖥️ 2) `/install` 실행 방법

#### ▶ Linux 실행
```bash
cd install
./AutoStockTrader_Linux_Run.sh
```

#### ▶ Windows 실행
- 탐색기에서 `install\AutoStockTrader_Windows_Run.bat` 파일을 **더블클릭**하거나, PowerShell/명령 프롬프트에서 아래를 실행합니다.
```bat
cd install
AutoStockTrader_Windows_Run.bat
```

#### ▶ Docker Compose 수동 직접 실행 (선택)
```bash
cd install
cp -n .env.example .env
docker compose up -d --build
```

- **최초 실행 흐름**:
  1. `.env`가 없는 최초 실행 시 런처가 **[Step 1/2] 웹 대시보드 포트(기본값 `19900`)**와 **[Step 2/2] 내장 PostgreSQL 16 비밀번호(`Enter` 입력 시 난수 자동 생성)**를 확인하여 `.env`를 자동 생성합니다.
  2. 4개 컨테이너(`postgres`, `backend`, `llm-worker`, `frontend`) 빌드 및 헬스체크가 완료되면 브라우저(`http://127.0.0.1:19900`)가 열립니다.
  3. 브라우저 첫 화면에서 아래 **5단계 Step-by-Step 초기 설정 마법사**를 완료하면 즉시 대시보드로 진입합니다.

### 🪄 3) 최초 실행 5단계 Step-by-Step 초기 설정 마법사 안내
- **[Step 1] 환경 점검 · 시작 모드 선택**: Docker 컨테이너 및 PostgreSQL 16(`stock`) 연결 상태를 확인하고 시작 모드(`VIRTUAL` 가상 아레나 우선 권장 / `REAL` 실전 매매 준비)를 선택합니다.
- **[Step 2] 보안 게이트 패스코드 설정**: 외부 비인가 접근을 막는 개인 전용 입장 코드(최소 4자 이상, 초기 기본값 `coin` 사용 불가)를 설정합니다.
- **[Step 3] 증권사 Open API 연동**: 키움증권(`App Key`/`Secret`) 및 토스증권(`API Key`/`Secret`/`계좌번호`)을 입력합니다. *(키가 없다면 건너뛰기 체크 후 나중에 등록 가능)*
- **[Step 4] AI 시황 엔진 · 실시간 알림 연동**: Google Gemini API 키, 로컬 Ollama 서버 URL(Docker 기본값 `http://host.docker.internal:11434`), 텔레그램/디스코드 웹훅을 선택 입력합니다.
- **[Step 5] 초기 예산 설정 · 원클릭 시작**: 실전 총 예산 및 가상 11대 봇 시드 머니를 확인하고 시작하면 `app/config/broker_config.json` 및 DB에 저장된 뒤 서명 세션 쿠키가 즉시 발급되어 메인 대시보드로 진입합니다. *(초기화 완료 후 온보딩 API는 `403 Forbidden`으로 자동 잠금됩니다.)*

### 🛑 4) 안전 종료 방법 (DB 데이터 및 API 설정 보존)
- **Linux**:
  ```bash
  cd install
  ./AutoStockTrader_Linux_Stop.sh
  ```
- **Windows**: `install\AutoStockTrader_Windows_Stop.bat` 더블클릭
- PostgreSQL 영구 볼륨(`pg_data`)과 `app/config/`, `app/logs/`는 그대로 보존되어 다음 실행 시 기존 상태 그대로 이어서 가동됩니다.

### 🧹 5) `/install` 초기 상태 리셋(초기화) 방법

개인 API 키, 보안 패스코드, PostgreSQL 거래/봇 데이터를 모두 지우고 **최초 설치 직후의 클린 상태(5단계 온보딩 마법사 대기 상태)**로 되돌리려면 아래 방법 중 하나를 사용합니다.

#### 방법 A. 런처 `--reset` 옵션으로 원클릭 초기화 후 재기동 (권장)
- **Linux**:
  ```bash
  cd install
  ./AutoStockTrader_Linux_Run.sh --reset
  ```
- **Windows (명령 프롬프트 / PowerShell)**:
  ```bat
  cd install
  AutoStockTrader_Windows_Run.bat --reset
  ```
- **수행 내역**: 실행 중인 컨테이너 중지·삭제(`docker compose down -v --remove-orphans`) ➡️ PostgreSQL 영구 볼륨(`pg_data`) 삭제 ➡️ `.env`, `app/config/broker_config.json`, `app/config/.setup_completed`, `app/data/*`, `app/logs/*` 일괄 정리 ➡️ 클린 초기 상태로 컨테이너 재기동 및 5단계 마법사 재진입

#### 방법 B. 재기동 없이 컨테이너·DB 볼륨·컴파일된 이미지만 완전 삭제 (배포/전달 전 클린업)
```bash
cd install
docker compose down -v --remove-orphans
rm -f .env .setup_completed app/.env app/.setup_completed \
      app/config/broker_config.json app/config/kis_config.json \
      app/config/stock_config.json app/config/.setup_completed app/config/.toss_token.json
docker rmi autostocktrader-backend:latest autostocktrader-frontend:latest autostocktrader-llm-worker:latest 2>/dev/null || true
```

#### 방법 C. 소스 수정 후 `/install` 배포 패키지 새로 빌드 (관리자용)
```bash
# 프로젝트 루트(/autoStockTrader)에서 실행
node scripts/build_installer.mjs
```
- 프론트엔드 프로덕션 정적 번들을 새로 빌드하고, 개인 설정 파일이나 캐시 잔여물이 전혀 없는 깨끗한 `/install` 패키지를 자동 재구성합니다.

---

## 1. 주요 특징 및 핵심 아키텍처

- **하이브리드 증권사 분리 연동 아키텍처 (Kiwoom Quotes ⨉ Toss Trading)**
  - **시세/호가 조회 (키움증권)**: `backend/common/kiwoom_client.mjs`
    - 키움증권 Open API를 통해 국내주식 실시간 현재가, 최우선 호가(매도 1호가/매수 1호가), 체결량, 시장 체제(KOSPI/KOSDAQ 지수 및 20/60 MA) 수집
    - 한국거래소(KRX) 가격대별 호가단위(Tick Size) 자동 보정
    - API 초당 호출 제한 방어를 위한 250ms Rate Limiter 탑재
  - **주문/매매 체결 (토스증권)**: `backend/common/toss_client.mjs`
    - 토스증권 Open API를 통해 실전 주문(매수/매도)을 직접 집행하고 계좌 예수금 및 보유 주식 잔고 실시간 동기화
- **고성능 경량 백엔드 (Node.js v20+ / ES Module)**
  - `node:http` 기반 초경량·고신뢰성 아키텍처 (Port `8100`)
  - 정규장(09:00~15:30) / 시간외 동시호가 자동 감지 및 7초 주기 비동기 봇 스케줄러 (`scheduler_service.mjs`)
- **듀얼 데이터베이스 아키텍처 및 실시간 동기화 (Dual DB & Sync)**
  - **기본 모드**: 무설치 초경량 고성능 내장 SQLite (`data/auto_stock_trade.db`, WAL 초고속 모드) - 11대 봇 자금 및 포지션 원장 완벽 격리
  - **확장 모드**: 외부/로컬 PostgreSQL 16 (`stock` DB) 연동 및 실시간/주기적 데이터 동기화 워커 (`pg_sync.mjs`)
- **정밀 가상 매매(Paper Trading) 체결 엔진 (`virtual_engine.mjs`)**
  - 키움증권 실시간 매도 1호가(매수 시) 및 매수 1호가(매도 시) 체결 슬리피지 반영
  - 위탁수수료(0.015%) 및 증권거래세(0.18%)를 정확히 차감한 순실현손익 계산
  - 누적 수익률, 승률, 손익비(Profit Factor), 최대 낙폭(MDD), 샤프 지수(Sharpe Ratio) 실시간 산출
  - **⚡ 30영업일 초고속 시뮬레이션(Fast Replay Test)**: 야간/주말에도 11대 알고리즘 성능 즉시 검증
  - **자금 격리 및 상호 간섭 방지**: 봇별 order_no 독립 관리, 가상 잔고 트랜잭션 락, 잔고 부족 시 자동 안전 중지
- **순수 수식 퀀트 ⨉ Local Ollama / Gemini LLM 하이브리드 리스크 제어**
  - **1차 기술적 지표 평가 (`quant_algorithms.mjs`)**: 외부 AI 호출 없이 100% 순수 수식(MA, RSI, 볼린저밴드, 거래량, 엔벨로프, 일목균형표, VWAP, 켈트너 등)과 `bot.config_json` 동적 파라미터로 즉시 시그널 도출
  - **2차 하이브리드 AI 감성 & 리스크 필터링 (`llm_decision_service.mjs`)**: 30분 주기 1순위 Local Ollama(`qwen3-news`) + 2순위 Google Gemini Flash/Pro 멀티 모델 체인 + 3순위 순수 퀀트 안전모드(50% Fallback)로 실시간 뉴스 감성 및 Soft Regime Routing 수행
  - **실시간 SSE 스트리밍**: 18ms 간격 한 글자씩 부드러운 타자기(Typewriter) 효과 및 실시간 시황 리포트 출력
- **다중 채널 실시간 알림 서비스 (`notification_service.mjs`)**
  - 텔레그램 봇 연동을 통한 실시간 매수/매도 체결 알림, 익절/손절 도달 통보 및 일일 결산 보고서 발송
- **반응형 프리미엄 다크 테마 프론트엔드 (React 18 & Vite, Port `9900`)**
  - Pretendard 폰트 기반 `#0b0f19` 다크 테마, 2:8 최적화 분할 레이아웃
  - 보안 게이트웨이: 기본 입장 패스코드 (`coin`, 대시보드 [환경설정] 탭에서 자유롭게 변경 가능)
  - 국내 증시 표준 색상 적용 (이익 빨간색 `#ef4444`, 손해 파란색 `#3b82f6`)
  - 실시간 예산 바(`BudgetBar`): 실전 총예산, 토스 가용 예수금, 봇별 자금 할당 실시간 모니터링

---

## 2. 검증 완료 11대 퀀트 매매 알고리즘 봇 명세

시스템은 시장 상황(상승장, 하락장, 횡보장, 변동성 장세)에 능동적으로 대응할 수 있도록 상호 보완적인 **11대 퀀트 알고리즘 봇**을 탑재하고 있습니다.

### 📊 11대 봇 종합 요약표

| 봇 ID | 알고리즘 명 | 닉네임 | 전략 유형 | 진입 조건 (기술적 지표) | 청산 규칙 (익절 / 손절) | 실전 기본 배분 |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: |
| `bot_01_volatility_breakout` | **래리 윌리엄스 변동성 돌파** | `VOL-BREAK #1` | 변동성 돌파 | 당일 시가 + (전일 변동폭 × 0.5) 돌파 & 거래량 급증 | 15:15 장마감 전량 청산 또는 **+4.0% / -2.0%** | **33.3%** (주력) |
| `bot_02_inst_dual_momentum` | **외인·기관 양매수 듀얼 모멘텀** | `INST-DUAL #2` | 듀얼 모멘텀 | 20일 수익률 상위 + 외인/기관 3일 동반 순매수 + 20일선 정배열 | 5일선 이탈 또는 **+7.0% / -3.0% (트레일링)** | **33.3%** (주력) |
| `bot_03_bb_rsi_reversion` | **볼린저 밴드 + RSI 평균회귀** | `BB-RSI #3` | 평균 회귀 | 볼린저 하단(-2σ) 터치 후 양봉 복귀 + RSI(14) ≤ 30 탈출 | 20일선 도달 또는 **+3.5% / -2.5%** | **33.4%** (주력) |
| `bot_04_macd_volume_surge` | **MACD 골든크로스 거래량 폭발** | `MACD-SURGE #4` | 모멘텀 추종 | MACD(12,26,9) 시그널 상향 돌파 & 평균 거래량 300% 폭발 | 시그널 데드크로스 또는 **+5.5% / -2.5%** | 대기 / 선택 운용 |
| `bot_05_supertrend_atr` | **슈퍼트렌드 ATR 추세추종** | `SUPER-ATR #5` | 채널 추세추종 | ATR(10)×3 변동성 채널 상단 돌파 & ADX ≥ 25 강세 추세 | 채널 하단 이탈 또는 **+8.0% / -3.0%** | 대기 / 선택 운용 |
| `bot_06_envelope_sniper` | **엔벨로프 낙폭과대 스나이퍼** | `ENV-SNIPER #6` | 역추세 반등 | 20일선 대비 -7% 엔벨로프 하단 터치 & RSI ≤ 40 틱 반등 | 중심선(20일선) 복귀 또는 **+3.0% / -2.0%** | 대기 / 선택 운용 |
| `bot_07_ichimoku_cloud` | **일목균형표 구름대 돌파** | `ICHIMOKU #7` | 중기 추세돌파 | 전환선/기준선 호전 & 선행스팬 양운(Cloud Top) 상향 돌파 | 기준선 하향 이탈 또는 **+6.5% / -2.8%** | 대기 / 선택 운용 |
| `bot_08_stoch_vwap_scalp` | **스토캐스틱 RSI + VWAP 초단타** | `VWAP-SCALP #8` | 장중 스캘핑 | 당일 VWAP(거래량가중평균가) 상단 지지 & Stoch-RSI 골든크로스 | VWAP 하향 이탈 또는 **+2.5% / -1.2%** | 대기 / 선택 운용 |
| `bot_09_keltner_squeeze` | **켈트너 채널 스퀴즈 폭발** | `KELTNER #9` | 변동성 스퀴즈 | 볼린저밴드가 켈트너 채널 내 수축 후 에너지 응축 상향 돌파 | 밴드 중심선 이탈 또는 **+6.0% / -2.5%** | 대기 / 선택 운용 |
| `bot_10_ma_pullback_swing` | **20/60일 정배열 눌림목 스윙** | `PULLBACK #10` | 눌림목 스윙 | 20/60일 정배열 상승 국면 중 20일선 지지 이격(±0.8% 이내) 반등 | 20일선 완전 이탈 또는 **+5.0% / -2.2%** | 대기 / 선택 운용 |
| `bot_11_jack_kellogg_vwap` | **잭 켈로그 VWAP 핵심레벨 돌파** | `KELLOGG-VWAP #11` | 장중 데이트레이딩 | VWAP·시가 상회 & 당일 고점 돌파(고점대비 ≤3.5%) & 거래량 200% 폭발 & RSI ≤ 78 | VWAP·시가 이탈 칼손절 또는 **+6.0% / -2.0%** | 대기 / 선택 운용 |

### 시장별 전략 설정과 검증

전략 설정 화면에서 공통값과 국내·미국 값을 편집한다. `config_json.markets.KR`과 `config_json.markets.US`의 값이 공통값에 우선한다. 시장별 복원 후 저장하면 해당 시장은 공통값을 따른다. 다음 항목은 0일 때 꺼진다.

| 설정 | 적용 기준 |
|---|---|
| `loss_exit_pct` | #02·04·05·07·09·10의 세전 손실률이 입력한 양의 크기 이상이고 기술적 추세 이탈 조건도 충족하면 청산한다. |
| `downtrend_bars` | #03·06에서 종가가 지정 횟수만큼 연속 하락하거나 검사할 봉이 부족하면 매수를 보류한다. |
| `daily_entry_limit`, `loss_streak_limit` | 시장 현지 당일에 매수한 거래를 봇·종목·가상/실전별로 분리한다. 진입 수 또는 연속 순손실 수가 한도에 도달하면 해당일의 퀀트 자동 진입을 막는다. |
| `max_hold_min` | 휴장 시간을 포함한 경과 분을 계산한다. 제한 도달 후 거래 가능한 시점에 청산을 평가하며 체결을 보장하지 않는다. |

`GET /api/performance/strategy-stats`에서 청산 성적과 최근 일별 신호 집계 최대 3천 행을 조회한다. `legacy`는 버전 기록 시작 전 또는 버전 미상 거래다. `BUY`는 매수 신호이며 후속 차단과 함께 기록될 수 있다. 주간 자동 선출은 현 버전의 고속 탐색·수동 매수를 제외한 최근 7일 가상 전략 청산 5건 이상, 해당 순손익 양수, 주간 평가 수익률 양수가 필요하다. 각 전략군에서 현 버전 순손익을 우선 비교한다. 세 전략군 중 하나라도 적격 봇이 없으면 기존 실전 배정을 유지한다. 수동 선택은 그대로 가능하다.

#### 일봉 검증 기록 (2026-12-13)

`node scripts/validate_strategies.mjs [SQLite파일경로]`로 저장 일봉을 읽는다. 기준 설정과 손실권 추세 이탈 0.8% 또는 역추세 3회 연속 하락 제한을 비교했다. 각 시장에서 직전 10거래일과 이후 10거래일을 4회 순차 비교했고 검증일은 중복되지 않는다. 파라미터는 고정했으며 각 봇·구간은 1천만 원으로 시작했다. 신호는 익일 시가에 체결하고 7거래일 만기 또는 구간 마지막 날은 종가에 정리했다. 매수·매도 각각 0.05% 슬리피지와 프로젝트 수수료·세금 함수를 사용했다.

| 시장 | 검증일 | 종목 | 변경안 청산 | 기준 손익 | 변경안 손익 | 변경안 비용 포함분 |
|---|---|---:|---:|---:|---:|---:|
| 국내 | 10/19~12/11 | 17 | 17건 | -253,987원 | -209,812원 | 56,722원 |
| 미국 | 10/16~12/11 | 15 | 13건 | -344,865원 | -349,138원 | 82,341원 |

독립 시뮬레이션의 원화 손익 합계다. 실제 계좌 성과와 다르다. 각 봇과 검증 구간에서 학습·검증 중 한쪽 이상이 5건 미만이어서 성능 판정을 보류했다. 국내 개선분은 #05 한 구간의 영향이 컸다. 장중 VWAP이 필요한 #08·11, 미국의 국내 수급 전략 #02는 제외했다. #01은 일봉 근사로만 평가했다. 일봉으로 분 단위 청산과 당일 반복 진입 효과를 검증할 수 없다.

### 💡 실전 매매 & 가상 아레나 운용 방식
1. **실전 매매 (`REAL_TRADING`)**:
   - 시스템 초기 기동 시 검증된 상위 3대 봇(`bot_01`, `bot_02`, `bot_03`)이 주력으로 자동 선택되며, 설정된 실전 총예산을 균등 분할(33.3%, 33.3%, 33.4%)하여 동시 가동됩니다.
   - 대시보드에서 사용자가 원하는 전략 봇을 자유롭게 1~3개 선택하거나, 매주 월요일 08:30 3대 전략군(돌파·추세·회귀) 주간 1위 자동 로테이션을 활용할 수 있습니다.
2. **가상 매매 아레나 (`VIRTUAL_ARENA`)**:
   - 11대 퀀트 봇 전체가 독립된 가상 시드(기본 각 100만원, 총 1,100만원)를 가지고 24시간 동시 가동됩니다.
   - 실시간 랭킹 리더보드를 통해 승률, 수익률, MDD, 샤프 지수를 실시간 비교 분석할 수 있습니다.
   - **30영업일 초고속 시뮬레이션(Fast Replay)** 버튼을 통해 과거 시장 데이터 기반 성능 검증을 언제든 즉시 수행할 수 있습니다.

---

## 2.1 알고리즘 안전성 수정 내역 (2026-12-10, v0.0.16 · v0.0.17 반영)

11대 봇 전수 검사에서 발견한 오류를 수정했다. 공통 원칙은 하나다. **데이터가 없으면 추정값으로 통과시키지 않고 진입을 차단한다.**

### ⚠️ 먼저 알아야 할 동작 변경 2가지

- **`bot_02` (외인·기관 듀얼 모멘텀)는 실데이터 연동 전까지 진입하지 않는다.** 코드베이스 어디에서도 `inst_net_buy_streak`(외인·기관 연속 순매수 일수)를 공급하지 않는데, 예전에는 양봉·거래량으로 streak를 최소 3일로 추정해서 수급 조건이 사실상 없었다. 이제는 해당 필드가 없으면 진입을 차단한다. 실전 주력 3대 봇 중 하나가 멈추는 만큼, 키움 투자자별 매매 데이터 연동이 후속 작업으로 필요하다. → 2026-12-10에 아래 "수급 연동" 절대로 연동했다. 토큰이 있는 서버에서 첫 동기화를 확인해야 한다.
- **`bot_08` / `bot_11`은 진짜 VWAP이 확정될 때까지 진입하지 않는다.** `MarketService`는 장중 틱 누적 VWAP을 2번째 틱부터 공급하고, 1번째 틱에서는 Typical Price `(고+저+종)/3`로 대체한다. `indicator_calculator`는 이제 이 대체값을 `isVwapApproximate=true`로 표시하고, 두 봇은 근사값일 때 진입을 차단한다. 일봉 백테스트(Fast Replay)에서는 장중 틱이 없어 근사값을 쓸 수밖에 없으므로, `virtual_engine`이 `allowApproximateVwap: true`를 명시적으로 넘겨서만 통과시키며, 그 결과는 장중 VWAP 스캘프 검증이 아니다.

### 봇별 수정 내용

| 봇 | 수정 전 문제 | 수정 후 |
| :--- | :--- | :--- |
| `bot_01` VOL-BREAK | 전일 변동폭이 없으면 당일 고저폭·현재가×1.5%로 추정 | 명시값이 없으면 직전 캔들로 계산하고, 그것도 없으면 차단 |
| `bot_02` INST-DUAL | 수급 streak 프록시 추정, 20일 수익률을 당일 등락률×2.5로 추정, 60일선을 현재가×0.98로 추정 | streak·수익률·60일선 중 하나라도 없으면 차단. 60일선은 캔들 60봉 미만이면 차단. v0.0.17에서 20일 수익률은 캔들 20봉 이상이면 캔들로 직접 계산해 진입 복원 |
| `bot_03` BB-RSI | 표준편차가 없으면 이평선×1.8%로 추정 | 명시 std20이 없으면 캔들로 계산하고, 캔들도 없으면 차단. `bbLower` 명시값은 그대로 사용 |
| `bot_04` MACD-SURGE | 직전 히스토그램이 없으면 -1로 추정해 양전환으로 만듦 | 히스토그램·직전 히스토그램이 없으면 차단 |
| `bot_05` SUPER-ATR | ADX가 없으면 기본값 25가 최소 기준 25와 같아 정확히 통과 | ADX가 없으면 차단. ATR/ADX 데이터가 없으면 차단 |
| `bot_06` ENV-SNIPER | 반등 조건이 `저가보다 살짝 높고 양봉`이면 통과해서 -6% 상태에서 0.01% 반등에도 진입 | 반등은 저점 대비 +0.8% 이상 아랫꼬리일 때만 인정. 음봉 아랫꼬리 반등은 그대로 허용 |
| `bot_07` ICHIMOKU | 전환선·기준선·구름대가 없으면 당일 고저·20일선 등으로 추정, 음운인지 확인 안 함 | 세 값이 없으면 차단. 선행스팬 A/B가 있으면 양운(`SpanA ≥ SpanB`)일 때만 진입. 커스텀 기간일 때는 재계산한 SpanA/B로 판정 |
| `bot_08` VWAP-SCALP | VWAP가 없으면 Typical Price를 진짜 VWAP로 취급, Stoch-RSI가 없어도 기본값 50으로 진행 | 근사 VWAP이면 차단. VWAP·Stoch-RSI가 없으면 차단 |
| `bot_09` KELTNER | 스퀴즈 여부 없음 → `true`, MACD 히스토그램 없음 → `1`, 볼린저 상단 없음 → `MA20+ATR×1.6` 추정 | 세 값이 없으면 각각 차단. 볼린저 상단은 캔들로 계산하거나 차단 |
| `bot_10` PULLBACK | `switch`의 `default`라서 알 수 없는 전략명이 눌림목 봇으로 거래됨. 거래량 조건 없음 | `MA_PULLBACK`을 명시 케이스로 분리하고, 알 수 없는 전략명은 차단. 거래량 1.0배 이상 요구. 느린 이평 기간보다 캔들이 짧으면 차단 |
| `bot_11` KELLOGG-VWAP | VWAP가 없으면 Typical Price를 진짜 VWAP로 취급 | 근사 VWAP이면 차단. VWAP가 없으면 차단 |

### 공통 엔진 수정 (`indicator_calculator.mjs`, `quant_algorithms.mjs`)

- **합성 캔들 플래그 강제:** 캔들 20봉 미만으로 합성 캔들을 썼으면 upstream이 `isSyntheticCandles=false`를 넘겨도 합성으로 강제한다. (`usedSyntheticCandles || isSyntheticCandles`)
- **긴 이평 패딩 제거:** `calcExtendedSMA`가 캔들보다 긴 기간(예: 60일선)을 최초 봉 종가로 채워 추정하지 않고 `null`을 반환한다. 호출 봇은 진입을 차단한다.
- **VWAP 근사 표시:** `enrichStockWithIndicators`가 `isVwapApproximate`를 반환한다. 브로커·트래커가 준 VWAP만 `false`다.
- **일목 선행스팬 반환:** `senkouSpanA` / `senkouSpanB`를 지표 결과에 추가했다.
- **주석 정합:** 트레일링 스탑 주석의 35%를 코드와 같은 40%로 고쳤다.

### 프리셋 vs DB 시드 동기화 (기준값 = 프리셋·README 표)

| 봇 | 항목 | 프리셋·README | 수정 전 DB 시드 | 수정 후 DB 시드 |
| :--- | :--- | :--- | :--- | :--- |
| `bot_04` | `vol_mult` | 3.0 (거래량 300%) | 2.0 (설명도 200%) | 3.0 (설명 300%로 수정) |
| `bot_05` | `min_adx` | 25 | 20 | 25 |
| `bot_06` | `take_profit_pct` | 3.0% | 4.0% | 3.0% |
| `bot_09` | `atr_mult` | 1.5 | 1.2 | 1.5 |

`bot_06`의 `rsi_max: 40`, `bot_09`의 `min_vol_ratio: 1.15`는 코드 기본값에 숨어 있던 값을 프리셋·시드에 명시했다. **주의:** 기존 DB는 `migrateAndSeedTenBots`가 사용자가 튜닝한 `take_profit_pct`·`config_json`을 보존하므로, 시드 수정만으로 기존 DB 값이 바뀌지 않는다. 기존 DB에 기준값을 적용하려면 대시보드 [환경설정]에서 해당 봇(또는 전체 봇) 설정을 기본값으로 복원해야 한다.

### 테스트

- `npm test`: **140+ 전 통과** (단위/통합 테스트 + 지표/알고리즘 QA + Pre-Trade Guard 9종)
- `scripts/qa_quant_algorithms.mjs`: **100% 통과** (Dead Config 0건, config 키 31개 → 33개로 늘어 새로 추가한 `bot_06.rsi_max`, `bot_09.min_vol_ratio` 민감도 케이스 포함)
- `scripts/test_pre_trade_guard.mjs`: **9/9 통과**
- 테스트도 함께 고쳤다. VWAP를 명시적으로 주는 테스트 시나리오는 `isVwapApproximate: false`를 달았고, `bot_02` 파라미터 민감도 테스트는 실제 streak·수익률을 주입하게 바꿨다. `bot_11` 칼손절 테스트는 이미 있던 휩쏘 방지 규칙(진입 후 10분 유예, -1.2% 이하 급락만 즉시 발동)과 맞지 않아 유예가 끝난 포지션(660초 보유)으로 검증하게 고쳤다. 이 테스트는 이번 수정 전부터 코드와 맞지 않았다.
### 수급 연동 (2026-12-10, `ka10060` / `ka10063`)

`bot_02`가 실데이터로 진입할 수 있게 키움 투자자별 수급을 연동했다.

- **데이터원:** 키움 REST `ka10060` 종목별투자자기관별차트 (`POST /api/dostk/chart`). 요청 `{ dt, stk_cd, amt_qty_tp: '1'(금액), trde_tp: '0'(순매수), unit_tp: '1000' }`, 응답 `stk_invsr_orgn_chart` 리스트(외국인 `frgnr_invsr`, 기관계 `orgn` 등, 단위 백만원, 전부 문자열). `dt` 하루만 넣어도 과거 여러 거래일이 오고, `cont-yn: Y` + `next-key`로 이어받는다. 검산은 개인+외국인+기관계+기타법인 합이 0(±5 허용)이다.
- **streak 정의:** 확정된 거래일을 거슬러 올라가며 외국인 > 0 **그리고** 기관 > 0인 날을 센다. 한쪽이라도 0 이하이거나 데이터가 없으면 멈춘다. 오늘 장중 잠정치(ka10060 오늘 행, 마감 전에는 바뀔 수 있음)로 둘 다 순매수 중이면 유효 streak에 +1을 더한다. 오늘 한쪽이 순매도여도 확정 streak는 깎지 않는다. 16:00 이후 받아 확정한 오늘 행은 잠정치 +1 없이 확정 streak에 포함된다.
- **동기화:** 국내 17종목만, 장 마감 후 16:10~16:59 KST에 하루 1회. 서버 시작 시 DB가 비어 있으면 60일 백필을 백그라운드로 시작한다. 7초 시세 루프에서는 API를 호출하지 않고 DB/메모리 캐시만 읽는다.
- **장중 잠정치:** 정규장 중 15분마다, 확정 streak가 `min_inst_streak - 1`(기본 2)인 종목만 ka10060 1페이지를 받아 오늘 행을 갱신한다. 그 외 종목은 오늘 흐름이 진입 여부를 바꿀 수 없어 호출하지 않는다. `ka10063` 장중투자자별매매(동시순매수 랭킹, 종목코드 없이 시장 전체 랭킹)는 ka10060 오늘 행이 없을 때의 보조 확인용으로만 쓴다. 랭킹에 없다고 순매수가 아닌 것은 아니므로, 이 결과만으로 streak를 깎지 않는다.
- **저장:** `investor_daily_flows` 테이블(종목·일자별 외국인/기관/개인/기타법인 순매수, `is_finalized` 플래그). 확정 행은 잠정치로 덮어쓰지 않는다. 백테스트(Fast Replay·Walk-Forward)는 리플레이 날짜 기준 streak를 이 테이블에서 조회한다. 백필이 없으면 백테스트에서 bot_02는 차단된다.
- **한계:** 미국 15종목은 키움에 투자자 수급 TR이 없어 연동이 안 되고, bot_02는 미국에서 차단된 채로 남는다. 국내 ETF 2종목(381170, 379810)은 TR은 돌아가지만 ETF 수급의 의미가 일반 종목과 달라 해석에 주의해야 한다. **실제 키움 호출은 이 환경에서 검증하지 못했다.** 로컬 복사본에 `config/broker_config.json`이 없어 토큰 발급이 안 된다. 키가 있는 서버에서 첫 동기화·백필 결과를 확인해야 하고, 장중 ka10060 오늘 행이 잠정치로 오는지도 실측으로 확인해야 한다.
- 변경 파일: `backend/common/kiwoom_client.mjs`, `backend/db/index.mjs`, `backend/services/investor_flow_service.mjs`(신규), `backend/services/market_service.mjs`, `backend/common/virtual_engine.mjs`, `backend/services/scheduler_service.mjs`, `tests/investor_flow.test.mjs`(신규, 14개 테스트)

### 후속 수정 (v0.0.17, `bc3ab4a`, 2026-12-10)

v0.0.16(65fdd9c)을 외부 검토(Gemini)가 재검토해 발견한 `Number(null) === 0` 우회 구멍을 메운 후속 수정이다. 코드 자체는 bc3ab4a로 이미 main에 반영됐고, 이 릴리스는 그 내용을 문서로 반영하고 버전 정책을 복원한다. 파라미터 변경이나 새 기능은 없다.

- **null 가드 강화:** `finiteOr()`와 신규 `parseStrictFinite()`가 `null`·`undefined`·빈 문자열을 fallback·NaN으로 처리한다. 전에는 `Number(null)`이 0이 돼서 없는 데이터가 0으로 둔갑해 진입 조건을 통과할 수 있었다. 적용 지점은 bot_02 streak·20일 수익률, bot_04 MACD 히스토그램, bot_09 볼린저 상단, VWAP, 이치모쿠 Span A/B, 볼린저 표준편차 등이다. 단, bot_02는 `ret20d`가 없어도 캔들 20개 이상이면 캔들로 20일 수익률을 직접 계산해 진입을 허용하도록 복원했다.
- **수급 서비스:** `loadInvestorFlows()`에 `beforeDate`를 추가해 90일 초과 과거의 as-of streak 조회가 가능해졌다(백테스트 as-of 버그). ka10060 오늘 행에 실제 금액이 들어오면 ka10063 stale 메모리 캐시를 무효화하고, ka10063 랭킹 음수는 무시하며, SQL NULL 금액은 0이 아닌 null로 유지한다.
- **스케줄러:** 일일 동기화 전 종목 실패 시 날짜 잠금을 풀어 16:10~16:59 내 5분 쿨다운 후 재시도한다. 장중 잠정치 갱신은 동기화 중 중복 실행하지 않는다.
- **테스트:** `tests/investor_flow.test.mjs`에 IF-15/16/17 신설, investor_flow 테스트 17/17 통과, 전체 `npm test` **134/134 통과**(v0.0.16의 131개 + 신규 3개).
- 변경 파일: `backend/common/quant_algorithms.mjs`, `backend/services/investor_flow_service.mjs`, `backend/services/scheduler_service.mjs`, `tests/investor_flow.test.mjs`

- 변경 파일: `backend/common/quant_algorithms.mjs`, `backend/common/indicator_calculator.mjs`, `backend/common/virtual_engine.mjs`, `backend/db/index.mjs`, `backend/services/bot_service.mjs`, `scripts/qa_quant_algorithms.mjs`, `tests/trading_regression.test.mjs`
- v0.0.16 수정분은 커밋 65fdd9c로, bc3ab4a 후속 수정분은 이 커밋(v0.0.17)으로 각각 `history.md`에 항목을 추가했다. bc3ab4a 자체는 버전 bump 없이 v0.0.16을 유지했기 때문에, 이 커밋에서 프로젝트 규칙(커밋 1건당 패치 1 증가)에 따라 v0.0.17로 올렸다.

---

## 3. 디렉토리 구조

```text
autoStockTrader/
├── backend/
│   ├── node_server.mjs                 # 백엔드 코어 HTTP 서버, REST API, SSE 스트리밍
│   ├── config/
│   │   └── env.mjs                     # 포트, 패스코드, DB모드 등 핵심 환경설정 로더
│   ├── controllers/                    # 도메인별 HTTP 컨트롤러 (봇, 거래, AI, 뉴스, 환경설정, 헬스체크)
│   ├── routes/                         # REST API 라우터 매핑
│   ├── services/                       # 핵심 비즈니스 서비스 (스케줄러, 트레이딩, 봇, AI, 예산, 자산 스냅샷)
│   ├── db/
│   │   ├── index.mjs                   # SQLite (WAL 모드) / PostgreSQL 동기화 스키마 및 어댑터
│   │   ├── pg_worker.mjs               # PostgreSQL 16 커넥션 풀 워커
│   │   └── pg_sync.mjs                 # SQLite ⨉ PostgreSQL 실시간/주기적 데이터 동기화 워커
│   ├── common/
│   │   ├── kiwoom_client.mjs           # 키움증권 Open API (실시간 시세/호가, KRX 호가단위 보정)
│   │   ├── toss_client.mjs             # 토스증권 Open API (실전 주문 집행, 예수금/잔고/환율 동기화)
│   │   ├── virtual_engine.mjs          # 가상매매 체결 엔진, 30일 고속 시뮬레이터, 성과지표 계산
│   │   ├── indicator_calculator.mjs    # 60봉 캔들 시계열 기반 11대 퀀트 지표(RSI, BB, MACD, ATR, VWAP 등) 계산기
│   │   ├── quant_algorithms.mjs        # 11대 퀀트 알고리즘 순수 수식 진입/청산 지표 평가 엔진
│   │   ├── llm_decision_service.mjs    # Gemini Flash/Pro 하이브리드 LLM 리스크 제어 & 4단계 서킷 브레이커
│   │   ├── notification_service.mjs    # 텔레그램/디스코드 멀티 채널 실시간 체결/손익/서킷 브레이커 알림
│   │   ├── news_service.mjs            # 네이버금융/한경/매경/공시 실시간 뉴스 수집
│   │   └── python_executor_bridge.mjs  # 토스 Python 브릿지 연동 인터페이스 (15초 타임아웃 보호)
│   └── python/
│       ├── init_db.py                  # 파이썬 DB 연결(SQLite/PostgreSQL 분기) 및 거시 필터 초기화
│       ├── toss_executor.py            # 토스증권 Python 주문 집행 워커
│       └── llm_filter_worker.py        # Python LLM 백그라운드 필터링 워커
├── frontend/
│   ├── src/
│   │   ├── App.jsx                     # 프론트엔드 메인 컴포넌트 (5대 메뉴, AI 스트리밍, 검증소)
│   │   ├── components/                 # UI 컴포넌트 (BudgetBar, 차트, 테이블, 파라미터 튜너, 모달)
│   │   ├── utils/
│   │   │   └── strategyFamilies.jsx    # 3대 전략군(BREAKOUT, TREND, REVERSION) 분류 유틸리티
│   │   ├── services/api.js             # 백엔드 연동 비동기 클라이언트
│   │   └── styles.css                  # 프리미엄 다크 테마, 2:8 레이아웃, 모달 스타일
│   ├── index.html
│   ├── package.json
│   └── vite.config.js                  # 127.0.0.1 로컬 바인딩(보안 강화), /api 프록시 설정
├── install/                            # [비개발자용] 독립형 원클릭 배포 패키지
│   ├── AutoStockTrader_Windows_Run.bat  # Windows 원클릭 런처
│   ├── AutoStockTrader_Windows_Stop.bat # Windows 서비스 종료
│   ├── AutoStockTrader_Linux_Run.sh     # Linux 원클릭 런처
│   ├── AutoStockTrader_Linux_Stop.sh    # Linux 서비스 종료
│   ├── Dockerfile                       # 패키지 컨테이너 빌드 파일
│   ├── docker-compose.yml               # 패키지 컨테이너 오케스트레이션
│   ├── setup_wizard/                    # 설정 마법사 웹 서버 및 UI
│   └── app/                             # 정적 빌드 산출물 및 런타임 번들
├── setup_wizard/                       # 초기 온보딩 설정 마법사 원본
│   ├── wizard_server.mjs                # 마법사 백엔드 (포트 9901)
│   └── wizard_ui.html                   # 마법사 반응형 프론트엔드
├── scripts/
│   ├── build_installer.mjs              # 비개발자용 /install 배포 패키지 자동 빌더
│   ├── bump_version.mjs                 # 버전 일괄 관리 및 history.md 체인지로그 생성 스크립트
│   ├── test_quant_indicators.mjs        # 11대 퀀트 지표 및 알고리즘 검증 테스트 스크립트
│   ├── frontend_server.mjs              # 정적 프론트 서빙 및 API 리버스 프록시 서버
│   ├── setup_postgresql.sh              # PostgreSQL 16 stock_trader 계정 및 DB 자동 설정 스크립트
│   ├── migrate_sqlite_to_pg.py          # SQLite -> PostgreSQL 데이터 마이그레이션 도구
│   └── installer_templates/             # 배포 패키지용 스크립트 템플릿
├── config/
│   ├── broker_config.example.json      # 증권사/AI 키 설정 템플릿
│   └── broker_config.json              # 실제 API 키 보관 파일 (Git 추적 제외)
├── data/                               # 내장 SQLite DB(auto_stock_trade.db) 저장 디렉터리
├── logs/                               # 백엔드/프론트엔드 실행 로그 디렉터리
├── Dockerfile                          # 도커 컨테이너 빌드 파일
├── docker-compose.yml                  # 백엔드 ⨉ 정적 프론트 듀얼 컨테이너 실행 구성
├── start_services.sh                   # 개발/서버 환경 백그라운드 원클릭 실행 스크립트
├── stop_services.sh                    # 서비스 정상 종료 스크립트
├── start_tunnel.sh                     # Cloudflare 원격 접속 보안 터널 실행 스크립트
├── stop_tunnel.sh                      # Cloudflare 보안 터널 종료 스크립트
├── .env.example                        # 환경 변수 템플릿 파일
└── README.md                           # 시스템 통합 문서
```

---

## 4. 빠른 시작 가이드 (Quick Start)

### 1) 서비스 원클릭 시작
```bash
./start_services.sh
```
- 백엔드 (`http://127.0.0.1:8100`) 및 프론트엔드 (`http://127.0.0.1:9900`)가 백그라운드로 구동되고 헬스체크가 자동 수행됩니다.
- 사내 LAN: `http://<내부IP>:9900`
- 게이트 입장 코드: 기본값 `coin` *(환경변수 `GATE_PASSCODE` 또는 대시보드 [환경설정]에서 변경 가능)*

### 2) 서비스 정상 종료
```bash
./stop_services.sh
```

### 3) Docker 통합 스택 구동 및 초기화 (루트 또는 `/install`)
```bash
# 실행 (PostgreSQL 16 + Backend + LLM Worker + Frontend)
docker compose up -d --build

# 안전 종료 (DB 볼륨 및 설정 유지)
docker compose down

# 완전 초기화 (컨테이너 및 PostgreSQL DB 볼륨 pg_data 삭제)
docker compose down -v --remove-orphans
```
- 백엔드(`http://127.0.0.1:8100`)와 프로덕션 정적 프론트엔드(`http://127.0.0.1:19900`) 및 PostgreSQL 16 컨테이너가 격리된 네트워크에서 구동됩니다.
- 최초 실행 시 `http://127.0.0.1:19900` 접속 화면에서 5단계 초기 설정 마법사가 실행되며, 설정 파일(`config/`), 데이터(`data/`), 로그(`logs/`), DB 볼륨(`pg_data`)이 영구 보존됩니다.

### 4) PostgreSQL 16 설정 및 관리 (선택 사항)
```bash
# PostgreSQL DB 및 사용자 생성 (필요 시 root/sudo 권한으로 실행)
sudo ./scripts/setup_postgresql.sh
```

### 5) 외부 접속 (Cloudflare Quick Tunnel)
```bash
# 터널 시작
./start_tunnel.sh

# 터널 종료
./stop_tunnel.sh
```
- 발급된 보안 HTTPS 주소(`https://*.trycloudflare.com`)를 통해 외부 모바일, 태블릿, 외부 PC 어디서나 포트포워딩 없이 안전하게 접속할 수 있습니다.
- 백엔드 API (`/api/*`)와 게이트 보안 패스코드(기본값 `coin`)가 그대로 연동됩니다.

---

### AI 장애 및 주문 대사

대시보드에서 최근 자동 분석의 Flash·Pro 공급자와 Gemini·Ollama 연속 실패 횟수를 확인할 수 있습니다. 자동매수 사유에도 최근 분석 모드를 기록합니다. 상태와 연속 실패 횟수는 서버 재시작 시 초기화됩니다.

`.env`의 `AI_OUTAGE_BLOCK_MINUTES`는 기본값이 `0`입니다. 양수로 설정하면 Flash 또는 Pro 중 하나라도 퀀트 안전 모드를 해당 시간(분) 이상 유지할 때 신규 실전 자동매수를 보류합니다. 수동 주문과 매도는 이 설정의 영향을 받지 않습니다.

브로커 체결 수량이나 취소 결과가 미확정이면 `TIMEOUT_UNKNOWN`으로 남겨 대사합니다. 미확정 매수 금액은 주문 가능 금액에서 보수적으로 제외합니다. `order_intents.filled_qty`는 누적 체결 수량, `avg_fill_price`는 브로커 통화 기준 평균 체결가입니다. 기존 DB에는 시작 시 두 열이 추가됩니다.

## 5. 형상 관리 (Git) 및 보안 규칙

- 키움증권 및 토스증권 API Key, Secret, 계좌번호 및 Gemini API 키 등 모든 민감 정보는 `.env` 및 `config/broker_config.json`에만 저장되며 Git 추적에서 철저히 제외됩니다.
- 원격 저장소: `https://github.com/asura207/autoStockTrade.git`
- 로컬 마법사 실행 마커(`.setup_completed`) 및 임시 덤프 파일(`full_source*.md`)은 `.gitignore`에 등록되어 안전하게 보호됩니다.

---

## ⚖️ 6. 라이선스 및 법적 면책 조항 (Disclaimer)

### 라이선스 (License)
본 프로젝트는 **[Apache License 2.0](https://github.com/asura207/autoStockTrade/blob/main/LICENSE)**에 따라 배포됩니다.

```text
Copyright 2026 AutoStockTrader Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

### 법적 면책 조항 (Legal Disclaimer)
> ⚠️ **주의 및 고지**: **본 소프트웨어의 사용으로 발생하는 모든 투자 손실의 책임은 사용자 본인에게 있으며, 제작자는 투자 자문이나 수익을 보장하지 않습니다.**  
> 본 프로그램은 퀀트 알고리즘 연구 및 시스템 개발을 목적으로 제작된 오픈소스 소프트웨어입니다. 실제 금융 시장 매매 주문 집행 및 자금 운용에 따른 모든 법적, 금전적 위험 부담은 전적으로 사용자 본인에게 있습니다.
