# 라이브 반영 절차 (IYEN-168)

저장소의 코드를 맥미니의 `~/.dori`로 옮길 때의 순서입니다. 리드가 회장님 확인을 받은 뒤 실행합니다.

## 예약 서비스가 가리키는 파일

launchd 등록은 `~/Library/LaunchAgents`에 있고 저장소나 `~/.dori` 밖입니다. 반영은 아래 파일의 내용만 바꾸므로 시각과 등록은 그대로 남고, 다음 실행부터 새 코드가 돕니다.

| 서비스 | 시각 | 실행하는 파일 | 그 파일이 부르는 것 |
|---|---|---|---|
| `com.iyen.dori.stall-sweep` | 1800초마다 | `/opt/homebrew/opt/node@24/bin/node ~/.dori/runtime/stall-sweep.mjs` | `runtime/ticket-thread.mjs`, `linear-decisions.mjs`, `inbox.mjs`, `bridge-turn-state.mjs`, `oracle-read.mjs`, `merged-check.mjs` |
| `com.iyen.dori.cron.fomodang-ig-reels` | 11:55, 14:55, 17:55 | `/bin/bash ~/.dori/cron/bin/run-job fomodang-ig-reels` | `cron/jobs/fomodang-ig-reels/prompt.md`, `cron/lib/ig-post-reel.mjs`, `cron/lib/reel-queue.mjs` |

지켜야 할 것:

- 두 파일의 **경로를 바꾸거나 지우지 않습니다.** `~/.dori/runtime`이나 `~/.dori/cron`을 통째로 교체할 때 `stall-sweep.mjs`가 빠지면 서비스는 등록된 채 30분마다 실패합니다. `main`에는 이 파일이 없었고 #113이 다시 넣었습니다.
- 릴스 코드는 `ig-post-reel.mjs`와 `reel-queue.mjs`를 함께 옮깁니다. 하나만 옮기면 실행이 실패합니다.
- plist는 고치지 않습니다. 이 두 서비스에는 `launchctl bootout`이나 `bootstrap`도 필요 없습니다. **보드 동기화만 예외로**, 코드나 목록을 건드리기 전에 끕니다(아래 절차).

## Slack 수신 내리고 올리기

`com.iyen.dori.slack-watchdog`은 등록이 풀린 `com.iyen.dori.slack`을 60초 안에 다시 등록합니다. 배포나 점검으로 내릴 때는 `disable`을 먼저 걸어야 감시가 되살리지 않습니다.

```sh
# 내리기
launchctl disable "gui/$(id -u)/com.iyen.dori.slack" && launchctl bootout "gui/$(id -u)/com.iyen.dori.slack"
# 올리기
launchctl enable "gui/$(id -u)/com.iyen.dori.slack" && launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.iyen.dori.slack.plist
```

올린 뒤 `launchctl print-disabled "gui/$(id -u)"`에 `disabled`로 남아 있으면 감시는 계속 손대지 않습니다. 감시 기록은 `~/.dori/state/slack-watchdog.log`입니다.

## 보드 동기화 끄고 켜기

공유 보드로 보내는 예약은 `com.iyen.dori.cron.dui-now`(5분마다)와 `com.iyen.dori.cron.dui-decisions-daily`(15분마다) 두 개입니다. 코드와 목록이 서로 맞지 않는 순간에 한 번만 돌아도 비공개 글이 나갈 수 있습니다. 그래서 **반영할 때도 되돌릴 때도 먼저 끄고, 가려지는 것을 확인한 뒤에만 켭니다.**

- `bin/board-gate stop`: 두 예약을 끄고 재부팅해도 켜지지 않게 막습니다. 돌고 있던 실행이 끝난 뒤 `STOPPED`를 냅니다. 다른 말이 나오면 다음 단계로 가지 않습니다.
- `bin/board-gate resume --terms <승인된 목록>`: `~/.dori/runtime`의 보드 코드가 이 저장소의 것과 같을 때만, 두 보드를 보내지 않고 만들어 봅니다. 승인된 목록의 말이 하나라도 있으면 켜지 않고 어느 자리인지 냅니다. 목록의 말은 출력하지 않습니다. 하나라도 켜지 못하면 둘 다 다시 끕니다.

두 명령은 **저장소 폴더에서** 실행합니다. `~/.dori/runtime`은 바뀌는 쪽이라 쓰지 않습니다. `launchctl`로 직접 켜지 않습니다.

## 반영 전

