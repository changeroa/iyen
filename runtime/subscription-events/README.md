# 구독 실행 관찰과 재개

원 요청과 수용 기준은 https://linear.app/iyen-team/issue/IYEN-402 에 있으며 테크 스펙은 changeroa/iyen#246과 IYENTeam/agent-team#316입니다. 새 DB나 별도 리드 큐를 만들지 않고 `runtime/inbox.mjs`의 최종 수신함을 사용합니다.

## 실행과 증거

설치된 `monitor.mjs`는 안전 로더(`loader.mjs`)를 통해 관찰기를 읽고 실행 UUID와 세션 ID를 기록합니다. bun 번들의 가상 `argv[1]`은 CLI 진입점이 아닌 import로 취급합니다. 관찰기 import·초기화 실패는 레인을 중단시키지 않으며 ‘관찰 안 됨’ 경고로 구분합니다. 이 경고는 작업 실패나 시작 성공이 아니며, 실행 중일 수 있는 작업을 자동으로 다시 실행하지 않습니다.

`iyen launch`의 원격 상태 읽기는 10초(hc 내부 9초)까지 허용합니다. 현재 실행의 상태를 한 번도 읽지 못하면 ‘확인 못 함’으로만 남기고 startup 실패를 보내지 않습니다. 현재 실행 상태는 읽었지만 첫 응답이 없는 경우에만 시작 제한시간을 적용합니다. 기기 관찰기가 이미 첫 응답을 기록한 뒤 도착한 launcher startup 보고는 상태와 수신함을 덮지 않습니다.

`bin/hc-oracle`은 운영 래퍼의 SSH 연결 재사용을 관리하는 원본입니다. 기본 호스트는 `oracle-1`, 원격 실행은 `herdr-core`이며 `HC_ORACLE_HOST`·`HC_ORACLE_COMMAND`로 바꿀 수 있습니다. `~/.ssh`가 쓰기 가능하면 작업 명령 없이 master 연결을 준비하고 15분 재사용합니다. 폴더가 없거나 master 준비가 실패하면 새 연결에서 작업을 한 번 실행합니다. 실제 작업 명령의 실패는 자동 재실행하지 않습니다. 이 파일은 명시적 운영 반영 전까지 기존 래퍼를 바꾸지 않습니다.

준비 상태와 화면 문자열은 pi의 시작 성공 근거가 아닙니다. 해당 실행의 첫 assistant 응답을 관찰하고, `provider_stream_event.data.response.model` 또는 `.message.model`이 지정값과 같을 때만 `iyen launch`가 STARTUP_OK를 반환합니다. 정규화된 assistant 메시지의 model과 모델의 자기소개는 실제 모델 증거로 사용하지 않습니다. 제공자가 원시 모델 정보를 주지 않으면 실제 모델은 확인 불가이고 STARTUP_UNCONFIRMED입니다.

pi의 `session_start`에서 모델 레지스트리가 로그인 부재를 확인하면 첫 요청 전에도 즉시 `auth` 오류를 보냅니다. 인증 해석 자체의 예외·3초 초과는 부재로 단정하지 않습니다.

시작 제한시간은 `startupWaitSeconds`이며 기본 180초입니다. pi의 응답 대기와 관찰 확장에 같은 값을 전달합니다. 새 UUID만 조회하므로 이전 세션의 응답은 새 실행의 성공 근거가 되지 않습니다.

오류 종류는 auth, text_quota, image_quota, startup, model_mismatch입니다. HTTP 401/403/429는 내부 재시도가 끝나기 전에 보고합니다. 이미지 도구 오류는 별도 실행 이벤트로 전달하고, 텍스트 계정의 실패나 공유 계정임을 추정하지 않습니다. 명시적 계정 별칭이 없는 경우 계정도 확인 불가입니다.

관찰 확장은 오류 전문·헤더·토큰·도구 인자·결과를 저장하거나 전달하지 않습니다. 오류 종류와 허용된 메타데이터만 보냅니다. 제공자의 Retry-After 또는 오류의 지원되는 `resets` 시각이 있으면 복구 예정 시각을 별도로 기록하며 실제 재개 시각은 재개 후 첫 응답으로만 채웁니다. ISO 시각, `resets Jan 1 6pm (UTC)`, `resets 4:07pm` 형식을 지원하며, 시각만 있으면 실행 기기의 현지 시간대로 다음 해당 시각을 계산합니다. 알 수 없는 시간대·형식은 추정하지 않습니다. 성공한 재개에서는 과거 실패 사유와 복구 예정 시각을 지웁니다.

