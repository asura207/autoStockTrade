#!/usr/bin/env bash
# ========================================================
# KIS AutoStockTrader - 백엔드(8100) & 프론트엔드(9900) 원클릭 구동 스크립트
# ========================================================
set -e

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_ROOT"

export PATH="$HOME/.local/bin:$HOME/bin:$PATH"

# .env 로드
if [ -f .env ]; then
    set -a
    source .env
    set +a
fi

BACKEND_PORT="${PORT:-8100}"
BACKEND_HOST="${BACKEND_HOST:-127.0.0.1}"
FRONTEND_PORT="${FRONTEND_PORT:-9900}"
FRONTEND_HOST="${FRONTEND_HOST:-127.0.0.1}"

mkdir -p logs data config
chmod 700 config data logs 2>/dev/null || true
chmod 600 .env .env.* config/*.json config/.*.json data/*.db* logs/*.log logs/*.log_* 2>/dev/null || true

# 기동 전 전일/과거 로그 일자별 분할(*.log_yyyymmdd) 및 7일 경과 로그 정리
node "$PROJECT_ROOT/scripts/rotate_logs.mjs" 2>/dev/null || true

echo "========================================================"
echo "🚀 키움(시세) ⨉ 토스(매매) AI 퀀트 자동매매 시스템 구동 시작"
echo "========================================================"
echo "• 시세/조회 엔진 : 키움증권 Open API"
echo "• 주문/매매 엔진 : 토스증권 Open API"
echo "• 백엔드 바인딩  : ${BACKEND_HOST}:${BACKEND_PORT} (외부 직접 노출 차단)"
echo "• 프론트엔드 포트: ${FRONTEND_HOST}:${FRONTEND_PORT} (정적 frontend/dist 서빙)"
echo "• 저장소 경로    : $PROJECT_ROOT"
echo "========================================================"

# 기존 구동 중인 프로세스 정리 (Vite 개발 서버 잔여 프로세스 포함)
"$PROJECT_ROOT/stop_services.sh" >/dev/null 2>&1 || true
sleep 1

# 프론트엔드 정적 빌드(frontend/dist) 확인 및 최신 빌드 보장
if [ ! -f "$PROJECT_ROOT/frontend/dist/index.html" ] || [ "${1:-}" = "--build" ]; then
    echo "[0/3] 프론트엔드 정적 번들(frontend/dist) 프로덕션 빌드 수행 중..."
    (cd "$PROJECT_ROOT/frontend" && npm run build >/dev/null 2>&1)
fi

# 1. 백엔드 실행 (127.0.0.1 로컬 전용 바인딩, setsid 분리 세션)
echo "[1/3] 백엔드 Node.js 서버 기동 (${BACKEND_HOST}:${BACKEND_PORT})..."
LOG_FILE="$PROJECT_ROOT/logs/backend.log" BACKEND_HOST="$BACKEND_HOST" setsid node backend/node_server.mjs </dev/null >> logs/backend.log 2>&1 &
BACKEND_PID=$!
echo "$BACKEND_PID" > logs/.backend.pid
echo "  -> 백엔드 PID: $BACKEND_PID (로그: logs/backend.log)"

# 2. 프론트엔드 정적 서빙 & API 리버스 프록시 서버 실행 (Vite Dev Server 0.0.0.0 노출 원천 차단)
echo "[2/3] 프론트엔드 프로덕션 정적 서버(frontend/dist) 기동 (Port: $FRONTEND_PORT)..."
LOG_FILE="$PROJECT_ROOT/logs/frontend.log" FRONTEND_HOST="$FRONTEND_HOST" FRONTEND_PORT="$FRONTEND_PORT" BACKEND_HOST="$BACKEND_HOST" PORT="$BACKEND_PORT" \
    setsid node scripts/frontend_server.mjs </dev/null >> logs/frontend.log 2>&1 &
FRONTEND_PID=$!
echo "$FRONTEND_PID" > logs/.frontend.pid
echo "  -> 프론트엔드 정적 서버 PID: $FRONTEND_PID (로그: logs/frontend.log)"

# 3. 비동기 거시 LLM 리스크 관리자 워커 기동 (1시간 주기 / 하루 5~7회, Gemini Free Tier 429 원천 차단)
echo "[3/3] 거시 LLM 리스크 관리자 워커 기동 (backend/python/llm_filter_worker.py)..."
LOG_FILE="$PROJECT_ROOT/logs/llm_filter.log" setsid python3 backend/python/llm_filter_worker.py </dev/null >> logs/llm_filter.log 2>&1 &
LLM_WORKER_PID=$!
echo "$LLM_WORKER_PID" > logs/.llm_filter.pid
echo "  -> LLM 리스크 워커 PID: $LLM_WORKER_PID (로그: logs/llm_filter.log)"

# 4. 헬스체크
echo ""
echo "[4/4] 서비스 헬스체크 대기 중 (최대 10초)..."
BACKEND_OK=0
for i in {1..20}; do
    if curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$BACKEND_PORT/api/health" 2>/dev/null | grep -q "200"; then
        BACKEND_OK=1
        break
    fi
    sleep 0.5
done

FRONTEND_OK=0
for i in {1..20}; do
    if curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$FRONTEND_PORT" 2>/dev/null | grep -q "200"; then
        FRONTEND_OK=1
        break
    fi
    sleep 0.5
done

LAN_IP=$(hostname -I 2>/dev/null | awk '{print $1}' || echo "127.0.0.1")

echo ""
if [ "$BACKEND_OK" -eq 1 ] && [ "$FRONTEND_OK" -eq 1 ]; then
    echo "========================================================"
    echo "✅ 키움(시세) ⨉ 토스(매매) AI 퀀트 시스템이 가동되었습니다!"
    echo "========================================================"
    echo "• 로컬 웹 접속      : http://127.0.0.1:$FRONTEND_PORT"
    echo "• 사내 LAN 웹 접속  : http://$LAN_IP:$FRONTEND_PORT"
    echo "• 백엔드 REST/SSE   : http://127.0.0.1:$BACKEND_PORT"
    echo "• 게이트 입장 코드  : 초기 기본값 coin (설정 탭 또는 .env에서 변경 가능)"
    echo "--------------------------------------------------------"
    echo "• 외부 접속 (Cloudflare Tunnel):"
    echo "  cloudflared tunnel --url http://127.0.0.1:$FRONTEND_PORT"
    echo "========================================================"
else
    echo "⚠️ 일부 서비스 시작 대기 중입니다. logs/backend.log 및 logs/frontend.log를 확인해주세요."
fi
