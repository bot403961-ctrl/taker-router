#!/usr/bin/env bash
# watchdog.sh <name> <logfile> -- <command...>
# Restart-on-crash supervisor with exponential backoff (2s -> 60s max).
# Backoff resets after a run that stayed up >= 60s. Log rotated (one
# generation, <log>.1) when it passes 5 MiB before a (re)start.
# SIGTERM/SIGINT to the watchdog stops the child and exits (no restart).
set -uo pipefail
cd "$(dirname "$0")/.."

name="${1:?usage: watchdog.sh <name> <logfile> -- <command...>}"; shift
logfile="${1:?logfile required}"; shift
[ "${1:-}" = "--" ] && shift
[ $# -ge 1 ] || { echo "watchdog[$name]: no command" >&2; exit 2; }

mkdir -p "$(dirname "$logfile")" logs
delay=2
child=""
stopping=0

rotate_log() {
  if [ -f "$logfile" ]; then
    local size
    size=$(stat -c%s "$logfile" 2>/dev/null || stat -f%z "$logfile" 2>/dev/null || echo 0)
    if [ "$size" -gt 5242880 ]; then
      mv -f "$logfile" "$logfile.1"
    fi
  fi
}

stop_child() {
  stopping=1
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then
    kill -TERM "$child" 2>/dev/null || true
    # give it up to 5s to exit cleanly, then force
    for _ in 1 2 3 4 5; do
      kill -0 "$child" 2>/dev/null || break
      sleep 1
    done
    kill -KILL "$child" 2>/dev/null || true
  fi
  echo "$(date -Is) watchdog[$name] stopped" >> "$logfile"
  exit 0
}
trap stop_child TERM INT

while [ "$stopping" -eq 0 ]; do
  rotate_log
  started=$(date +%s)
  echo "$(date -Is) watchdog[$name] starting: $*" >> "$logfile"
  "$@" >> "$logfile" 2>&1 &
  child=$!
  echo "$child" > "logs/$name.child.pid"
  wait "$child"
  code=$?
  child=""
  [ "$stopping" -eq 1 ] && break
  ran=$(( $(date +%s) - started ))
  echo "$(date -Is) watchdog[$name] exited code=$code after ${ran}s; restarting in ${delay}s" >> "$logfile"
  if [ "$ran" -ge 60 ]; then delay=2; fi
  sleep "$delay" &
  wait $! || true
  [ "$stopping" -eq 1 ] && break
  delay=$(( delay * 2 ))
  [ "$delay" -gt 60 ] && delay=60
done
