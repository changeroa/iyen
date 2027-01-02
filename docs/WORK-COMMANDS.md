# `work` 명령

일의 상태를 적고 묻는 명령이에요. `bin/work`가 이 기기의 `workd`(소켓 `~/.work/workd.sock`)에 말하고, `workd`가 장부(`~/.work/spool.db`)에 적은 뒤 작업 상태 DB로 보내요. 글 본문과 비밀값은 넣지 않아요. 키, 시각, 짧은 제목만 적어요.

## 출력과 종료 코드

- 표준 출력에 JSON 한 줄이 나와요. `mine`은 온라인이면 배열이고 나머지는 객체예요. `job`만 예외로, 감싼 명령의 출력이 그대로 나와요.
- 종료 코드 `0`: `error`가 없어요. `1`: `error`에 코드가 있고, 까닭이 있으면 `detail`에 있어요.
- **`gate`와 `check`는 막혀 있어도 `0`이에요.** `ok`를 봐야 해요.
- `job`은 감싼 명령의 종료 코드로 끝나요. 신호로 끝났으면 같은 신호로 끝나고, 명령이 없으면 `127`, 실행할 수 없으면 `126`이에요.

## 기록: `work record`

```sh
work record <종류> <대상> [--body '<json 객체>'] [--key <키>] [--actor <이름>] [--at <ISO 시각>]
```

`work event`는 같은 명령의 다른 이름이에요. 답은 `{queued, key, result?, error?, detail?}`예요.

| `result` | 뜻 | `error` | 종료 코드 |
| --- | --- | --- | --- |
| (없음) | 이 기기에 적어 뒀고 DB의 답은 아직 없어요(2초까지 기다려요). 나중에 `work result <키>` | 없음 | 0 |
| `applied` | 반영됐어요 | 없음 | 0 |
| `duplicate` | **다른 기기**가 같은 키와 내용으로 이미 적었어요. 처음에 거절됐으면 `duplicate:conflict:…` | 없음(뒤의 것은 그 까닭) | 0(뒤의 것은 1) |
| `parked:<까닭>` | 앞선 기록을 기다려요. 예: `parked:effect` | 없음 | 0 |
| `conflict:<까닭>` | 지금 상태와 맞지 않아요. 예: `conflict:already_intended` | 아래 표. 없는 까닭은 `REFUSED` | 1 |
| `invalid:…`, `refused:…` | 값이나 칸이 틀렸어요. 예: `refused:unknown_field: text` | `REFUSED` | 1 |

- `queued: true`는 "이 기기에 적었다"는 뜻이에요. 거절된 기록도 `true`이니 `error`를 같이 봐요. 같은 키에 다른 내용이면 `queued: false`와 `KEY_CLASH`이고, `result`에는 먼저 적은 기록의 결과가 나와요.
- 키는 3~300자예요. `--key`를 안 주면 종류, 대상, 내용, 기기와 10분 단위 시각으로 만들어요. 10분 칸이 바뀌면 새 키예요.
- **같은 기기에서 같은 키를 다시 적으면 `duplicate`가 아니라 처음 결과(`applied` 등)가 그대로 나와요.** 그래서 `applied`만으로 "내가 처음"이라고 볼 수 없어요. 한 번만 보내야 하면 시도마다 다른 `--key`를 주세요. 이미 있으면 `conflict:already_intended`가 나와요. 답에 `result`가 없으면 처음인지 아직 몰라요.
- 기록이 꺼져 있으면(`~/.work/disabled`) `{queued: false, disabled: true}`와 `0`이에요.

### 밖으로 나가는 일(`effect`)

```sh
work record effect.intended eff:slack_post:C1:abc --key <시도마다 다른 키> --body '{"kind":"slack_post","target":"slack:C1","ob_id":"ob:logo","recipient":"owner"}'
work record effect.settled  eff:slack_post:C1:abc --body '{"result":"confirmed","ref":"slack:C1/2.1"}'
```

`effect.intended`의 칸은 `kind`, `target`(둘 다 필수), `ob_id`, `recipient`뿐이에요. `effect.settled`는 `result`(`confirmed`, `failed`, `given_up`)와 `ref`(`failed`가 아니면 필수)예요.

## 보기

