#!/usr/bin/env bash
# accounts.conf와 actors.conf대로 접속 계정과 이름을 만든다. 비밀번호는 secrets/<계정>.pgpass(0600)에만 적고 화면에 찍지 않는다.
# 쓰는 법: make-accounts.sh                 있는 계정의 비밀번호는 그대로 두고, 없는 계정만 만든다
#          make-accounts.sh --rotate <계정>  그 계정의 비밀번호만 새로 만든다
. "$(dirname "$0")/common.sh"
rotate=
if [ "${1:-}" = --rotate ]; then rotate=${2:?계정 이름을 적어 주세요}; elif [ $# -gt 0 ]; then die "모르는 인자: $1"; fi
accounts=$(rows accounts.conf); actors=$(rows actors.conf)
[ -z "$rotate" ] || grep -qE "^${rotate}[[:space:]]" <<< "$accounts" || die "accounts.conf에 없는 계정: $rotate"
have=$(admin -d postgres -AtXc 'SELECT rolname FROM pg_roles WHERE rolcanlogin')
mkdir -p secrets; new=(); sql=$(mktemp); trap 'rm -f "$sql"; [ ${#new[@]} = 0 ] || rm -f "${new[@]}"' EXIT

echo 'ALTER ROLE postgres PASSWORD NULL;' > "$sql"        # 관리자는 유닉스 소켓으로만 들어온다
while read -r login group node addr silence extra; do
  [[ "$login" =~ ^[a-z][a-z0-9_]{2,40}$ && "$addr" =~ ^[0-9.]+$ && -z "${extra:-}" ]] || die "accounts.conf의 줄이 틀렸어요: $login"
  case $login in postgres|pg_*|work_node|work_watch|work_lead|work_read|work_ops_mark) die "쓸 수 없는 계정 이름: $login" ;; esac
  case $group in node) roles=work_node ;; ops) roles='work_node, work_ops_mark' ;; watch|lead|read) roles=work_$group ;; backup) roles= ;; *) die "모르는 그룹: $group" ;; esac
  attr='NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'; if [ "$group" = backup ]; then attr+=' REPLICATION'; else attr+=' NOREPLICATION'; fi
  if ! grep -qxF "$login" <<< "$have" || [ "$login" = "$rotate" ]; then
    pw=$(openssl rand -hex 32); file=secrets/$login.pgpass
    printf '%s:%s:*:%s:%s\n' "$WORK_PG_ADDR" "$WORK_PG_PORT" "$login" "$pw" > "$file.new"; new+=("$file.new")
    if grep -qxF "$login" <<< "$have"; then verb=ALTER; else verb=CREATE; fi
    echo "$verb ROLE $login LOGIN $attr PASSWORD '$pw';" >> "$sql"
  else echo "ALTER ROLE $login LOGIN $attr;" >> "$sql"; fi
  [ -z "$roles" ] || echo "GRANT $roles TO $login;" >> "$sql"
  if [[ $group = node || $group = ops ]]; then
    [[ "$node" =~ ^[a-z0-9-]{2,40}$ && "$silence" =~ ^[0-9]+(min|hours|days)$ ]] || die "기기 이름이나 시간이 틀렸어요: $login"
    echo "INSERT INTO work.node (node_id, db_role, max_silence) VALUES ('$node', '$login', '$silence') ON CONFLICT (node_id) DO UPDATE SET db_role = excluded.db_role, max_silence = excluded.max_silence;" >> "$sql"
  fi
done <<< "$accounts"

echo 'DELETE FROM work.node_actor;' >> "$sql"
while read -r actor kind node up nodes extra; do
  [[ "$actor" =~ ^[a-z][a-z0-9:_-]{0,59}$ && "$kind" =~ ^(owner|lead|role_bot|external|program)$ && "$node" =~ ^(-|[a-z0-9-]{2,40})$ && "$up" =~ ^(-|[a-z][a-z0-9:_-]*)$ && "$nodes" =~ ^[a-z0-9,-]+$ && -z "${extra:-}" ]] || die "actors.conf의 줄이 틀렸어요: $actor"
  echo "INSERT INTO work.actor VALUES ('$actor', '$kind', nullif('$node','-'), nullif('$up','-')) ON CONFLICT (actor_id) DO UPDATE SET kind = excluded.kind, node_id = excluded.node_id, escalate_to = excluded.escalate_to;" >> "$sql"
  [ "$nodes" = - ] || echo "INSERT INTO work.node_actor SELECT unnest(string_to_array('$nodes', ',')), '$actor';" >> "$sql"
done <<< "$actors"

admin -d work -qX -v ON_ERROR_STOP=1 -v VERBOSITY=terse --single-transaction -f - < "$sql"
for f in "${new[@]}"; do mv "$f" "${f%.new}"; echo "비밀번호 파일: ${f%.new}"; done
new=()
echo "계정 $(wc -l <<< "$accounts")개, 이름 $(wc -l <<< "$actors")개"
