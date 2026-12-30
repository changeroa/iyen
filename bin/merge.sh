#!/bin/bash
# merge.sh <owner/repo> <PR> <검사한 커밋 앞자리 7자+> [--no-ci]
# 검사한 커밋 그대로이고 모든 검사가 성공일 때만 squash 병합한다. (2026-12-29 iyen#183: CI 실패를 보지 않고 병합한 뒤 만듦)
# --merge: squash 대신 merge commit (다섯째 인자로도 됨)
# --no-ci: 저장소에 CI가 없을 때만. 검사가 하나라도 있으면 거절한다.
M=--squash; for a in "$@"; do [ "$a" = --merge ] && M=--merge; done
R=$1; N=$2; W=$3; C=; for a in "$@"; do [ "$a" = --no-ci ] && C=--no-ci; done; [ ${#W} -ge 7 ] || { echo "usage: merge.sh repo PR sha7 [--no-ci]"; exit 2; }
J=$(gh pr view $N --repo $R --json state,headRefOid,mergeable,statusCheckRollup) || exit 1
python3 -I - "$W" "$C" "$J" <<'P' || exit 1
import sys,json
w,no,d=sys.argv[1],sys.argv[2],json.loads(sys.argv[3])
c=[((x.get('name') or x.get('context')),(x.get('conclusion') or x.get('state') or 'RUNNING')) for x in d['statusCheckRollup']]
bad=[f'{n}={r}' for n,r in c if r not in('SUCCESS','SKIPPED','NEUTRAL')]
def no_(m): print('MERGE_REFUSED',m); sys.exit(1)
if d['state']!='OPEN': no_('state '+d['state'])
if not d['headRefOid'].startswith(w): no_(f"head {d['headRefOid'][:8]} != {w}")
if d['mergeable']!='MERGEABLE': no_('mergeable '+d['mergeable'])
if bad: no_(', '.join(bad))
if not c and no!='--no-ci': no_('검사가 하나도 없음')
print('검사',len(c),'개 모두 성공' if c else '없음(--no-ci)')
P
H=$(echo "$J" | python3 -I -c "import sys,json;print(json.load(sys.stdin)['headRefOid'])")
# 병합 커밋 작성자 이메일은 저장소 밖에 둔다.
# The same choice as runtime/home.mjs.
if [ -n "${IYEN_HOME:-}" ]; then D=$IYEN_HOME; elif [ -f "$HOME/.iyen/.home" ]; then D=$HOME/.iyen; else D=$HOME/.dori; fi
T="${IYEN_MERGE_AUTHOR_EMAIL:-$(cat "$D/merge-author-email" 2>/dev/null)}"
[ -n "$T" ] || { echo "MERGE_REFUSED 병합 작성자 이메일이 없음 (IYEN_MERGE_AUTHOR_EMAIL 또는 ~/.dori/merge-author-email)"; exit 1; }
# gh pr merge는 guardrail 판정을 거치는 guarded-gh로만 부른다. 3은 차단, 70은 판정을 실행하지 못함이며 둘 다 병합하지 않는다.
# 작업 상태 DB 확인(docs/WORK-GATE.md)도 그 안에서 한다. 75는 거절, 76은 실행했지만 결과를 모름, 126·127은 실행하지 못함.
O=$("$(dirname "${BASH_SOURCE[0]}")/guarded-gh" pr merge $N --repo $R $M --match-head-commit $H --author-email "$T" 2>&1); rc=$?
case $rc in 3|70|75|76|126|127) echo "$O"; exit $rc ;; esac
echo "$O" | tail -1; sleep 3
gh pr view $N --repo $R --json state,mergeCommit -q '.state+" "+(.mergeCommit.oid//"")'
