#!/bin/bash
# Weekly skill-collection review.
# The Workshop root is enforced by construction: the agent edits a private copy, and the runner only produces a
# patch for the owner. Nothing is applied to the live collection automatically.
set -u
SRC=${SKILL_REVIEW_SRC:-/Users/iyen/gisul/current/skills}
OMO=${SKILL_REVIEW_OMO:-/Users/iyen/.local/bin/omo}
LIB=$(cd "$(dirname "$0")" && pwd)
NODE=${IYEN_NODE:-node}
export IYEN_CODE=${IYEN_CODE:-${LIB%/cron/lib}}
DAY=$(date +%F)
if [ -n "${IYEN_HOME:-}" ]; then D=$IYEN_HOME; elif [ -f /Users/iyen/.iyen/.home ]; then D=/Users/iyen/.iyen; else D=/Users/iyen/.dori; fi
OUTD="$D"/cron/reports/skill-collection-review; mkdir -p "$OUTD"
WORK=$(mktemp -d /tmp/dori-skill-review.XXXXXX)
trap 'rm -rf "$WORK"' EXIT
cp -Rp "$SRC" "$WORK/base"; cp -Rp "$SRC" "$WORK/skills"
# Through jobs.mjs, so that the private versions of the prompt and of the job rules are read.
PROMPT=$(IYEN_DIR="$D" "$NODE" "$LIB/jobs.mjs" render "$D"/cron/jobs/skill-collection-review-iyen/prompt.md) &&
  SYSTEM_MD=$("$NODE" "$LIB/jobs.mjs" system) || { echo "JOB_FAILED: review prompt unreadable"; exit 0; }
(cd "$WORK/skills" && perl -e 'alarm shift; exec @ARGV' 2400 "$OMO" -p --session-dir "$D"/cron/sessions \
   --append-system-prompt "$SYSTEM_MD" "$PROMPT" </dev/null >"$WORK/summary.txt") || { echo "JOB_FAILED: omo review exit $?"; exit 0; }
(cd "$WORK" && diff -ruN base skills) >"$OUTD/$DAY.patch"
cp "$WORK/summary.txt" "$OUTD/$DAY.md"
if [ -s "$OUTD/$DAY.patch" ]; then
  files=$(grep -c '^+++ ' "$OUTD/$DAY.patch")
  printf '[주간 스킬 모음 리뷰] gisul 스킬 %s개 파일에 대한 정리안을 만들었어요. 아직 적용하지 않았습니다.\n패치: %s\n요약:\n%s\n\n적용하려면 "스킬 정리안 적용"이라고 답장해 주세요.' "$files" "$OUTD/$DAY.patch" "$(head -c 6000 "$WORK/summary.txt")"
else
  head -n 1 "$WORK/summary.txt" | grep -q '^JOB_FAILED' && { head -n 1 "$WORK/summary.txt"; exit 0; }
  echo NO_REPLY
fi
