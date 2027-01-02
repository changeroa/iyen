# Work wake 운영 / 일일 대조

## 범위와 원본

`workWake: {"mode":"on"|"off", "botUserIds":["역할 봇 사용자 ID"]}`를 **`DORI_CONFIG`가 가리키는 설정 파일(미지정 시 `iyenHome()/config.json`)**에 둔다. Slack 어댑터 설정 파일과 혼동하지 않는다. 봇 이름이 아니라 사용자 ID를 넣는다. 원문 inbox의 `source`, `id`, `user`, `text`, 채널·스레드·시각은 변경하지 않는다. 판정 부가 필드는 `wakeGate: {verdict: "hold"|"wake", reason, at, until?, deliveredAt?}`다. `until`은 보류 뒤 해제되어도 보존되므로 최종 verdict만으로 과거 보류를 세지 않는다. 원래 ID별 accept/finish 경로는 유지한다.

- 회장님 글은 DB보다 먼저 기존 개별 우선 경로로 보낸다.
- 이연이 멘션과 DM, 판단 불명은 즉시 전달한다.
- 역할 봇 글은 한 줄짜리 `착수: … / 예상 N분`만 최대 10분 또는 다른 작업 종료 때까지 보존하여 기존 묶음 경로로 전달한다. 다른 역할 봇 멘션은 하나까지 괜찮다. 이연이·리드·회장님·오빠·물음표·`<!channel>`류가 있거나 여러 줄이면 바로 전달한다. `진행:`, `지연:`, 다른 봇을 부른 글, 결과 글은 모두 바로 전달한다. 글의 낱말로 뜻을 판단하지 않는다.
- 감시 알림(`source: overdue`)은 모든 줄이 역할 봇의 정상 순서 대기일 때만 같은 방식으로 묶는다(`reason: queued`). 담당 봇이 지금 하는 일이 있고 그 일의 기한이 지나지 않았으며, 알림의 일이 아직 시작 전이어야 한다. 기다리는 일 자체의 기한이 지난 것은 상관없다. 대상은 `[시작 안 함]`, `[기한 지남]`, `[기한 30분 넘김]`이고, 판단은 감시가 붙인 규칙·대상(`alerts`)과 `wake-snapshot`의 `waiting`으로만 한다. 한 줄이라도 다르거나(유휴, 하는 일의 기한 초과, `[진전 없음]` 등), 실행·기한 기록이 없거나 오래됐거나, 담당이 이연이면 기존 경로로 바로 전달하고 `wakeGate`도 적지 않는다. 옛 감시의 `[OVERDUE]` 알림도 바로 전달한다(`MENTION_UNACKED`는 이연이가 답할 차례라는 뜻이다).
- 작업 DB의 차례는 새로 생기거나 바뀐 것만 깨운다. 본 차례는 inbox 옆 `work-wake-seen`에 적는다. 이 파일이 없으면(처음 켤 때) 그때 열려 있는 차례를 기준선으로 적기만 하고 깨우지 않는다. 재시작과 off→on에서는 파일이 남아 있어 그 사이 생긴 것만 온다. 파일을 지우면 다시 기준선부터 시작한다.
- 이연이가 직접 한 것은 깨우지 않는다. 행위자 이름은 레인과 같을 수 있어 쓰지 않는다. `start.ts`가 `IYEN_LEAD_TERMINAL`에 리드 터미널을 적고, `HC_TERMINAL_ID`가 그것과 같은 곳에서 실행해 DB가 반영했다고 답한 `work open`·`change`·`wait`·`done`·`accept`·`reject`만 `~/.work/own/`에 표시한다. `done`과 `accept`는 닫은 일에서 이어지는 자기 다음 일(`--then`, `--next`)을, `done`의 자기 검수와 `reject`는 다시 자기 차례가 된 그 일을 표시한다. `--then`을 남이 적었어도 닫거나 검수한 이가 이연이면 깨우지 않는다. 레인은 그 터미널에서 띄운 것만 레인 장부의 `openedByLead`로 표시한다. 표시가 없으면(답을 못 받음, DB 거절, 다른 터미널) 깨운다. 명령이 답을 기다리는 동안(최대 15초) 그 일의 차례는 다음 조회로 미룬다.
- 기한만 바뀐 것은 누가 바꿨든 새 차례가 아니다(개정 번호 하나가 올랐고 상태·제출·담당 번호·기다림이 그대로). 마지막으로 본 값은 inbox 옆 `work-wake-turns`에 적는다.
- 기한 초과와 기다린 것(CI·검사·레인·앞일)이 끝난 알림은 이 두 규칙과 상관없이 온다.
- 답할 의무(`ob:reply:msg:…#iyen`)는 원래 글이 수신함에 있거나 이미 전달됐으면 새로 깨우지 않는다. 기한이 지났는데 답이 없으면 한 번 깨운다.
- `node_silent`는 DB가 기기 기록이 끊겼다고 답한 경우다. DB는 정상인데 받아 둔 답이 30초를 넘겨 못 쓰면 `snapshot_stale`로 따로 적는다.
- 부모 창 라벨이 검증된 도우미의 일반 상태만 동일하게 취급한다. 부모 미확인·정지·꺼짐 및 부모 완료·실패·질문은 보류하지 않는다.
- 새 AI 분류, 새 기한 감시, 새 DB 테이블은 추가하지 않는다. 꺼진 `dev.iyen.herdr-lead` 알림을 되살리지 않는다.

