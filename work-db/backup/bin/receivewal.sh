#!/usr/bin/env bash
# 서버의 변경 기록을 이어 받는다. 한 번 끊기면 끝나고, systemd가 다시 띄운다.
# 슬롯이 없거나 서버가 버렸으면(오래 꺼져 있었을 때) 새 슬롯, 새 묶음, 새 전체 백업을 만든다.
. "$(dirname "$0")/common.sh"
exec 8>"$WORK_DB_DIR/.receive.lock"; flock -n 8 || die "이미 받고 있어요"

# 붙지 못하면 여기서 끝난다. "못 붙음"을 "슬롯을 잃음"으로 보지 않는다.
walcmd() { psql "$repl dbname=postgres replication=true" -XAtqw -v ON_ERROR_STOP=1 -c "$1"; }
sysid=$(walcmd 'IDENTIFY_SYSTEM' | cut -d'|' -f1)
slot=$(walcmd "READ_REPLICATION_SLOT $WORK_DB_SLOT")        # 종류|남은 시작점|타임라인. 없으면 모두 빈칸, 버려졌으면 시작점만 빈칸
[ -n "$sysid" ] && [ -n "$slot" ] || die "서버 답을 읽지 못했어요"
IFS='|' read -r type restart _ <<< "$slot"

why=
if [ -z "$type" ]; then why='서버에 슬롯이 없음'
elif [ -z "$restart" ]; then why='서버가 슬롯을 버림(오래 끊겨 상한을 넘음)'
elif [ ! -d "$current/wal" ]; then why='이 기기에 받던 묶음이 없음'
elif [ "$(cat "$current/system_id")" != "$sysid" ]; then why='서버의 DB가 바뀜'; fi
if [ -n "$why" ]; then
  log "새 묶음을 시작해요: $why"
  chain=chains/$(date -u +%Y%m%dT%H%M%SZ)
  rm -f "$current"        # 여기서 죽어도 다음번에 "받던 묶음이 없음"으로 처음부터 다시 한다. 옛 묶음에 빈틈을 이어 붙이지 않는다
  [ -z "$type" ] || walcmd "DROP_REPLICATION_SLOT $WORK_DB_SLOT"
  walcmd "CREATE_REPLICATION_SLOT $WORK_DB_SLOT PHYSICAL RESERVE_WAL" >/dev/null
  mkdir -p "$WORK_DB_DIR/$chain/wal" "$WORK_DB_DIR/$chain/base"
  echo "$sysid" > "$WORK_DB_DIR/$chain/system_id"; echo "$why" > "$WORK_DB_DIR/$chain/why"
  ln -sfn "$chain" "$current.new"; mv -T "$current.new" "$current"
fi

# 이 묶음에 전체 백업이 하나도 없으면 될 때까지 받는다. 그래야 되살릴 수 있다.
if [ -z "$(bases "$current")" ]; then ( until "$here/basebackup.sh"; do sleep "${WORK_DB_RETRY:-300}"; done ) 8>&- & fi
pg_receivewal -d "$repl" -w -D "$(readlink -f "$current")/wal" -S "$WORK_DB_SLOT" --synchronous --no-loop -s 10 8>&- &
wait $!
