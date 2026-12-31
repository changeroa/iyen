#!/bin/bash
# Publish skillar from a built checkout's local/ dir. Token comes from 1Password via oracle-1 op
# (Mac mini op hangs). Never prints the token. Usage: skillar-npm-publish.sh /tmp/skillar-pub
set -o pipefail
# --verify (문지기가 게시 폴더에서 부름): 레지스트리의 이 판이 지금 폴더를 싼 것과 같은가. 0 같음, 1 아님, 2 모름.
if [ "$1" = --verify ]; then
  spec=$(node -p 'const p = require("./package.json"); `${p.name}@${p.version}`') || exit 2
  here=$(npm pack --dry-run --json --ignore-scripts 2>/dev/null | node -p 'Object.values(JSON.parse(require("fs").readFileSync(0)))[0].integrity') || exit 2
  # 게시 직후에는 레지스트리에 아직 안 보일 수 있어 몇 번 더 봅니다.
  for try in 1 2 3 4; do
    there=$(npm view "$spec" dist.integrity --json --prefer-online 2>/dev/null); rc=$?
    [ $rc != 0 ] && ! grep -q E404 <<<"$there" && exit 2
    [ $rc = 0 ] && [ -n "$there" ] && break
    [ $try = 4 ] || sleep "${SKILLAR_VERIFY_POLL_SECONDS:-5}"
  done
  [ $rc = 0 ] && [ -n "$there" ] || exit 1
  # npm 10·11은 문자열, npm 12는 배열로 답합니다.
  there=$(node -p '[].concat(JSON.parse(require("fs").readFileSync(0,"utf8")))[0]' <<<"$there" 2>/dev/null) || exit 2
  [ "$there" = "$here" ]; exit
fi
SRC="${1:-/tmp/skillar-pub}"
BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
set -a; source ~/.config/op-claw/1password.env; set +a
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
printf '%s\n' "$OP_SERVICE_ACCOUNT_TOKEN" | perl -e 'alarm 60; exec @ARGV' ssh -o BatchMode=yes oracle-1 \
  'read -r T; OP_SERVICE_ACCOUNT_TOKEN="$T" op read "op://claw/zctiie6suba5bjoxvygewfo3da/credential" </dev/null' > "$D/t" 2>/dev/null
[ -s "$D/t" ] || { echo NO_TOKEN; exit 1; }
printf '//registry.npmjs.org/:_authToken=%s\n' "$(tr -d '\n' < "$D/t")" > "$D/npmrc"; rm -f "$D/t"; chmod 600 "$D/npmrc"
export NPM_CONFIG_USERCONFIG="$D/npmrc"
cd "$SRC/local" || exit 1
echo "whoami=$(npm whoami 2>&1)"
npm pack --dry-run 2>&1 | grep -E 'total files|version:'
# 설정이 있으면 작업 상태 DB의 보류, 자리, 병합된 커밋을 먼저 본다(docs/WORK-GATE.md).
G=(); [ -e "${WORK_GATE_CONFIG:-$HOME/.work/gate.json}" ] && G=("$BIN/work-gate" deploy npm:skillar "$(git rev-parse HEAD 2>/dev/null)" --verify "$(printf '%q --verify' "$BIN/skillar-npm-publish.sh")" --)
"${G[@]}" npm publish --access public 2>&1 | grep -v -i token | tail -6
echo "publish_rc=$?"
