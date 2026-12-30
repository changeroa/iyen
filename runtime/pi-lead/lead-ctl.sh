#!/bin/bash
# Stops and starts the pi lead in an hc terminal, from the checkout this file is in. `iyen lead` runs it.
#   lead-ctl.sh preflight   proves pi starts as the lead, beside the running one, on an empty inbox
#   lead-ctl.sh stop        ends whatever lead runs now, checks that it is gone and frees the name
#   lead-ctl.sh start       starts the pi lead and waits until it holds the lease
# LEAD_HOME and LEAD_NAME point it at a copy for a rehearsal. LEAD_NODE names another node.
set -euo pipefail
H=${LEAD_HOME:-$HOME}
NAME=${LEAD_NAME:-lead}
# The same choice as runtime/home.mjs.
if [ -n "${IYEN_HOME:-}" ]; then D=$IYEN_HOME; elif [ -f "$H/.iyen/.home" ]; then D=$H/.iyen; else D=$H/.dori; fi
CODE=$(cd "$(dirname "$0")" && pwd)
NODE=${LEAD_NODE:-/opt/homebrew/opt/node@24/bin/node}
[ -x "$NODE" ] || NODE=$(command -v node)
# An hc terminal has no node on its PATH, and pi starts through `env node`.
LEAD_PATH=$(dirname "$NODE"):$H/.local/bin:$H/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH

die() { echo "STOP: $*" >&2; exit 1; }
field() { hc get "$1" --json 2>/dev/null | jq -r "$2 // empty" 2>/dev/null || true; }
gone() { for _ in $(seq "$2"); do kill -0 "$1" 2>/dev/null || return 0; sleep 1; done; return 1; }

# The process that must end: the lease holder for pi, otherwise the program shown in the terminal.
lead_pid() {
  local pid
  pid=$(jq -r .pid "$2" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "$pid"; else field "$1" .foreground.pid; fi
}

stop() {
  local name=$1 lease=$2 pid top i
  [ "$(field "$name" .state)" = live ] || { hc rm "$name" >/dev/null 2>&1 || true; echo "NOTHING RUNNING as $name"; return; }
  pid=$(lead_pid "$name" "$lease"); top=$(field "$name" .pid)
  case $(ps -o comm= -p "$pid" 2>/dev/null) in *omo|*node|*pi) ;; *zsh|*bash|*sh) pid=;; *) die "$name runs $(ps -o comm= -p "$pid"), not a lead";; esac
  if [ -n "$pid" ]; then kill -TERM "$pid"; gone "$pid" 30 || die "$name: process $pid is still running"; fi
  # hc puts a shell in the place of a program that was ended; close it, or the name stays taken.
  for i in 1 2 3 4 5; do
    [ "$(field "$name" .state)" = live ] || break
    hc keep "$name" --off >/dev/null 2>&1 || true; hc kill "$name" >/dev/null 2>&1 || true; sleep 1
  done
  [ -z "$top" ] || gone "$top" 10 || die "$name: process $top is still running"
  hc rm "$name" >/dev/null 2>&1 || true
  [ -z "$(field "$name" .state)" ] || die "the name $name is still taken"
  echo "STOPPED $name"
}

start_pi() {
  local name=$1 config=$2 inbox=$3 lease=$3/lead-lease.json pid i
  hc run --bg --keep --no-parent --name "$name" --label role=lead --cwd "$D" -- \
    env -u DORI_LEAD_MODE HOME="$H" PATH="$LEAD_PATH" DORI_CONFIG="$config" DORI_INBOX_DIR="$inbox" "$NODE" "$CODE/start.ts" >/dev/null
  for i in $(seq 90); do
    pid=$(jq -r .pid "$lease" 2>/dev/null || true)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && [ -S "$inbox/lead.sock" ]; then echo "PI LEAD RUNNING as $name, pid $pid, $(field "$name" .address)"; return; fi
    if hc read "$name" 2>/dev/null | grep -q 'pi lead not started\|No such file'; then break; fi
    sleep 1
  done
  hc read "$name" 2>/dev/null | grep -v '^ *$' | tail -8 >&2
  return 1
}

case ${1:-} in
preflight)
  F=$D/state/pi-cutover/preflight; rm -rf "$F"; mkdir -p -m 700 "$F/inbox"; umask 077
  jq '. + {leadTransport:"pi"}' "$D/config.json" > "$F/config.json"
  if start_pi "$NAME-preflight" "$F/config.json" "$F/inbox"; then ok=1; else ok=; fi
  stop "$NAME-preflight" "$F/inbox/lead-lease.json" >/dev/null
  rm -rf "$F"; [ -n "$ok" ] || die "pi does not start from $CODE"
  echo PREFLIGHT_OK
  ;;
stop) stop "$NAME" "$D/state/unified-inbox/lead-lease.json" ;;
start)
  [ "$(jq -r .leadTransport "$D/config.json")" = pi ] || die "config.json does not say leadTransport pi"
  start_pi "$NAME" "$D/config.json" "$D/state/unified-inbox" || die "pi did not start; see the lines above"
  ;;
*) die "usage: lead-ctl.sh preflight | stop | start" ;;
esac
