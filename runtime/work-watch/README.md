# 작업 상태 DB로 감시하기 (IYEN-352)

1분마다 작업 DB의 표를 보고, 멈춘 일을 이연이에게 한 번 알립니다. Slack 글은 읽지 않습니다. 무엇이 멈춤인지는 DB의 `work.problems()`가 정하고, 여기서는 보내기만 합니다.

| 파일 | 하는 일 |
|---|---|
| `watch.mjs` | 한 번 보고 보냅니다. launchd나 systemd가 1분마다 띄웁니다. |
| `tickets.mjs` | Linear 티켓과 DB의 열린 일을 대조합니다. |
| `db.mjs`, `send.mjs`, `config.mjs` | DB 읽기, 보내기, 켜기 스위치 |
| `old-watch.mjs` | 옛 감시(`stall-sweep`, `bot-overdue`)가 부릅니다. 새 감시가 켜져 있으면 옛 감시는 파일에만 적습니다. |
| `compare.mjs` | 날마다 옛 감시와 새 감시를 대조하고, 이연이의 판정을 적습니다. |

## 누구에게 가나

모든 알림은 이연이에게만 갑니다. 규칙이 다른 담당을 가리키면 줄 끝에 `담당 dev`처럼 적습니다. 회장님께 가는 글은 `lead-watch`(IYEN-350)의 두 글뿐입니다.

- **두 곳에서 돌아도 한 번**: 알림마다 DB의 `alert_take`로 한 곳만 맡습니다. 맥미니(`lead`)가 먼저 보내고, 3분 동안 아무도 안 보낸 것만 다른 곳(`standby`)이 보냅니다.
- **기록이 끊긴 기기**: `모름` 하나만 알립니다. 그 기기의 기록으로 판정하는 알림은 기록이 다시 올 때까지 붙잡아 둡니다.
- **일꾼과 PR 검사가 끝났을 때**: 완료 알림은 IYEN-311이 합니다. 여기서는 15분이 지나도 이어받은 이가 없을 때만 `끝났는데 일이 남음`, `병합 기다림`을 알립니다.
- **넘기고 끝난 실행**(`handed`): 완료 알림이 없으므로 15분을 기다리지 않습니다. 끝난 지 10분 동안 새 실행도 담당 변경도 없으면 `넘긴 일이 멈춤`을 알립니다.
- **답을 기다리는 일**: 기한을 하루 넘기면 질문 하나에 `오래 기다림` 하나로 묶어 알립니다. 기한 전에는 알리지 않습니다.
- **DB가 끊겼을 때**: 5분 뒤 맥미니가 한 번 알립니다. 이연이의 기한은 받아 둔 것으로 계속 알리고, 다시 붙으면 DB에 "이미 알림"으로 적습니다. 새 감시가 10분 넘게 DB를 못 보면 옛 감시가 다시 울립니다.

## Linear와 대조

DB에 안 적힌 일은 DB만 봐서는 알 수 없습니다. 그래서 `lead`의 감시가 5분마다 Done·Canceled가 아닌 Linear 티켓을 읽어 DB의 열린 일과 맞춰 봅니다. Linear 읽기 키는 옛 감시(`stall-sweep`)가 쓰는 것과 같습니다.

- `stall-hold-until`이 지났는데 DB에 그 티켓의 열린 일이 없거나, 열린 일의 기한이 모두 그 시각과 다르면(분 단위) 알립니다.
- Ready·In Progress 티켓에 열린 일이 없으면 알립니다. 미룬 시각이 남은 티켓은 뺍니다.
- 어긋남이 10분 이어지면 한 번 알리고, 풀리면 닫습니다. 알린 기록은 `watch-state.json`의 `ticketLog`에 두고 이레 대조가 함께 봅니다.
- Linear를 못 읽으면 아무것도 새로 알리거나 닫지 않고 로그에 `linear_unreadable`만 남깁니다.

## 한계

- Linear 대조는 `lead`만 합니다. 맥미니가 멈춘 동안에는 대조하지 않습니다.
- 보낸 직후, 보냈다고 적기 전에 기기가 꺼지면 다른 기기가 다시 보낼 수 있습니다. 이때는 글에 "두 번 보일 수 있어요"가 붙습니다.
- DB가 끊긴 동안 역할 봇의 기한과 예약 작업은 알리지 않습니다. 끝났는지 알 길이 없기 때문입니다.
- 맥미니와 DB가 함께 멈추면 `lead-watch`의 글만 갑니다.

## 설치

`<...>`는 실제 값입니다. **주소, 채널, 계정은 저장소에 넣지 않습니다.**

