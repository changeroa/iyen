# 결정과 예약 작업을 작업 상태 DB에 잇기 (IYEN-354)

둘 다 기본은 꺼져 있습니다. 병합·배포 연결(IYEN-353)이 켜진 뒤에 사람이 켭니다. 새 의존성은 없습니다.

| 기능 | 켜기 | 끄기 | 꺼져 있을 때 |
|---|---|---|---|
| 결정 | `touch ~/.work/decisions-on` | 파일 지우기 | `ask`·`decide`가 Linear에만 씁니다 |
| 예약 작업 | `touch ~/.work/jobs-on` | 파일 지우기 | `bin/work-job`이 원래 명령으로 바뀌어 실행됩니다(`exec`) |

`WORK_DECISIONS`, `WORK_JOBS`에 `1`이나 `0`을 주면 파일보다 먼저 봅니다. `work`는 PATH와 `~/.dori/bin`, `~/.local/bin`에서 찾고 `WORK_BIN`으로 바꿀 수 있습니다.

## 결정

```sh
node ~/.dori/runtime/linear-decisions.mjs ask <키> --file <파일> --key dec:<정하는 대상> [--hold <자리>]
node ~/.dori/runtime/linear-decisions.mjs decide <키> --question-id <ID> --decision "<확정 내용>" --at <시각> --source dm [--release-hold]
node ~/.dori/runtime/linear-decisions.mjs sync
```

- 이미 여쭌 결정이면 Linear에 쓰지 않고 `already_asked:<처음 링크>`로 끝납니다. 답이 있으면 ` answer:<답>`이 붙습니다.
- `--key`는 티켓이 아니라 정하는 대상으로 짓습니다. 다른 티켓이나 다른 문장으로 온 같은 결정은 `--key`가 같아야 걸러집니다. 없으면 같은 티켓의 같은 질문만 걸러집니다. 정말 다시 여쭐 일이면 새 `--key`를 씁니다.
- 티켓이 없는 결정은 `work ask`와 `work answer`를 바로 씁니다.
- 보류는 `--release-hold`를 붙인 때만 풀립니다. DUI에서 온 답은 보류를 풀지 않습니다.
- DB에는 질문 한 줄(200자까지), 고른 선택지, 링크만 갑니다. 메모와 직접 적은 답은 Linear에만 남습니다.
- `work`가 없거나 실패하면 stderr에 한 줄을 남기고 전과 같이 여쭙고 답을 적습니다. 못 적은 것은 `sync`가 채웁니다.

켠 직후와 넘어가기 전에 `sync`를 돌립니다. 이미 열려 있던 질문도 이때 들어갑니다. `failed`가 0, `leftOpen`과 `unreadable`이 비어 있고, `recordedOpen`이 아래 결과와 같으면 Linear와 일치합니다. 티켓 없이 여쭌 결정은 아래 결과에만 있습니다.

```sql
SELECT decision_id FROM work.v_decisions ORDER BY 1;
```

## 예약 작업

`bin/work-job <이름> -- <명령>`은 명령을 직접 돌리고, 끝난 뒤 종료 코드를 `work job <이름> --`에 넘깁니다. `work`가 멈춰도 5초 뒤에 끝납니다. 넘기지 못한 결과는 `~/.work/jobs-unrecorded/<이름>`에 표시가 남고 다음 성공 때 지워집니다.

실제로 도는 것은 저장소가 아니라 기기의 launchd와 systemd에서 읽습니다.

```sh
node runtime/work-jobs.mjs list                       # 이 기기의 예약 작업. skipped는 세지 않은 것과 그 까닭
node runtime/work-jobs.mjs wrap <이름> --out <폴더>    # 감싼 plist나 systemd drop-in을 폴더에 만듦. 설치는 하지 않음
node runtime/work-jobs.mjs register --dry-run         # work job-on에 넘길 값
node runtime/work-jobs.mjs check --recorded <파일>     # DB 목록과 비교. 다르면 종료 코드 1
node runtime/work-jobs.mjs off <이름> --why "<까닭>"   # 쓰는 작업이 있으면 거절. 확인했으면 --consumers-checked
```

