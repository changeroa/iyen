# shellcheck shell=bash
# 다른 스크립트가 읽는다. 서버 폴더(/opt/work-pg)에서 돈다.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/.."
die() { echo "$*" >&2; exit 1; }
[ -f .env ] || die ".env가 없어요. .env.example을 복사해 채워 주세요"
set -a; . ./.env; set +a
# 관리자로 SQL을 넣는 길. 컨테이너 안 유닉스 소켓만 쓴다. 시험은 WORK_PG_PSQL로 바꾼다.
admin() {
  if [ -n "${WORK_PG_PSQL:-}" ]; then "$WORK_PG_PSQL" "$@"
  else docker compose exec -T -u postgres db psql -U postgres "$@"; fi
}
# accounts.conf, actors.conf에서 빈 줄과 설명을 뺀다.
rows() { [ -f "$1" ] || die "$1이 없어요. $1.example을 복사해 채워 주세요"; sed -E 's/#.*//; /^[[:space:]]*$/d' "$1"; }
own() { if [ "$(id -u)" = 0 ]; then chown -R 999:999 "$@"; fi; }   # 999 = 이미지 안 postgres
