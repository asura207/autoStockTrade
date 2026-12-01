#!/usr/bin/env bash
# ==============================================================================
# 호스트 일일 보안 점검 요약 리포트 생성기 (root 실행 -> asura 읽기 전용 출력)
# 출력 경로: /var/log/host_security_report.txt (0640 root:asura)
# ==============================================================================
set -euo pipefail

REPORT_FILE="/var/log/host_security_report.txt"
TMP_FILE="$(mktemp /var/log/host_security_report.XXXXXX)"
trap 'rm -f "$TMP_FILE"' EXIT

umask 027

{
  echo "========================================================================"
  echo "Host Security Summary Report"
  echo "Generated: $(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo "Host: $(hostname -f 2>/dev/null || hostname)"
  echo "========================================================================"
  echo ""

  echo "[1] Failed SSH Login Attempts (lastb -n 30)"
  if command -v lastb >/dev/null 2>&1; then
    lastb -n 30 2>&1 || true
  else
    echo "lastb command not available"
  fi
  echo ""

  echo "[2] Top Failed Login Source IPs (lastb summary)"
  if command -v lastb >/dev/null 2>&1; then
    lastb -i 2>/dev/null | awk 'NR>0 && $3 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ {print $3}' | sort | uniq -c | sort -nr | head -n 20 || true
  fi
  echo ""

  echo "[3] Recent Successful Logins (last -n 20)"
  last -n 20 2>&1 || true
  echo ""

  echo "[4] Recent SSH / Sudo Auth Events (/var/log/secure)"
  if [ -r /var/log/secure ]; then
    grep -E "Accepted|Failed|Invalid user|sudo:" /var/log/secure | tail -n 40 || true
  else
    echo "/var/log/secure not readable"
  fi
  echo ""

  echo "[5] Firewall Rules (firewall-cmd --list-all)"
  if command -v firewall-cmd >/dev/null 2>&1; then
    firewall-cmd --list-all 2>&1 || true
  else
    echo "firewall-cmd not available"
  fi
  echo ""

  echo "[6] Listening TCP/UDP Sockets (ss -tulnp)"
  ss -tulnp 2>&1 || true
  echo ""

  echo "[7] PostgreSQL pg_hba.conf Active Rules"
  if [ -r /var/lib/pgsql/data/pg_hba.conf ]; then
    grep -vE '^\s*#|^\s*$' /var/lib/pgsql/data/pg_hba.conf || true
  else
    echo "/var/lib/pgsql/data/pg_hba.conf not found or unreadable"
  fi
  echo ""

  echo "[8] System Cron Spool Directory (/var/spool/cron)"
  ls -la /var/spool/cron/ 2>&1 || true
  echo ""

  echo "[9] Nginx Suspicious / Error HTTP Status Summary (401/403/404/429/444/5xx)"
  shopt -s nullglob
  NGINX_LOGS=(/var/log/nginx/*_access.log)
  if [ ${#NGINX_LOGS[@]} -gt 0 ]; then
    for logf in "${NGINX_LOGS[@]}"; do
      echo "--- $logf ---"
      awk '{
        ip=$1;
        status="";
        for (i=1; i<=NF; i++) {
          if ($i ~ /^HTTP\/[0-9.]+"$/) { status=$(i+1); break; }
        }
        if (status ~ /^(401|403|404|429|444|5[0-9][0-9])$/) {
          counts[ip " " status]++;
        }
      }
      END {
        for (k in counts) printf "%6d %s\n", counts[k], k;
      }' "$logf" | sort -nr | head -n 20 || true
    done
  else
    echo "No Nginx proxy access logs found yet"
  fi
  shopt -u nullglob
  echo ""
  echo "=== End of Report ==="
} > "$TMP_FILE"

chown root:asura "$TMP_FILE"
chmod 0640 "$TMP_FILE"
mv -f "$TMP_FILE" "$REPORT_FILE"
trap - EXIT