`work-wake-decisions.jsonl`과 `work-wake-health.jsonl`은 inbox 옆에 원문 없이 판정 변경 및 정상·DB 장애·설정 복귀 시각을 기록한다. 일일 보고에서 이 로그의 구간을 함께 보관한다. 도우미 생성 지시에는 `dori.parent=$HC_TERMINAL_ID`, `dori.lane=<실제 레인 키>`, `dori.managed=1` 및 부모의 `herdr.space` 라벨이 포함된다. tracker의 부모 라벨과 실제 레인 registry의 본창 주소가 모두 일치해야 일반 상태를 보류한다. 라벨 없는 창의 기존 경보는 바꾸지 않는다. 소속이 확인된 도우미 창의 생성과 정상 종료(`exited`, 종료 코드 0)는 깨우지도 묶지도 않고 `wakeGate.verdict: record`로 닫아 원문만 남긴다. 실패·`hc kill`·연결 끊김으로 끝났거나, 부모가 끝났는데 남아 있거나, 소속을 확인하지 못하면 전처럼 깨운다. 대조에서는 `recorded`로 따로 센다.

## 설치와 적용

1. 기존 inbox 보관 위치와 런타임 설정 파일, workd 연결을 확인한다. 실제 경로를 운영 기록에 남긴다. 새 커밋의 workd와 dispatcher를 함께 적용한 뒤 `bin/work wake-snapshot` 읽기 전용 조회를 수행한다. 이전 workd가 새 op를 모르거나 재시작 순서가 뒤바뀌면 fail-open으로 기존 전달을 유지한다. `healthy:true`, snapshot `at`, 기기 기록의 신선도와 차례/대기 종료를 확인한다. 조회가 실패하거나 만료되면 보류가 아니라 fail-open이어야 한다.
2. `botUserIds`에 실제 역할 봇만 넣는다. 설정 원본과 inbox를 백업하고 전환 시각을 KST 및 UTC로 기록한다. 설정 파일을 별도 감사 전용 설정과 혼동하지 않는다.
3. 담당 검토자 리뷰와 CI(재시작·설정 복귀·DB 장애·모의 시계·개별 전달 증거 포함)가 통과한 뒤 이연이가 병합·적용하고 **바로 `mode:on`으로 활성화**한다. shadow 대기 기간을 두지 않는다. 이 문서는 CI 통과나 실제 적용을 주장하지 않는다.
4. 회장님 우선 전달, 일반 봇 보류, 다른 일 종료/10분 한도 해제, 원래 ID별 accept/finish를 확인하고 원문 ID 및 action/receipt 링크를 적용 기록에 남긴다. 운영 호출/첫 답은 실제 기록으로만 확인한다.

