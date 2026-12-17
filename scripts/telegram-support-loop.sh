#!/usr/bin/env bash
# Support bot fast poller: support + phone verification + invite requests.
# auto_reply.py holds an flock vs the 2-minute cron.
set -uo pipefail
while true; do
  python3 ~/workspace/custom-connectors/custom.telegram-support-bot/bin/auto_reply.py || true
  sleep 3
done
