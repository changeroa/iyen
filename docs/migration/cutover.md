# pi 리드 전환 계획 (IYEN-168)

이연이 리드를 OmO에서 pi로 바꾸는 순서와 되돌리는 방법입니다. **아직 실행하지 않습니다.** 아래 조건이 모두 채워지고 회장님이 확인한 뒤 리드가 합니다.

## 시작 조건

| 조건 | 지금 (2026-12-24) |
|---|---|
| #113, #111, #114, #115 병합과 [라이브 반영](https://github.com/changeroa/iyen/pull/113) | 병합 전 |
| jomarchy의 Claude 계정이 회장님이 로그인하신 것인지 확인 | 확인받음 (12-24) |
| 하루치 그림자 비교에서 필수 기능마다 판정이 있음 | **충족하지 않음.** 794건 중 90건을 처리하고 끝냄(02:00에 구독 한도, 이후 전환이 시작돼 취소). 필수 기능 73개는 [미검증](feature-parity.md) |
| 아래 "전환 전에 확인할 것" | 하나도 하지 않음 |
| 재실행 규칙 한 줄([agent-team#118](https://github.com/IYENTeam/agent-team/pull/118)) | 병합 전 |
| 구독 한도를 누구와 나눠 쓰는지 정함 | 정하지 않음. 12-24부터 역할 봇 5개가 jomarchy와 같은 구독을 쓴다. pi 리드는 한도에 걸리면 다른 계정으로 넘어가지 않고 멈추므로, 리드가 같은 구독을 쓰면 역할 봇 때문에 리드가 멈출 수 있다. 맥미니의 구독이 같은 것인지는 확인하지 않음 |
| 긴 대화 요약이 안전하게 동작함 | **시험 전.** 약 20만 토큰에서 요약하도록 정함([start.ts](../../runtime/pi-lead/start.ts)). 요약 없이 돌린 그림자는 95건 만에 약 90만 토큰까지 길어졌고, 응답마다 그만큼을 다시 읽어 한도를 빨리 썼다. 통과 기준: 요약 직후에도 기다리던 항목이 빠지지 않고, 같은 글을 두 번 보내지 않는다. 그림자가 취소돼 **시험하지 못했다.** 운영에서 처음 일어난 직후에 확인한다 |
| OmO 복귀 리허설 | 모의 시험 통과([cutover.test.ts](../../runtime/pi-lead/cutover.test.ts)). 실제 기기에서는 하지 않음 |
| 회장님 확인 | 받지 않음 |

## 전환 전에 확인할 것

그림자 실행이 끝나도 모든 필수 기능이 확인되지는 않습니다. 그림자 환경은 Slack을 읽지 못하고, `dori`, `hc`, `gh`, `ssh`를 기록만 하기 때문입니다. 아래는 따로 확인해야 하고, **아직 하지 않았습니다.** 실제 기기나 계정을 쓰므로 리드가 시점을 정합니다. 결과는 [대조표](feature-parity.md)의 해당 줄에 적습니다.

| 기능 | 확인 방법 | 통과 기준 |
|---|---|---|
| Slack 읽기 (R04) | pi 리드가 시험 스레드 하나를 읽는다 | 글이 빠짐없이 보인다 |
| Telegram·Discord (R06, R07) | 회장님 대화방에서 시험 글 하나씩 | 같은 대화에 답이 한 번 온다 |
| 레인 띄우기, 말 걸기, 멈춤, 닫기 (R13~R24, R28, R70) | 시험 레인 하나를 처음부터 끝까지 돌린다 | 장부에 한 번 등록되고, 완료 주장이 리드에게 한 번 오고, 근거를 본 뒤 닫힌다 |
| 외부 도구 연결 (R62, R81) | pi에서 서버 셋에 연결해 읽기 호출 한 번씩 | 셋 다 답한다. skillar는 먼저 로그인한다 |
| 스킬 (R82, R84, R85) | pi의 스킬 목록을 본다 | `dori-mode`와 `memory-discipline`이 보이고 읽힌다 |
| 긴 대화 요약 (R75) | 12-24 02:00까지의 그림자에서는 일어나지 않았다. pi에서 직접 요약시킨다 | 요약 뒤에도 열린 일과 약속을 이어 간다 |
| Herdr 상태 표시 (R83) | 일하는 중과 쉬는 중에 창을 본다 | 상태가 바뀌어 보인다 |
| 브라우저, 컴퓨터 조작 (R79, R80) | 공개 페이지 하나를 열고 닫는다. 화면 조작은 맥미니의 OmO에 맡긴다 | 창이 남지 않고 결과가 돌아온다 |
| 기기 사이 우편함 (R91) | `mbx-lead-watch`를 배경 명령으로 걸고 시험 우편 하나 | 알림이 한 번 온다 |
| OmO 복귀 | 아래 되돌리기 순서를 실제 기기에서 한 번 해 본다 | 열려 있던 항목이 한 번씩 다시 전달된다 |

예약 작업(R39~R47)은 전환 뒤에도 OmO로 돌기 때문에 이번 전환의 확인 대상이 아닙니다. pi로 옮길 때 작업마다 확인합니다.

## 바뀌는 것과 그대로인 것

- **바뀜**: 수신함이 리드에게 항목을 건네는 방식, 리드 프로그램, 리드의 알림·배경 명령·기억·웹 도구, `bot-overdue`를 켜 두는 곳.
- **그대로**: 메신저 서비스, 수신함 파일, 레인 실행과 장부, 보드 동기화, 예약 작업. 예약 작업은 전환 뒤에도 OmO로 돌고, pi로 옮기는 일은 따로 합니다.
- **달라지는 동작**: 약속한 보고의 자료가 없으면 리드가 한 줄로 알리고 항목을 열어 둡니다. `inbox list`에 `owed`로 보이고, 보고한 곳을 적어야 닫힙니다.
- **달라지는 동작**: 구독 한도를 소진해도 `iyen`으로 기존 Pi 세션을 열 수 있습니다. 자동 수신과 대화 요청은 보류하며, 한도 때문에 보류된 입력은 자동 전송하지 않습니다. `/model`에서 다른 `claude-sdk` 모델을 선택하면 바로 구독을 확인합니다. 같은 모델을 유지하면 1분부터 최대 15분 간격으로 확인합니다. 응답이 성공하고 추가 과금이 꺼져 있어야 수신을 재개합니다. 로그인 실패나 추가 과금 설정 오류는 시작을 차단합니다.

## 준비 (라이브 동작에 영향 없음)

1. upstream pi 1.11.0을 따로 설치합니다. 맥미니의 `pi` 명령은 OmO의 엔진이라 쓸 수 없고, 바꾸지도 않습니다. 버전이 1.11.0이 아니면 리드가 시작을 거절합니다.

   ```sh
   npm install --prefix ~/.dori/pi-1.11.0 --ignore-scripts @earendil-works/pi-coding-agent@1.11.0
   ~/.dori/pi-1.11.0/node_modules/.bin/pi --version
   ```

2. 맥미니에서 `claude auth status --json`이 구독 로그인인지 봅니다.
3. 의존성을 잠금 파일대로 설치합니다.

   ```sh
   (cd ~/.dori/runtime && bun install --frozen-lockfile)
   (cd ~/.dori/runtime/pi-lead && bun install --frozen-lockfile)
   ```

4. `~/.dori/config.json`에 `leadPi`(1번에서 설치한 `pi`의 전체 경로)와 `leadMemory`를 넣습니다. `leadTransport`는 아직 넣지 않습니다.
   - 값은 **지금 도는 리드 세션이 실제로 쓰는 기억 저장소**입니다. OmO는 작업 폴더마다 기억을 따로 두므로 이름이 비슷한 저장소가 많습니다. 리드의 작업 폴더는 `/Users/iyen`이고, 12-24에 확인한 저장소는 `~/.omo/memory/agents/iyen-1f479b5d/repo`입니다. 전환 뒤에는 `~/.dori/memory/lead`로 옮깁니다(아래 [기억 정리 예약과 저장소 이동](#기억-정리-예약과-저장소-이동)).
   - 전환 직전에 다시 확인합니다. 리드 세션 파일(`~/.omo/agent/sessions/--Users-iyen--/`의 최신 파일)에 그 저장소 이름이 나오고, `git -C <저장소> log -1`이 방금 전이며, `notes/dori-lead.md`가 있어야 합니다. 하나라도 다르면 진행하지 않습니다.
5. pi에서 MCP 서버(skillar, excalidraw, stylegallery)에 연결되는지 확인합니다. skillar는 로그인이 따로 필요합니다. 진짜 pi로는 아직 연결해 보지 않았습니다.
6. Herdr 상태 표시를 쓰려면 `herdr integration install pi`를 실행합니다.
7. 사본을 만듭니다: `config.json`, 수신함 폴더, 기억 저장소의 현재 커밋 번호.

## 전환

OmO와 pi를 동시에 리드로 켜지 않습니다. 순서를 지키면 그 사이에 온 글은 수신함에서 기다립니다.

1. OmO 리드가 하던 말을 마칠 때까지 기다립니다. `~/.dori/bin/inbox list`로 처리 중인 항목을 적어 둡니다.
2. OmO 리드가 켜 둔 감시와 알림 목록을 받아 적습니다. 저절로 넘어가지 않으므로 5번에서 다시 겁니다.
3. dispatcher를 멈춥니다: `launchctl bootout gui/$(id -u)/com.iyen.dori.lead-dispatcher`
4. OmO 리드를 `/quit`로 끝내고 프로세스가 사라진 것을 확인합니다. `config.json`에 `"leadTransport": "pi"`를 넣은 뒤 시작합니다: `node ~/.dori/runtime/pi-lead/start.ts`
   - `/quit`로 끝내면 `hc` 터미널도 닫힙니다. 같은 이름 `lead`로 새로 열고, 주소로 리드를 부르던 레인에는 이름으로 부르라고 알립니다. 레인은 리드의 자식이 아니라 계속 돕니다.
   - `pi lead not started: 이유`가 나오면 되돌립니다. 구독 로그인이나 추가 사용량 설정이 원인이면 고치기 전에 다시 시도하지 않습니다.
5. dispatcher를 다시 켭니다: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist`. pi 리드에게 2번 목록을 주고 알림과 배경 명령을 다시 걸게 합니다.
6. `com.iyen.dori.bot-overdue`를 등록합니다([plist](../../runtime/launchd/com.iyen.dori.bot-overdue.plist)). OmO 세션에서 돌던 같은 감시가 끝났는지 먼저 봅니다. 둘 다 돌면 알림이 두 번 옵니다.
7. 기억 정리 두 개(`lead-memory-extract`, `lead-memory-nightly`)를 예약하고 저장소를 옮깁니다. 순서는 아래 [기억 정리 예약과 저장소 이동](#기억-정리-예약과-저장소-이동)에 있습니다. OmO의 자동 기억 정리가 같은 저장소를 고치지 않는지 확인합니다.

## 기억 정리 예약과 저장소 이동

`lead-memory-extract`는 5분마다 보고, 대화가 10분 넘게 조용하고 새 대화가 있을 때만 모델을 부릅니다. `lead-memory-nightly`는 매일 04:30에 겹치는 기억을 합칩니다. 둘은 잠금을 함께 써서 동시에 돌지 않습니다. 두 작업은 pi에서만 돕니다.

저장소 이동은 리드를 멈춰야 하므로 **리드 창이 아닌 터미널에서** 합니다. 리드 창에서 하면 리드와 함께 명령도 끝납니다. 아래 명령은 `~/.dori`에 새 코드가 반영된 뒤에 씁니다.

1. 저장소를 옮깁니다. 리드가 살아 있거나 기억 작업이 돌고 있거나 커밋 안 된 변경이 있으면 아무것도 바꾸지 않고 멈춥니다. HEAD, 커밋 수, 파일 목록과 sha256이 앞뒤로 같을 때만 `config.json`의 `leadMemory`를 바꿉니다. 옛 저장소는 지우지 않습니다.

   ```sh
   N=/opt/homebrew/opt/node@24/bin/node
   bash ~/work/iyen-migrate/cutover-lead.sh stop
   $N ~/.dori/bin/lead-memory-move
   ```

2. 리드를 다시 켭니다: `bash ~/work/iyen-migrate/cutover-lead.sh start-pi`. 리드는 시작할 때 읽은 경로를 계속 쓰므로 꼭 다시 켜야 합니다.
3. 두 작업을 pi로 돌리도록 적고 예약합니다. plist가 `~/.dori/bin/work-job`을 거치므로 그 파일이 먼저 있어야 합니다. `.engine` 파일이 없으면 OmO로 돌아 실패합니다.

   ```sh
   for n in lead-memory-extract lead-memory-nightly; do
     echo pi > ~/.dori/cron/state/$n.engine
     agent=~/Library/LaunchAgents/com.iyen.dori.cron.$n.plist
     sed "s|__HOME__|$HOME|g" ~/.dori/runtime/launchd/com.iyen.dori.cron.$n.plist > "$agent"
     plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
   done
   ```

4. 확인: 대화가 조용해지고 30분 안에 `~/.dori/cron/logs/lead-memory-extract/run.log`에 `ok`가 남고, 저장할 것이 있었으면 `git -C ~/.dori/memory/lead log`에 새 커밋이 있습니다. 첫 실행은 지난 24시간의 대화를 읽습니다.

되돌릴 때는 두 예약을 `launchctl bootout "gui/$(id -u)/com.iyen.dori.cron.<이름>"`으로 끄고, 리드를 멈춘 뒤 `$N ~/.dori/bin/lead-memory-move --back`을 실행하고 리드를 다시 켭니다. 옮긴 뒤에 쌓인 커밋을 옛 저장소로 가져온 다음 경로를 되돌립니다. 그사이 옛 저장소에 따로 커밋이 생겼으면 아무것도 바꾸지 않고 멈춥니다.

## 전환 직후 확인

| 확인 | 기대 | 어긋나면 |
|---|---|---|
| 회장님 DM으로 시험 글 하나 | 답이 한 번 온다 | 되돌리기 |
| 1번에서 적어 둔 항목 | 모두 한 번씩 다시 전달되고 닫힌다 | 되돌리기 |
| `inbox list` | 10분 넘게 `dispatching`이나 `submitted`인 항목이 없다 | 원인 확인, 30분 안에 못 풀면 되돌리기 |
| 리드가 일하는 중에 글 하나 더 | 지금 명령이 끝난 직후 처리된다 | 되돌리기 |
| 1분 뒤 알림 하나 | 한 번 울린다 | 알림만 고친다 |
| `~/.dori/state/unified-inbox/lead-halt.json` | 없다 | 이유를 보고 판단 |
| Claude 사용량 화면 | 추가 사용량이 꺼져 있고 0이다 | 즉시 리드를 끄고 되돌리기 |

첫날은 두 시간마다 답이 두 번 나간 스레드가 있는지, 빠진 항목이 있는지 봅니다.

## 되돌리기

언제든 할 수 있고, 진행 중이던 항목은 OmO 리드가 다시 받습니다. 이미 보낸 답은 그 항목의 안내에 함께 적힙니다.

1. dispatcher를 멈춥니다(전환 3번 명령).
2. pi 리드를 끝냅니다. 뒤에서 돌던 명령은 계속 돌고, 결과는 수신함으로 옵니다. 필요 없는 것은 끝내기 전에 취소합니다.
3. `config.json`에서 `leadTransport`를 지웁니다. 나머지는 그대로 둡니다.
4. 새로 켠 것을 끕니다: `launchctl bootout gui/$(id -u)/com.iyen.dori.bot-overdue`, 그리고 전환 7번에서 예약한 `lead-memory-extract`와 `lead-memory-nightly`. 남겨 두면 OmO의 기억 정리와 같은 저장소를 함께 고칩니다. 저장소를 옮겼다면 OmO 리드를 켜기 전에 `lead-memory-move --back`으로 옮긴 뒤의 커밋까지 옛 경로로 가져옵니다.
5. OmO 리드를 전과 같은 창에서 켜고, dispatcher를 다시 켭니다(전환 5번 명령).
6. OmO 리드가 `bot-overdue` 감시와 적어 둔 알림을 다시 겁니다. pi에서 걸어 둔 알림은 dispatcher가 pi 방식일 때만 울리므로 옮겨 적습니다.
7. `inbox list`에 남은 항목이 모두 다시 전달되는지 봅니다. 10분이 지나도 `blocked`인 항목은 `inbox resend --event ID`로 다시 보냅니다.
8. 기억은 pi 리드가 쓴 커밋까지 그대로 둡니다. 잘못된 것이 있으면 적어 둔 커밋과 비교해 그 파일만 고칩니다.

코드까지 되돌려야 하면 #115의 되돌리기 처리가 있는 채로 위 순서를 먼저 끝낸 다음에 코드를 되돌립니다. 코드를 먼저 되돌리면 전달 중이던 항목이 `blocked`로 남습니다.

## 아직 라이브에만 있는 것

`eta-session-snapshot.sh`, `hc-oracle`, `mbx-lead-watch`는 저장소에 없습니다. `mbx-lead-watch`는 OmO 리드의 감시로 돌고 있어서, 전환할 때 pi의 배경 명령으로 다시 걸어야 합니다. `eta-session-snapshot.sh`는 OmO의 세션 기록을 읽으므로 pi 세션은 모으지 못합니다.
