#!/usr/bin/env bash
# 우리만 쓰는 CA와 서버 인증서를 만든다. 클라이언트는 ca/ca.crt로 verify-full을 한다.
# 쓰는 법: make-certs.sh [--renew]   (--renew: 같은 CA로 서버 인증서만 다시. ca/ca.key가 있어야 한다)
. "$(dirname "$0")/common.sh"
mkdir -p ca conf/tls
if [ "${1:-}" = --renew ]; then [ -f ca/ca.key ] || die "ca/ca.key가 없어요. 보관해 둔 것을 잠깐 가져와 주세요"
elif [ -e ca/ca.crt ] || [ -e conf/tls/server.crt ]; then die "인증서가 이미 있어요. 서버 인증서만 바꾸려면 --renew"
else
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj '/CN=work-pg CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca/ca.key -out ca/ca.crt 2>/dev/null
fi
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj '/CN=work-pg' -keyout "$tmp/server.key" -out "$tmp/server.csr" 2>/dev/null
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:%s%s\n' "$WORK_PG_ADDR" "${WORK_PG_DNS:+,DNS:$WORK_PG_DNS}" > "$tmp/ext"
openssl x509 -req -in "$tmp/server.csr" -CA ca/ca.crt -CAkey ca/ca.key -days 825 -extfile "$tmp/ext" -out "$tmp/server.crt" 2>/dev/null
openssl verify -CAfile ca/ca.crt "$tmp/server.crt" >/dev/null
mv "$tmp/server.key" "$tmp/server.crt" conf/tls/
chmod 600 conf/tls/server.key; chmod 644 ca/ca.crt conf/tls/server.crt; own conf/tls
echo "서버 인증서 끝나는 날: $(openssl x509 -in conf/tls/server.crt -noout -enddate | cut -d= -f2)"
