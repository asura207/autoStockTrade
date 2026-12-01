@echo off
chcp 65001 >nul
title AutoStockTrader - Docker 서비스 안전 종료

set "INSTALL_DIR=%~dp0"
cd /d "%INSTALL_DIR%"

echo ========================================================
echo  🛑 AutoStockTrader Docker 스택 안전 종료 중...
echo ========================================================

docker compose down

echo ========================================================
echo  ✅ 모든 컨테이너가 안전하게 종료되었습니다.
echo     (PostgreSQL DB 볼륨 pg_data 및 설정 파일은 보존됩니다)
echo ========================================================
timeout /t 2 >nul
