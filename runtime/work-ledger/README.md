# 약속 장부 (IYEN-352)

받은 글을 닫을 때 결과를 묻고, 옛 장부(`worklog.jsonl`, 이연이의 알람)의 열린 일을 작업 DB로 옮깁니다. 스위치는 `~/.work/ledger.json`이고 감시와 따로입니다. 파일이 없거나 읽을 수 없으면 꺼진 것으로 봅니다.

```json
{"mode": "on", "actors": ["iyen", "owner", "po", "pm", "plan", "design", "dev", "bd"]}
```

`actors`는 일을 맡을 수 있는 이름이고 DB의 `actors.conf`와 같아야 합니다. 되돌리려면 `mode`를 `off`로 바꿉니다. 그 순간부터 `inbox finish`는 예전처럼 결과를 묻지 않습니다.

## 닫을 때 (`outcome.mjs`)

`outcomeOf(item, args, {sent})`가 `message.closed`에 넣을 결과를 돌려주거나, 닫지 않고 되돌립니다. 로컬 파일만 쓰므로 DB가 끊겨도 닫을 수 있습니다. 묻는 것은 사람이 보낸 글뿐이고, 모니터 알림과 레인 보고는 묻지 않습니다.

| 되돌리는 까닭 | 뜻 |
|---|---|
| `OUTCOME_REQUIRED` | `--replied`, `--no-reply`, `--carry` 가운데 하나가 없거나 틀림 |
| `PROMISE_UNREGISTERED` | 보낸 글에 약속 같은 말이 있는데 이어 갈 일이 없음. `--carry`나 `--no-promise "까닭"` |
| `DUE_REQUIRED`, `HOLDER_UNKNOWN` | 이어 갈 일의 시각이나 담당이 틀림 |

## 옮기기 (`migrate.mjs`)

`work` 명령(`WORK_BIN`으로 바꿀 수 있음)으로만 DB에 적습니다.

```sh
cd ~/.dori/runtime/work-ledger
node migrate.mjs plan > /tmp/draft.json      # 열린 worklog와 울리지 않은 알람. 이연이가 holder와 due를 채우고 제목을 확인합니다
node migrate.mjs apply /tmp/draft.json       # 하나라도 비면 아무것도 옮기지 않습니다. --fill: 빈 담당은 이연이, 빈 기한은 사흘 뒤
node migrate.mjs check                       # equal: true면 건수가 같고 모두 담당과 기한이 있습니다
```

다시 돌려도 겹쳐 열리지 않습니다. 옛 장부는 고치거나 지우지 않습니다. 켠 뒤 이레 동안 날마다 `check`를 돌려 `onlyOld`(옛 장부에만 있는 열린 일)가 비어 있는지 봅니다. 있으면 `plan`부터 다시 해서 옮기고 이레를 다시 셉니다. `closedInNew`는 새 장부에서 끝났는데 옛 장부에는 열려 있는 일입니다.