| 명령 | 답 |
| --- | --- |
| `show <키>` | DB의 행 + `{key, history}`. 없으면 `{error: "NOT_FOUND", detail: <키>}`. DB가 끊기면 `history`와 `stale: true`만 |
| `mine [--who] [--due 2h]` | `[{ob_id, kind, title, due_at, state, waits_for, source_ref, rev, epoch}]`. DB가 끊기면 `{items, stale_since}` |
| `result <키>` | `{key, seq, queued, result, error?}`. 여기서 `queued: true`는 "아직 안 보냈다"예요 |
| `gate <repo#PR> <sha>` | `{ok, blockers}` |
| `alerts` | `{alerts, local}` |
| `status` | `{ok, node, pending, last, connected, halted, disabled}` |

`show`에 쓰는 키는 `ob:` `dec:` `run:` `msg:` `eff:` `sch:` `hold:` `pr:`로 시작해요. `show eff:…`에는 `kind`, `target`, `ob_id`, `recipient`, `result`, `ref`가 있어요. 결과를 모르면 `result`가 `null`이에요.

## 자리와 막음

자리는 `merge:` `deploy:` `env:` `login:` `pr:`로 시작해요. 없으면 `merge:`를 붙여요.

| 명령 | 답 |
| --- | --- |
| `lease <자리> [--ttl 10m] [--run] [--ob]` | `{token, until}`. 막혔으면 `{error: "HELD", detail: "held: <까닭> (<hold 키>)"}`, 남이 쓰면 `BUSY` |
| `check <자리> <token> [--pr] [--sha]` | `{ok, blockers}` |
| `free <자리> <token>` | `{ok}` |
| `hold <자리> --reason [--decision]` | 기록 답 + `{hold_id}` |
| `release <hold> --ref` | 기록 답 + `{hold_id}` |
| `settle <eff> --confirmed <ref>` 또는 `--failed` 또는 `--given-up <까닭>` | 기록 답 |

## 맡은 일과 결정

`--by`는 `30m`, `2h`, `18:00`(서울), `2026-01-31 18:00`, ISO 시각을 읽어요.

| 명령 | 답 |
| --- | --- |
| `open --kind --title --to --by [--key] [--ticket] [--source] [--accept-by] [--after] [--on-decision] [--then '<json>']` | 기록 답 + `{ob_id, due_at}`. `--ticket`이 없으면 key의 `IYEN-번호`가 하나뿐일 때만 티켓 칸에 채워요. 제목에만 번호가 있으면 비워 두고 답의 `note`로 알려요 |
| `change <ob> --rev --why [--to] [--by] [--after] [--on-decision]` | 기록 답 + `{rev}` |
| `wait <ob> --rev --why` 와 `--on-decision`, `--after`, `--clear` 가운데 하나 | 기록 답 + `{rev}` |
| `claim <ob> [--ttl 15m] [--run]` | `{epoch, until}` |
| `done <ob> --evidence [--epoch] [--terminal] [--next '담당: 일 @기한']…` | 기록 답 + `{state, opened}` |
| `accept <ob> --submission [--evidence]` | 기록 답 + `{state, opened}` |
| `reject <ob> --submission --why [--by]` | 기록 답 + `{state}` |
| `cancel <ob> --why` | 기록 답 + `{state}` |
| `ask --key --title [--ref] [--ticket] [--hold <자리>]` | 기록 답 + `{decision_id, origin_ref, hold_id?}` |
| `answer <dec> --choice --ref [--revision] [--release-hold]` | 기록 답 + `{woke}` |
| `applied <dec> --revision --ref` | 기록 답 |
| `withdraw <dec> --why` | 기록 답 |
| `quiet --until --why [--run]` | 기록 답 |
| `resolve <기록 키> --why` | `{ok}`. `config.json`에 `leadDb`가 있어야 해요 |

`done`은 적기 전에 DB 상태를 보고, DB가 받지 않을 것이면 아무것도 남기지 않고 거절해요. `CLOSED`는 이미 닫힌 일, `STALE_EPOCH`는 번호가 없거나 틀린 것(답의 `epoch`를 `--epoch`로 붙여요), `NEXT_REQUIRED`는 `--next`나 `--terminal`이 빠진 것이에요. DB가 끊겨 있으면 그대로 적어요. `open`의 `--kind`는 `reply`, `deliver`, `handoff`, `relay`, `review`, `accept`, `merge`, `deploy`, `followup`, `check`, `investigate` 가운데 하나만 받아요.

## 예약 작업

```sh
work job-on <이름> --every 24h --to <담당> [--used-by <이름>[,<이름>]]… [--title] [--grace 5m]
work job-off <이름> --why <까닭> [--consumers-checked]
work job <이름> -- <명령> [인자…]
```