## 런타임 hot disable / 장애 복구

- 실행 중 같은 설정 파일의 `workWake.mode`를 `off`로 원자적으로 바꾼다. 재배포나 프로세스 정지로 보류 해제를 대신하지 않는다. dispatcher의 다음 설정 재읽기/dispatch tick에서 기존 hold가 `wake`, `reason:disabled`로 풀리고 기존 전달 경로로 flush되어야 한다.
- backlog의 **모든 원래 ID**에 대해 보류 해제와 `deliveredAt` 및 개별 accept/finish/action 증거를 대조한다. 모드가 off라는 사실만으로 flush 완료라 하지 않는다. 진행 중인 작업/용량 제한 때문에 아직 전송되지 않은 것은 pending으로 남기고 담당자가 추적한다. 원문을 삭제하거나 새 ID로 재등록하지 않는다.
- DB 연결 실패/timeout/노드 기록 만료도 fail-open 해제를 확인한다. outage와 rollback을 따로 묶고 시작·종료 시각, snapshot 오류, 영향 ID·링크, 해제 및 실제 전달 증거를 기록한다. 최종 inbox reason만 남으면 중간 장애 구간 전체를 복원할 수 없으므로 별도 장애 기록을 유지한다.
- 장애가 해소된 뒤 fresh한 `wake-snapshot`과 backlog 처리 결과를 확인하고, 기존 적용 결정에 따라 복구 기록을 남기고 on으로 복귀한다. 재시작 후 같은 ID/DB 사건의 중복 전달이 없는지 별도 확인한다.

## 매일 아침: 전날 KST 대조

하루는 Asia/Seoul 00:00 이상 다음 날 00:00 미만이다. 서버 UTC 날짜를 그대로 쓰지 않는다. 보관한 **수신 원문 전체**와 개별 전달/응답 action 기록을 수집한다. 파일 삭제 전 보관본으로 대조한다. 감사기는 읽기 전용이고 Slack/DB에 쓰거나 글을 전달하지 않는다.

```sh
node runtime/work-wake-audit.mjs \
  --inbox /actual/archive/inbox \
  --config /actual/runtime/config.json \
  --day 2026-12-30 \
  --evidence /actual/archive/actions.json > /actual/reports/2026-12-30.json
```

`--evidence`는 생략 가능하지만 그 경우 missing, 첫 답, 효과는 미검증이다. 운영 환경의 현재 시간 대신 과거 시점 재현이 필요할 때만 `--now ISO`를 쓴다. 미래/미완료일은 완전한 관측일로 쓰지 않는다. 감사기는 DB를 새로 조회하지 않는다. 현재 `wake-snapshot`은 과거 차례의 증거가 아니므로 당시 snapshot/사건과 조회 실패 기록을 따로 보관한다.

매일 다음 **7개 기준**을 검토하고 ID·링크 및 담당/조치 결과를 남긴다.

