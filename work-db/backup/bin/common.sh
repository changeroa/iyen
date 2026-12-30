# shellcheck shell=bash
# 다른 스크립트가 읽는다.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
log() { echo "$*" >&2; }
die() { log "$*"; exit 1; }
conf=${WORK_DB_CONF:-$HOME/.config/work-db/backup.env}
[ -f "$conf" ] || die "설정이 없어요: $conf"
set -a; . "$conf"; set +a
: "${WORK_DB_HOST:?}" "${WORK_DB_PORT:?}" "${WORK_DB_CA:?}" "${WORK_DB_PASSFILE:?}" "${WORK_DB_SLOT:?}" "${WORK_DB_DIR:?}" "${WORK_DB_KEEP_DAYS:?}" "${WORK_DB_PG:?}"
[[ "$WORK_DB_SLOT" =~ ^[a-z0-9_]{1,60}$ ]] || die "슬롯 이름은 소문자, 숫자, _만 돼요"
export PATH=$WORK_DB_PG/bin:$PATH LD_LIBRARY_PATH=$WORK_DB_PG/lib PGPASSFILE=$WORK_DB_PASSFILE
[ "$(pg_basebackup --version | grep -oE '[0-9]+' | head -1)" = 18 ] || die "PostgreSQL 18 프로그램이 아니에요: $WORK_DB_PG"
# 네트워크가 끊기거나 기기가 잠들었다 깨면 1분 안에 알아차리고 다시 붙는다.
net="host=$WORK_DB_HOST port=$WORK_DB_PORT sslmode=verify-full sslrootcert=$WORK_DB_CA connect_timeout=10 keepalives_idle=30 keepalives_interval=10 keepalives_count=3"
repl="$net user=$WORK_DB_BACKUP_USER"
mkdir -p "$WORK_DB_DIR/chains"
# 백업은 "이어진 묶음(chain)"마다 폴더 하나다. 그 안의 wal/에는 빈틈이 없고, base/에는 그 묶음으로 되살릴 수 있는 전체 백업이 있다.
# 슬롯을 잃으면 빈틈이 생기므로 새 묶음을 시작한다. current가 지금 묶음을 가리킨다.
current=$WORK_DB_DIR/current
bases() { find "$1/base" -mindepth 1 -maxdepth 1 -type d -name '2*Z' 2>/dev/null | sort; }
base_start() { sed -nE 's/^START WAL LOCATION: .* \(file ([0-9A-F]{24})\)$/\1/p' "$1/backup_label"; }
