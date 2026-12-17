#!/usr/bin/env bash
# Start TAKER Router under the watchdog (restart-on-crash, backoff <= 60s).
# logs/router.pid = watchdog pid (kill it to stop router + watchdog).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p data computer logs
if [ -f logs/router.pid ] && kill -0 "$(cat logs/router.pid)" 2>/dev/null; then
  echo "already running pid $(cat logs/router.pid)"; exit 0
fi
nohup bash scripts/watchdog.sh router logs/router.log -- node src/server.js >> logs/watchdog-router.log 2>&1 &
echo $! > logs/router.pid
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS -m 5 "http://127.0.0.1:${PORT:-8787}/health" >/dev/null 2>&1; then
    curl -fsS -m 5 "http://127.0.0.1:${PORT:-8787}/health"; echo
    echo "taker-router running (watchdog pid $(cat logs/router.pid))"
    exit 0
  fi
  sleep 1
done
echo "health check failed; see logs/router.log"; exit 1