실행 기기의 `~/.local/state/iyen-subscription/<UUID>.json`에는 최신 상태와 최종 수신 확인이 있습니다. 수신 측은 기존 통합 수신함의 `subscription-<UUID>.<순서>.json`에 오류를 저장하고 그 파일을 다시 읽은 뒤 ACK합니다. 실행 상태는 수신함 아래 `subscription-runs/`에 실행·순서별로 저장하며 도착 순서가 바뀌어도 최신 순서의 상태를 사용합니다. 정상 상태 전달이 막혀도 오류 송신은 그 네트워크 호출을 기다리지 않습니다.

기존 리드 dispatcher에서 subscription/error는 needed로 분류하되 정상 알림의 digest·triage·idle 대기보다 먼저 기존 steering 경로에 전달합니다. 회장님 메시지의 우선순위는 유지합니다. 최종 수신함 도착과 리드가 실제 읽는 시각은 별개입니다. 운영에서 10초 판정 시 기기 시계 동기화와 발생/수신 실행 ID를 함께 확인해야 합니다. 네트워크가 끊기면 전달 완료로 표시하지 않으며 로컬 상태에 unconfirmed가 남습니다. 자동 재전송 데몬은 추가하지 않았습니다.

## 설치는 병합 뒤 이연이가 합니다

먼저 이 저장소의 검증된 커밋을 각 실행 기기에 반영합니다. 설치 스크립트는 인증을 열거나 복사하거나 모델을 바꾸지 않습니다. `~/.local/share/iyen-subscription/`에 소스 모듈을 읽는 작은 진입점을 쓰므로 해당 checkout은 설치 뒤에도 유지해야 합니다.

리드 기기에서는 다음처럼 기존 수신함으로 설정합니다. 맥미니에서 PATH에 node가 없으면 기존 `cron/bin/node` 런처의 절대 경로로 실행합니다.

```sh
node runtime/subscription-events/setup.mjs --local --accounts '{"claude-sdk":{"/home/lead/.pi/agent":"lead-claude"},"openai-codex":{"/home/lead/.pi/agent":"shared-gpt"}}'
```

다른 기기에서는 기존 hc 연결과 리드의 검증된 receiver·node 절대 경로를 지정합니다. 계정 별칭은 실제 공유 관계를 확인한 공개 이름이어야 하며 인증값·이메일을 넣지 않습니다. 제공자 아래 실제 pi 로그인 디렉터리의 절대 경로를 키로 둡니다. `--agent-dir`가 우선하고, 없으면 `PI_CODING_AGENT_DIR`, 기본 `~/.pi/agent` 순입니다. 같은 기기의 기본 로그인과 lane-pi 로그인은 별도로 매핑합니다. 같은 계정임을 확인한 디렉터리들에만 같은 별칭을 줍니다. 매핑되지 않은 경로나 옛 제공자 단위 별칭은 확인 불가로 처리하며 다른 로그인으로 추정하지 않습니다.

```sh
node runtime/subscription-events/setup.mjs --machine mac-mini --node /absolute/node --receiver /absolute/iyen/runtime/subscription-events/receive.mjs --accounts '{"claude-sdk":{"/Users/lead/.pi/agent":"claude-a","/Users/lead/.local/share/iyen-lane-agent":"claude-b"},"openai-codex":{"/Users/lead/.pi/agent":"shared-gpt"}}'
```

이후 기존 `runtime/lane-pi/setup.mjs <host>`로 lane-pi를 반영합니다. 선택적 `~/.config/iyen/claude-oauth-token` 파일이 있으면 실행 시에만 `CLAUDE_CODE_OAUTH_TOKEN`으로 연결합니다. 파일이 없으면 계속 진행합니다. 설치·재설치는 이 파일을 읽거나 덮어쓰지 않습니다. agent-team의 `runtime/bridge/bin/pi-wrap`과 브리지 수정도 함께 반영합니다. 브리지는 설치된 monitor를 역할 창에 연결하고, 역할 일꾼은 저장된 task.model을 lane-pi에 전달합니다. 레인·일꾼 wrapper와 예약 작업 부모는 pi 확장 로드 전 실패도 같은 receiver로 보고합니다. 관찰 확장 설치가 없으면 pi 시작 성공을 증명할 수 없습니다.

운영 파일은 개발 과정에서 수정하지 않았습니다. 읽기 전용으로 확인한 원본은 oracle-1 `~/roles/claude-sdk/pi-wrap`과 맥미니 `~/.local/bin/lane-pi`, `~/.dori/runtime/pi-lead/agent.ts`입니다. oracle-1 pi-wrap의 조사 시 SHA-256은 `4283925815a02caef5e398d7437bf2f096aeca4aeb156088b8adb7deea12b5ef`이며 전역 roles.json 문자열 검사로 GPT 경로를 고르는 임시 분기가 있습니다. 대응 source는 agent-team `runtime/bridge/bin/pi-wrap`입니다. 적용 커밋과 운영 파일 해시의 최종 대조는 병합·배포 담당자가 남겨야 합니다.