- 늘 떠 있는 서비스, 배포판이 넣은 타이머, 꺼진 예약은 세지 않습니다.
- `work-db-basebackup`, `work-db-restore-drill`은 스스로 결과를 적으므로 감싸거나 등록하지 않고 수에만 넣습니다.
- 이름은 세 기기에서 서로 달라야 합니다. 예외는 `~/.work/jobs.json`에 적습니다: `{"<이름>": {"to": "<담당>", "every": "2h", "usedBy": ["<쓰는 작업>"], "id": "<DB에서 쓸 이름>", "skip": "<세지 않는 까닭>"}}`
- 기한은 주기에 한 시간(주기가 더 짧으면 한 주기)을 더한 값입니다. 실행 시간이 날마다 달라도 헛알림이 나지 않게 합니다.
- crontab은 이름과 주기를 읽을 수 없어 손으로 감싸고 `every`를 적습니다.
- `launchctl`이나 `systemctl`을 직접 쓰면 `off`의 확인을 거치지 않습니다. 이때는 `check`의 `extra`에 나옵니다.

### 설치 순서 (사람이 기기마다)

**1번을 건너뛰면 감싼 예약이 모두 실패합니다.** 저장소의 plist는 이미 감싼 모양입니다.

1. `bin/work-job`(실행 권한 포함)과 `runtime/`을 먼저 옮깁니다. `bash ~/.dori/bin/work-job x -- echo ok`가 `ok`를 내는지 봅니다.
2. `list`의 `skipped`와 `duplicates`를 보고 `~/.work/jobs.json`을 채웁니다.
3. 지금 등록을 백업합니다: `cp -R ~/Library/LaunchAgents ~/.dori/backups/<날짜>-LaunchAgents`
4. 기능이 꺼진 채로 **하나만** 바꿔 다음 실행이 전과 같은지 보고, 나머지를 바꿉니다. 저장소에 plist가 있으면 `node runtime/plist.mjs <원본>`의 출력으로 만들고, 없으면 `wrap`으로 만듭니다. 실행 중이 아닐 때 바꿉니다.

   ```sh
   agent=~/Library/LaunchAgents/<레이블>.plist
   plutil -lint <새 파일> && cp <새 파일> "$agent"
   launchctl bootout "gui/$(id -u)/<레이블>"; launchctl bootstrap "gui/$(id -u)" "$agent"
   ```

   systemd는 `wrap`이 알려 준 `installAs`에 두고 `systemctl [--user] daemon-reload`를 합니다. `exec_start_by_hand`가 나오면 `ExecStart`를 손으로 감쌉니다.
5. 353이 켜진 뒤 `register`를 돌리고 `touch ~/.work/jobs-on`을 합니다. macOS는 감싼 뒤 첫 프로그램이 `bun`이나 `node`에서 `bash`로 바뀝니다. 폴더 접근이나 로컬 네트워크 권한을 묻거나 거절하지 않는지 첫 실행의 로그를 봅니다.
6. 세 기기에서 `check`를 합니다. `missing`, `extra`, `duplicates`, `unwrapped`가 비어 있어야 합니다.

   ```sql
   SELECT schedule_id FROM work.schedule WHERE node_id = '<기기>' AND disabled_at IS NULL;
   SELECT schedule_id FROM work.schedule WHERE disabled_at IS NULL AND last_ok_at IS NULL;  -- 넘어가려면 비어 있어야 함
   ```

되돌리기: `rm ~/.work/jobs-on`이면 기록만 멈춥니다. 감싼 것까지 풀려면 백업한 plist로 4번을 다시 하거나 drop-in을 지웁니다. `bin/work-job`은 감싼 예약이 하나라도 남아 있으면 지우지 않습니다.
