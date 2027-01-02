# 작업 상태를 현황판으로 보내기 (IYEN-365)

20초마다 작업 DB의 지금 모습을 읽어, 현황판 서비스가 아직 확인해 주지 않은 행만 보냅니다. DB에는 아무것도 쓰지 않고, 기기에도 상태를 남기지 않습니다. `~/.work/feed.json`이 없으면 아무것도 하지 않고 끝납니다.

| 파일 | 하는 일 |
|---|---|
| `feed.mjs` | 설정 읽기, 비교, 보내기, 되풀이 |
| `rows.mjs` | DB 읽기, 보내는 칸(`TABLES`), 링크 |
| `mask.mjs` | 비밀값과 내부 주소 가리기 |
| `fake-receiver.mjs` | 시험용 받는 서버 |

## 켜기

상태 DB의 수신 연결이 켜진 뒤에, DB에 접속할 수 있는 기기 **한 곳**에서 합니다. 받는 쪽(`POST /api/v1/work/batch`)이 먼저 배포돼 있어야 합니다. `<...>`는 실제 값이고 저장소에 넣지 않습니다.

1. `runtime/work-feed/`와 `runtime/work-watch/db.mjs`를 옮깁니다. `runtime/`에 `pg`가 없으면 `package.json`·`bun.lock`도 옮기고 `bun install`을 합니다. Node는 24 이상입니다.
2. `~/.work/feed.json`을 0600으로 만듭니다. 다른 사용자가 읽을 수 있으면 뜨지 않습니다.

   ```json
   {"url": "https://<현황판 주소>/api/v1/work/batch",
    "serviceToken": "<기존 수집용 service token 파일의 전체 경로>",
    "slack": "https://<작업 공간>.slack.com",
    "hosts": ["<가릴 내부 호스트 이름>"],
    "db": {"host": "<주소>", "port": 5432, "user": "<work_watch나 work_read 계정>", "ca": "<ca.crt 경로>", "passfile": "<pgpass 경로>"}}
   ```

   - `<현황판 주소>`에는 화면에 접속하는 주소가 아니라 **수집용 service token이 허용된 호스트**를 씁니다. 다른 호스트를 쓰면 로그인 화면으로 302가 돌아올 수 있습니다.
   - `serviceToken` 파일은 기존 수집기가 쓰는 `{"clientId", "clientSecret"}` 그대로이고, 역시 0600이어야 합니다. 바꾸면 프로그램을 다시 띄웁니다.
   - `db`는 `~/.work/watch.json`의 `db`와 같은 모양입니다.
   - `slack`이 없으면 `slack:<채널>/<ts>` 참조는 링크로 보내지 않습니다.
   - `hosts`에 DB의 기기 이름(`node_id`)을 적으면 그 키도 SHA-256으로 바뀝니다.
3. 한 번 손으로 띄워 로그에 `manifest rows=<수> mismatch=0`이 나오는지 보고 Ctrl+C로 끕니다.

   ```sh
   node ~/.dori/runtime/work-feed/feed.mjs
   ```
4. 늘 떠 있게 합니다. macOS는 launchd입니다.

   ```sh
   agent=~/Library/LaunchAgents/com.iyen.dori.work-feed.plist
   node ~/work/iyen-live/runtime/plist.mjs ~/work/iyen-live/runtime/work-feed/com.iyen.dori.work-feed.plist > "$agent"
   plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
   ```

   Linux는 `work-feed.service`의 `ExecStart`를 실제 경로로 고쳐 `~/.config/systemd/user/`에 두고 `systemctl --user enable --now work-feed`를 합니다.

설정을 바꾸면 `launchctl kickstart -k "gui/$(id -u)/com.iyen.dori.work-feed"`나 `systemctl --user restart work-feed`로 다시 띄웁니다.

### hc 창 상태

창 상태는 IYEN-410의 표와 뷰를 읽으므로 DB에 `server/sql/upgrade/006-window.sql`이 먼저 적용돼 있어야 합니다. 받는 쪽도 먼저 배포합니다. 옛 받는 쪽은 새 칸과 `window` 행을 422로 거절합니다.

