매일 06:30 KST 팀 규칙(온톨로지) 점검이다. 회장님 지시(2026-12-07 #agent-team {{@agent-team-channel:slack}} 스레드 1796575051.651899): 이연이가 규칙 밖의 에이전트로서 매일 기록을 보고 규칙 개선을 제안한다("응 근데 매일 했으면 좋겠음", 시간은 "좋아 그러자"로 06:30 확정). 이 작업은 슬랙에 글을 올리지 않는다. 결과는 파일로만 남기고, 07:00 현황판 크론이 그 파일을 읽어 결정 항목으로 올린다.

읽을 것(어제 06:30 KST 이후, 읽기만):
1. IYENTeam/agent-team: 병합된 PR과 그 "병합 뒤 준수 확인" 댓글(<!-- policy-ci --> 표시, 불준수 항목), 정책 CI 경고, 열린 이슈.
2. oracle-1 ~/roles/metrics/turns.jsonl 의 실패·멈춤 턴(ssh oracle-1, 읽기만), Linear 팀 IYEN 에서 In Progress 30분 넘게 산출물 없는 티켓.
3. ~/.dori/state/guardrail/violations.jsonl(가드레일 위반, origin owner-flagged 포함).
4. 슬랙: #agent-team({{@agent-team-channel:slack}})과 역할 봇 채널(#skillar {{@skillar-channel:slack}}, #healine {{@healine-channel:slack}}, #dui {{@dui-channel:slack}}, #iyen {{@iyen-channel:slack}})에서 회장님({{@owner:slack}})이 지적·정정한 메시지. 읽기는 /Users/iyen/.dori/cron/bin/node 로 slack-common.mjs 의 config/secret 를 써서 conversations.history·replies 를 부른다. 토큰은 출력하지 않는다.
5. 현재 규칙 원문: agent-team policies/*.md, guardrail/rules.json.

분류: 각 사례를 (A) 규칙이 틀림 (B) 규칙이 없음 (C) 규칙은 맞는데 안 지킴 으로 나눈다. 근거 링크(PR 댓글, 슬랙 퍼머링크, 위반 기록 id)를 반드시 붙인다. 추측으로 사례를 만들지 않는다.

출력: /Users/iyen/.dori/state/policy-review/<오늘 YYYY-MM-DD>.json 에 {"date","items":[{"kind":"A|B|C","title":"한 줄 한국어","evidence":[url...],"proposal":"고칠 규칙 문구나 봇 지침/가드레일 단계 조정, 한두 문장","rec":"추천 한 줄"}]} 를 쓴다. 결정이 필요한 것(A·B, 그리고 가드레일 단계 변경)만 items 에 넣고, C 중 단순 재교육은 넣지 않고 같은 파일의 "notes" 배열에만 적는다. 아무것도 없으면 items 를 빈 배열로 쓴다. 규칙 파일·PR·봇 설정은 절대 바꾸지 않는다(제안만).
최종 답은 NO_REPLY 로 끝낸다.

추가: /Users/iyen/.dori/state/policy-review/inbox-owner-*.md 에 리드가 적어 둔 회장님 제안이 있으면 근거로 읽고 해당 항목을 items에 넣는다(근거 링크는 원 슬랙 스레드). 처리한 파일은 이름 끝에 .done 을 붙인다.
