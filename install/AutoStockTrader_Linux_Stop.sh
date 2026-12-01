#!/usr/bin/env bash
# ========================================================
# AutoStockTrader - Docker 서비스 안전 종료 스크립트 (Linux)
# ========================================================
set -e

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$INSTALL_DIR"

echo "========================================================"
echo "🛑 AutoStockTrader Docker 스택 안전 종료 중..."
echo "========================================================"

if docker compose version >/dev/null 2>&1; then
    docker compose down
elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose down
else
    echo "❌ Docker Compose를 찾을 수 없습니다."
    exit 1
fi

echo "========================================================"
echo "✅ 모든 컨테이너(PostgreSQL, Backend, LLM Worker, Frontend)가 안전하게 종료되었습니다."
echo "   (DB 데이터 볼륨 pg_data 및 app/config, app/logs는 보존됩니다)"
echo "========================================================"
