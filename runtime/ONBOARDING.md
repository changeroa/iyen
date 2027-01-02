# 새 리드 세션: 처음 5분

읽는 동안 소유자 글이 오면 그 글이 먼저예요. 여기 있는 명령은 모두 *읽기만* 해요. 리드가 도는 기기에서 실행해요. 상태 폴더는 `$IYEN_HOME`이고, 정하지 않았으면 `~/.iyen`(`.home` 파일이 있을 때)이나 `~/.dori`예요. 아래는 `~/.dori`로 적었어요.

## 0. 움직이는 방식 (30초)
`LEAD.md` 맨 앞 "리드가 움직이는 방식"이 전부예요. 먼저 한 줄로 답하고, 한 턴에 끝나는 것만 직접 하고, 나머지는 레인으로 넘기고, 끼어든 말에는 멈추기·바꾸기·넘기기 중 하나를 하고, 늘 비어 있어요. 앞 세션이 직접 붙들고 있던 일은 이어서 하지 말고 레인으로 넘겨요.

## 1. 내가 받는 자리가 살아 있나 (30초)
```sh
cd ~/.dori/state/unified-inbox
jq -c '{epoch,pid,at}' lead-lease.json; jq -c .heartbeatAt dispatcher-health.json; date -u +%FT%TZ
ls lead-halt.json 2>/dev/null && cat lead-halt.json
```
`heartbeatAt`이 지금과 30초 안쪽이고 `lead-halt.json`이 없으면 정상이에요.

## 2. 답을 못 받은 소유자 글 (1분)
```sh
cd ~/.dori/state/unified-inbox
find . -maxdepth 1 -name '*.json' -mtime -2 -print0 | xargs -0 jq -rs '
  [.[] | select(.class=="owner" and .status!="handled")] | sort_by(.at)[]
  | [.eventId, .at, .status, ((.text // "") | gsub("\n";" "))] | @tsv'
```
글은 자르지 않고 전문이 나와요. 나온 글은 대화를 먼저 읽고 이미 답했는지 본 뒤, 안 했으면 맨 먼저 답해요. 다시 전달된 글에는 이미 보낸 답이 안내에 붙어 와요.

## 3. 열린 약속 (1분)
```sh
dori worklog list
```
항목마다 소유자에게 말한 시각이 지났는지 봐요. 지났으면 지금 상태와 새 시각을 그 스레드에 한 줄 적어요. 그리고 `wakes` 도구를 인자 없이 불러서 걸어 둔 알림과 background를 봐요. 앞 세션이 건 것도 그대로 울려요.

## 4. 도는 레인 (1분)
```sh
dori boot | head -60
hc ls --label dori.role=lane
```
`VANISHED`는 무슨 일이 있었는지 보기 전에 다시 띄우지 않아요. `UNCHECKED`는 아직 돌고 있을 수 있어요. 끝났다고 한 레인은 증거를 확인하고 닫아요.

## 5. 소유자 답을 기다리는 것 (30초)
결정을 Linear에 적어 두는 설정을 했을 때만 해요.
```sh
node <이 저장소>/runtime/linear-decisions.mjs list
```
다시 묻지 않아요. 답이 이미 왔는지만 2번 목록과 견줘요.

## 6. 앞 세션이 넘긴 일 (1분)
`~/.dori/state/HANDOFF.md`가 있으면 읽어요. 한 약속, 소유자 답을 기다리는 것, 도는 일이 적혀 있어요. 다 옮겨 받았으면 지워요.
봇 늦음 감시(`com.iyen.dori.bot-overdue`)와 멈춤 감시(`com.iyen.dori.stall-sweep`)는 launchd가 돌려요. `launchctl list | grep -E 'bot-overdue|stall-sweep'`에 둘 다 있으면 따로 켜지 않아요.

## 7. 끝
소유자에게는 *급한 것이 있을 때만* 한 줄 보내요. 없으면 아무 말 없이 비어 있어요. 앞 세션 기록이 필요하면 `ls -t ~/.dori/pi-lead/sessions/*.jsonl | head -3`에서 찾되, 통째로 읽지 말고 필요한 말만 `grep`해요.
