#!/usr/bin/env bash
# status.sh — health snapshot: pid files, /health, /status, WA heartbeat.
set -uo pipefail
cd "$(dirname "$0")/.."
port="${PORT:-8787}"

check_pid() {
  local label="$1" file="$2"
  if [ -f "$file" ]; then
    local pid
    pid=$(cat "$file" 2>/dev/null || echo "")
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "$label: running (pid $pid)"
    else
      echo "$label: NOT running (stale pid file $file)"
    fi
  else
    echo "$label: no pid file ($file)"
  fi
}

check_pid "router watchdog" "logs/router.pid"
check_pid "router node    " "logs/router.child.pid"
check_pid "wa-loop watchdog" "logs/wa-loop.pid"
check_pid "wa-loop node    " "logs/wa-loop.child.pid"
echo

echo "== GET /health =="
curl -fsS -m 10 "http://127.0.0.1:${port}/health" || echo "health check FAILED (router down?)"
echo
echo "== GET /status =="
if command -v python3 >/dev/null 2>&1; then
  curl -fsS -m 10 "http://127.0.0.1:${port}/status" | python3 -m json.tool || echo "status check FAILED"
else
  curl -fsS -m 10 "http://127.0.0.1:${port}/status" || echo "status check FAILED"
fi
echo
echo "== WhatsApp heartbeat =="
if [ -f logs/wa-heartbeat.json ]; then
  cat logs/wa-heartbeat.json; echo
  now=$(date +%s)
  mtime=$(stat -c%Y logs/wa-heartbeat.json 2>/dev/null || stat -f%m logs/wa-heartbeat.json 2>/dev/null || echo "$now")
  echo "heartbeat file age: $(( now - mtime ))s (alive if < 90s)"
else
  echo "no logs/wa-heartbeat.json yet (wa-loop not started with heartbeat build)"
fi
echo
echo "== last log lines =="
for f in logs/router.log logs/wa-loop.log; do
  echo "-- $f"
  [ -f "$f" ] && tail -n 5 "$f" || echo "(missing)"
done
