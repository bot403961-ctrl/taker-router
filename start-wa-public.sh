#!/usr/bin/env bash
# وكيل TAKER public WhatsApp bridge (separate number/session, watchdog).
set -uo pipefail
cd "$(dirname "$0")"
mkdir -p logs data/wa-public-private
chmod 700 data/wa-public-private 2>/dev/null || true
if [ -f logs/wa-public.watchdog.pid ] && kill -0 "$(cat logs/wa-public.watchdog.pid)" 2>/dev/null; then
  echo "wa-public watchdog already running pid $(cat logs/wa-public.watchdog.pid)"
  exit 0
fi
nohup bash scripts/watchdog.sh wa-public logs/wa-public.log -- node src/whatsapp-public.js >/dev/null 2>&1 &
echo $! > logs/wa-public.watchdog.pid
echo "wa-public watchdog started pid $!"
