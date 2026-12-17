#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p data logs
if [ -f logs/wa-loop.pid ] && kill -0 "$(cat logs/wa-loop.pid)" 2>/dev/null; then
  echo "wa-loop already running pid $(cat logs/wa-loop.pid)"; exit 0
fi
nohup node src/whatsapp-loop.js >> logs/wa-loop.log 2>&1 &
echo $! > logs/wa-loop.pid
sleep 2
echo "wa-loop running pid $(cat logs/wa-loop.pid)"
