#!/usr/bin/env bash
# ========================================================
# AutoStockTrader - Docker 원클릭 빌드 & 실행 런처 (Linux)
# (PostgreSQL 16 DB + Backend + LLM Worker + Frontend 통합)
# 옵션:
#   ./AutoStockTrader_Linux_Run.sh          : 실행 (최초 실행 시 단계별 초기 설정 안내)
#   ./AutoStockTrader_Linux_Run.sh --reset  : 컨테이너·DB 볼륨·설정 완전 초기화 후 재시작
# ========================================================
set -e

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$INSTALL_DIR"

chmod +x "$INSTALL_DIR"/*.sh 2>/dev/null || true

# 1. Docker / Docker Compose 확인
if ! command -v docker >/dev/null 2>&1; then
    echo "❌ Docker가 설치되어 있지 않습니다."
    echo "   https://docs.docker.com/engine/install/ 에서 Docker를 먼저 설치해주세요."
    exit 1
fi

if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD="docker-compose"
else
    echo "❌ Docker Compose가 설치되어 있지 않습니다."
    exit 1
fi

if ! docker info >/dev/null 2>&1; then
    echo "❌ Docker 데몬이 실행 중이지 않거나 권한이 없습니다."
    echo "   sudo systemctl start docker 실행 후 다시 시도해주세요."
    exit 1
fi

# --reset 옵션: Docker 상태·볼륨·설정 완전 초기화
if [ "${1:-}" = "--reset" ]; then
    echo "========================================================"
    echo "🧹 AutoStockTrader Docker 상태 및 설정 초기화를 수행합니다..."
    echo "========================================================"
    $COMPOSE_CMD down -v --remove-orphans || true
    rm -f .env .setup_completed app/.env app/.setup_completed
    rm -f app/config/broker_config.json app/config/kis_config.json app/config/stock_config.json app/config/.setup_completed app/config/.toss_token.json
    rm -rf app/data/* app/logs/*
    mkdir -p app/data app/logs app/config
    touch app/data/.gitkeep app/logs/.gitkeep
    echo "✅ 컨테이너, PostgreSQL 볼륨(pg_data), API 키 설정이 모두 초기 상태로 리셋되었습니다."
    echo ""
fi

echo "========================================================"
echo "🐳 AutoStockTrader Docker 원클릭 실행 런처 (Linux)"
echo "========================================================"
echo "• 설치 경로   : $INSTALL_DIR"
echo "• 구성 서비스 : PostgreSQL 16 + Backend(8100) + LLM Worker + Frontend"
echo "========================================================"

mkdir -p app/data app/logs app/config

# 2. 최초 실행 감지 시 인프라 기본 정보(.env) Step-by-Step 구성
FIRST_RUN=0
if [ ! -f "app/config/.setup_completed" ]; then
    FIRST_RUN=1
fi

if [ ! -f ".env" ]; then
    FIRST_RUN=1
    DEFAULT_PORT="19900"
    RAND_PG_PASS="$(tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c 20 || date +%s)"
    [ -z "$RAND_PG_PASS" ] && RAND_PG_PASS="autostock_pg_pass"

    CHOSEN_PORT="$DEFAULT_PORT"
    CHOSEN_PG_PASS="$RAND_PG_PASS"

    if [ -t 0 ]; then
        echo ""
        echo "🪄 [최초 실행 감지] Docker 인프라 기본 구성을 단계별로 확인합니다."
        echo "   (증권사 API 키·보안 패스코드·예산은 기동 직후 열리는 웹 5단계 마법사에서 설정합니다)"
        echo ""
        read -r -p "  [Step 1/2] 웹 대시보드 접속 포트 [기본값: ${DEFAULT_PORT}]: " INPUT_PORT
        if [[ "$INPUT_PORT" =~ ^[0-9]{2,5}$ ]]; then
            CHOSEN_PORT="$INPUT_PORT"
        fi
        read -r -s -p "  [Step 2/2] 내장 PostgreSQL 16 DB 비밀번호 [Enter 시 난수 자동 생성]: " INPUT_PG_PASS
        echo ""
        if [ -n "$INPUT_PG_PASS" ]; then
            CHOSEN_PG_PASS="$INPUT_PG_PASS"
        fi
    fi

    cat > .env <<EOF
# AutoStockTrader Docker Compose 환경 설정 (자동 생성)
PORT=8100
FRONTEND_PORT=${CHOSEN_PORT}

USE_POSTGRES=true
DB_MODE=POSTGRESQL
LOCATION=local
LOCAL_PG_HOST=postgres
LOCAL_PG_PORT=5432
LOCAL_PG_DATABASE=stock
LOCAL_PG_USER=stock_trader
LOCAL_PG_PASSWORD=${CHOSEN_PG_PASS}

GEMINI_API_KEY=
USE_LOCAL_OLLAMA_NEWS=
OLLAMA_BASE_URL=
OLLAMA_NEWS_MODEL=
OLLAMA_TIMEOUT_MS=
OLLAMA_KEEP_ALIVE=
BACKUP_LLM_PROVIDER=
BACKUP_LLM_BASE_URL=
BACKUP_LLM_API_KEY=
BACKUP_LLM_MODEL=
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
DISCORD_WEBHOOK_URL=
EOF
    chmod 600 .env 2>/dev/null || true
    echo "• 클린 초기 .env 구성을 생성했습니다. (포트: ${CHOSEN_PORT})"
fi

# .env에서 FRONTEND_PORT 읽기
FRONTEND_PORT=19900
if [ -f ".env" ]; then
    ENV_PORT=$(grep -E '^FRONTEND_PORT=' .env | tail -n 1 | cut -d'=' -f2 | tr -d '[:space:]')
    if [ -n "$ENV_PORT" ]; then
        FRONTEND_PORT="$ENV_PORT"
    fi
fi

# 3. Docker 이미지 빌드 및 컨테이너 기동 (PostgreSQL 16 포함)
echo ""
echo "[1/2] Docker 이미지 빌드 및 컨테이너 기동 중..."
$COMPOSE_CMD up -d --build

# 4. 헬스체크 대기
echo ""
echo "[2/2] 서비스 헬스체크 대기 중 (최대 40초)..."
READY=0
for i in {1..40}; do
    if curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${FRONTEND_PORT}/api/health" 2>/dev/null | grep -q "200"; then
        READY=1
        break
    fi
    sleep 1
done

LAN_IP=$(hostname -I 2>/dev/null | awk '{print $1}' || echo "127.0.0.1")

echo ""
echo "========================================================"
if [ "$READY" -eq 1 ]; then
    echo "✅ AutoStockTrader Docker 스택이 정상 가동되었습니다!"
else
    echo "⚠️ 컨테이너가 기동 중입니다. '$COMPOSE_CMD logs -f'로 상태를 확인해주세요."
fi
echo "========================================================"
echo "• 로컬 대시보드 접속 : http://127.0.0.1:${FRONTEND_PORT}"
echo "• LAN 네트워크 접속  : http://${LAN_IP}:${FRONTEND_PORT}"
echo "• 내장 데이터베이스  : PostgreSQL 16 (autostocktrader-postgres)"
if [ "$FIRST_RUN" -eq 1 ]; then
    echo "--------------------------------------------------------"
    echo "🪄 [최초 실행 온보딩 안내]"
    echo "   웹 브라우저 접속 시 5단계 Step-by-Step 초기 설정 마법사가 표시됩니다."
    echo "   (1.모드 선택 → 2.보안 패스코드 → 3.키움/토스 API → 4.AI/알림 → 5.예산 설정)"
fi
echo "--------------------------------------------------------"
echo "• 로그 확인 명령어   : $COMPOSE_CMD logs -f"
echo "• 안전 종료 명령어   : ./AutoStockTrader_Linux_Stop.sh"
echo "• 완전 초기화 재시작 : ./AutoStockTrader_Linux_Run.sh --reset"
echo "========================================================"

if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "http://127.0.0.1:${FRONTEND_PORT}" >/dev/null 2>&1 || true
elif command -v sensible-browser >/dev/null 2>&1; then
    sensible-browser "http://127.0.0.1:${FRONTEND_PORT}" >/dev/null 2>&1 || true
fi
