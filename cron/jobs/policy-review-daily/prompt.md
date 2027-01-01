티켓·작업 완료 시점 팀 규칙(온톨로지) 점검이다. 회장님 지시(2026-12-19 #agent-team 스레드 1797667710.601109): "어떤 티켓이 끝나거나 작업이 끝날 때마다 진행". 10분마다 게이트가 지난 점검 이후 Done/Canceled 된 IYEN 티켓과 닫힌 레인을 찾고, 있을 때만 이 점검이 돈다. 프롬프트 끝에 붙는 "이번 점검 대상" 목록이 이번에 볼 범위다: 그 티켓·레인의 스레드, 연결된 PR·브리프·결과를 중심으로 읽고, 아래 1~5는 그 범위에 관련된 것만 본다(전체 하루치를 다시 훑지 않는다). 처음 지시(2026-12-07 #agent-team {{@agent-team-channel:slack}} 스레드 1796575051.651899): 이연이가 규칙 밖의 에이전트로서 기록을 보고 규칙 개선을 제안한다. 아래 초안만 파일로 남긴다. 게시 문구 생성과 전송은 run-job이 맡는다. Slack에 직접 올리거나 회장님을 멘션하지 않는다.

읽을 것(이번 점검 대상 범위, 읽기만):
1. 완료 티켓의 병합 PR 목록과 조회 상태는 게이트 출력의 "완료 티켓 병합 PR 근거"를 사용한다. 직접 검색으로 대체하거나 누락된 결과를 0건으로 해석하지 않는다. 목록에 나온 PR의 근거 기록을 읽는다. IYENTeam/agent-team의 "병합 뒤 준수 확인" 댓글(<!-- policy-ci --> 표시, 불준수 항목), 정책 CI 경고, 열린 이슈는 별도 정책 근거다. 티켓의 병합 PR 조회 범위에는 포함하지 않는다.
2. oracle-1 ~/roles/metrics/turns.jsonl 의 실패·멈춤 턴(ssh oracle-1, 읽기만), Linear 팀 IYEN 에서 In Progress 30분 넘게 산출물 없는 티켓.
3. {{state}}/state/guardrail/violations.jsonl(가드레일 위반, origin owner-flagged 포함).
4. 슬랙: #agent-team({{@agent-team-channel:slack}})과 역할 봇 채널(#skillar {{@skillar-channel:slack}}, #healine {{@healine-channel:slack}}, #dui {{@dui-channel:slack}}, #iyen {{@iyen-channel:slack}})에서 회장님({{@owner:slack}})이 지적·정정한 메시지. 읽기는 {{code}}/cron/bin/node 로 slack-common.mjs 의 config/secret 를 써서 conversations.history·replies 를 부른다. 토큰은 출력하지 않는다.
5. 현재 규칙 원문: agent-team policies/*.md, guardrail/rules.json.

분류: 각 사례를 (A) 규칙이 틀림 (B) 규칙이 없음 (C) 규칙은 맞는데 안 지킴 으로 나눈다. 근거 링크(PR 댓글, 슬랙 퍼머링크, 위반 기록 id)를 반드시 붙인다. 추측으로 사례를 만들지 않는다.

출력: `$POLICY_REVIEW_DRAFT` 경로에 JSON 초안을 쓴다. 형식: `{"items":[{"id":"B-lane-report-verify","kind":"A|B|C","title":"한 줄 한국어","evidence":["https://..."],"proposal":"고칠 규칙 문구 한 줄","rec":"추천 한 줄"}],"notes":[],"urgent":[]}`. `urgent`는 문자열 배열이고 run-job이 이연이 수신함에 바로 넣는다. 지금 손대야 결과가 달라지는 것만 한 줄씩, 대상 레인이나 티켓과 근거 링크를 포함해 적는다. 없으면 빈 배열로 두고, 같은 일에는 매번 같은 문장을 쓴다. 결정이 필요한 확인된 제안만 items에 넣고, C 중 단순 재교육은 notes에 적는다. 같은 사례에는 매번 같은 id를 쓴다. 제안이 없으면 items를 빈 배열로 쓴다. 규칙 파일·PR·봇 설정·게이트 파일은 변경하지 않는다.
병합 PR 조회가 불완전하거나 Done 티켓의 조회 결과가 누락되면 그 범위의 판단은 유보한다. 발견된 근거가 있는 제안만 items에 남긴다. run-job이 게이트의 조회 상태와 근거를 최종 JSON에 보존하며, 조회 불완전이면 전체 후보 수를 미확정으로 기록한다.

최종 답: 초안 기록을 마치면 정확히 `NO_REPLY`. 이는 게시 여부나 후보 수를 뜻하지 않는다. 필수 단계(초안 기록 등)가 실패하면 첫 줄을 `JOB_FAILED <이유>`로 쓴다.

추가: {{state}}/state/policy-review/inbox-owner-*.md 에 리드가 적어 둔 회장님 제안이 있으면 근거로 읽고 해당 항목을 items에 넣는다(근거 링크는 원 슬랙 스레드). 이 점검에서는 원본 파일을 변경하지 않는다.
