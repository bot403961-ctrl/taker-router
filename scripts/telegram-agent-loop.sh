#!/usr/bin/env bash
# وكيل TAKER Telegram agent fast poller: runs the support-bot auto_reply
# (agent mode + support + phone verification) every few seconds so agent
# replies on Telegram are near-instant. auto_reply.py holds an flock, so the
# 2-minute cron and this loop never answer the same update twice.
set -uo pipefail
while true; do
  python3 ~/workspace/custom-connectors/custom.telegram-support-bot/bin/auto_reply.py || true
  sleep 3
done
