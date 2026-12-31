#!/bin/bash
# skillar 운영 배포(GitHub Actions `Production deployment`)를 띄우고 run이 끝날 때까지 기다립니다.
#   skillar-deploy.sh <pages|activity|oauth|team|mcp-auth|mcp> <main의 커밋 40자>
# ~/.work/gate.json 이 있으면 bin/work-gate 를 거칩니다(docs/WORK-GATE.md). 0은 run이 성공했을 때만입니다.
set -o pipefail
repo=IYENTeam/skillar flow=deploy.yml
usage() { echo "usage: skillar-deploy.sh <pages|activity|oauth|team|mcp-auth|mcp> <40자리 커밋>" >&2; exit 2; }
BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
run_only=0; [ "$1" = --run ] && { run_only=1; shift; }
target="$1" sha="$2"
case $target in pages|activity|oauth|team|mcp-auth|mcp) ;; *) usage ;; esac
[[ $sha =~ ^[0-9a-f]{40}$ ]] || usage
# workflow를 띄우기 전에 멈추면 문지기에 알립니다. 띄우지 않은 배포는 "모름"이 아니라 "실패"입니다.
stop() { [ -z "$WORK_GATE_NOT_STARTED" ] || : > "$WORK_GATE_NOT_STARTED"; exit 1; }
if [ $run_only = 0 ] && [ -e "${WORK_GATE_CONFIG:-$HOME/.work/gate.json}" ]; then
  exec "$BIN/work-gate" deploy "skillar:$target" "$sha" -- "$BIN/skillar-deploy.sh" --run "$target" "$sha"
fi
# 워크플로는 main의 지금 커밋을 배포합니다. 다른 커밋을 배포했다고 적지 않게 먼저 봅니다.
head=$(gh api "repos/$repo/commits/main" --jq .sha) || { echo "main을 읽지 못함" >&2; stop; }
[ "$head" = "$sha" ] || { echo "main은 $head 입니다. $sha 는 배포하지 않습니다" >&2; stop; }
runs() { gh run list --repo "$repo" --workflow "$flow" --event workflow_dispatch --commit "$sha" --limit 30 --json databaseId --jq '.[].databaseId' | sort; }
before=$(runs) || stop
gh workflow run "$flow" --repo "$repo" --ref main -f "target=$target" || exit 1
new=
for _ in $(seq "${SKILLAR_DEPLOY_POLLS:-30}"); do
  new=$(comm -13 <(echo "$before") <(runs)) && [ -n "$new" ] && break
  sleep "${SKILLAR_DEPLOY_POLL_SECONDS:-4}"
done
# 새 run이 하나가 아니면 어느 것이 이번 배포인지 모릅니다.
[[ $new =~ ^[0-9]+$ ]] || { echo "띄운 run을 하나로 찾지 못함: ${new//$'\n'/ }" >&2; exit 1; }
echo "run https://github.com/$repo/actions/runs/$new"
exec gh run watch "$new" --repo "$repo" --exit-status --interval 15
