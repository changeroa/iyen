#!/usr/bin/env bash
# 전체 백업 하나를 받아 검사하고, 보관 날이 지난 것을 지운다. 결과는 schedule에 적는다.
. "$(dirname "$0")/common.sh"
exec 9>"$WORK_DB_DIR/.base.lock"; flock -w 3600 9 || die "앞의 전체 백업이 끝나지 않아요"
detail='시작 실패'
finish() { rc=$?; [ -z "${tmp:-}" ] || rm -rf "$tmp"; if [ $rc = 0 ]; then "$here/record.py" base ok; else "$here/record.py" base bad "$detail"; fi || log '결과를 서버에 적지 못했어요. 다음에 다시 보내요'; exit $rc; }
trap finish EXIT; trap 'exit 143' TERM INT
detail='받던 묶음이 없음(receivewal이 먼저 떠야 함)'; chain=$(readlink -e "$current")
rm -rf "$chain"/base/.tmp-*
name=$(date -u +%Y%m%dT%H%M%SZ); tmp=$chain/base/.tmp-$name; start=$SECONDS
detail='pg_basebackup 실패'; pg_basebackup -d "$repl" -w -D "$tmp" -Fp -X stream -c fast -l "work-db $name"
detail='백업 검사 실패'; pg_verifybackup -q "$tmp"
detail='받는 동안 묶음이 바뀜'; [ "$(readlink -e "$current")" = "$chain" ]
detail='옮기기 실패'; mv "$tmp" "$chain/base/$name"; tmp=; sync -f "$chain/base"
log "전체 백업 $name: $((SECONDS - start))초, $(du -sh "$chain/base/$name" | cut -f1)"

# 보관: 날이 지난 전체 백업을 지운다. 방금 받은 것은 언제나 남는다. 그다음 남은 백업에 필요 없는 변경 기록을 지운다.
detail='옛 백업 지우기 실패'; cut=$(date -u -d "-$WORK_DB_KEEP_DAYS days" +%Y%m%dT%H%M%SZ)
for c in "$WORK_DB_DIR"/chains/*/; do
  c=${c%/}
  while read -r b; do if [ -n "$b" ] && [[ "${b##*/}" < "$cut" ]] && [ "$b" != "$chain/base/$name" ]; then rm -rf "$b"; fi; done <<< "$(bases "$c")"
  oldest=$(bases "$c" | head -1)
  if [ -n "$oldest" ]; then pg_archivecleanup "$c/wal" "$(base_start "$oldest")"
  elif [ "$c" != "$chain" ]; then rm -rf "$c"; fi
done