1. **bot**: 설정에 등록된 slack/slack-dat 역할 봇 수신 건. source+id로 세고 원본 보관 건수와 맞춘다. 일반 사람·회장님 글의 즉시 경로도 별도 표본 확인한다.
2. **immediate**: 보류 흔적(`until`) 없이 wake인 건. 질문·명시 멘션·막힘·불명 글이 즉시 경로를 탔는지 실제 전달 action으로 확인한다. 분류만으로 지연 없음이라 하지 않는다.
3. **held**: 현재 hold 또는 보존된 until이 있는 건. 최대 10분/다른 일 종료 해제, 원문 불변, 장애·rollback 해제를 확인한다. `overdueHolds`는 조사 후보이지 확정 놓침이 아니다.
4. **delivered**: cohort의 유효한 `wakeGate.deliveredAt` 보유 건. stamp는 dispatcher의 전송 기록이며 사람의 첫 답/개별 finish를 증명하지 않는다. 실제 action/accept/finish와 대조한다.
5. **pending**: stamp 없는 건(duplicateOf 제외). 상태만 보고 전달 성공/실패를 단정하지 않는다. 일일 보고의 pending은 감사 실행 시 현재 상태이며 과거 자정 상태가 아니다.
6. **missed(놓침) / missing(누락)**: 놓침은 묶음 판정 글에 이연이가 답·병합·티켓 전환·레인 지시·회장님 보고를 했고, 게시 뒤 10분 안에 같은 일(스레드·티켓·PR)로 DB 또는 멘션이 깨운 기록이 없는 경우다. `actions`와 `wakes`의 완전한 보관 및 같은 일 연결이 없으면 놓침을 미검증으로 둔다. 도우미 status도 원본 개별 파일·wakeGate를 그대로 검사하며 별도 요약 글로 대체하지 않는다. 누락은 별도로 독립된 원문/DB 사건의 기대 전달 목록과 완전한 action 기록을 대조한다. `missing`은 감사 실행 시까지 due가 지났으나 delivery action이 없는 기대 ID다. 기한 뒤에라도 전달된 지연은 별도로 조사한다. 원본/기대/action 보관 범위가 불명하면 0 대신 `unverified`로 둔다.
7. **duplicate**: 반복 source+id 및 동일 ID에 대한 서로 다른 delivery action ID를 조사한다. 같은 action 로그를 두 번 읽은 것은 중복 전송이 아니다. 원래 각 ID의 개별 처리와 DB 사건의 중복을 확인한다. inbox 파일만으로 중복 없음은 확정할 수 없다.

놓침·누락·중복 발생 시 원인을 확인하고 위 hot disable/flush로 즉시 대응한다. 매일 아침 전날 KST의 봇 글 수·바로/묶음·놓침 수와 링크·누락/중복 및 장애/되돌리기 구간을 담당자가 기존 작업 스레드에 보고한다. **새 감사 도구는 JSON만 출력하며 자동 Slack 발송하지 않는다.**

`groups.outage`와 `groups.rollback`은 위 7개 기준에 대한 보조 분해다. bot/held/delivered 등은 겹치는 집합이므로 합산하지 않는다. 회장님/봇/도우미와 DB 생성 이벤트도 서로 혼동하지 않는다. `unclassified`와 invalid/파싱 오류는 수집 누락 가능성으로 조사한다. 손상 파일은 조용히 건너뛰지 않고 명령이 실패한다.

### 독립 action 증거 형식

```json
{
  "coverage": {"expected": true, "deliveries": true, "responses": true},
  "expected": [{"eventId":"slack-123.456","dueAt":"2026-12-30T01:10:00+09:00","link":"https://example.invalid/source-record"}],
  "deliveries": [{"eventId":"slack-123.456","at":"2026-12-30T01:09:00+09:00","actionId":"actual-delivery-id","link":"https://example.invalid/delivery-record"}],
  "responses": [{"eventId":"slack-123.456","at":"2026-12-30T01:09:20+09:00","actionId":"actual-first-response-id","link":"https://example.invalid/response-record"}]
}
```

추가 증거 필드:

- `actions`: `{eventId, at, actionId, type, workKeys, link}`. type은 `response`, `merge`, `ticket_transition`, `lane_instruction`, `owner_report` 중 하나이며 **이연이의 실제 행위만** 연결한다.
- `wakes`: `{at, actionId, kind:"db"|"mention", workKeys, link}`. workKeys는 같은 일을 연결하는 정규 키 목록(예: `thread:C123/123.456`, `ticket:IYEN-400`, `pr:owner/repo#123`)이다. 글 원본의 스레드 또는 행위 기록의 workKeys와 교집합으로 연결한다. 텍스트 유사도로 추정하지 않는다. `coverage.actions`, `coverage.wakes`는 각각 완전한 보관을 확인한 경우만 true다.
- `turns`: `{eventId, at, turnId, wakeActionId, messageKind, executionToolCalls:[]}`. `at`은 해당 글이 리드 세션을 실제 깨운 시각이며, 수신 날짜가 달라도 이 시각의 KST 날짜에 집계한다. 리드를 깨운 글에 대응하는 **전체 턴**을 연결하며, executionToolCalls에는 고정한 `leadwake.py` 규칙으로 분류한 실제 실행성 도구 호출만 넣는다. 호출 없음은 관측된 빈 배열이지 생략 필드의 기본값이 아니다. `coverage.turns:true` 및 `ruleVersion`(집계기/leadwake.py 분류 버전)을 기록해야 비율을 관측값으로 낸다. messageKind별 분자/분모도 출력한다.