1. DB 서버의 `accounts.conf`에 감시 계정을 기기마다 한 줄씩 더하고 `bin/prepare.sh`, `bin/make-accounts.sh`, `pg_reload_conf()`를 합니다(`work-db/README.md` 6절).

   ```
   work_watch_a  watch  -  <맥미니 주소>  -
   work_watch_b  watch  -  <다른 기기 주소>  -
   ```
2. 두 기기에 `runtime/`을 옮깁니다. **`runtime/package.json`·`bun.lock`도 옮기고 `bun install`을 합니다.** `stall-sweep.mjs`와 `bin/bot-overdue.mjs`는 `runtime/work-watch/`가 있어야 돕니다. 이 폴더를 먼저 옮깁니다.
3. 기기마다 `~/.work/watch.json`(0600)을 만듭니다.

   ```json
   {"mode": "off", "role": "lead", "node": "<DB에 적힌 기기 이름>",
    "db": {"host": "<주소>", "port": 5432, "user": "work_watch_a", "ca": "<ca.crt 경로>", "passfile": "<pgpass 경로>"}}
   ```

   다른 기기는 `"role": "standby"`로 하고, 이연이를 부르는 기존 보내기 명령을 `send`에 적습니다. `{text}`가 글로 바뀝니다. 맥미니는 `send` 없이 통합 수신함에 바로 넣습니다.

   ```json
   "send": ["<slack-post 경로>", "--channel", "<채널>", "--text", "<@이연이> {text}"]
   ```
4. 맥미니는 체크아웃(`~/work/iyen-live`)에서 launchd에 두 개를 등록합니다.

   ```sh
   for name in work-watch work-watch-daily; do
     agent=~/Library/LaunchAgents/com.iyen.dori.$name.plist
     node runtime/plist.mjs runtime/work-watch/com.iyen.dori.$name.plist > "$agent"
     plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
   done
   ```
5. Linux는 `work-watch.service`의 `ExecStart`를 실제 경로로 고쳐 `~/.config/systemd/user/`에 타이머와 함께 두고 `systemctl --user enable --now work-watch.timer`를 합니다.

## 켜고 끄기

`~/.work/watch.json`의 `mode`만 바꿉니다. 다음 분부터 바뀝니다. 약속 장부의 스위치(`~/.work/ledger.json`)와는 따로입니다.

| mode | 새 감시 | 옛 감시 |
|---|---|---|
| `off`(기본) | 아무것도 안 함 | 그대로 |
| `shadow` | DB에서 판정만 하고 보내지 않음 | 그대로 울리고 파일에도 적음 |
| `on` | 보냄 | 파일에만 적음 |

- `on`은 맥미니부터 켭니다. 옛 감시는 맥미니의 스위치만 봅니다.
- 켜는 순간 열려 있던 문제가 한꺼번에 갑니다. 먼저 `shadow`로 하루 두고 `work.alert`를 봅니다.
- 되돌리려면 두 기기에서 `off`로 바꿉니다. 옛 감시가 바로 다시 울립니다.

## 이레 대조

`compare.mjs daily`가 날마다 09:10에 전날까지를 `~/.work/watch-diff/<날짜>.json`에 적고, 옛 감시만 잡은 것이 있으면 이연이의 수신함에 넣습니다. 이연이는 하나씩 판정합니다.

```sh
node ~/work/iyen-live/runtime/work-watch/compare.mjs judge <날짜> '<키>' real|false --why "까닭"
node ~/work/iyen-live/runtime/work-watch/compare.mjs week      # clean이 7이면 passed: true
```

진짜 멈춤(`real`)이 있거나 판정하지 않은 날, 대조가 빠진 날, 하루 종일 켜져 있지 않았던 날에서 셈이 끊깁니다. `passed`가 `true`일 때만 옛 감시를 지웁니다. 같은 티켓·스레드의 알림이 앞뒤 2시간 안에 나갔으면 "둘 다 잡음"으로 짝짓습니다. 짝이 맞는지는 파일의 `both`에서 가끔 확인합니다.

## 시험

```sh
work-db/backup/bin/get-pg18.sh /tmp/pg18     # 처음 한 번
WORK_DB_PG=/tmp/pg18 node --test --test-concurrency=2 runtime/work-watch/watch.test.mjs runtime/work-watch/watch-db.test.mjs runtime/work-ledger/ledger.test.mjs
```

PostgreSQL 18이 없으면 `watch-db.test.mjs`는 건너뜁니다. CI에도 없어서 CI에서는 건너뜁니다.
