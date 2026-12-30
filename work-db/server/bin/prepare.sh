#!/usr/bin/env bash
# 띄우기 전에 할 일: 주소 확인, 인증서, pg_hba.conf, 관리자 첫 비밀번호, 폴더. 여러 번 돌려도 된다.
. "$(dirname "$0")/common.sh"
ip='^([0-9]{1,3})\.([0-9]{1,3})\.[0-9]{1,3}\.[0-9]{1,3}$'
[[ "${WORK_PG_ADDR:-}" =~ $ip ]] || die ".env의 WORK_PG_ADDR에 전용망 IPv4 주소를 적어 주세요"
a=${BASH_REMATCH[1]} b=${BASH_REMATCH[2]}
(( (a == 100 && b >= 64 && b <= 127) || a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) )) || die "WORK_PG_ADDR가 전용망 주소가 아니에요"
[[ "${WORK_PG_PORT:-}" =~ ^[0-9]{2,5}$ ]] || die ".env의 WORK_PG_PORT에 포트를 적어 주세요"

tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
{ echo "# bin/prepare.sh가 만들었다. 고치려면 accounts.conf를 고치고 다시 돌린다."
  echo "local all postgres peer"; } > "$tmp"
accounts=$(rows accounts.conf)
while read -r login group node addr silence extra; do
  [[ "$login" =~ ^[a-z][a-z0-9_]{2,40}$ && "$addr" =~ $ip && -z "${extra:-}" ]] || die "accounts.conf의 줄이 틀렸어요: $login"
  case $group in backup) db=replication ;; node|ops|watch|lead|read) db=work ;; *) die "모르는 그룹: $group ($login)" ;; esac
  echo "hostssl $db $login $addr/32 scram-sha-256" >> "$tmp"
done <<< "$accounts"
printf 'host all all all reject\nhost replication all all reject\n' >> "$tmp"

mkdir -p conf secrets data
cp "$tmp" conf/pg_hba.conf; chmod 600 conf/pg_hba.conf
[ -f conf/tls/server.crt ] || bin/make-certs.sh
[ -f secrets/superuser ] || openssl rand -hex 32 > secrets/superuser
chmod 755 conf; chmod 644 conf/postgresql.conf; own conf/pg_hba.conf conf/tls secrets/superuser
if [ "$(id -u)" = 0 ]; then chown 999:999 data; fi
echo "준비됐어요. 허용한 접속: $(grep -c '^hostssl' conf/pg_hba.conf)줄"
