# 라이브 반영 절차 (IYEN-168)

저장소의 코드를 맥미니의 `~/.dori`로 옮길 때의 순서입니다. 리드가 회장님 확인을 받은 뒤 실행합니다.

## 예약 서비스가 가리키는 파일

launchd 등록은 `~/Library/LaunchAgents`에 있고 저장소나 `~/.dori` 밖입니다. 반영은 아래 파일의 내용만 바꾸므로 시각과 등록은 그대로 남고, 다음 실행부터 새 코드가 돕니다.

| 서비스 | 시각 | 실행하는 파일 | 그 파일이 부르는 것 |
|---|---|---|---|
| `com.iyen.dori.stall-sweep` | 1800초마다 | `/opt/homebrew/opt/node@24/bin/node ~/.dori/runtime/stall-sweep.mjs` | `runtime/ticket-thread.mjs`, `linear-decisions.mjs`, `inbox.mjs` |
| `com.iyen.dori.cron.fomodang-ig-reels` | 11:55, 14:55, 17:55 | `/bin/bash ~/.dori/cron/bin/run-job fomodang-ig-reels` | `cron/jobs/fomodang-ig-reels/prompt.md`, `cron/lib/ig-post-reel.mjs`, `cron/lib/reel-queue.mjs` |

지켜야 할 것:

- 두 파일의 **경로를 바꾸거나 지우지 않습니다.** `~/.dori/runtime`이나 `~/.dori/cron`을 통째로 교체할 때 `stall-sweep.mjs`가 빠지면 서비스는 등록된 채 30분마다 실패합니다. `main`에는 이 파일이 없었고 #113이 다시 넣었습니다.
- 릴스 코드는 `ig-post-reel.mjs`와 `reel-queue.mjs`를 함께 옮깁니다. 하나만 옮기면 실행이 실패합니다.
- plist는 고치지 않습니다. `launchctl bootout`이나 `bootstrap`도 필요 없습니다.

## 반영 전

1. 되돌릴 사본을 만듭니다: `~/.dori/{runtime,bin,guardrail}`과 `~/.dori/cron/{bin,lib,jobs}`를 `~/.dori/backups/<날짜>`로 복사합니다. `cron/state`, `logs`, `locks`, `sessions`는 넣지 않습니다. 예약 작업이 어디까지 했는지 적힌 곳이라, 되돌리면 이미 보낸 글을 다시 보냅니다.
2. 두 서비스의 등록 상태를 저장합니다. 반영 뒤 비교에 씁니다.

   ```sh
   for l in com.iyen.dori.stall-sweep com.iyen.dori.cron.fomodang-ig-reels; do
     launchctl print "gui/$(id -u)/$l" | grep -E 'path =|program =|run interval|"Hour"|"Minute"'
   done > /tmp/schedule-before.txt
   shasum ~/Library/LaunchAgents/com.iyen.dori.{stall-sweep,cron.fomodang-ig-reels}.plist >> /tmp/schedule-before.txt
   ```

3. `~/.dori/private/identity/people.json`을 백업한 뒤 `po`(slack)와 `owner-air`(tailnet)를 넣습니다. 없으면 규칙 검토 글의 `@po`가 풀리지 않고, 새 작업 창 배치는 오류로 끝납니다.
4. 보드에서 가릴 목록을 `~/.dori/state/dui-now/redact-terms.json`에 만듭니다. 권한은 본인만 읽기(`chmod 600`)입니다. PO가 정한 범위(2026-12-23)는 이렇습니다.

   | 넣을 것 | 보드에 대신 쓸 말 |
   |---|---|
   | 팀 역할표에 있는 사람의 실명과 보드에 쓰이는 별칭 | `@역할` |
   | 비공개 고객사명 | 알아볼 수 없는 일반 표현 |
   | 저장소의 내부 코드명 | 알아볼 수 없는 일반 표현 |

   형식은 `{"가릴 말": "대신 쓸 말"}`입니다. 대신 쓸 말에 가릴 말이 들어 있으면 쓸 수 없는 목록으로 봅니다.

   **실제 목록은 이 비공개 파일에만 둡니다.** PR, Slack, 테스트, 로그에는 원문을 남기지 않습니다. 테스트는 지어낸 말만 씁니다.

   **목록이 없거나, 비었거나, 형식이 틀리거나, 읽을 수 없으면** 비공개 스레드에서 온 요청과 레인은 보드에 올라가지 않습니다. 티켓과 공개 스레드는 그대로 올라갑니다. 역할표의 ID, 이메일, 전화번호, 토큰은 목록과 상관없이 가립니다. 목록에 없는 이름까지 안전하다는 뜻은 아니므로, 새 고객사나 코드명이 생기면 목록부터 고칩니다.
5. 보드를 보내지 않고 만들어 확인합니다.

   ```sh
   umask 077; bun runtime/dui-now-sync.mjs --dry-run --dump /tmp/board.json
   ```

   요약의 `redactTerms`가 목록의 개수와 같고 `privateWithheld`가 0이어야 합니다. `null`이면 목록을 쓰지 못한 것입니다. 목록의 말이 하나라도 남으면 명령이 `redact_incomplete`로 멈추고 보내지 않습니다. 확인한 뒤 `/tmp/board.json`을 지웁니다.

## 반영 뒤

1. 위 2번 명령을 `/tmp/schedule-before.txt` 대신 `/tmp/schedule-after.txt`로 다시 돌리고 `diff /tmp/schedule-before.txt /tmp/schedule-after.txt`를 봅니다. 차이가 있으면 되돌립니다.
2. 옮긴 파일의 해시가 병합 커밋과 같은지 봅니다.
3. `node ~/.dori/runtime/stall-sweep.mjs --dry-run`이 오류 없이 끝나는지 봅니다. 아무것도 보내지 않습니다.
4. 다음 30분 실행 뒤 `launchctl print`의 `last exit code`가 0이고 `runs`가 늘었는지 봅니다.
5. 다음 릴스 시각 뒤 `~/.dori/cron/logs/fomodang-ig-reels/run.log`에서 게시 한 건 또는 건너뜀 이유를 봅니다.

## 되돌리기

1. 사본에 있는 폴더만 제자리에 복사합니다. 예약 작업의 상태 폴더는 건드리지 않습니다.
2. `people.json`을 백업으로 되돌립니다. `po`와 `owner-air`만 사라지고 기존 역할은 같아야 합니다.
3. `redact-terms.json`을 지웁니다. 예전 코드는 다른 형식(글 목록)만 읽으므로 남겨 두면 보드 동기화가 오류로 멈춥니다. **예전 코드는 목록이 없으면 비공개 글의 이름을 가리지 않습니다.** 그래서 되돌리기 전에 보드 동기화를 멈출지 리드가 정합니다.

예약 등록은 바뀌지 않았으므로 따로 되돌릴 것이 없습니다.
