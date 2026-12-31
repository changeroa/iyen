# 병합·배포 문지기 (IYEN-353)

병합과 배포 명령을 실행하기 바로 앞에서 작업 상태 DB에 판정, 보류, 자리를 물어요. 설정 파일이 없으면 꺼져 있고, 아무것도 달라지지 않아요.

## 켜고 끄기

`~/.work/gate.json`의 `mode` 하나로 정해요. 명령줄로 건너뛰는 옵션은 없어요. 환경 변수 `WORK_GATE_CONFIG`로 다른 파일을 가리켜도 그 계정의 `gate.json`보다 느슨해지지 않고, `gate.json`이 `on`이면 `WORK_BIN`도 읽지 않아요.

| 상태 | 하는 일 |
| --- | --- |
| 파일 없음, `{"mode":"off"}` | DB에 묻지 않고 명령을 그대로 실행. guardrail 판정(IYEN-341)은 그대로 돎 |
| `{"mode":"shadow"}` | 명령은 그대로 실행하고 "막았을 것"만 `~/.work/gate.jsonl`에 적음. 자리 잡기와 병합·배포 결과는 DB에도 적음. 묻는 시간만큼 늦어짐 |
| `{"mode":"on"}` | 하나라도 어긋나거나 DB에 닿지 않으면 실행하지 않음 |