**설정이 코드보다 먼저입니다.** 사람, 채널, 주소는 코드에 없고 비공개 폴더(`$IYEN_PRIVATE_DIR`)에서 읽습니다. 반영할 커밋의 체크아웃에서 `node runtime/private-check.mjs <비공개 폴더>`를 돌려, 쓰는 기능의 설정이 빠졌다고 나오지 않을 때만 코드를 옮깁니다. 키 설명은 [private.example/README.md](../private.example/README.md)에 있습니다. 설치본 지시서를 따로 쓰는 곳은 `prompts/LEAD.md`, `DUTY.md`, `ONBOARDING.md`도 먼저 둡니다. 코드를 옮길 때 `runtime/LEAD.md`는 빼고, 옮긴 뒤 `runtime/policy-sync/lead-sync.sh`를 한 번 돌립니다. 설치본이 기본판으로 덮였으면 이 명령이 비공개판으로 되돌립니다.

1. 되돌릴 사본을 만듭니다: `~/.dori/{runtime,bin,guardrail}`과 `~/.dori/cron/{bin,lib,jobs}`를 `~/.dori/backups/<날짜>`로 복사합니다. `cron/state`, `logs`, `locks`, `sessions`는 넣지 않습니다. 예약 작업이 어디까지 했는지 적힌 곳이라, 되돌리면 이미 보낸 글을 다시 보냅니다.
2. 두 서비스의 등록 상태를 저장합니다. 반영 뒤 비교에 씁니다.

   ```sh
   for l in com.iyen.dori.stall-sweep com.iyen.dori.cron.fomodang-ig-reels; do
     launchctl print "gui/$(id -u)/$l" | grep -E 'path =|program =|run interval|"Hour"|"Minute"'
   done > /tmp/schedule-before.txt
   shasum ~/Library/LaunchAgents/com.iyen.dori.{stall-sweep,cron.fomodang-ig-reels}.plist >> /tmp/schedule-before.txt
   ```

3. `bin/board-gate stop`을 실행하고 `STOPPED`를 확인합니다. 여기부터 보드는 꺼져 있습니다.
4. `~/.dori/private/identity/people.json`을 백업한 뒤 `po`(slack)와 `owner-air`(tailnet)를 넣습니다. 없으면 규칙 검토 글의 `@po`가 풀리지 않고, 새 작업 창 배치는 오류로 끝납니다.
5. 보드에서 가릴 목록을 `~/.dori/state/dui-now/redact-terms.json`에 만듭니다. 권한은 본인만 읽기(`chmod 600`)입니다. PO가 정한 범위(2026-12-23)는 이렇습니다.

   | 넣을 것 | 보드에 대신 쓸 말 |
   |---|---|
   | 팀 역할표에 있는 사람의 실명과 보드에 쓰이는 별칭 | `@역할` |
   | 비공개 고객사명 | 알아볼 수 없는 일반 표현 |
   | 저장소의 내부 코드명 | 알아볼 수 없는 일반 표현 |

   형식은 `{"가릴 말": "대신 쓸 말"}`입니다. 대신 쓸 말에 가릴 말이 들어 있으면 쓸 수 없는 목록으로 봅니다.

   **실제 목록은 이 비공개 파일에만 둡니다.** PR, Slack, 테스트, 로그에는 원문을 남기지 않습니다. 테스트는 지어낸 말만 씁니다.

   **목록이 없거나, 비었거나, 형식이 틀리거나, 읽을 수 없으면** 비공개 스레드에서 온 요청과 레인은 보드에 올라가지 않습니다. 티켓에 사람이 붙인 설명(`explain.json`)도 어느 대화에서 왔는지 알 수 없어 빠집니다. 티켓 자체와 공개 스레드는 그대로 올라갑니다. 역할표의 ID, 이메일, 전화번호, 토큰은 목록과 상관없이 가립니다. 목록에 없는 이름까지 안전하다는 뜻은 아니므로, 새 고객사나 코드명이 생기면 목록부터 고칩니다.
6. 보드를 보내지 않고 만들어 확인합니다.

   ```sh
   umask 077; bun runtime/dui-now-sync.mjs --dry-run --dump /tmp/board.json
   ```

   이 명령은 저장소의 새 코드를 돌립니다. 요약의 `redactTerms`가 목록의 개수와 같고 `privateWithheld`가 0이어야 합니다. `null`이면 목록을 쓰지 못한 것입니다. 목록의 말이 하나라도 남으면 명령이 `redact_incomplete`로 멈추고 보내지 않습니다. 확인한 뒤 `/tmp/board.json`을 지웁니다.

## 반영 뒤

1. 위 2번 명령을 `/tmp/schedule-before.txt` 대신 `/tmp/schedule-after.txt`로 다시 돌리고 `diff /tmp/schedule-before.txt /tmp/schedule-after.txt`를 봅니다. 차이가 있으면 되돌립니다.
2. 옮긴 파일의 해시가 병합 커밋과 같은지 봅니다. 같으면 `bin/board-gate resume --terms ~/.dori/state/dui-now/redact-terms.json`으로 보드를 켭니다. `RESUMED`가 아니면 꺼진 채로 두고 원인을 고칩니다.
3. `node ~/.dori/runtime/stall-sweep.mjs --dry-run`이 오류 없이 끝나는지 봅니다. 아무것도 보내지 않습니다.
4. 다음 30분 실행 뒤 `launchctl print`의 `last exit code`가 0이고 `runs`가 늘었는지 봅니다.
5. 다음 릴스 시각 뒤 `~/.dori/cron/logs/fomodang-ig-reels/run.log`에서 게시 한 건 또는 건너뜀 이유를 봅니다.

