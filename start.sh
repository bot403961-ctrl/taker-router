#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p data computer logs
if [ -f logs/router.pid ] && kill -0 "$(cat logs/router.pid)" 2>/dev/null; then
  echo "already running pid $(cat logs/router.pid)"; exit 0
fi
nohup node src/server.js >> logs/router.log 2>&1 &
echo $! > logs/router.pid
sleep 2
curl -fsS -m 10 "http://127.0.0.1:${PORT:-8787}/health" || { echo "health check failed; see logs/router.log"; exit 1; }
echo
echo "taker-router running pid $(cat logs/router.pid)"
