#!/usr/bin/env bash
# 서버와 같은 PostgreSQL 18.7 프로그램을 사용자 폴더에 푼다. 관리자 권한이 필요 없고, 시스템의 PostgreSQL이 19로 올라가도 백업과 되살리기가 그대로 된다.
# 쓰는 법: get-pg18.sh [둘 폴더]   (x86_64, glibc 2.44 이상. 아치 패키지 서명을 확인한 뒤 내용 해시를 못박았다)
set -euo pipefail
dest=${1:-$HOME/.local/share/work-db/pg18}
[ ! -e "$dest" ] || { echo "이미 있어요: $dest" >&2; exit 1; }
base=https://archive.archlinux.org/packages
mkdir -p "$(dirname "$dest")"
tmp=$(mktemp -d "$(dirname "$dest")/.pg18.XXXXXX"); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/dl" "$tmp/root"
while read -r sum path; do
  file=$tmp/dl/${path##*/}
  curl -fsSL --retry 3 -o "$file" "$base/$path"
  echo "$sum  $file" | sha256sum -c --quiet
done <<'L'
e3957943218cd6559225388aa2a7ff1c41bf903cb27e1c8656069f8c3d634f36 p/postgresql/postgresql-18.7-1-x86_64.pkg.tar.zst
a56674d4d04edfab5f7defd410bee3d11b9a1ed27042fe979c831319997bb49f p/postgresql-libs/postgresql-libs-18.7-1-x86_64.pkg.tar.zst
bcacca8db9a301e33791efa8405daddec9de78c3b046b9633d5d1516b1aa0dd1 o/openssl/openssl-4.1.1-1-x86_64.pkg.tar.zst
L
tar --zstd -xf "$tmp/dl/postgresql-18.7-1-x86_64.pkg.tar.zst" -C "$tmp/root" usr/bin usr/lib/postgresql usr/share/postgresql
tar --zstd -xf "$tmp/dl/postgresql-libs-18.7-1-x86_64.pkg.tar.zst" -C "$tmp/root" usr/bin usr/lib
tar --zstd -xf "$tmp/dl/openssl-4.1.1-1-x86_64.pkg.tar.zst" -C "$tmp/root" usr/lib/libssl.so.4 usr/lib/libcrypto.so.4
# 시스템 갱신으로 번호가 바뀌면 서버가 안 뜨는 라이브러리는 함께 둔다.
LD_LIBRARY_PATH=$tmp/root/usr/lib ldd "$tmp/root/usr/bin/postgres" | awk '$1 ~ /^lib(icu|xml2)/ {print $3}' | xargs -r cp -Lt "$tmp/root/usr/lib"
LD_LIBRARY_PATH=$tmp/root/usr/lib "$tmp/root/usr/bin/postgres" --version > "$tmp/version" && grep -q ' 18\.7' "$tmp/version" || { echo "실행되지 않아요" >&2; exit 1; }
mv "$tmp/root/usr" "$dest"
echo "$dest"