`run`에는 `window_id`, `window_link`, `window_reason`을, `node` 행에는 `hc_ok_at`, `hc_error`를, `window` 행에는 `window_id`, `node_id`, `state`, `reason`, `observed_at`, `tried_at`만 보냅니다. 보내는 실행(끝나지 않은 것, 끝난 지 24시간 안의 것, 열린 업무의 마지막 것)에 이어졌거나 이어질 수 있는 창만 보냅니다. 실행이 끝나 새 실행에 자리를 넘긴 창도 상태 변화와 사라짐을 계속 보냅니다. 창 주소, 생성 시각, 라벨의 실행 목록은 보내지 않습니다. `window_reason`은 창을 찾지 못한 실행(`unresolved`)에만 있고 `hc_unavailable`, `timeout`, `bad_response` 같은 정해진 코드만 담습니다. `hc_ok_at`은 그 기기의 hc 조회가 마지막으로 성공한 DB 시각이며 보낸 시각이 아닙니다.

창 행은 상태·이유가 바뀔 때만(사라짐 포함) 보냅니다. `observed_at`, `tried_at`은 그때의 값이고 이 두 시각만 바뀌면 보내지 않으며 대조에도 넣지 않습니다. 살아 있음은 `node` 행 하나가 말하고, 시각만 바뀌면 기기마다 1분에 한 번 보냅니다. 받는 쪽은 `hc_ok_at`이 3분을 넘으면 그 기기의 창을 모두 모름으로 봅니다. 성공한 관측이 지나가는데 혼자 3분 넘게 갱신되지 않은 창은 `unknown`으로 보냅니다.

D1 쓰기는 기기 행이 세 기기에서 하루 4,320번까지, 여기에 20초마다의 수신 시각과 바뀐 행이 더해집니다(계산값).

## 끄기

`launchctl bootout "gui/$(id -u)/com.iyen.dori.work-feed"`나 `systemctl --user disable --now work-feed`를 하고 `~/.work/feed.json`을 지웁니다. DB와 다른 프로그램에는 영향이 없습니다. 받는 쪽은 5분 뒤 `stale`이 됩니다.

## 로그

| 줄 | 뜻 |
|---|---|
| `manifest rows=.. mismatch=.. missing=.. removed=..` | 첫 회와 10분마다 하는 대조. `mismatch`는 어긋난 수이고, `missing`은 다음 회에 다시 보냅니다. |
| `feed_failed <까닭>` / `feed_ok_again` | 못 보내기 시작했거나 까닭이 바뀐 때, 다시 된 때에만 한 줄 |
| `row_refused table=..` | 받는 쪽이 받지 않는 행. 그 행만 빼고 보내며, 행이 바뀌거나 다음 대조 뒤에 다시 보냅니다. |
| `manifest_skipped ..` | 읽은 행이 하나도 없거나(빈 목록은 "모두 지움"입니다) 목록이 900KB를 넘어 대조를 건너뜀 |
| `feed_stopped <까닭>` | 설정이 틀려 뜨지 못함 |

주소, 계정, 행의 내용은 로그에 적지 않습니다.

## 알아 둘 것

- 가리기는 모양만 봅니다. 평범한 낱말로 된 비밀번호는 잡지 못합니다. 반대로 32자가 넘고 대문자가 섞인 경로나 이름은 비밀이 아니어도 가려집니다. 소문자로만 된 경로와 UUID는 그대로 둡니다.
- 링크는 참조가 통째로 주소 하나일 때만 보냅니다. 40자 커밋 해시가 든 GitHub 주소는 비밀값 모양이라 빠집니다. Linear 티켓 주소는 뒤에 붙는 제목을 뗍니다.
- 결과를 모르는 요청(시간 초과 등)에 든 행은 확인을 지우고 다음 회에 다시 보냅니다.
- DB 시계가 뒤로 가면 앞서 보낸 시각을 지날 때까지 보내지 않습니다(`db_clock_went_back`). 받는 쪽이 옛 시각의 행을 무시하기 때문입니다.

## 시험

```sh
work-db/backup/bin/get-pg18.sh /tmp/pg18     # 처음 한 번
WORK_DB_PG=/tmp/pg18 node --test --test-concurrency=2 runtime/work-feed/feed.test.mjs runtime/work-feed/feed-db.test.mjs
```

PostgreSQL 18이 없으면 `feed-db.test.mjs`는 건너뜁니다. CI에도 없어서 CI에서는 건너뜁니다. 실제 주기로 도는 시험이 있어 1분쯤 걸립니다.