- `bin/work-gate report`: 막았을 것의 목록. 판정 코드가 바뀌면 묶음이 새로 시작해요. 사흘은 마지막 묶음에서 세요.
- `work` 명령은 `WORK_BIN`, `gate.json`의 `work` 칸, 문지기 옆의 `bin/work` 순서로 골라요. `PATH`에 없어도 돼요.
- `~/.work/disabled`는 문지기를 끄는 방법이 아니에요. 켠 상태에서는 병합·배포가 `OFFLINE: disabled`로 거절돼요. 실행 중에 켜지면 결과는 이 기기에 남았다가, 지운 뒤 다음 실행이나 `bin/work-gate recheck` 때 DB에 가요.
- 설정 파일을 읽을 수 없으면 글에 `"shadow"`나 `"off"`가 보일 때만 실행하고, 아니면 막아요.
- 설치: 코드를 먼저 옮기고 설정 파일은 마지막에 만들어요. 옮길 것은 `runtime/work-gate/`, `bin/work`, `runtime/work/`, `bin/work-gate`, `bin/guarded-gh`, `bin/merge.sh`, `bin/skillar-npm-publish.sh`, `bin/skillar-deploy.sh`예요. 의존성은 늘지 않아요. Node 22.13 이상이어야 해요(`node:sqlite`). 코드를 옮긴 뒤에는 [`workd`를 다시 띄워요](../work-db/README.md#코드를-받은-뒤-workd-다시-띄우기).

### 잠깐 끄고 다시 켜기

같은 커밋을 일부러 다시 배포할 때처럼 문지기를 잠깐 꺼야 하면 이렇게 해요. 끈 동안에는 **그 기기의 모든 병합·배포가 보류를 확인하지 않고**, 그 배포는 DB에도 적히지 않아요. 다른 기기는 켜진 채예요.

1. 배포할 대상에 걸린 보류와 결과를 모르는 배포가 없는지 확인해요(`bin/work alerts`, `bin/work-gate report`, `bin/work show <effect>`).
2. 그 기기의 `~/.work/gate.json`에서 `mode`만 `"off"`로 바꿔요.
3. 필요한 명령 하나만 실행해요.
4. `mode`를 `"on"`으로 되돌리고 `node runtime/work-gate/gate.mjs mode`가 `on`을 출력하는지 확인해요.

## PR 사본과 검사 판정

문지기가 읽는 두 가지는 이렇게 적어요.

- **PR 사본**: `node runtime/work-gate/github-sync.mjs`를 program이나 lead 이름으로 적는 기기 **한 곳**에서 5분마다 돌려요(예: `bin/work job github-sync -- node runtime/work-gate/github-sync.mjs`를 launchd에 걸기). `repo_policy`의 저장소마다 열린 PR의 head 커밋과 CI, 다른 곳에서 병합·닫힌 것을 적어요. 그 기기에는 `gh` 로그인이 있어야 해요.
- **검사 판정**: `bin/work verdict pass|fail <저장소#PR> <커밋 40자> --ref <근거 링크>`. 역할 봇은 agent-team의 `slack-post --verdict`가 같은 것을 적어요.

CI는 현재 head의 검사와 Actions run **전체**를 함께 읽어요. run은 workflow ID·event·head branch로 구별하고 run number/attempt로 새 실행을 골라요. 그 실행이 모두 completed/success여야 해요. 검사 이름만 같다고 합치지 않고, queued의 0 날짜도 완료된 검사로 덮지 않아요. 모호하거나 API를 읽지 못하면 막아요. Actions check가 가리키는 run ID가 API에서 빠지거나 전체 페이지/개수가 맞지 않아도 막아요. 외부 status context만 있는 경우에는 해당 상태를 따로 확인해요. 동기화와 `work-gate`의 병합 실행 직전이 같은 검증을 써요. GitHub 조회가 끝난 뒤 DB의 token/보류/head/판정을 다시 확인하고 남은 lease를 계산해요(`merge.sh`, `dori merge`, 직접 `guarded-gh pr merge`의 on 경로).

검사와 Actions run이 모두 0개이고 PR이 `MERGEABLE`이면, 기존 `repo_policy.ci_required=false`가 그 저장소의 명시적 no-CI 정책이므로 별도 no-CI 확인 없이 `none`으로 봐요. 동기화와 병합 직전 모두 `work changes`의 해당 저장소 정책을 사용해요. 이 정책도 실제 존재하는 검사/run의 pending·실패·누락·불명확한 응답을 건너뛰지 못해요. 기존 리뷰/회장님 병합 승인은 그대로 필요해요.

`ci_required=true`(또는 정책을 확인할 수 없음)에서 검사가 0개면 시간이 지나도 `pending`이에요. 이 저장소의 경로 필터로 정당하게 CI가 없는 PR은, 현재 head·base 이름·base 커밋의 변경 경로와 workflow/외부 검사 정책을 **독립 리뷰어가 직접 확인한 뒤** 기존 `change.verdict`로 범위를 한정해 확인해요. 자동으로 경로 필터를 증명하는 기능은 아니에요. 만든 이를 아는 PR만 가능하고 program actor와 만든 이의 pass는 세지 않아요. 기존 리뷰/회장님 병합 승인도 여전히 필요해요.

```sh
# 실제 GitHub의 head/base를 확인한 리뷰어가 그 이름으로 실행. ref는 필터·경로·정책을 확인한 근거 링크.
work record change.verdict pr:owner/repo#12 --actor po --body '{"head_sha":"<현재 head 40자>","gate":"no-ci:<base 이름>:<현재 base 40자>","result":"pass","ref":"<근거 링크>"}'
# 동기화 뒤 work gate로 확인. merge.sh의 기존 검사 0개 안전장치에도 명시적으로 알림.
node runtime/work-gate/github-sync.mjs --repo owner/repo
bin/merge.sh owner/repo 12 <head> --no-ci
```

이 확인은 PR/head/base가 바뀌면 효력이 없고, run이나 검사가 있으면 그것을 건너뛰지 못해요. 정책이 바뀌면 기존 확인을 같은 gate의 fail로 철회하고 다시 검토해요. 정책 변경을 자동 감지하지는 않아요. 이전 실패 check의 run ID와 같은 workflow/event/branch의 더 새 성공 run을 확인하면 이전 것은 제외해요. 같은 run ID의 attempt 사이에 남은 옛 실패처럼 신원을 확정할 수 없으면 보수적으로 막으므로 GitHub 실물의 실행/검사 상태를 정리하고 다시 확인해요.

program actor(기본 ops 포함)나 PR을 만든 이가 적은 통과는 세지 않아요. DB도 새 program pass를 거절하고 기존 program pass를 제외해요. 만든 이는 PR 본문의 `Made-by: <이름>` 줄, 없으면 브랜치 이름(`role-agents/`는 `dev`, `policy/`는 `iyen`)으로 알아요. **둘 다 없으면 만든 이를 몰라 막지 못해요.** 이연이가 그 밖의 브랜치로 직접 만든 PR에는 `Made-by: iyen`을 적어요.

같은 Unix 사용자/DB 자격으로 허용된 역할을 바꿔 쓸 수 있으므로, 이는 협조적인 사용자의 실수 점검이에요. 악의적인 같은 자격 사용자에 대한 인증이나 독립 리뷰 보장은 아니에요.

## 순서

`work gate`(병합만) → `work lease` → `work deployed`(배포만) → `effect.intended` → `work check` → 명령 → 결과 확인 → `work settle` → `work free`

| 종료 코드 | 뜻 |
| --- | --- |
| 75 `WORK_REFUSED` | 실행하지 않음. 까닭이 나옴 |
| 76 `WORK_UNKNOWN` | 실행했지만 결과를 모름. 자리는 시간이 다할 때까지 놓지 않음 |
| 그 밖 | 실행한 명령의 종료 코드 |

**결과를 모를 때**: 확인하기 전에는 같은 병합도, 같은 대상으로의 배포도 다시 실행되지 않아요. `bin/work-gate recheck`가 GitHub에서 병합을 다시 읽어요. 그래도 모르면 직접 본 뒤 `bin/work-gate settle <effect> --confirmed <근거>` 또는 `--failed <까닭>`으로 적어요. 기록은 `~/.work/gate.db`에 남아서 DB가 끊겨도 막아요.

## 배포를 거치게 하기

```sh
work-gate deploy <대상> <병합된 커밋 40자> [--ttl 30m] [--verify '<명령>'] -- <배포 명령>
```

- `--verify`는 배포된 실물이 그 커밋인지 보는 명령이에요. 0이면 맞음, 1이면 아님, 그 밖은 모름. 실행하기 전에도 한 번 봐요. 없으면 배포 명령이 0으로 끝난 것만 성공으로 보고, 실패는 "모름"이 돼요.
- 실행한 명령이 일을 시작하기 전에 멈췄으면 `$WORK_GATE_NOT_STARTED` 파일을 만들고 0이 아닌 코드로 끝내요. "모름"이 아니라 "실패"로 적혀요(`skillar-deploy.sh`가 workflow를 띄우기 전에 멈출 때).
- 켜면 명령이 자리 시간(`--ttl`)보다 30초 먼저 끊기고, 터미널 입력은 받지 못해요.
- 대상은 DB의 `deploy_target`에 `deploy:<대상>`으로, 저장소는 `repo_policy`에 관리자가 먼저 넣어야 해요.

## 병합·배포 경로

| 경로 | 하는 일 | 문지기 |
| --- | --- | --- |
| `bin/merge.sh` | `guarded-gh`로 `gh pr merge` | 거침 |
| `dori merge`(`harness/src/gate.ts`) | `guarded-gh`로 `gh pr merge` | 거침. 리뷰 영수증과 CI 확인은 그 앞에서 그대로 |
| `bin/guarded-gh pr merge …`를 직접 부름 | 위 둘과 같음 | 거침. PR 번호·`--repo`·`--match-head-commit`이 없으면 거절 |
| `bin/skillar-npm-publish.sh` | `npm publish` | 거침(대상 `npm:skillar`). 게시 뒤와 다시 실행하기 전에 레지스트리의 그 판이 폴더를 싼 것과 같은지 봄(`--verify`). `local/`이 있는 폴더가 git 저장소가 아니면 커밋을 몰라 거절 |
| `bin/skillar-deploy.sh <대상> <커밋>` | skillar 운영 배포. GitHub Actions `Production deployment`(`deploy.yml`)를 띄우고 run이 끝날 때까지 기다림 | 거침(대상 `skillar:<대상>`). run이 성공해야 "됨"으로 적고, 실패나 확인 불가는 "모름". **실물은 사람이 확인**: workflow가 배포한 커밋을 남기지 않아 `--verify`가 없음. 결과를 모르면 run과 Cloudflare 화면을 보고 `bin/work-gate settle` |
| `gh workflow run deploy.yml`을 직접 침, GitHub Actions 화면의 Run workflow | skillar 운영 배포 | **한계: 막지 못함.** `guarded-gh`는 `pr merge`만 넘김. 막기를 켜면 배포는 `bin/skillar-deploy.sh`로만 띄우는 것이 규칙이어야 함 |
| healine 운영 배포 | 서버에서 하는 배포. 저장소의 workflow는 이미지 게시까지(`publish-images.yml`, 매일·release·수동) | **안 거침.** 배포 명령이 이 저장소에 없음. 쓰는 쪽에서 `work-gate deploy`로 감싸야 함 |
| dui 배포 | 저장소와 배포 명령을 확인하지 못함 | **안 거침(확인 못 함)** |
| `~/.dori`로 코드 옮기기([LIVE-ROLLOUT](LIVE-ROLLOUT.md), [cutover](migration/cutover.md)) | 손으로 복사, 서비스 재시작 | **안 거침.** 명령 하나가 아니라 사람이 하는 절차. 자리와 보류는 `work lease`·`work check`로 직접 볼 수 있음 |
| `harness/install.sh` | 그 기기에 dori 설치·갱신 | **안 거침.** 기기 하나의 설치 |
| `work-db/server/bin/*`, `work-db/backup/install.sh`, `runtime/lane-fence/setup.mjs` | DB 서버와 기기 서비스 설치 | **안 거침.** 손으로 하는 설치. DB가 없을 때도 해야 함 |
| `cron/lib/ig-post-reel.mjs` | 영상 게시 | 병합·배포가 아님 |
| GitHub 화면·앱의 병합 버튼, 직접 친 `gh pr merge`·`gh api`, `main`으로 `git push`, `wrangler deploy`, `npm publish` | | **한계: 막지 못함.** 병합은 동기화가 `change.merged`로 뒤늦게 적음 |

## 한계

- 마지막 확인과 실제 병합 사이의 짧은 틈은 남아요. 병합은 `--match-head-commit`이 커밋을 한 번 더 지켜요.
- DB의 PR 사본과 `work gate` 조회는 5분마다 맞춰져 오래된 성공을 보일 수 있어요. 실제 on 병합은 직전 GitHub 재검증을 통과해야 해요. API 조회와 원격 병합 사이의 짧은 틈은 남아요.
- 그 대상에 마지막으로 확정된 커밋과 같은 커밋은 `ALREADY_DONE`으로 거절해요. `--verify`가 "아님"(1)이라고 답할 때만 다시 나가요. 실물을 볼 수 없는 배포를 같은 커밋으로 일부러 다시 해야 하면 문지기로는 못 해요.
- 다른 커밋을 배포한 뒤 되돌리면 키 끝에 `:2`, `:3`이 붙어요. 확정된 효과는 DB에서 바뀌지 않기 때문이에요.
- 보류는 `merge:<repo_policy의 저장소>`, `deploy:<deploy_target의 대상>`에만 걸려요. 없는 이름은 아는 이름을 보여 주며 거절해요. skillar 전체를 한 번에 막는 이름은 없어 대상마다 걸어요.
- 통과 판정은 적은 기기의 시각으로도 DB가 받은 순서로도 마지막이어야 해요. 늦게 도착한 옛 불통과가 막으면 통과를 다시 적어요.
- DB에 `upgrade/003-gate-refute.sql`과 `upgrade/004-gate-sync.sql`, `upgrade/005-gate-refute2.sql`을 번호 순서로 넣고, 코드를 받은 뒤 `workd`를 다시 띄워야 해요. 옛 `workd`는 `deployed`를 몰라 켠 상태의 배포가 거절돼요.

## 결과를 모르는 배포와 다시 실행

- 어떤 대상에 결과를 모르는 배포가 DB에 있으면, 다른 커밋이든 다른 기기든 그 대상의 `final_check`가 `deploy_unknown:<effect>`로 거절해요(shadow는 "막았을 것"). 직접 본 뒤 `bin/work-gate settle`로 적으면 풀려요.
- 실패로 적힌 것을 다시 실행할 때는 실행 전에 의도를 다시 적어서 "모름"으로 되돌려요. 그 실행이 끝을 못 남기면 DB에도 모름으로 남고 `effect_unknown` 알림이 가요. 같은 배포는 같은 `effect_id`를 써요.
- `--verify`가 있으면 다시 실행하기 전에 먼저 봐요. 이미 그 커밋이면 `confirmed`로 적고 실행하지 않아요.
- 병합·배포의 뒷일도 [작업 상태 DB의 규칙](../work-db/README.md)을 따라요. 성공해야 하는 뒷일은 `then_next`에 적고(앞일이 취소되면 생기지 않음), 승인 전에 하면 안 되는 병합·배포는 `hold`를 `merge:<저장소>`나 `deploy:<대상>`에 먼저 걸어요.
- DB에 `work-db/server/sql/upgrade/002-unknown-deploy.sql`을 **코드보다 먼저** 넣어야 해요. 넣지 않은 DB에서는 배포의 마지막 확인이 실패해 켠 상태에서는 모두 거절돼요.

## 결과 전달 오류와 지난 자료

결과 전달은 행마다 계속해요. 오류는 `gate.db`의 `attempt.tell_error`와 `recheck`의 `TELL_ERROR`에 남고, 독립된 다음 결과를 막지 않아요. DB 미반영/오류/모름이 하나라도 남으면 `recheck`는 76이에요. 직접 확인한 뒤 같은 effect에 `settle --confirmed=<근거>` 또는 `--failed <까닭>`을 다시 쓰면 기존 미전달 행을 보정해 다시 보내요. given_up인 DB에 failed를 주장하면 계속 오류이므로, 실물을 확인한 뒤 confirmed로 보정하거나 별도로 대조해야 해요. `-`로 시작하는 근거도 값으로 전달해요.

005는 등록된 배포 대상과 effect 키(번호 붙은 재시도 포함)를 대조해 target을 정규화해요. 옛 기록의 시각이나 event_id로 적용 순서를 추정하지 않아요. 같은 대상에 confirmed가 둘 이상이고 순번 없는 행이 하나라도 있으면, effect·target·event ID를 보여 주고 전체 이행을 거절해요. 대상별 confirmed가 하나뿐인 옛 기록에만 번호를 채워요. 증거 이벤트가 없거나 여러 개여도 거절해요. 거절 뒤에는 코드 반영·문지기 켜기를 진행하지 않아요. [DB 이행·감사·되돌리기](../work-db/README.md#005-두-번째-반박-자료-이행)를 따르고, 운영 자료 대조와 후속 검토 전에는 문지기를 계속 꺼 둬요.
