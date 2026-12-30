#!/usr/bin/env bash
# 되살리기 연습. 서버에 지점을 찍고, 전날 전체 백업과 변경 기록으로 그 지점까지 되살려 표마다 건수를 견준다.
# 결과는 drill.jsonl과 schedule에 적기만 한다. 알림은 보내지 않는다.
. "$(dirname "$0")/common.sh"
exec 7>"$WORK_DB_DIR/.drill.lock"; flock -n 7 || die '이미 돌고 있어요'
detail='시작 실패'; out=$WORK_DB_DIR/drill; t0=$(date +%s%N); base='' counts=null restore_ms=null
stop() { if [ -e "$out/data/postmaster.pid" ]; then pg_ctl -D "$out/data" -m immediate -w stop >/dev/null 2>&1 || true; fi; if [ -L "$out/sock" ]; then rm -rf "$(readlink "$out/sock")"; fi; rm -rf "$out"; }
finish() { rc=$?; stop; [ $rc != 0 ] || detail=
  printf '{"at":"%s","ok":%s,"base":"%s","restore_ms":%s,"total_ms":%s,"detail":"%s","counts":%s}\n' "$(date -u +%FT%TZ)" "$([ $rc = 0 ] && echo true || echo false)" "${base##*/}" "$restore_ms" "$(( ($(date +%s%N) - t0) / 1000000 ))" "$detail" "$counts" | tee -a "$WORK_DB_DIR/drill.jsonl"
  if [ $rc = 0 ]; then "$here/record.py" drill ok; else "$here/record.py" drill bad "$detail"; fi || log '결과를 서버에 적지 못했어요. 다음에 다시 보내요'; exit $rc; }
trap finish EXIT; trap 'exit 143' TERM INT
stop
name=drill-$(date -u +%Y%m%dt%H%M%Sz-%N)      # 이름이 겹치면 앞의 지점에서 멈추므로 나노초까지 넣는다
detail='서버에 지점을 찍지 못함'
for i in 1 2 3 4 5 6; do   # 쓰는 중인 곳이 있으면 물러났다가 다시
  if mark=$(psql "$net user=$WORK_DB_LOG_USER dbname=work" -XAtqw -v ON_ERROR_STOP=1 -c "SELECT work_ops.mark('$name')"); then break; fi
  [ "$i" -lt 6 ] || exit 1; sleep "$i"; done
field() { python3 -Ic 'import json,sys; print(json.dumps(json.load(sys.stdin)[sys.argv[1]], sort_keys=True).strip("\""))' "$1"; }
counts=$(field counts <<< "$mark"); seg=$(field wal_file <<< "$mark")
detail='그 지점까지의 변경 기록이 제때 오지 않음'
for i in $(seq "${WORK_DB_WAIT:-300}"); do [ ! -f "$current/wal/$seg" ] || break; sleep 1; done; [ -f "$current/wal/$seg" ]
# 전날 백업: 20시간 넘은 것 가운데 가장 새것. 없으면(첫날, 새 묶음 직후) 가장 오래된 것.
detail='전체 백업이 없음'; old=$(date -u -d '-20 hours' +%Y%m%dT%H%M%SZ)
for b in $(bases "$(readlink -e "$current")"); do if [ -z "$base" ] || [[ "${b##*/}" < "$old" ]]; then base=$b; fi; done; [ -n "$base" ]
detail='되살리기 실패'; r0=$(date +%s%N); "$here/restore.sh" --out "$out" --base "$base" --until-name "$name" >&2; restore_ms=$(( ($(date +%s%N) - r0) / 1000000 ))
detail='되살린 표를 세지 못함'; got=$(psql -h "$out/sock" -U postgres -d work -XAtqw -v ON_ERROR_STOP=1 -f "$here/counts.sql" | python3 -Ic 'import json,sys; print(json.dumps(json.load(sys.stdin), sort_keys=True))')
detail='표별 건수가 원본과 다름'; [ "$got" = "$counts" ] || { log "원본 $counts"; log "되살린 것 $got"; exit 1; }
