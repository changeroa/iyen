#!/usr/bin/env bash
# 시험을 돌린다. 임시 폴더에 PostgreSQL 18을 띄우고, 끝나면 끄고 지운다. 다른 DB나 컨테이너는 건드리지 않는다.
# 쓰는 법: WORK_DB_PG=<PostgreSQL 18 폴더> test/run.sh [schema|upgrade|deploy]   (모두면 비워 둔다. 폴더는 backup/bin/get-pg18.sh가 만든다)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${WORK_DB_PG:?backup/bin/get-pg18.sh로 만든 폴더를 적어 주세요}"
export WORK_DB_PG PATH=$WORK_DB_PG/bin:$PATH LD_LIBRARY_PATH=$WORK_DB_PG/lib PYTHONDONTWRITEBYTECODE=1
[[ $(postgres --version) = *' 18.'* ]] || { echo 'PostgreSQL 18이 아니에요' >&2; exit 1; }
rc=0
for t in ${1:-schema upgrade deploy}; do
  WORK_DB_TEST_DIR=$(mktemp -d "${TMPDIR:-/tmp}/work-db-test.XXXXXX"); WORK_DB_TEST_SOCK=$(mktemp -d /tmp/wdbt.XXXXXX); export WORK_DB_TEST_DIR WORK_DB_TEST_SOCK
  clean() { [ ! -e "$WORK_DB_TEST_DIR/data/postmaster.pid" ] || "$here/tmp-pg.sh" stop || true; rm -rf "$WORK_DB_TEST_DIR" "$WORK_DB_TEST_SOCK"; }
  trap clean EXIT
  if [ "$t" = schema ]; then "$here/tmp-pg.sh" init; "$here/tmp-pg.sh" start; ( cd "$here"; python3 -c 'from db import *; reset()'; python3 test_schema.py ) || rc=1
  elif [ "$t" = upgrade ]; then "$here/tmp-pg.sh" init; "$here/tmp-pg.sh" start; python3 "$here/test_upgrade.py" || rc=1
  else python3 "$here/test_deploy.py" || rc=1; fi
  clean; trap - EXIT
done
exit $rc