되돌릴 때는 기존 설치 백업의 wrapper와 브리지 커밋을 복원하고 필요한 프로세스 재시작은 기존 승인 절차를 따릅니다. 관찰 진입점만 제거해도 오류 전달과 시작 증명은 중단됩니다. 세션·산출물·수신 기록은 삭제하지 않습니다.

## 재개

대화형 역할·레인에서는 오류 이후 `/subscription-resume openai-codex/MODEL` 또는 `/subscription-resume claude-sdk/MODEL`을 사용합니다. 같은 pi 세션에서 모델만 바꾸고 기존 지시·대화·파일을 유지합니다. 진행 중이거나 오류로 끝난 도구의 외부 효과가 불명확하면 먼저 실제 상태를 확인하고 `--effects-checked`를 붙여야 합니다. 모델이나 로그인 사용 가능 여부가 확인되지 않으면 재개 성공으로 표시하지 않습니다.

원격 hc 창에는 `hc send`로 재개 명령을 보내지 않습니다. hc가 본문을 감싸므로 일반 글로 전달되며 명령이 실행되지 않습니다. `hc read <terminal>`로 편집기가 비어 있고 idle인지 확인한 뒤 아래처럼 `hc keys`로 문자와 Enter를 보냅니다. 기존 입력이 있거나 작업 중이면 먼저 정리하고, 불명확한 외부 효과가 있으면 확인 후 `--effects-checked`를 붙입니다.

```sh
python3 - <terminal> '/subscription-resume openai-codex/gpt-6.1-sol' <<'PY'
import subprocess, sys
keys = ['space' if c == ' ' else c for c in sys.argv[2]]
subprocess.run(['hc', 'keys', sys.argv[1], *keys, 'enter'], check=True, timeout=30)
PY
```

새 모델 요청이나 명시적 재개 시도 뒤 같은 오류가 발생해도 새 알림을 보냅니다. 같은 요청 안의 중복 오류만 억제합니다. 재개 성공은 이후 첫 모델 응답과 상태 기록에서 확인하며 키 입력 성공만으로 판정하지 않습니다.

예약 작업은 작업 전 가용성 검사에서 Claude가 막히면 허용 목록의 GPT 구독을 검사할 수 있습니다. 명시적으로 지정한 모델이 막힌 경우에는 그 지정을 무시하지 않습니다. GPT는 `jobCodexAgentDir` 또는 기본 `~/.pi/agent`의 openai-codex OAuth 로그인만 허용하며 API key 로그인은 거절합니다. Claude의 기존 추가 과금 차단 검사는 그대로 유지합니다. dry-run은 관찰 이벤트를 운영 수신함에 보내지 않습니다.

도구가 이미 실행된 예약 작업은 자동으로 처음부터 재실행하지 않습니다. 리드가 실행 결과와 보존된 세션을 확인한 뒤 다음처럼 명시적으로 이어갑니다.

```sh
node runtime/pi-lead/agent.ts -p --session /saved/original.jsonl --resume-checked --model openai-codex/gpt-6.1-sol '기존 작업의 진행 위치에서 이어가세요. 불명확한 외부 효과를 먼저 확인하세요.'
```

세션 파일과 원 지시 또는 compaction이 없으면 거절합니다. 새 세션이나 원 프롬프트의 무조건 재실행으로 대체하지 않습니다. 관찰 기록의 sessionId는 보존되고 새 실행의 첫 응답이 나온 뒤에만 resumedAt을 기록합니다. 재개 출력의 실제 서비스 전달은 원 작업의 기존 전달 절차를 따릅니다.

## 검증 범위

단위·통합 검사는 별도 HOME, 가짜 pi/Claude CLI, 임시 파일 수신함과 busy 리드 소켓을 사용합니다. 실제 OAuth·유료 API·서비스 데이터를 바꾸지 않습니다. 예약 작업의 기존 세션 argv 보존, 무조건 재실행 금지, 원시 오류의 비저장, 이미지/텍스트 분리, 계정 영향 분리, 지연된 정상 상태의 오류 송신 비차단을 확인합니다.

`docs/evidence/IYEN-402-codex-smoke.json`은 oracle-1에서 도구 없는 실제 구독 호출 한 건의 허용된 메타데이터입니다. 별도 HOME·임시 수신함을 사용했고 실제 리드에게 알림을 보내지 않았습니다. 실제 모델 증거는 provider_stream_event이며 원 사례나 맥미니 예약 작업의 복구 증거로 확대하지 않습니다. 원 사례의 실제 공급자 오류와 운영 적용 후의 최종 전달·재개는 별도로 판정해야 합니다.
