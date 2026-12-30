#!/usr/bin/env bash
# 전체 백업에 변경 기록을 얹어 이 기기의 임시 DB로 되살린다. 서버는 건드리지 않는다.
# 쓰는 법: restore.sh --out <빈 폴더> [--base <전체 백업 폴더>] [--until-name <지점>] [--until-time '<시각>']
#   지점도 시각도 없으면 받아 둔 끝까지. --base가 없으면 지금 묶음의 가장 새 백업(--until-time이면 그 앞의 가장 새 백업).
# 되살린 DB는 <폴더>/sock의 유닉스 소켓으로만 열리고, 켜진 채로 끝난다. 끄기: restore.sh --stop <폴더>
. "$(dirname "$0")/common.sh"
out='' base='' name='' time=''
while [ $# -gt 0 ]; do case $1 in
  --stop) pg_ctl -D "$2/data" -m fast -w stop >/dev/null; rm -rf "$(readlink "$2/sock")" "$2/sock"; exit ;;
  --out) out=$2 ;; --base) base=$2 ;; --until-name) name=$2 ;; --until-time) time=$2 ;; *) die "모르는 인자: $1" ;; esac; shift 2; done
[ -n "$out" ] || die '--out이 필요해요'
[ -z "$name" ] || [ -z "$time" ] || die '지점과 시각은 하나만 적어 주세요'
[[ "$name" =~ ^[a-z0-9-]*$ ]] || die '지점 이름이 틀렸어요'
[ -z "$(ls -A "$out" 2>/dev/null)" ] || die "비어 있지 않아요: $out"
if [ -z "$base" ]; then
  if [ -n "$time" ]; then time=$(date -u -d "$time" '+%Y-%m-%d %H:%M:%S.%6N+00'); before=$(date -u -d "$time" +%Y%m%dT%H%M%SZ)   # 이름은 시작 시각이다
    for c in "$WORK_DB_DIR"/chains/*/; do for b in $(bases "${c%/}"); do if [[ "${b##*/}" < "$before" ]]; then base=$b; fi; done; done
  else base=$(bases "$(readlink -e "$current")" | tail -1); fi
elif [ -n "$time" ]; then time=$(date -u -d "$time" '+%Y-%m-%d %H:%M:%S.%6N+00'); fi
[ -n "$base" ] && [ -f "$base/backup_label" ] || die '쓸 전체 백업이 없어요'
base=$(readlink -e "$base"); wal=$(readlink -e "$base/../../wal")
mkdir -p "$out"; out=$(readlink -e "$out"); start=$(date +%s%N)
cp -a --reflink=auto "$base" "$out/data"
sock=$(mktemp -d /tmp/work-db.XXXXXX); ln -s "$sock" "$out/sock"          # 소켓 경로는 100자쯤이 한계라 짧은 곳에 둔다
printf '#!/bin/sh\n# 받는 중이던 마지막 조각은 .partial로 남아 있다\n[ -f "%s/$1" ] && exec cp "%s/$1" "$2"\nexec cp "%s/$1.partial" "$2" 2>/dev/null\n' "$wal" "$wal" "$wal" > "$out/fetch"; chmod 700 "$out/fetch"
echo 'local all all trust' > "$out/hba.conf"                              # 소켓 폴더가 0700이라 이 계정만 들어온다
cat > "$out/postgresql.conf" <<C
listen_addresses = ''
unix_socket_directories = '$sock'
hba_file = '$out/hba.conf'
shared_buffers = 128MB
max_connections = 60
max_wal_senders = 0
hot_standby = off
fsync = off
timezone = 'UTC'
restore_command = '"$out/fetch" "%f" "%p"'
recovery_target_action = promote
recovery_target_timeline = latest
${name:+recovery_target_name = '$name'}
${time:+recovery_target_time = '$time'}
C
touch "$out/data/recovery.signal"; rm -f "$out/data/postmaster.pid"
if ! pg_ctl -D "$out/data" -o "-c config_file='$out/postgresql.conf'" -l "$out/log" -w -t 3600 start >/dev/null; then
  tail -n 15 "$out/log" >&2; rm -rf "$sock"; die '되살리지 못했어요'; fi
# hot_standby=off에서는 pg_ctl이 되살리기가 끝나기 전에 돌아온다. 접속을 받을 때까지(승격) 기다리고, 그 전에 서버가 죽으면 실패다.
ready() { psql -h "$sock" -U postgres -d postgres -XAtqw -c 'SELECT 1' >/dev/null 2>&1; }
until ready; do
  if ! pg_ctl -D "$out/data" status >/dev/null || (( $(date +%s%N) - start > 3600000000000 )); then
    tail -n 15 "$out/log" >&2; pg_ctl -D "$out/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$sock"; die '되살리지 못했어요'; fi
  sleep 0.1
done
echo "되살림: 백업 ${base##*/}, $(( ($(date +%s%N) - start) / 1000000 ))ms"
