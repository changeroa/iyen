#!/bin/bash
# The stop and start of the machine's lead script, which is not in this repository, for a test home.
set -euo pipefail
name=${LEAD_NAME:-lead}
lease=$HOME/.dori/state/unified-inbox/lead-lease.json
code=$(cd "$(dirname "$0")/../.." && pwd)
state() { hc get "$name" --json 2>/dev/null | jq -r '.state // empty' || true; }
holder() {
  local pid
  pid=$(jq -r .pid "$lease" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "$pid"; fi
}

case $1 in
stop)
  # As the machine's script does: without a live terminal of that name it does not look for the lease's process.
  if [ "$(state)" != live ]; then echo "NOTHING RUNNING as $name"; exit 0; fi
  pid=$(holder)
  if [ -n "$pid" ]; then
    kill -TERM "$pid"
    for _ in $(seq 30); do [ -n "$(holder)" ] || break; sleep 0.1; done
    [ -z "$(holder)" ] || { echo "STOP: process $pid is still running" >&2; exit 1; }
  fi
  if [ -e "$HOME/stop-fails" ]; then rm "$HOME/stop-fails"; exit 1; fi
  for _ in $(seq 50); do
    [ "$(state)" = live ] || break
    hc keep "$name" --off >/dev/null 2>&1 || true
    hc kill "$name" >/dev/null 2>&1 || true
    sleep 0.1
  done
  hc rm "$name" >/dev/null 2>&1 || true
  [ -z "$(state)" ]
  ;;
start)
  hc run --bg --keep --no-parent --name lead --label role=lead --cwd "$HOME" -- \
    env HOME="$HOME" PATH="$PATH" node "$code/pi-lead/start.ts" >/dev/null
  for _ in $(seq 300); do
    if [ -n "$(holder)" ] && [ -S "$(dirname "$lease")/lead.sock" ]; then exit 0; fi
    if hc read lead 2>/dev/null | grep -q 'pi lead not started'; then exit 1; fi
    sleep 0.1
  done
  exit 1
  ;;
esac
