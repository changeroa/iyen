#!/usr/bin/env bash
# DB work를 만들고 설계의 표와 함수를 올린다. 이미 있으면 아무것도 바꾸지 않고 멈춘다.
. "$(dirname "$0")/common.sh"
[ "$(admin -d postgres -AtXc 'SHOW server_version_num' | cut -c1-2)" = 18 ] || die "PostgreSQL 18이 아니에요"
if [ -z "$(admin -d postgres -AtXc "SELECT 1 FROM pg_database WHERE datname = 'work'")" ]; then admin -d postgres -qXc 'CREATE DATABASE work'; fi
[ -z "$(admin -d work -AtXc "SELECT 1 FROM pg_namespace WHERE nspname = 'work'")" ] || die "이미 올라가 있어요"
{ cat sql/schema.sql sql/ops.sql
  echo 'REVOKE ALL ON DATABASE work FROM PUBLIC; GRANT CONNECT ON DATABASE work TO work_node, work_watch, work_lead, work_read;'
} | admin -d work -qX -v ON_ERROR_STOP=1 --single-transaction -f -
echo "표 $(admin -d work -AtXc "SELECT count(*) FROM pg_tables WHERE schemaname = 'work'")개, 함수 $(admin -d work -AtXc "SELECT count(*) FROM pg_proc WHERE pronamespace = 'work'::regnamespace")개"
