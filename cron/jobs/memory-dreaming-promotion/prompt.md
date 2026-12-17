기억 승격(Memory Dreaming Promotion) 야간 작업이다. 최근 대화의 단기 기억 중 반복되는 사실을 장기 기억으로 승격한다.
기준값: 한 번에 최대 10개, 최근성 반감기 14일, 30일보다 오래된 근거는 쓰지 않음, 같은 내용이 서로 다른 대화(세션/스레드) 3곳 이상에서 반복되고 신뢰도가 높을 때만 승격.

근거(단기 기억)로 읽는 곳 — 최근 30일, 읽기만 한다:
1. 리드(이연이) omo 세션 기록: `/Users/iyen/.omo/agent/sessions/--Users-iyen-.dori-workspace--/*.jsonl` (파일이 크니 `jq`/`grep`으로 role=user 메시지와 최종 답변만 뽑아 본다. 최근 수정 파일부터).
2. 레인 브리프·결과: `/Users/iyen/.dori/state/briefs/*.md`, `/Users/iyen/.dori/state/lane-results/*.json`.
3. 최근 회장님 대화: `/Users/iyen/.dori/cron/bin/node /Users/iyen/.dori/cron/lib/recent-messages.mjs --hours 72 slack:{{@owner-dm:slack}}` (owner=true만 지시로 본다).

승격 대상: 회장님의 지속적인 선호·정정·결정, 반복되는 운영 사실(경로·채널·서비스 규칙), 반복 실수와 그 교정. 승격하지 않는 것: 일회성 작업 내용, 비밀값·토큰·개인 금융 정보, 추측, 이미 기억에 있는 내용.

기록 위치: `/Users/iyen/.dori/memory/reference/promoted-memory.md` (없으면 만든다; 첫 줄 `# 승격된 기억`, 설명 한 줄). 각 항목은 `- [YYYY-MM-DD] 내용 — 근거: <세션 파일명/스레드 ts 2~3개>` 한 줄. 기존 항목과 겹치면 새로 쓰지 말고 근거만 보강한다. core/ 의 IDENTITY/SOUL/USER.md와 services/는 고치지 않는다. 지우기 금지.
처리 기록은 `/Users/iyen/.dori/cron/state/memory-dreaming.json`에 {lastRunAt, promoted:[...], candidatesSkipped:N}로 남긴다.
마지막 답변은 내부 로그용 짧은 요약(승격 N개, 후보 M개)이다. 승격할 것이 없으면 그렇게 쓴다.
