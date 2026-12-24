# 라이브 런타임 기준 (IYEN-168)

소유자 결정(2026-12-23 17:11 KST)에 따라 기능 대조의 기준은 지금 리드가 돌고 있는 라이브 런타임입니다. main, 보관 태그, #110은 기준이 아닙니다.

- 읽은 시각: 2026-12-23 17:14 KST. 라이브 파일은 고치지 않았습니다.
- 비교 대상: #110은 18989f7, main은 d011744입니다.
- 범위: 런타임, 명령, 예약 작업, 명령 검사기, 하네스 코드입니다. 실행 기록, 세션, 로그, 백업 사본은 뺐습니다.
- 등록된 launchd 서비스는 39개입니다. 설치 파일 50개 가운데 나머지는 꺼 두었거나 등록이 풀려 있습니다.
- 공개 저장소라서 개인 작업 파일 32개는 이름과 해시를 적지 않았습니다.

## 파일 비교

| 비교 | 같음 | 내용이 다름 | 라이브에만 | 저장소에만 |
|---|---|---|---|---|
| 라이브와 #110 | 402 | 45 | 39 | 37 |
| 라이브와 main | 399 | 43 | 44 | 29 |

## 라이브 기능이 저장소에 없거나 다른 곳

테스트와 견본 파일은 뺐습니다. 굵은 글씨는 저장소 코드로 바꾸면 지금 하는 일이 달라지는 항목입니다.

