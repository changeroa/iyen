# pi 리드 전환 계획 (IYEN-168)

이연이 리드를 OmO에서 pi로 바꾸는 순서와 되돌리는 방법입니다. **아직 실행하지 않습니다.** 아래 조건이 모두 채워지고 회장님이 확인한 뒤 리드가 합니다.

## 시작 조건

| 조건 | 지금 (2026-12-24) |
|---|---|
| #113, #111, #114, #115 병합과 [라이브 반영](https://github.com/changeroa/iyen/pull/113) | 병합 전 |
| jomarchy의 Claude 계정이 회장님이 로그인하신 것인지 확인 | 기다리는 중. 그때까지 실제 호출을 멈춤 |
| 하루치 그림자 비교에서 필수 기능마다 판정이 있음 | 1,860건 중 49건에서 멈춤. 나머지 1,811건은 [미실행](feature-parity.md) |
| OmO 복귀 리허설 | 모의 시험 통과([cutover.test.ts](../../runtime/pi-lead/cutover.test.ts)). 실제 기기에서는 하지 않음 |
| 회장님 확인 | 받지 않음 |

## 바뀌는 것과 그대로인 것

- **바뀜**: 수신함이 리드에게 항목을 건네는 방식, 리드 프로그램, 리드의 알림·배경 명령·기억·웹 도구, `bot-overdue`를 켜 두는 곳.
- **그대로**: 메신저 서비스, 수신함 파일, 레인 실행과 장부, 보드 동기화, 예약 작업. 예약 작업은 전환 뒤에도 OmO로 돌고, pi로 옮기는 일은 따로 합니다.
- **달라지는 동작**: 구독 호출이 막히면 다른 계정으로 넘어가지 않고 멈춥니다. 3분 뒤 이유가 알림으로 오고, 호출이 다시 되면 스스로 이어 갑니다.

## 준비 (라이브 동작에 영향 없음)

1. pi 1.11.0을 설치하고 `pi --version`을 확인합니다. 자동 업데이트는 끕니다.
2. 맥미니에서 `claude auth status --json`이 구독 로그인인지 봅니다.
3. 의존성을 잠금 파일대로 설치합니다.

   ```sh
   (cd ~/.dori/runtime && bun install --frozen-lockfile)
   (cd ~/.dori/runtime/pi-lead && bun install --frozen-lockfile)
   ```

4. `~/.dori/config.json`에 `leadMemory`(지금 리드가 쓰는 기억 저장소 경로)를 넣습니다. `leadTransport`는 아직 넣지 않습니다.
5. pi에서 MCP 서버(skillar, excalidraw, stylegallery)에 연결되는지 확인합니다. skillar는 로그인이 따로 필요합니다. 진짜 pi로는 아직 연결해 보지 않았습니다.
6. Herdr 상태 표시를 쓰려면 `herdr integration install pi`를 실행합니다.
7. 사본을 만듭니다: `config.json`, 수신함 폴더, 기억 저장소의 현재 커밋 번호.

## 전환

OmO와 pi를 동시에 리드로 켜지 않습니다. 순서를 지키면 그 사이에 온 글은 수신함에서 기다립니다.

1. OmO 리드가 하던 말을 마칠 때까지 기다립니다. `~/.dori/bin/inbox list`로 처리 중인 항목을 적어 둡니다.
2. OmO 리드가 켜 둔 감시와 알림 목록을 받아 적습니다. 저절로 넘어가지 않으므로 5번에서 다시 겁니다.
3. dispatcher를 멈춥니다: `launchctl bootout gui/$(id -u)/com.iyen.dori.lead-dispatcher`
4. OmO 리드를 끝내고, `config.json`에 `"leadTransport": "pi"`를 넣은 뒤 리드 창에서 시작합니다: `node ~/.dori/runtime/pi-lead/start.ts`
   - `pi lead not started: 이유`가 나오면 되돌립니다. 구독 로그인이나 추가 사용량 설정이 원인이면 고치기 전에 다시 시도하지 않습니다.
5. dispatcher를 다시 켭니다: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.iyen.dori.lead-dispatcher.plist`. pi 리드에게 2번 목록을 주고 알림과 배경 명령을 다시 걸게 합니다.
6. `com.iyen.dori.bot-overdue`를 등록합니다([plist](../../runtime/launchd/com.iyen.dori.bot-overdue.plist)). OmO 세션에서 돌던 같은 감시가 끝났는지 먼저 봅니다. 둘 다 돌면 알림이 두 번 옵니다.
7. 밤 기억 정리 `lead-memory-nightly`를 예약합니다. OmO의 자동 기억 정리가 같은 저장소를 고치지 않는지 확인합니다.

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
4. 새로 켠 것을 끕니다: `launchctl bootout gui/$(id -u)/com.iyen.dori.bot-overdue`, 그리고 전환 7번에서 예약한 `lead-memory-nightly`. 밤 정리를 남겨 두면 OmO의 기억 정리와 같은 저장소를 함께 고칩니다.
5. OmO 리드를 전과 같은 창에서 켜고, dispatcher를 다시 켭니다(전환 5번 명령).
6. OmO 리드가 `bot-overdue` 감시와 적어 둔 알림을 다시 겁니다. pi에서 걸어 둔 알림은 dispatcher가 pi 방식일 때만 울리므로 옮겨 적습니다.
7. `inbox list`에 남은 항목이 모두 다시 전달되는지 봅니다. 10분이 지나도 `blocked`인 항목은 `inbox resend --event ID`로 다시 보냅니다.
8. 기억은 pi 리드가 쓴 커밋까지 그대로 둡니다. 잘못된 것이 있으면 적어 둔 커밋과 비교해 그 파일만 고칩니다.

코드까지 되돌려야 하면 #115의 되돌리기 처리가 있는 채로 위 순서를 먼저 끝낸 다음에 코드를 되돌립니다. 코드를 먼저 되돌리면 전달 중이던 항목이 `blocked`로 남습니다.

## 아직 라이브에만 있는 것

`eta-session-snapshot.sh`, `hc-oracle`, `mbx-lead-watch`는 저장소에 없습니다. `mbx-lead-watch`는 OmO 리드의 감시로 돌고 있어서, 전환할 때 pi의 배경 명령으로 다시 걸어야 합니다. `eta-session-snapshot.sh`는 OmO의 세션 기록을 읽으므로 pi 세션은 모으지 못합니다.