예시는 형식만 설명한다. 실제 결과가 아니다. coverage=true는 운영자가 해당 범위의 완전한 원문/DB 기대 목록과 독립 action 보관을 확인했다는 선언이다. inbox stamp로 이 파일을 만들어 coverage를 자동 확정하지 않는다. 응답은 실제 첫 유효 답이며 수신 ack/진행 알림/전달을 답으로 꾸미지 않는다. 기대 목록은 dueAt 날짜 기준, 나머지 일일 수치는 receivedAt(없으면 at) 날짜 기준이므로 서로 다른 cohort가 될 수 있다. 링크가 없는 항목은 추적 경로를 보충한다.

## 효과 비교: 기존 완전한 전 3일 + 후 3일

- 전환 **직전의 이미 존재하던 완전한 KST 3일**과 **전환 다음 날부터 완전한 KST 3일**을 비교한다. 모의/재생 자료로 baseline을 만들지 않는다. 날짜·수집 범위·채널 구성·봇 설정·장애/rollback을 기록하고 집계기 버전, 입력 범위, 분류 규칙, 응답 연결 규칙을 고정한다.
- `wakeRatio`는 읽고 닫은 턴의 비율이다. 분모는 리드를 깨운 글에 대응하는 전체 턴, 분자는 `leadwake.py`의 실행성 도구 호출이 하나도 없는 턴이다. 전후 분자/분모와 글 종류별 결과를 공개하고 **전환 후 전체 비율이 10% 미만**인지 평가한다. 호출 감소율이나 봇 글 대비 wake 비율로 대체하지 않는다. 실제 턴/action 증거가 없으면 비율은 미검증이다.
- 첫 답은 **원래 게시 시각부터** 첫 유효 답까지다(수신 시각 아님). Slack은 `ts`, Telegram은 `sentAt`, 그 밖에는 보존한 `postedAt`/`at`을 쓴다. 회장님 글(Slack의 `principal:true`, 다른 메신저의 `owner:true`) 과 리드를 부른 봇 글(`calledBot`: mention 또는 called 판정)을 별도로 집계한다. 두 집단 모두 전환 후 중앙값이 기준 기간보다 늘지 않아야 한다. 실제 응답 연결, 같은 채널/연결 규칙, 표본 수와 미응답 건수·각 대기 시간을 공개한다. 표본 없음/응답 연결 불명은 통과 판정하지 않는다. 절대 18초를 기준으로 삼지 않는다.
- 일일 firstResponse는 독립 response action 표본의 관측값이지 효과 통과가 아니다. 3일 중앙값은 일별 중앙값 평균이 아니라 실제 표본을 합쳐 계산한다. 관측 종료 시 남은 묶음까지 모두 전달한 후 원문 사건 ID와 전달 action을 대조하여 **누락 0·중복 0**을 판정한다. snapshot stamp만으로 0을 선언하지 않는다.
- baseline/후 3일 또는 실제 action 증거가 없으면 **효과 미검증**, 놓침 증거가 없으면 **놓침 미검증**으로 보고한다. 구현/CI 시험 통과, 적용 확인, 실측 효과 통과를 분리한다.

## 검증 파일

`runtime/work-wake-audit.test.mjs`는 임시 디렉터리 안에서 KST 경계, 원문 불변, 보류 후 해제, 장애/rollback 분해, 증거 부재, 실제 action 대조, 중복 및 read-only CLI를 검증하도록 작성되어 있다. `node --test runtime/work-wake-audit.test.mjs`로 실행한다. 실제 운영 관측 통과 여부는 이 시험과 별도로 판정한다.