- `job-on`은 `--every`와 `--to`가 필수예요. 답은 기록 답이고, 같은 설정이면 `{queued: true, key, unchanged: true}`예요. `--used-by`는 이 작업의 결과를 쓰는 작업이에요. 적혀 있으면 `job-off`가 `USED_BY`로 거절해요.
- `job`은 끝난 결과를 `schedule.ok`나 `schedule.bad`로 적어요. 적지 못해도 감싼 명령의 출력과 종료 코드는 그대로예요. `job-on`을 안 한 이름이면 `~/.work/refusals.jsonl`에 `SCHEDULE_UNKNOWN`만 남겨요.

## 밤 대조

```
work reconcile [--since 24h|ISO] [--until ISO] [--json]
work audit [--json]
```

`reconcile`은 이 기기의 수신함↔message, 레인 장부↔run, `turns.jsonl`↔run을 건수와 빠진 키로 적어요. 막 들어온 2분은 빼요. 훅이 놓쳐 `workd`가 수신함을 다시 훑어 채운 기록은 DB에 있어도 빠진 것으로 세요(`workd`가 죽었을 때 남긴 파일은 프로그램이 적은 것이라 세지 않아요). 닫기 훅이 함께 보내는 받음·넘김 기록은 그 훅이 빠진 것을 메워 주지 않아서, 처음 적히는 것이면 똑같이 세고 원래 훅의 기록이 늦게라도 오면 지워요. `turns.jsonl`의 턴은 역할과 시작 시각으로 찾고, `ran: false`인 줄은 세지 않아요. `audit`는 장부와 DB 표 12개의 글자 칸을 훑어(`event`, `event_result`, `event_key_clash`, `command_log`는 기기 계정에 조회 권한이 없어 보지 않아요) 긴 글, 줄바꿈, 비밀값 모양, 수신함 본문을 찾아요(값은 찍지 않아요). 빠진 것이나 걸린 칸이 있으면 종료 코드 1이에요. 둘 다 읽기만 하고, 스레드에 올리는 것은 돌린 사람이 해요.

## 오류 코드

| 코드 | 뜻 |
| --- | --- |
| `OFFLINE` | `workd`나 DB에 닿지 않거나 이 기기에 설정이 없어요 |
| `NOT_FOUND` | 그런 키가 없어요 |
| `REFUSED` | 인자나 값이 틀렸거나, 이름이 따로 없는 거절이에요. `detail`이나 `result`를 봐요 |
| `KEY_CLASH` | 같은 키에 다른 내용이 있어요 |
| `HELD`, `BUSY` | 자리가 막혔어요, 다른 실행이 쓰고 있어요 |
| `NOT_OPEN`, `WAITING`, `CLAIMED_BY` | `claim`을 못 해요: 열려 있지 않아요, 답이나 다른 일을 기다려요, 다른 실행이 잡았어요 |
| `ALREADY_OPEN`, `CLOSED`, `STALE_REV`, `STALE_EPOCH`, `STALE_SUBMISSION`, `NOT_ACCEPTOR`, `WAITS_FOR_ITSELF`, `HOLDER_UNKNOWN` | 맡은 일의 지금 상태와 맞지 않아요 |
| `DUE_REQUIRED`, `WHY_REQUIRED`, `EVIDENCE_REQUIRED`, `NEXT_REQUIRED` | 필요한 값이 빠졌어요 |
| `ALREADY_ASKED`, `ONLY_LEAD_ASKS`, `STALE_REVISION`, `ALREADY_SETTLED` | 결정. `ALREADY_ASKED`에는 `decision_id`, `origin_ref`, 있으면 `answer`, `answer_ref`가 같이 와요 |
| `ALREADY_CONFIRMED` | 이미 확인된 `effect`예요 |
| `USED_BY` | 이 작업의 결과를 쓰는 작업이 있어요 |

## 준비

`~/.work/config.json`이 있어야 기록해요: `{"node", "actor", "db": {"host", "port", "database", "user", "passfile", "ca"}}`. `node`와 `actor`는 DB에 등록된 이름이에요. `workd`는 `node runtime/work/workd.mjs`로 띄워요. `workd`가 꺼져 있으면 기록은 `~/.work/fallback`에 남고 다음에 켤 때 들어가요. `WORK_DIR`, `WORK_ACTOR`, `WORK_RUN`으로 폴더, 이름, 실행을 바꿀 수 있어요.
