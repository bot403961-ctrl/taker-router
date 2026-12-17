#!/usr/bin/env bash
# وكيل TAKER own Telegram bot (@TAKERAGTBot) long-poll loop.
set -uo pipefail
exec python3 ~/workspace/custom-connectors/custom.telegram-agent-bot/bin/agent_loop.py