## 되돌리기

**순서를 바꾸지 않습니다.** 예전 코드는 목록이 없으면 비공개 글의 이름을 그대로 보냅니다. 그래서 1번이 끝나기 전에는 코드도 목록도 건드리지 않고, 코드보다 목록을 먼저 바꿉니다. 이 순서에서는 목록이 없는 순간이 없습니다.

1. **보드 동기화와 그 예약을 끕니다.** `bin/board-gate stop`을 실행하고 `STOPPED`를 확인합니다. 실패하면 여기서 멈추고 되돌리기를 시작하지 않습니다.
2. **가림 목록을 예전 코드가 읽는 형식으로 바꿉니다.** `bin/board-gate old-list ~/.dori/state/dui-now/redact-terms.json`을 실행하고 `OLD_LIST`를 확인합니다. 한 번에 바꿔치기하고, 승인된 목록은 옆에 `redact-terms.approved.json`으로 남깁니다. 손으로 지우거나 옮기지 않습니다.
3. 사본에 있는 폴더만 제자리에 복사합니다. 예약 작업의 상태 폴더는 건드리지 않습니다.
4. `people.json`을 백업으로 되돌립니다. `po`와 `owner-air`만 사라지고 기존 역할은 같아야 합니다.
5. **보드는 꺼진 채로 둡니다.** 예전 코드는 결정함의 글을 전혀 가리지 않고, 현황판의 긴 글은 먼저 자른 뒤 가려서 이름 앞부분이 남을 수 있습니다. 지금 보드가 깨끗해도 다음에 올 글까지 안전하지는 않습니다. 그래서 `board-gate resume`은 예전 코드에서 `old_code`로 거절합니다. 두 보드가 갱신되지 않을 뿐 다른 서비스에는 영향이 없습니다.
6. **새 코드를 다시 반영한 뒤에만 켭니다.** 새 코드를 옮기고, `mv ~/.dori/state/dui-now/redact-terms.approved.json ~/.dori/state/dui-now/redact-terms.json`으로 승인된 목록을 되돌린 다음 `bin/board-gate resume --terms ~/.dori/state/dui-now/redact-terms.json`을 실행합니다. `RESUMED`가 아니면 꺼진 채로 두고 원인을 고칩니다.

### 예전 코드를 손으로 돌리기 전 확인

**남은 한계:** 예약은 막혀 있어도, 누군가 목록을 손으로 지운 뒤 예전 코드의 보드 동기화를 직접 돌리면 비공개 글의 이름이 그대로 나갑니다. 예전 코드에는 이를 막는 장치가 없습니다. 그래서 되돌리기 3번부터 새 코드를 다시 반영할 때까지, `dui-now-sync.mjs`를 손으로 돌리기 **직전마다** 아래를 실행합니다.

```sh
L=~/.dori/state/dui-now/redact-terms.json
A=~/.dori/state/dui-now/redact-terms.approved.json
if jq -e 'type == "array" and length > 0 and all(.[]; type == "string" and test("\\S"))' "$L" >/dev/null 2>&1 &&
   jq -e --slurpfile l "$L" '(keys | map(gsub("^\\s+|\\s+$"; "")) | sort) == ($l[0] | map(gsub("^\\s+|\\s+$"; "")) | sort)' "$A" >/dev/null 2>&1
then echo LIST_OK; else echo DO_NOT_RUN; fi
```

`LIST_OK`가 아니면 돌리지 않습니다. 목록이 없음, 빔, 형식 오류, 새 형식 그대로, 승인된 목록보다 적음이 모두 `DO_NOT_RUN`입니다. 목록의 말은 출력하지 않습니다. 이 확인은 사람이 지키는 절차이지 코드로 막는 것이 아닙니다. 예전 코드의 결정함 동기화(`dui-decisions-sync.mjs`)는 목록이 있어도 가리지 않으므로 **손으로 돌리지 않습니다.**

`stall-sweep`과 릴스의 예약 등록은 바뀌지 않았으므로 따로 되돌릴 것이 없습니다.

이 순서는 [board-gate.test.mjs](../runtime/board-gate.test.mjs)가 격리된 폴더에서 리허설합니다. 단계 사이마다 예약 실행과 손 실행을 끼워 넣어, 예약으로는 아무것도 나가지 않고 손으로 돌려도 이름이 나가지 않는지 확인합니다.