| 라이브 파일 | #110 | main | 차이 |
|---|---|---|---|
| `runtime/LEAD.md` | 다름 | 다름 | 라이브에는 실제 ID와 비밀번호 사용 규칙이 있고, 저장소에는 역할 이름과 빈칸이 있다. 라이브에는 멈춤 감지 설명도 있다 |
| `runtime/automation-consumers.json` | 다름 | 다름 | 라이브에 연결 항목이 더 있다(8줄) |
| `runtime/decision-box.mjs` | 다름 | 다름 | 저장소는 채널을 역할 이름으로 쓴다 |
| `runtime/dui-decisions-sync.mjs` | 다름 | 같음 | 저장소는 형식 검사 코드를 저장소 안에서 불러온다. 같은 자료의 결과는 같다 |
| `runtime/dui-now-sync.mjs` | 다름 | 다름 | 저장소는 형식 검사 코드를 저장소 안에서 불러온다. 같은 자료의 결과는 아래 `dui-redact` 차이 말고는 같다 |
| `runtime/dui-redact.mjs` | 다름 | 다름 | 저장소는 보드에 보일 글의 개인 값을 `@역할` 이름으로 바꾼다. 라이브는 바꾸지 않는다. 같은 자료로 돌리면 보드 100행 중 43행의 글이 다르다. **의도한 차이**: [소유자 결정](https://iyen.slack.com/archives/C0CGG4QJL92/p1797487955711539)(2026-12-17)에 따라 저장소처럼 가린다 |
| `runtime/inbox-prompts.mjs` | 다름 | 다름 | 저장소에만 원격 pi 일꾼 결과 안내가 있다 |
| `runtime/linear-decisions.mjs` | 다름 | 다름 | 저장소는 설정을 직접 읽는다. 라이브는 맥미니의 다른 폴더를 불러온다. 결과는 같다 |
| `runtime/stall-sweep.mjs` | 없음 | 없음 | **라이브에서 30분마다 도는 멈춤 감지. 저장소에 없다** |
| `bin/chan-stall.mjs` | 다름 | 다름 | 채널 ID를 역할 이름으로 바꾼 차이뿐이다 |
| `bin/eta-session-snapshot.sh` | 없음 | 없음 | 매일 세션 시간 기록을 모은다 |
| `bin/handoff` | 다름 | 다름 | 저장소는 주소를 역할 이름으로 쓴다 |
| `bin/hc-oracle` | 없음 | 없음 | 다른 기기의 터미널에 접속한다 |
| `bin/mbx-lead-watch` | 없음 | 없음 | 기기 우편함의 새 글을 알린다 |
| `bin/show-lanes` | 없음 | 없음 | 새 작업 창을 앱에 배치한다 |
| `cron/jobs/cloudflare-security-insights-weekly/job.env` | 다름 | 다름 | 역할 이름 치환 차이 |
| `cron/jobs/disk-guard/job.env` | 다름 | 다름 | 역할 이름 치환 차이 |
| `cron/jobs/fomodang-ig-reels/job.env` | 다름 | 다름 | 역할 이름 치환 차이 |
| `cron/jobs/fomodang-ig-reels/prompt.md` | 다름 | 다름 | 위와 같은 하루 세 번 안내가 라이브에만 있다 |
| `cron/jobs/heartbeat-iyen/job.env` | 다름 | 다름 | 역할 이름 치환 차이 |
| `cron/jobs/memory-dreaming-promotion/prompt.md` | 다름 | 다름 | 역할 이름 치환 차이 |
| `cron/jobs/policy-review-daily/job.env` | 다름 | 다름 | 역할 이름이 다르다(라이브 `bot-po`, 저장소 `po`). 라이브 역할표에 `po`가 없어 **저장소 설정은 봇 ID를 찾지 못한다** |
| `cron/jobs/skill-collection-review-iyen/job.env` | 다름 | 다름 | 역할 이름 치환 차이 |
| `cron/lib/ig-post-reel.mjs` | 다름 | 다름 | **라이브는 하루 세 번(12·15·18시) 올리고, 저장소는 하루 한 건이다** |
| `cron/lib/job-system.md` | 다름 | 다름 | 라이브에 명령 실행 방법 안내 한 줄이 더 있다 |
| `cron/lib/policy-review-report.mjs` | 다름 | 다름 | 라이브는 실패 이유를 함께 출력한다 |
| `guardrail/rules.json` | 다름 | 다름 | 역할 이름 치환을 빼면 같은 내용 |
| `guardrail/src/principals.ts` | 다름 | 다름 | 저장소는 사람과 채널을 역할 이름으로 쓴다 |
| `src/skills/dori-mode/scripts/src/checkpoint-lock.ts` | 다름 | 같음 | 위 고침에 필요한 변경 |
| `src/skills/dori-mode/scripts/src/checkpoints.ts` | 다름 | 같음 | 위 고침에 필요한 변경 |
| `src/skills/dori-mode/scripts/src/cli-ops.ts` | 다름 | 다름 | 불러오는 파일 이름만 다름 |
| `src/skills/dori-mode/scripts/src/config.ts` | 다름 | 다름 | 위 laneLaunched 설정이 라이브에만 있다 |
| `src/skills/dori-mode/scripts/src/done-flow.ts` | 다름 | 다름 | 저장소는 형식이 다르고, 종료 확인 중에 온 이의를 지키는 고침이 더 있다. **라이브에는 이의가 지워지는 결함이 있다** |
| `src/skills/dori-mode/scripts/src/freshness.ts` | 다름 | 같음 | 위 고침에 필요한 변경 |
| `src/skills/dori-mode/scripts/src/lane-events.ts` | 다름 | 다름 | 저장소에서 파일을 나누고 형식을 바꿨다. 동작 차이는 아직 확인하지 않음 |
| `src/skills/dori-mode/scripts/src/launch-footer.ts` | 다름 | 다름 | 라이브 꼬리말에 보드 갱신 안내 한 줄이 더 있다 |
| `src/skills/dori-mode/scripts/src/launch.ts` | 다름 | 다름 | 라이브는 작업을 띄운 뒤 창 배치 명령(laneLaunched)을 부른다. 저장소는 지시서의 역할 이름을 푼다 |
| `src/skills/dori-mode/scripts/src/registry.ts` | 다름 | 다름 | 저장소는 형식이 다르고, 종료 확인 중에 온 이의를 지키는 고침이 더 있다. **라이브에는 이의가 지워지는 결함이 있다** |
| `src/src/runtime/hc/index.ts` | 다름 | 다름 | 저장소에는 다른 기기에 띄우는 기능이 더 있다 |
| `src/src/runtime/hc/sessions.ts` | 다름 | 다름 | 위와 같음 |

## 대조에 쓴 라이브 파일

sha256 앞 12자리와 수정 시각(KST)입니다.

<details><summary>전체 목록</summary>

| 라이브 파일 | sha256 | 수정 | #110 | main |
|---|---|---|---|---|
| `runtime/LEAD.md` | `dec718f754e0` | 12-23 09:19 | 다름 | 다름 |
| `runtime/aspects/index.mjs` | `ea716d0c9487` | 12-19 19:06 | 같음 | 같음 |
| `runtime/aspects/personal.mjs` | `dda1eccf49af` | 12-19 19:06 | 같음 | 같음 |
| `runtime/automation-consumers.json` | `366babe445ba` | 12-21 17:59 | 다름 | 다름 |
| `runtime/automation-health.mjs` | `e3eafca6d95a` | 12-21 04:11 | 같음 | 같음 |
| `runtime/automation-health.test.mjs` | `7da55b38d9e4` | 12-21 04:11 | 같음 | 같음 |
| `runtime/bot-overdue-eta.mjs` | `8db5a7bd845b` | 12-23 13:08 | 같음 | 같음 |
| `runtime/bot-overdue-handoff.mjs` | `70a623db05bc` | 12-23 11:32 | 같음 | 같음 |
| `runtime/bot-overdue-handoff.test.mjs` | `5d5ab20cc796` | 12-23 11:32 | 같음 | 같음 |
| `runtime/bridge-turn-state.mjs` | `0ef4e6510316` | 12-23 11:32 | 같음 | 같음 |
| `runtime/bridge-turn-state.test.mjs` | `c4637f4d6fc5` | 12-23 11:32 | 같음 | 같음 |
| `runtime/decision-box.mjs` | `d8fd9852d0d6` | 12-14 18:03 | 다름 | 다름 |
| `runtime/discord-command.mjs` | `a216fbd3528f` | 12-21 04:11 | 같음 | 같음 |
| `runtime/discord-common.mjs` | `7abf2ad6453e` | 12-21 04:11 | 같음 | 같음 |
| `runtime/discord-policy.mjs` | `ad3bb6e5d03a` | 12-21 04:11 | 같음 | 같음 |
| `runtime/discord-policy.test.mjs` | `d7b1f1805998` | 12-21 04:11 | 같음 | 같음 |
| `runtime/discord-service.mjs` | `316560cfdf88` | 12-21 04:11 | 같음 | 같음 |
| `runtime/discord-service.test.mjs` | `2943f9643aa1` | 10-14 20:58 | 다름 | 다름 |
| `runtime/dui-answers-poll.mjs` | `72a670807a99` | 12-21 04:11 | 같음 | 같음 |
| `runtime/dui-answers-poll.test.mjs` | `cec2935fb8de` | 12-16 23:24 | 같음 | 같음 |
| `runtime/dui-connect.mjs` | `b29dfb97b274` | 12-21 00:11 | 같음 | 없음 |
| `runtime/dui-decisions-sync.mjs` | `d58e3b34807a` | 12-16 23:23 | 다름 | 같음 |
| `runtime/dui-messages.mjs` | `f6c20e32d55b` | 12-21 17:28 | 같음 | 없음 |
| `runtime/dui-messages.test.mjs` | `e62320b5b55a` | 12-21 16:36 | 같음 | 없음 |
| `runtime/dui-now-sync.mjs` | `52b123d1d60d` | 12-20 22:15 | 다름 | 다름 |
| `runtime/dui-redact.mjs` | `c22933f2a184` | 12-17 15:31 | 다름 | 다름 |
| `runtime/dui-redact.test.mjs` | `060de857bd6a` | 12-17 15:31 | 같음 | 같음 |
| `runtime/fixtures/discord-audio.json` | `0f050951b86a` | 10-14 20:34 | 다름 | 다름 |
| `runtime/fixtures/omo-idle-ansi.txt` | `0685f0dfc426` | 10-14 18:48 | 다름 | 다름 |
| `runtime/fixtures/omo-idle.txt` | `60164538a8cf` | 10-14 18:47 | 다름 | 다름 |
| `runtime/fixtures/omo-typed-ansi.txt` | `b01ee0648e06` | 10-14 18:47 | 같음 | 같음 |
| `runtime/fixtures/omo-typed.txt` | `fa2ba5509c65` | 10-14 18:47 | 같음 | 같음 |
| `runtime/fixtures/omo-working-ansi.txt` | `3a6b5f2d3905` | 10-14 18:47 | 같음 | 같음 |
| `runtime/fixtures/omo-working.txt` | `ca041a72d901` | 10-14 18:47 | 같음 | 같음 |
| `runtime/inbox-command.mjs` | `de7edd824bf5` | 12-21 04:11 | 같음 | 같음 |
| `runtime/inbox-prompts.mjs` | `adf214f42d2b` | 12-21 04:11 | 다름 | 다름 |
| `runtime/inbox-watch.mjs` | `bcca51003eb5` | 12-21 04:11 | 같음 | 같음 |
| `runtime/inbox.mjs` | `d6f31a9535fa` | 12-21 04:11 | 같음 | 같음 |
| `runtime/inbox.test.mjs` | `6e4eb7ed5c7a` | 12-21 04:11 | 다름 | 다름 |
| `runtime/kakao-command.mjs` | `65704f9e25ee` | 12-21 04:11 | 같음 | 같음 |
| `runtime/kakao-common.mjs` | `a834450bb3b3` | 12-21 04:11 | 같음 | 같음 |
| `runtime/kakao-service.mjs` | `149c14676658` | 12-21 04:11 | 같음 | 같음 |
| `runtime/lead-dispatcher.mjs` | `db3dfd94e60b` | 12-21 04:29 | 같음 | 같음 |
| `runtime/lead-pane.mjs` | `f8db01a2ebb1` | 12-22 15:59 | 같음 | 다름 |
| `runtime/lead-pane.test.mjs` | `f7cdf48cf687` | 12-22 15:59 | 같음 | 다름 |
| `runtime/linear-decisions.mjs` | `cd04bbd2104d` | 12-20 20:17 | 다름 | 다름 |
| `runtime/linear-decisions.test.mjs` | `d5db77b0431a` | 12-16 23:24 | 같음 | 같음 |
| `runtime/netdata-notify.mjs` | `24c6fab4197a` | 12-21 18:24 | 같음 | 없음 |
| `runtime/oracle-read.mjs` | `8934173c65d4` | 12-23 11:32 | 같음 | 같음 |
| `runtime/oracle-read.test.mjs` | `0b1a476e7ef4` | 12-23 11:32 | 같음 | 같음 |
| `runtime/policy-sync/last-sha` | `bca6bed29555` | 12-23 17:11 | 없음 | 없음 |
| `runtime/policy-sync/lead-sync.sh` | `cc16cb244100` | 12-07 14:38 | 같음 | 같음 |
| `runtime/slack-bot-check.mjs` | `61d8efe07277` | 12-21 04:11 | 같음 | 같음 |
| `runtime/slack-bot-check.test.mjs` | `440359c8eb0a` | 12-16 23:38 | 같음 | 같음 |
| `runtime/slack-command.mjs` | `a889f56078ba` | 12-21 04:13 | 같음 | 같음 |
| `runtime/slack-common.mjs` | `d4601a8f2c53` | 12-21 23:35 | 같음 | 같음 |
| `runtime/slack-common.test.mjs` | `9330525e5d0a` | 11-07 00:22 | 같음 | 같음 |
| `runtime/slack-file.mjs` | `5bfbda85a3e2` | 12-22 22:12 | 같음 | 없음 |
| `runtime/slack-policy.mjs` | `426fc24f5c89` | 12-16 23:26 | 같음 | 같음 |
| `runtime/slack-policy.test.mjs` | `f9c28d683829` | 12-16 23:27 | 같음 | 같음 |
| `runtime/slack-poller.mjs` | `7091eb679cef` | 12-21 04:11 | 같음 | 같음 |
| `runtime/slack-poller.test.mjs` | `21f7643b4a9a` | 12-16 23:30 | 같음 | 같음 |
| `runtime/slack-service.mjs` | `da9794718ba6` | 12-21 04:11 | 같음 | 같음 |
| `runtime/slack-service.test.mjs` | `ee14b1a57a07` | 12-16 23:30 | 다름 | 다름 |
| `runtime/slack-stuck.mjs` | `4a644bfb4c64` | 12-21 04:31 | 같음 | 같음 |
| `runtime/slack-stuck.test.mjs` | `286819a7183c` | 12-16 14:05 | 다름 | 다름 |
| `runtime/slack-watchdog.mjs` | `ef479540b35b` | 10-29 19:31 | 같음 | 같음 |
| `runtime/stall-sweep.mjs` | `6c5cee77d5c9` | 12-23 01:47 | 없음 | 없음 |
| `runtime/stall-sweep.test.mjs` | `accf42c5828e` | 12-18 14:58 | 없음 | 없음 |
| `runtime/telegram-command.mjs` | `7df843d06fa7` | 12-21 04:11 | 같음 | 같음 |
| `runtime/telegram-common.mjs` | `7e2b8e76a2c3` | 12-01 00:13 | 같음 | 같음 |
| `runtime/telegram-policy.mjs` | `b7fca26b78c9` | 12-13 18:11 | 같음 | 같음 |
| `runtime/telegram-policy.test.mjs` | `aad79e6e5ea5` | 12-13 18:11 | 같음 | 같음 |
| `runtime/telegram-service.mjs` | `6d050aa8e172` | 12-21 04:11 | 같음 | 같음 |
| `runtime/telegram-service.test.mjs` | `bcb4cae94128` | 12-01 00:23 | 같음 | 같음 |
| `runtime/ticket-thread.mjs` | `c9b596fdc6e8` | 12-23 11:32 | 같음 | 같음 |
| `runtime/ticket-thread.test.mjs` | `e37bdb5d5b2f` | 12-23 11:32 | 같음 | 같음 |
| `runtime/voice-summary-poll.mjs` | `c39c5d0c6485` | 11-23 14:46 | 같음 | 같음 |
| `bin/bot-overdue.mjs` | `789339b93b4b` | 12-23 12:28 | 같음 | 같음 |
| `bin/chan-stall.mjs` | `e0235a85c18d` | 12-01 03:54 | 채널 ID를 역할 이름으로 바꾼 차이뿐이다 | 다름 |
| `bin/chan-stall.sh` | `2df8a38101a2` | 11-30 22:24 | 같음 | 같음 |
| `bin/discord` | `ccd1a603f82e` | 10-14 17:17 | 같음 | 같음 |
| `bin/eta-session-snapshot.sh` | `5f5b91202e2d` | 12-20 00:50 | 없음 | 없음 |
| `bin/excalidraw-account-mcp` | `cf39fa836369` | 11-24 17:32 | 같음 | 같음 |
| `bin/handoff` | `3daa045a7ffd` | 12-16 01:13 | 다름 | 다름 |
| `bin/hc-oracle` | `0452821a6236` | 12-21 22:45 | 없음 | 없음 |
| `bin/inbox` | `23f4cf5446da` | 12-21 04:11 | 같음 | 같음 |
| `bin/kakao` | `fec72f0e64f6` | 11-19 16:14 | 같음 | 같음 |
| `bin/linear-trace.sh` | `77cc4b012713` | 12-01 03:11 | 같음 | 같음 |
| `bin/mbx-lead-watch` | `747c03c3d348` | 12-23 02:34 | 없음 | 없음 |
| `bin/show-lanes` | `40b855c14700` | 12-22 22:03 | 없음 | 없음 |
| `bin/skillar-npm-publish.sh` | `a57ed5b979b4` | 11-24 17:32 | 같음 | 같음 |
| `bin/slack` | `226b7c03e826` | 10-13 11:13 | 같음 | 같음 |
| `bin/telegram` | `dfe727efea78` | 12-01 00:13 | 같음 | 같음 |
| `cron/bin/node` | `323124031447` | 10-19 17:02 | 같음 | 같음 |
| `cron/bin/run-job` | `844526f51b7c` | 12-22 19:48 | 같음 | 같음 |
| `cron/jobs/binary-opposition/job.env` | `baa1379d5fdb` | 11-05 08:20 | 같음 | 같음 |
| `cron/jobs/cloudflare-security-insights-weekly/job.env` | `4728576e7daa` | 10-15 18:15 | 다름 | 다름 |
| `cron/jobs/cloudflare-security-insights-weekly/prompt.md` | `daad0ada647d` | 11-24 17:28 | 같음 | 같음 |
| `cron/jobs/disk-guard/gate` | `4aaefb540d09` | 11-24 17:32 | 같음 | 같음 |
| `cron/jobs/disk-guard/job.env` | `25c9458e5d63` | 10-15 18:16 | 다름 | 다름 |
| `cron/jobs/disk-guard/prompt.md` | `f0a8fcf73bf9` | 11-21 10:35 | 같음 | 같음 |
| `cron/jobs/dui-decisions-daily/job.env` | `7835bb13947c` | 12-16 23:23 | 같음 | 같음 |
| `cron/jobs/fomodang-ig-reels/job.env` | `73a84fdaa211` | 11-12 13:12 | 다름 | 다름 |
| `cron/jobs/fomodang-ig-reels/prompt.md` | `c42c8fb26406` | 12-21 03:38 | 다름 | 다름 |
| `cron/jobs/heartbeat-iyen/job.env` | `31335403e2bb` | 10-19 17:01 | 다름 | 다름 |
| `cron/jobs/langfuse-harness-review-daily/prompt.md` | `781823c343ee` | 11-24 17:32 | 같음 | 같음 |
| `cron/jobs/memory-dreaming-promotion/job.env` | `ce3a564c5f45` | 10-15 18:17 | 같음 | 같음 |
| `cron/jobs/memory-dreaming-promotion/prompt.md` | `dbd53c03cec0` | 11-24 17:32 | 다름 | 다름 |
| `cron/jobs/policy-review-daily/README.md` | `9d9b17527e2c` | 12-22 19:48 | 같음 | 같음 |
| `cron/jobs/policy-review-daily/gate` | `d0fc68edf993` | 12-22 19:48 | 같음 | 같음 |
| `cron/jobs/policy-review-daily/job.env` | `bda1eacd99ad` | 12-23 04:32 | 역할 이름이 다르다(라이브 `bot-po`, 저장소 `po`). 라이브 역할표에 `po`가 없어 **저장소 설정은 봇 ID를 찾지 못한다** | 다름 |
| `cron/jobs/policy-review-daily/prompt.md` | `3e478425b4e7` | 12-22 19:48 | 같음 | 같음 |
| `cron/jobs/skill-collection-review-iyen/job.env` | `99d53122e699` | 10-15 18:17 | 다름 | 다름 |
| `cron/jobs/skill-collection-review-iyen/prompt.md` | `971c37cc3e65` | 10-15 18:19 | 같음 | 같음 |
| `cron/lib/deliver.mjs` | `686f5ac1079c` | 12-19 19:06 | 같음 | 같음 |
| `cron/lib/gate.mjs` | `02768980500b` | 10-15 18:18 | 같음 | 같음 |
| `cron/lib/heartbeat.mjs` | `3611b617ad93` | 11-24 17:32 | 같음 | 같음 |
| `cron/lib/ig-post-reel.mjs` | `27b63d587840` | 12-21 03:38 | 다름 | 다름 |
| `cron/lib/job-system.md` | `f6f455c775b1` | 12-22 09:26 | 다름 | 다름 |
| `cron/lib/jobs.mjs` | `94051b2d501d` | 12-19 19:06 | 같음 | 같음 |
| `cron/lib/mcp.mjs` | `43922305f714` | 11-24 17:32 | 같음 | 같음 |
| `cron/lib/model-candidates.json` | `201e7f764c46` | 10-21 09:52 | 같음 | 같음 |
| `cron/lib/model-selection.mjs` | `25c2470fb7f2` | 10-21 10:00 | 같음 | 같음 |
| `cron/lib/policy-review-gate.mjs` | `3a2f0ca12879` | 12-22 19:48 | 같음 | 같음 |
| `cron/lib/policy-review-post.mjs` | `47c7a128ff6c` | 12-21 23:35 | 같음 | 같음 |
| `cron/lib/policy-review-pr-evidence.mjs` | `7ef4d6f674f0` | 12-22 19:48 | 같음 | 같음 |
| `cron/lib/policy-review-report.mjs` | `dab4568c26e8` | 12-23 04:10 | 다름 | 다름 |
| `cron/lib/recent-messages.mjs` | `144794311590` | 11-24 17:32 | 같음 | 같음 |
| `cron/lib/skill-review.sh` | `01c209c67b77` | 11-24 17:32 | 같음 | 같음 |
| `cron/test/fake-omo.mjs` | `5052a9d58e2a` | 10-21 09:54 | 같음 | 같음 |
| `cron/test/model-selection.test.mjs` | `6b92c07f44c1` | 10-21 10:00 | 같음 | 같음 |
| `cron/test/runner.test.mjs` | `7ff2b3a84240` | 10-21 09:55 | 다름 | 다름 |
| `guardrail/rules.json` | `e3eb589fde30` | 12-07 14:45 | 다름 | 다름 |
| `guardrail/src/approvals.ts` | `b206af9a2ee2` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/classify.ts` | `30ead03a62e4` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/cli.ts` | `d58d2d2e922d` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/decide.ts` | `4c199a0a61d9` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/escalate.ts` | `c0936ff7cfcc` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/gate.ts` | `6929e36b8bae` | 12-07 14:45 | 같음 | 같음 |
| `guardrail/src/model.ts` | `91c3cf10ad47` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/principals.ts` | `4022c2b1914d` | 12-07 14:38 | 다름 | 다름 |
| `guardrail/src/rules-source.ts` | `27227a8e0765` | 12-07 14:38 | 같음 | 같음 |
| `guardrail/src/select.ts` | `4b1e7645f2c4` | 12-07 14:38 | 같음 | 같음 |
| `src/skills/dori-mode/SKILL.md` | `bba00eb7dfd3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/assets/dori-avatar.png` | `fe9dba5e80e1` | 10-12 18:06 | 같음 | 같음 |
| `src/skills/dori-mode/references/config.example.json` | `aec743abf8c1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/references/done-protocol.md` | `cac8c4d2af68` | 12-19 19:29 | 같음 | 같음 |
| `src/skills/dori-mode/references/onboarding.md` | `197b4a99a82a` | 10-12 18:06 | 같음 | 같음 |
| `src/skills/dori-mode/references/scripts.md` | `ff0760c347ee` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/references/sessions.md` | `a180f53249db` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/references/setup.md` | `8d3c9ecc3dbc` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/references/writing.md` | `74f40dbb323d` | 10-12 18:06 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/bun.lock` | `4c9a30fb7777` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/package.json` | `21be1cbc21c9` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/boot-checks.ts` | `8494cc92db2f` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/boot-monitors.ts` | `ef460b44ed69` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/boot.ts` | `98e4c3bdcb4e` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/checkpoint-lock.ts` | `39da6769fd67` | 12-12 11:09 | 다름 | 같음 |
| `src/skills/dori-mode/scripts/src/checkpoints.ts` | `8dd438f32075` | 12-12 11:09 | 다름 | 같음 |
| `src/skills/dori-mode/scripts/src/cli-context.ts` | `fb835f15a66d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/cli-journal.ts` | `2cadc62ac69f` | 12-21 04:11 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/cli-lanes.ts` | `48720226c852` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/cli-messenger.ts` | `7e2b8272175b` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/cli-ops.ts` | `25e0f3d41dee` | 12-16 23:17 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/cli.ts` | `8242aef26ff9` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/config.ts` | `1a914ea1b786` | 12-22 21:56 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/dead-panes.ts` | `526e71c060a3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/done-flow.ts` | `75bd4fadf382` | 12-12 11:09 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/freshness.ts` | `2c47ae381cd4` | 12-21 04:11 | 다름 | 같음 |
| `src/skills/dori-mode/scripts/src/goal-record.ts` | `b6bd1070fef9` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/heavy-lock.ts` | `30589fbe6d1f` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/heavy-slot.ts` | `188f3f823f14` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/host-guard.ts` | `bfac00bc2e24` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/lane-events.ts` | `fc8f7861d531` | 12-12 11:09 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/lane-processes.ts` | `3f3396953c20` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/launch-adopt.ts` | `ff9167d4494a` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/launch-finished.ts` | `508e35b6286a` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/launch-footer.ts` | `9f6cb60f2c5a` | 12-21 04:11 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/launch.ts` | `c21d7f123483` | 12-22 21:56 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/lessons.ts` | `564f473cb104` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/discord.ts` | `942cc0492510` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/http.ts` | `534e11104967` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/slack-identity.ts` | `a478257fb1cd` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/slack-inbound.ts` | `10299b9fdb27` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/slack-presence.ts` | `fc97fa2f34f0` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/slack.ts` | `6d5813fea1a6` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/telegram-inbound.ts` | `bbfd309d3a0a` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/telegram-line.ts` | `bace57a6b18d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/telegram.ts` | `9f52e949fee0` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/thread-ledger.ts` | `7e8337025bc3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/typing.ts` | `f57680fe64c4` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/messenger/voice.ts` | `39fe97e609f3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/pause.ts` | `541085087246` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/reconcile.ts` | `d6fab4a77479` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/registry.ts` | `b077800d3243` | 12-16 23:17 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/src/reports.ts` | `88adcfb3b472` | 12-21 04:11 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/routing.ts` | `b0dc5147a10d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/run.ts` | `d3cf0e258906` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/session-id.ts` | `8a562460c280` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/sessions.ts` | `64430b7ab0aa` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/signals-parse.ts` | `ddd2e0a51040` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/signals.ts` | `f573c60cdfc0` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/slack-token.ts` | `ff776d391d15` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/startup-screen.ts` | `299f4d4b4545` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/supervision-observe.ts` | `f81ce78d85d1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/supervision.ts` | `ac0c72da2ff4` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/sync.ts` | `b411873d8484` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/verify-pr-check.ts` | `d404883b0e5b` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/verify-pr.ts` | `75b8d5ef1637` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/worklog-render.ts` | `61593c30494a` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/src/worklog.ts` | `6f2ce6d0b006` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/adopt-runtime.test.ts` | `0398f524d9c5` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot-checks.test.ts` | `4d85d1b70185` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot-journals.test.ts` | `372ccc6ecc36` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot-metadata.test.ts` | `836efba6df44` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot-monitors.test.ts` | `7602e48a0bb8` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot-slack.test.ts` | `fea772d7b396` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot-worklog.test.ts` | `4ee39a09d49e` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/boot.test.ts` | `d4f7f72408ef` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/checkpoints-lock.test.ts` | `54ccbab752e9` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/checkpoints.test.ts` | `d899209023ae` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/close-processes.test.ts` | `83fa3c44a191` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/config.test.ts` | `bc058259075b` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/done-flow.test.ts` | `139f7424edac` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fakes.ts` | `e6e0f9e5379f` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/browser-test-only.json` | `b365d41bbade` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/fix-then-untested-copy-fix.json` | `26346d33ebb1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/fix-with-own-ui-test.json` | `3a52068517e1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/fixture-file-is-not-a-test.json` | `e18a180a9b6d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/follow-up-fixes-without-tests.json` | `1c57021e77bc` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/release-chore.json` | `7779205ee3f4` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/source-fix-without-tests.json` | `630af9967770` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/tests-in-later-commits.json` | `f2bd3bf83b8e` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/fixtures/verify-pr/wrong-commit-email.json` | `e7da9bad58e1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/freshness.test.ts` | `4c25a8461329` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/hardening-ceilings.test.ts` | `0edbf058125c` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/hardening-cost.test.ts` | `89f9d0815a73` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/hardening.test.ts` | `69cfe64e5bf3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/hc-runner.ts` | `5a69b5559125` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/heavy-liveness.test.ts` | `d55f67de6af3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/heavy-lock.test.ts` | `d1fd5148f456` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/heavy-slot.test.ts` | `429cf6b798b4` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/inbox.test.ts` | `c2c66e6b3726` | 12-21 04:11 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/lane-events.test.ts` | `f3e1d35e0871` | 12-12 11:09 | 다름 | 다름 |
| `src/skills/dori-mode/scripts/test/launch-finished.test.ts` | `53f51414458b` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/launch-goal.test.ts` | `925b6b899b5a` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/launch-startup-wait.test.ts` | `d9af001b0e29` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/lesson-cli-global.test.ts` | `b942ddf96de9` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/lesson-cli.test.ts` | `346704254ee1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/lesson-flow.test.ts` | `49d19be5ff96` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/lessons.test.ts` | `47e67cceb17f` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/loop-flag.test.ts` | `09ae78784ae2` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/messenger-presence.test.ts` | `2db8dd68cb23` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/messenger.test.ts` | `aa0e550a189d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/omo-host-close-race.test.ts` | `ab24d6f0cd14` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/omo-host-lane.test.ts` | `6fb412070f4a` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/omo-host-lead.test.ts` | `a114ec2562f3` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/pause.test.ts` | `84f638195eec` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/record-fetch.ts` | `4287c3f39138` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/reports-freshness.test.ts` | `fe6cc0ca8a9f` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/reports.test.ts` | `60445c0515ec` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/reserved-key.test.ts` | `4894a624aa86` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/routing.test.ts` | `79200c7b9705` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/runtime-import.test.ts` | `ecb01c023462` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/send-cli-empty.test.ts` | `78941fd266c1` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/send-cli.test.ts` | `e8b7c96aa372` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/session-id.test.ts` | `ad948ddf75f2` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/sessions.test.ts` | `a2b2620e9f0d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/signals.test.ts` | `b6da4efceaab` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/slack-inbound-bot-token.test.ts` | `34bd6aff0bec` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/slack-inbound.test.ts` | `77e859c9b67f` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/slack-token-home.test.ts` | `07814f092c2c` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/slack-token-read.test.ts` | `f991f6967483` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/slack-token.test.ts` | `7cac8803ee79` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/startup-screen.test.ts` | `09309fb75db2` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/supervision-budget.test.ts` | `a6f5897d2dbb` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/supervision.test.ts` | `35998b8b5563` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/sweeps-footer.test.ts` | `17472ae8a0f0` | 12-19 19:29 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/sweeps-host.test.ts` | `5602903728bd` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/sweeps-launch.test.ts` | `2e07d2bdc9f0` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/sweeps.test.ts` | `0884ed21df97` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/telegram-inbound-loop.test.ts` | `7dae229d1306` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/telegram-inbound-media.test.ts` | `86df66bb9df4` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/telegram-inbound.test.ts` | `13d98c2f0588` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/telegram-line.test.ts` | `5e23da623cbb` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/verify-pr-github.test.ts` | `8df94f955979` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/verify-pr-setup.ts` | `6352a1225ad8` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/verify-pr.test.ts` | `f485b5edf6ec` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/worklog-records.test.ts` | `2b6efdc80e7d` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/test/worklog.test.ts` | `3934c90c332e` | 12-12 11:09 | 같음 | 같음 |
| `src/skills/dori-mode/scripts/tsconfig.json` | `6acd4a2d61a8` | 12-12 11:09 | 같음 | 같음 |
| `src/src/backlog.ts` | `903a84048601` | 12-12 11:09 | 같음 | 같음 |
| `src/src/builds.ts` | `e97dd47812da` | 12-12 11:09 | 같음 | 같음 |
| `src/src/cli-args.ts` | `e6c74987913c` | 12-12 11:09 | 같음 | 같음 |
| `src/src/cli-loops.ts` | `9f11d3d85d10` | 12-12 11:09 | 같음 | 같음 |
| `src/src/cli-up.ts` | `d5ce39ba9c35` | 12-12 11:09 | 같음 | 같음 |
| `src/src/cli.ts` | `a15aaf3aedbe` | 12-12 11:09 | 같음 | 같음 |
| `src/src/delivery.ts` | `64407b8e27f7` | 12-12 11:09 | 같음 | 같음 |
| `src/src/duty.ts` | `285673d05df1` | 12-12 11:09 | 같음 | 같음 |
| `src/src/gate.ts` | `5169f9fe34d0` | 12-12 11:09 | 같음 | 같음 |
| `src/src/harness.ts` | `0ca5d70c85bb` | 12-12 11:09 | 같음 | 같음 |
| `src/src/hooks.ts` | `ab23ad50f2aa` | 12-12 11:09 | 같음 | 같음 |
| `src/src/host.ts` | `d694bfee8119` | 12-12 11:09 | 같음 | 같음 |
| `src/src/inbox-files.ts` | `1b625c08211f` | 12-12 11:09 | 같음 | 같음 |
| `src/src/inbox-held.ts` | `5b81e5e54c37` | 12-12 11:09 | 같음 | 같음 |
| `src/src/inbox-lock.ts` | `dbd4732d6419` | 12-12 11:09 | 같음 | 같음 |
| `src/src/inbox.ts` | `d7bbe9298f86` | 12-12 11:09 | 같음 | 같음 |
| `src/src/lanes.ts` | `55f8bf1df14a` | 12-12 11:09 | 같음 | 같음 |
| `src/src/loop-audit.ts` | `1cdad5e26d3e` | 12-12 11:09 | 같음 | 같음 |
| `src/src/loop-lock.ts` | `d06a12abf5b1` | 12-12 11:09 | 같음 | 같음 |
| `src/src/loop.ts` | `702203242a7d` | 12-12 11:09 | 같음 | 같음 |
| `src/src/migrate-brief.ts` | `4110ea52a966` | 12-12 11:09 | 같음 | 같음 |
| `src/src/migrate-capture.ts` | `23c694d2f087` | 12-12 11:09 | 같음 | 같음 |
| `src/src/migrate-inbox.ts` | `af878c351efa` | 12-12 11:09 | 같음 | 같음 |
| `src/src/migrate-swap.ts` | `760f2a3b97d8` | 12-12 11:09 | 같음 | 같음 |
| `src/src/migrate.ts` | `2bb4fe1ceafd` | 12-12 11:09 | 같음 | 같음 |
| `src/src/placement.ts` | `0854e22cdf5e` | 12-12 11:09 | 같음 | 같음 |
| `src/src/refs.ts` | `a02c60ab8036` | 12-12 11:09 | 같음 | 같음 |
| `src/src/refusal.ts` | `4145deb6925f` | 12-12 11:09 | 같음 | 같음 |
| `src/src/review-sandbox.ts` | `a5d3eaf30d86` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/exec.ts` | `a532a7e4636e` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/foreground.ts` | `7b2fcd54920a` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/group.ts` | `daa727872037` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/hc/deliver.ts` | `05b017bb1c2b` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/hc/exec.ts` | `c00076e9e5a9` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/hc/front.ts` | `43426f7db364` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/hc/index.ts` | `88b82e843168` | 12-12 11:09 | 다름 | 다름 |
| `src/src/runtime/hc/probe.ts` | `b95bd69874e6` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/hc/sessions.ts` | `44fe694e5a4a` | 12-12 11:09 | 다름 | 다름 |
| `src/src/runtime/herdr/deliver.ts` | `ba4855e302be` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/herdr/exec.ts` | `d02a0bbc1730` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/herdr/index.ts` | `8dc9d416350c` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/herdr/probe.ts` | `91c37de4ac38` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/herdr/sessions.ts` | `fa4e9386c3e8` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/omo-host/exec.ts` | `1c86fcc8f23c` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/omo-host/index.ts` | `19af080280cd` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/omo-host/render.ts` | `e56701fc2ea7` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/omo-host/sessions.ts` | `da6ef60eca6b` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/registry.ts` | `f74dd3ad1125` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/select.ts` | `f4b5bbdd040a` | 12-12 11:09 | 같음 | 같음 |
| `src/src/runtime/types.ts` | `4877612fa507` | 12-12 11:09 | 같음 | 같음 |
| `src/src/store-journal.ts` | `9daff0d48872` | 12-12 11:09 | 같음 | 같음 |
| `src/src/store-types.ts` | `180f2fc878c8` | 12-12 11:09 | 같음 | 같음 |
| `src/src/store.ts` | `71839addcd48` | 12-12 11:09 | 같음 | 같음 |
| `src/src/target.ts` | `643bcd7a9c1a` | 12-12 11:09 | 같음 | 같음 |
| `src/src/telemetry-otlp.ts` | `63055ce787f8` | 12-12 11:09 | 같음 | 같음 |
| `src/src/telemetry.ts` | `828a5649c403` | 12-12 11:09 | 같음 | 같음 |
| `src/src/verdict.ts` | `63e321b6b3f7` | 12-12 11:09 | 같음 | 같음 |
| `src/test/ambiguous-delivery.test.ts` | `e80eabb0143c` | 12-12 11:09 | 같음 | 같음 |
| `src/test/backlog.test.ts` | `6c9f69c5fce3` | 12-12 11:09 | 같음 | 같음 |
| `src/test/bin-mode.test.ts` | `4675cb6a24ba` | 12-12 11:09 | 같음 | 같음 |
| `src/test/build-artifact.test.ts` | `a6b1549e6fed` | 12-12 11:09 | 같음 | 같음 |
| `src/test/build-transport.test.ts` | `1067b97a8d30` | 12-12 11:09 | 같음 | 같음 |
| `src/test/builds.test.ts` | `f2e7b577a268` | 12-12 11:09 | 같음 | 같음 |
| `src/test/cla-precheck.test.ts` | `ffe07425abf0` | 12-12 11:09 | 같음 | 같음 |
| `src/test/cla-workflows.test.ts` | `009c418e9774` | 12-12 11:09 | 같음 | 같음 |
| `src/test/cli-args.test.ts` | `d169a9207a1e` | 12-12 11:09 | 같음 | 같음 |
| `src/test/duty-lock.test.ts` | `286ac1f619b0` | 12-12 11:09 | 같음 | 같음 |
| `src/test/duty-runtime.test.ts` | `bb640c09fc36` | 12-12 11:09 | 같음 | 같음 |
| `src/test/duty-stuck.test.ts` | `5b0bda7d7f3b` | 12-12 11:09 | 같음 | 같음 |
| `src/test/duty.test.ts` | `ab492663521a` | 12-12 11:09 | 같음 | 같음 |
| `src/test/e2e-gate.test.ts` | `08f2870965ab` | 12-12 11:09 | 같음 | 같음 |
| `src/test/e2e-hc-setup.ts` | `6c66627ee2ad` | 12-12 11:09 | 같음 | 같음 |
| `src/test/e2e-hc.test.ts` | `ecfe665942e9` | 12-12 11:09 | 같음 | 같음 |
| `src/test/e2e-migrate.test.ts` | `a396d4de2cc4` | 12-12 11:09 | 같음 | 같음 |
| `src/test/e2e.test.ts` | `8da5188d43f4` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fake-hc.ts` | `a158a71d964b` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fake-omo-host.ts` | `ec56532c74fd` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fake.ts` | `385910e385b4` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fixtures/fake-agent-7501.sh` | `c42803181997` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fixtures/fake-agent.sh` | `3a840fc3f1d7` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fixtures/screens/omo-dialog.txt` | `6599bb8a1847` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fixtures/screens/omo-draft.txt` | `6e9dc6f3cb35` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fixtures/screens/omo-idle-live-monitors.txt` | `0ad75547d2c1` | 12-12 11:09 | 같음 | 같음 |
| `src/test/fixtures/screens/omo-turn.txt` | `47c868de3bb0` | 12-12 11:09 | 같음 | 같음 |
| `src/test/gate-verdict.test.ts` | `171551e79d73` | 12-12 11:09 | 같음 | 같음 |
| `src/test/gate-workflow.test.ts` | `1ca96954e678` | 12-12 11:09 | 같음 | 같음 |
| `src/test/gate.test.ts` | `5cb998a05df9` | 12-12 11:09 | 같음 | 같음 |
| `src/test/harness-setup.ts` | `f528f4f7708e` | 12-12 11:09 | 같음 | 같음 |
| `src/test/hc-rig.ts` | `084f6f00a01c` | 12-12 11:09 | 같음 | 같음 |
| `src/test/herdr-recorder.ts` | `516bc8b735e0` | 12-12 11:09 | 같음 | 같음 |
| `src/test/hooks.test.ts` | `80858480f6f3` | 12-12 11:09 | 같음 | 같음 |
| `src/test/inbox-drop.test.ts` | `92f502c68b79` | 12-12 11:09 | 같음 | 같음 |
| `src/test/inbox-followups.test.ts` | `7c4875ed3fe9` | 12-12 11:09 | 같음 | 같음 |
| `src/test/inbox-forward.test.ts` | `920e296f185a` | 12-12 11:09 | 같음 | 같음 |
| `src/test/inbox-lock.test.ts` | `09d23bcfe4a7` | 12-12 11:09 | 같음 | 같음 |
| `src/test/inbox-setup.ts` | `a7f7a008b84e` | 12-12 11:09 | 같음 | 같음 |
| `src/test/install.test.ts` | `d98f769faf26` | 12-12 11:09 | 같음 | 같음 |
| `src/test/lanes.test.ts` | `b35c6d004d86` | 12-12 11:09 | 같음 | 같음 |
| `src/test/loop-lock.test.ts` | `f7706d88fb88` | 12-12 11:09 | 같음 | 같음 |
| `src/test/loop-setup.ts` | `31625abd08e4` | 12-12 11:09 | 같음 | 같음 |
| `src/test/loop.test.ts` | `3e87225a8bc7` | 12-12 11:09 | 같음 | 같음 |
| `src/test/migrate-roles.test.ts` | `3593363d3c99` | 12-12 11:09 | 같음 | 같음 |
| `src/test/migrate-setup.ts` | `222a6a35c01c` | 12-12 11:09 | 같음 | 같음 |
| `src/test/migrate.test.ts` | `320ee8671400` | 12-12 11:09 | 같음 | 같음 |
| `src/test/module-graph.test.ts` | `deb2808bc5f2` | 12-12 11:09 | 같음 | 같음 |
| `src/test/placement.test.ts` | `295beb29f58f` | 12-12 11:09 | 같음 | 같음 |
| `src/test/qa-template.test.ts` | `75e80f1295c4` | 12-12 11:09 | 같음 | 같음 |
| `src/test/records-upgrade.test.ts` | `a983f6283da4` | 12-12 11:09 | 같음 | 같음 |
| `src/test/resolve-target.test.ts` | `9f74f0f7fd2c` | 12-12 11:09 | 같음 | 같음 |
| `src/test/review-sandbox.test.ts` | `8a976df7ffbf` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-core.test.ts` | `58882df58365` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-default-wording.test.ts` | `54ba71fb0b92` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-exec.test.ts` | `a263a260c38e` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-hc-deliver.test.ts` | `609a26ab470b` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-hc-front.test.ts` | `726fba00e617` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-hc-misc.test.ts` | `22908a0a290d` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-hc-screen.test.ts` | `8f3c0c4ef798` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-hc.test.ts` | `b6f8b525d823` | 12-12 11:09 | 다름 | 다름 |
| `src/test/runtime-herdr-deliver.test.ts` | `b3605c0fcd86` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-herdr-screen.test.ts` | `fcaa8d367ecf` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-herdr.test.ts` | `6f59b78c9c22` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-omo-host.test.ts` | `7b1fe590aac7` | 12-12 11:09 | 같음 | 같음 |
| `src/test/runtime-select.test.ts` | `abaa7c0455c0` | 12-12 11:09 | 같음 | 같음 |
| `src/test/screen.test.ts` | `3e917c1ebb49` | 12-12 11:09 | 같음 | 같음 |
| `src/test/send-both.test.ts` | `770761784c17` | 12-12 11:09 | 같음 | 같음 |
| `src/test/send.test.ts` | `a12d2da5685d` | 12-12 11:09 | 같음 | 같음 |
| `src/test/shell-pane.test.ts` | `26fe3c616be3` | 12-12 11:09 | 같음 | 같음 |
| `src/test/shq.test.ts` | `26feabe1ee8b` | 12-12 11:09 | 같음 | 같음 |
| `src/test/socket-budget.test.ts` | `23030e2f9ebe` | 12-12 11:09 | 같음 | 같음 |
| `src/test/socket-budget.ts` | `2562282b3067` | 12-12 11:09 | 같음 | 같음 |
| `src/test/telemetry-delivery.test.ts` | `67245e48d848` | 12-12 11:09 | 같음 | 같음 |
| `src/test/telemetry-duty.test.ts` | `d3b9f483ace9` | 12-12 11:09 | 같음 | 같음 |
| `src/test/telemetry-rig.ts` | `771b64752379` | 12-12 11:09 | 같음 | 같음 |
| `src/test/telemetry.test.ts` | `b8c9cbd85df3` | 12-12 11:09 | 같음 | 같음 |
| `src/test/up.test.ts` | `50175177805a` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/check-loc.ts` | `923ef3a85a1c` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/lint-ratchet.baseline.json` | `b842635d3deb` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/lint-ratchet.oxlintrc.json` | `0b9470321823` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/lint-ratchet.test.ts` | `f2ef3eba884f` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/lint-ratchet.ts` | `19dae860edc3` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/no-fixed-sleep.test.ts` | `ad81ffa6369e` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/no-fixed-sleep.ts` | `8324ba471e2c` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/no-flake-masking.test.ts` | `87db1f839ce0` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/no-flake-masking.ts` | `079a9ea73490` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/no-module-mock.test.ts` | `904078628441` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/no-module-mock.ts` | `c70c3ef3283a` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/rule-findings.ts` | `df61669aedef` | 12-12 11:09 | 같음 | 같음 |
| `src/scripts/oxlint/testing.ts` | `a6844881325d` | 12-12 11:09 | 같음 | 같음 |
| `src/prompts/duty.md` | `6adcdb364d39` | 12-12 11:09 | 같음 | 같음 |
| `src/prompts/lane-footer.md` | `a6de58fb551b` | 12-12 11:09 | 같음 | 같음 |
| `src/prompts/lead.md` | `bb34c432d1ed` | 12-12 11:09 | 같음 | 같음 |
| `src/prompts/nudge.md` | `c6e5ced3afc3` | 12-12 11:09 | 같음 | 같음 |
| `src/prompts/review.md` | `781b7e2c1a85` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/architecture.png` | `097cc5f80ada` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/architecture.svg` | `63c477445ec2` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/container.md` | `19a22aec982a` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/dori-vs-deepseek.en.png` | `412092400390` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/dori-vs-deepseek.ko.png` | `c2f603df5484` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/hourly-loop.md` | `e4404704e046` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/lane-flow.png` | `ecf10fe3ace8` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/lane-flow.svg` | `53eda1ca3be2` | 12-12 11:09 | 같음 | 같음 |
| `src/docs/runtime.md` | `2062f8c63d5b` | 12-12 11:09 | 같음 | 같음 |

</details>
