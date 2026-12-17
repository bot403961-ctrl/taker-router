#!/usr/bin/env bash
# Start the WhatsApp self-chat loop under the watchdog.
# logs/wa-loop.pid = watchdog pid (kill it to stop loop + watchdog).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p data logs
if [ -f logs/wa-loop.pid ] && kill -0 "$(cat logs/wa-loop.pid)" 2>/dev/null; then
  echo "wa-loop already running pid $(cat logs/wa-loop.pid)"; exit 0
fi
nohup bash scripts/watchdog.sh wa-loop logs/wa-loop.log -- node src/whatsapp-loop.js >> logs/watchdog-wa-loop.log 2>&1 &
echo $! > logs/wa-loop.pid
sleep 2
echo "wa-loop running (watchdog pid $(cat logs/wa-loop.pid))"
