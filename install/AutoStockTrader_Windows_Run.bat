@echo off
chcp 65001 >nul
title AutoStockTrader - Docker 원클릭 실행 런처 (Windows)

setlocal enabledelayedexpansion
set "INSTALL_DIR=%~dp0"
cd /d "%INSTALL_DIR%"

:: 1. Docker 확인
where docker >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [오류] Docker Desktop이 설치되어 있지 않습니다.
    echo https://www.docker.com/products/docker-desktop/ 에서 Docker Desktop을 먼저 설치해주세요.
    start https://www.docker.com/products/docker-desktop/
    pause
    exit /b 1
)

docker info >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [오류] Docker Desktop이 실행 중이지 않습니다.
    echo Docker Desktop을 먼저 실행한 뒤 이 런처를 다시 실행해주세요.
    pause
    exit /b 1
)

:: --reset 옵션: Docker 컨테이너·DB 볼륨·API 설정 초기화
if "%~1"=="--reset" (
    echo ========================================================
    echo  🧹 AutoStockTrader Docker 상태 및 설정 초기화를 수행합니다...
    echo ========================================================
    docker compose down -v --remove-orphans
    if exist ".env" del /f /q ".env"
    if exist ".setup_completed" del /f /q ".setup_completed"
    if exist "app\.env" del /f /q "app\.env"
    if exist "app\.setup_completed" del /f /q "app\.setup_completed"
    if exist "app\config\broker_config.json" del /f /q "app\config\broker_config.json"
    if exist "app\config\kis_config.json" del /f /q "app\config\kis_config.json"
    if exist "app\config\stock_config.json" del /f /q "app\config\stock_config.json"
    if exist "app\config\.setup_completed" del /f /q "app\config\.setup_completed"
    if exist "app\config\.toss_token.json" del /f /q "app\config\.toss_token.json"
    echo  ✅ 컨테이너, PostgreSQL 볼륨(pg_data), API 설정이 초기 상태로 리셋되었습니다.
    echo.
)

echo ========================================================
echo  🐳 AutoStockTrader Docker 원클릭 실행 런처 (Windows)
echo ========================================================
echo  • 설치 경로   : %INSTALL_DIR%
echo  • 구성 서비스 : PostgreSQL 16 + Backend(8100) + LLM Worker + Frontend
echo ========================================================

:: 2. 초기 디렉터리 및 Step-by-Step 인프라(.env) 준비
if not exist "app\data" mkdir "app\data"
if not exist "app\logs" mkdir "app\logs"
if not exist "app\config" mkdir "app\config"

set "FIRST_RUN=0"
if not exist "app\config\.setup_completed" set "FIRST_RUN=1"

if not exist ".env" (
    set "FIRST_RUN=1"
    set "CHOSEN_PORT=19900"
    set "CHOSEN_PG_PASS="
    for /f %%G in ('powershell.exe -NoProfile -Command "$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [BitConverter]::ToString($b).Replace([string][char]45,[string]::Empty)"') do set "CHOSEN_PG_PASS=%%G"
    if not defined CHOSEN_PG_PASS exit /b 1

    echo.
    echo  🪄 [최초 실행 감지] Docker 인프라 기본 구성을 단계별로 확인합니다.
    echo     (증권사 API 키·보안 패스코드·예산은 기동 직후 열리는 웹 5단계 마법사에서 설정합니다)
    echo.
    set /p "INPUT_PORT=  [Step 1/2] 웹 대시보드 접속 포트 [Enter 시 기본값 19900]: "
    if not "!INPUT_PORT!"=="" set "CHOSEN_PORT=!INPUT_PORT!"

    set /p "INPUT_PG_PASS=  [Step 2/2] 내장 PostgreSQL 16 DB 비밀번호 [Enter 시 난수 자동 생성]: "
    if not "!INPUT_PG_PASS!"=="" set "CHOSEN_PG_PASS=!INPUT_PG_PASS!"

    (
        echo # AutoStockTrader Docker Compose 환경 설정
        echo PORT=8100
        echo FRONTEND_PORT=!CHOSEN_PORT!
        echo USE_POSTGRES=true
        echo DB_MODE=POSTGRESQL
        echo LOCATION=local
        echo LOCAL_PG_HOST=postgres
        echo LOCAL_PG_PORT=5432
        echo LOCAL_PG_DATABASE=stock
        echo LOCAL_PG_USER=stock_trader
        echo LOCAL_PG_PASSWORD=!CHOSEN_PG_PASS!
        echo GEMINI_API_KEY=
        echo USE_LOCAL_OLLAMA_NEWS=
        echo OLLAMA_BASE_URL=
        echo OLLAMA_NEWS_MODEL=
        echo OLLAMA_TIMEOUT_MS=
        echo OLLAMA_KEEP_ALIVE=
        echo BACKUP_LLM_PROVIDER=
        echo BACKUP_LLM_BASE_URL=
        echo BACKUP_LLM_API_KEY=
        echo BACKUP_LLM_MODEL=
        echo TELEGRAM_BOT_TOKEN=
        echo TELEGRAM_CHAT_ID=
        echo DISCORD_WEBHOOK_URL=
    ) > ".env"
    echo  • 클린 초기 .env 구성을 생성했습니다. (포트: !CHOSEN_PORT!)
)

set "FRONTEND_PORT=19900"
for /f "usebackq tokens=1,2 delims==" %%A in (".env") do (
    if "%%A"=="FRONTEND_PORT" set "FRONTEND_PORT=%%B"
)

:: 3. Docker 이미지 빌드 및 기동
echo.
echo [1/2] Docker 이미지 빌드 및 컨테이너 기동 중...
docker compose up -d --build
if %ERRORLEVEL% neq 0 (
    echo [오류] Docker Compose 실행에 실패했습니다. 위 오류 메시지를 확인해주세요.
    pause
    exit /b 1
)

echo.
echo [2/2] 서비스 초기화 대기 중...
timeout /t 5 /nobreak >nul

echo ========================================================
echo  ✅ AutoStockTrader Docker 스택이 가동되었습니다!
echo ========================================================
echo  • 웹 대시보드 접속 : http://127.0.0.1:%FRONTEND_PORT%
echo  • 내장 데이터베이스: PostgreSQL 16 (autostocktrader-postgres)
if "%FIRST_RUN%"=="1" (
    echo  --------------------------------------------------------
    echo  🪄 [최초 실행 온보딩 안내]
    echo     열리는 웹 브라우저에서 5단계 Step-by-Step 초기 설정 마법사를 완료해주세요.
    echo     1.모드 선택 -^> 2.보안 패스코드 -^> 3.키움/토스 API -^> 4.AI/알림 -^> 5.예산 설정
)
echo  --------------------------------------------------------
echo  • 안전 종료        : AutoStockTrader_Windows_Stop.bat 실행
echo  • 완전 초기화      : AutoStockTrader_Windows_Run.bat --reset
echo ========================================================
echo.
start http://127.0.0.1:%FRONTEND_PORT%
pause
