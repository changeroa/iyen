#!/usr/bin/env bash
# 시험용 임시 PostgreSQL 18. server/conf/postgresql.conf와 compose.yml의 initdb 설정을 그대로 쓰고 메모리만 줄인다.
# 쓰는 법: tmp-pg.sh init|start|stop   (WORK_DB_TEST_DIR 안에서만 쓴다. EXTRA 줄은 설정 뒤에 덧붙는다)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); d=${WORK_DB_TEST_DIR:?}; sock=${WORK_DB_TEST_SOCK:?}
case $1 in
  init)
    args=$(sed -nE 's/^ *POSTGRES_INITDB_ARGS: //p' "$here/../server/compose.yml")
    initdb -U postgres --auth-local=trust --auth-host=reject $args -D "$d/data" >"$d/initdb.log"
    { echo "include '$here/../server/conf/postgresql.conf'"
      echo "listen_addresses = ''"; echo "unix_socket_directories = '$sock'"; echo 'shared_buffers = 128MB'
      echo 'ssl = off'; echo "hba_file = '$d/hba.conf'"; echo "${EXTRA:-}"; } > "$d/postgresql.conf"
    [ -e "$d/hba.conf" ] || echo 'local all all trust' > "$d/hba.conf" ;;   # 소켓 폴더가 0700이다
  start) pg_ctl -D "$d/data" -o "-c config_file='$d/postgresql.conf'" -l "$d/log" -w start >/dev/null || { tail -n 15 "$d/log" >&2; exit 1; } ;;
  stop) pg_ctl -D "$d/data" -m fast -w stop >/dev/null ;;
esac
