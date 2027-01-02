#!/usr/bin/env bash
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/select-macos.sh
repo=$(mktemp -d)
trap 'rm -rf -- "$repo"' EXIT
cd "$repo"
git init -q
git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m base
base=$(git rev-parse HEAD)
check() { # expected, then the changed paths
  local expected=$1 path got
  shift
  git checkout -q --detach "$base"
  for path; do mkdir -p "$(dirname "./$path")"; echo x > "./$path"; done
  git add -A
  git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m change
  got=$(bash "$script" pull_request "$base" HEAD)
  [[ $got == "macos=$expected" ]] || { echo "$*: expected $expected, got $got" >&2; exit 1; }
}
check false docs/a.md docs/formal/b.md archive/c.md README.md README.ko.md
check true docs/a.md runtime/x.mjs
check true docs/formal/InboxLease.tla
check true runtime/README.md
check true README.sh
check true cron/jobs/prompt.md
check true .github/workflows/ci.yml
check true ci/select-macos.sh
check true 'docs/한글 문서.md' LICENSE
check false 'docs/한글 문서.md'
check true
[[ $(bash "$script" push "$base" HEAD) == macos=true ]]
! bash "$script" pull_request 0000000000000000000000000000000000000000 HEAD 2>/dev/null
echo 'macOS selection checks passed.'
