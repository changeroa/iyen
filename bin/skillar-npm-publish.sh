#!/bin/bash
# Publish skillar from a built checkout's local/ dir. Token comes from 1Password via oracle-1 op
# (Mac mini op hangs). Never prints the token. Usage: skillar-npm-publish.sh /tmp/skillar-pub
set -o pipefail
SRC="${1:-/tmp/skillar-pub}"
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
npm publish --access public 2>&1 | grep -v -i token | tail -6
echo "publish_rc=$?"
