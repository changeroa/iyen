# 작업 상태 DB: 설치, 백업, 되살리기, 되돌리기

PostgreSQL 18을 Langfuse와 따로 띄우고, 백업 기기가 변경 기록과 전체 백업을 **가져가요**. 서버에는 다른 기기의 열쇠를 두지 않아요. 서버 재부팅과 Docker 재시작은 하지 않아요.

| 폴더 | 쓰는 곳 |
| --- | --- |
| `server/` | 서버의 `/opt/work-pg`로 통째로 복사 |
| `backup/` | 백업 기기(사용자 systemd) |
| `test/` | 시험. 임시 DB만 써요 |

주소, 계정 배정, 비밀번호는 저장소에 없어요. 설치할 때 `.env`, `accounts.conf`, `actors.conf`, `backup.env`에 적어요. `<...>`는 실제 값으로 바꿔요.

## 1. 서버에 띄우기

서버에서 root로 해요. Docker Compose v2와 `openssl`이 있어야 해요.

**1) 설치 전 Langfuse의 시작 시각을 적어 둬요.**

```sh
started() { docker ps -aq | xargs docker inspect -f '{{.Name}} {{.State.StartedAt}} {{.RestartCount}}' | grep -v '^/work-pg ' | sort; }
started > /root/langfuse-before.txt; cat /root/langfuse-before.txt
docker network ls; ls -d /opt/work-pg     # work-pg 네트워크와 폴더가 아직 없어야 해요
```

**2) `server/`를 `/opt/work-pg`로 복사하고 값을 채워요.**

```sh
cd /opt/work-pg && chmod 700 .
cp .env.example .env; cp accounts.conf.example accounts.conf; cp actors.conf.example actors.conf; chmod 600 .env *.conf
```

- `.env`: 이 서버의 전용망 주소. 비어 있거나 전용망 주소가 아니면 준비가 멈춰요.
- `accounts.conf`: 세 기기의 전용망 주소. 백업 기기의 주소는 세 줄(기기, 복제, 백업 결과)에 똑같이 들어가요.
- `actors.conf`: 일을 맡을 수 있는 이름과, 어느 기기가 그 이름으로 적을 수 있는지.

**3) 준비하고 띄워요.**

```sh
bin/prepare.sh                       # 인증서, pg_hba.conf, 폴더
docker compose config -q && docker compose up -d
docker compose ps                    # healthy가 될 때까지
bin/install-schema.sh                # "표 23개, 함수 40개"
bin/make-accounts.sh                 # secrets/<계정>.pgpass 다섯 개. 비밀번호는 화면에 안 나와요
```

**4) 비밀번호와 CA를 옮기고 서버에서 지워요.** 옮길 때도 파일째로 옮기고 화면에 띄우지 않아요.

| 파일 | 갈 곳 |
| --- | --- |
| `secrets/<계정>.pgpass` | 비밀번호 보관함, 그리고 그 계정을 쓰는 기기에만(0600) |
| `ca/ca.key` | 비밀번호 보관함에만 |
| `ca/ca.crt` | 세 기기 모두(비밀 아님) |

```sh
shred -u secrets/*.pgpass ca/ca.key  # 옮긴 것을 확인한 뒤에. secrets/superuser는 남겨 둬요(컨테이너가 뜰 때 읽어요. 바깥 접속에는 못 써요)
```

전용망의 접근 규칙(ACL)에서도 이 포트는 세 기기에만 열어요.

## 2. 설치 확인

**서버에서**

```sh
started > /root/langfuse-after.txt; diff /root/langfuse-before.txt /root/langfuse-after.txt && echo '그대로'
docker port work-pg                  # 5432/tcp -> <전용망 주소>:<포트> 한 줄만
ss -ltnH 'sport = :<포트>'            # 전용망 주소만. 0.0.0.0이나 [::]가 보이면 바로 docker compose down
docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{json .NetworkSettings.Networks}}' work-pg   # 4294967296 2000000000, 네트워크는 work-pg 하나
docker compose exec -T -u postgres db psql -U postgres -d work -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='work'" -c 'SHOW data_checksums' -c 'SHOW shared_buffers' -c 'SHOW max_slot_wal_keep_size'   # 23, on, 1GB, 8GB
```

**전용망 밖의 기기에서** (휴대전화 테더링 같은 곳. 전용망 앱은 꺼요)

```sh
nc -vz -w 5 <서버 공인 IPv4> <포트>     # 실패해야 해요. 공인 IPv6이 있으면 그것도
```

**세 기기에서 하나씩**

```sh
PGPASSFILE=<받은 pgpass> psql "host=<전용망 주소> port=<포트> dbname=work user=<계정> sslmode=verify-full sslrootcert=<ca.crt>" -c 'SELECT inet_client_addr(), version FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
```

`TLSv1.3`과 그 기기의 전용망 주소가 나와야 해요. `sslmode=disable`로 바꾸면 거절돼야 하고, 전용망 안의 네 번째 기기에서도 거절돼야 해요.

> **세 기기까지 모두 거절되면** `docker compose logs db | grep 'rejects connection'`의 주소를 봐요. 기기 주소가 아니라 `172.x` 같은 Docker 게이트웨이면, 전용망 프로그램이 넘어온 접속의 주소를 바꿔 쓰는 것이에요. Tailscale은 `tailscale set --snat-subnet-routes=false`로 꺼요. 단, 이 서버가 다른 기기들의 서브넷 라우터라면 그 길이 끊기니 먼저 확인해요. **게이트웨이 주소를 `accounts.conf`에 넣지 않아요.** 넣으면 누가 붙어도 허락돼요.

서버가 뜻밖에 재부팅되면 전용망 주소가 늦게 생겨 컨테이너가 못 뜰 수 있어요. `docker compose ps`를 보고, 꺼져 있으면 `docker compose up -d`를 다시 해요.

## 3. 백업 기기

x86_64 리눅스이고 `loginctl show-user "$USER" -p Linger`가 `yes`여야 해요(아니면 로그아웃할 때 멈춰요).

```sh
cd work-db/backup
bin/get-pg18.sh                      # PostgreSQL 18.7 프로그램을 ~/.local/share/work-db/pg18에. 관리자 권한은 필요 없어요
./install.sh
```

`~/.config/work-db/`에 `ca.crt`를 두고, `work_backup.pgpass`와 `work_backup_log.pgpass`를 이어 붙여 `pgpass`(0600)로 둬요. `backup.env`에 서버 주소와 포트를 채워요. 그다음 켜요.

```sh
systemctl --user daemon-reload
systemctl --user enable --now work-db-receivewal.service work-db-basebackup.timer work-db-restore-drill.timer
journalctl --user -u work-db-receivewal -n 20
ls ~/.local/share/work-db/backup/current/base/          # 몇 분 안에 첫 전체 백업이 생겨요
systemctl --user start work-db-restore-drill.service    # 연습을 한 번 바로 돌려 봐요
tail -n 1 ~/.local/share/work-db/backup/drill.jsonl     # "ok":true, 걸린 시간, 표별 건수
systemctl --user list-timers 'work-db-*'
```

| 무엇 | 언제 | 남는 것 |
| --- | --- | --- |
| 변경 기록 이어 받기 | 늘 | `current/wal/` |
| 전체 백업 | 날마다 04:20(서울) | `current/base/<시각>/`, 14일 |
| 되살리기 연습 | 일요일 05:30(서울) | `drill.jsonl`과 서버의 `work.schedule` |

- 기기가 꺼져 있던 시각의 작업은 켜지면 돌아요. 결과는 기록만 하고 알림은 보내지 않아요.
- 서버에 쌓이는 변경 기록은 8GB(`max_slot_wal_keep_size`)에서 멈춰요. 넘으면 서버가 슬롯을 버려요. 백업 기기가 다시 켜지면 새 슬롯, 새 묶음, 새 전체 백업을 스스로 만들어요. **그 사이 시각으로는 되살릴 수 없어요.** 새 전체 백업부터 다시 돼요.
- 연습은 서버의 쓰기를 아주 잠깐 멈추고 건수를 세면서 되살릴 지점을 찍어요. 그래서 기록이 들어오는 중에도 건수가 정확히 같아야 통과예요.

## 4. 되살리기

임시로 되살려 보기(서버는 건드리지 않아요):

```sh
cd ~/.local/share/work-db/bin
./restore.sh --out ~/restore-tmp                                   # 받아 둔 끝까지
./restore.sh --out ~/restore-tmp --until-time '2026-01-31 09:00 +0900'  # 그 시각까지. 끝난 뒤에 받은 기록이 있어야 해요
PGHOST=~/restore-tmp/sock psql -U postgres -d work
./restore.sh --stop ~/restore-tmp && rm -rf ~/restore-tmp
```

서버를 잃었을 때 진짜로 바꿔 끼우기:

1. 백업 기기에서 `systemctl --user stop work-db-receivewal work-db-basebackup.timer work-db-restore-drill.timer`
2. `./restore.sh --out ~/restore-new` 다음 `./restore.sh --stop ~/restore-new`
3. 서버에서 `docker compose down`, 옛 `data/18/docker`를 다른 이름으로 옮겨 두고, `~/restore-new/data`의 내용을 `data/18/docker`로 복사해요. `chown -R 999:999 data && chmod 700 data/18/docker`
4. `docker compose up -d` 다음 바로 `docker compose exec -T -u postgres db psql -U postgres -d work -c 'SELECT * FROM work.after_restore()'`. 명령이 막혀요.
5. 각 기기가 돌려받은 번호 뒤를 다시 보내고 `declare_tail`로 마지막 번호를 밝히면 같은 길로 `SELECT work.resume()`. 못 돌아오는 기기는 `resume('{<기기>}')`로 건너뛰어요.
6. 백업 기기에서 1번의 것을 다시 `start`. 새 묶음이 저절로 시작돼요.

## 5. 되돌리기

```sh
# 백업 기기
systemctl --user disable --now work-db-receivewal.service work-db-basebackup.timer work-db-restore-drill.timer
# 서버
cd /opt/work-pg && docker compose down
started | diff /root/langfuse-before.txt - && echo 'Langfuse는 그대로'
```

`started`는 1-1의 함수예요. 데이터(`/opt/work-pg/data`)는 30일 뒤에 지워요. Langfuse 쪽에는 바꾼 것이 없어 되돌릴 것도 없어요.

## 6. 가끔 하는 일

- **비밀번호가 샜을 때**: `bin/make-accounts.sh --rotate <계정>`. 그 계정만 바뀌어요. 나머지는 1-4처럼 옮기고 지워요.
- **기기를 더하거나 주소가 바뀔 때**: `accounts.conf`를 고치고 `bin/prepare.sh`, `bin/make-accounts.sh`, `docker compose exec -T -u postgres db psql -U postgres -c 'SELECT pg_reload_conf()'`. 지운 계정은 `pg_hba.conf`에서 빠져 못 들어와요.
- **서버 인증서**(825일): `ca/ca.key`를 잠깐 가져와 `bin/make-certs.sh --renew`, `pg_reload_conf()`, 다시 `shred -u ca/ca.key`.

## 7. 뒷일과 기다림을 여는 규칙

앞일이 **취소되거나 질문을 거둬도** `wait_ob`, `wait_decision`의 기다림은 풀려요. 기다림은 "성공해야 함"이나 "승인받아야 함"이 아니라 "정해질 때까지 기다림"이에요.

- **앞일이 성공해야 하는 뒷일**은 앞일의 `then_next`에 적어요. 앞일이 끝나야(`done`) 열리고, 취소되면 생기지 않아요. `wait_ob`로 미리 열어 두지 않아요.
- **승인 전에 하면 안 되는 일**은 `hold`로 막아요. `hold.set`의 `resource`에 그 일의 번호(`ob:…`)를 적으면 `claim`이, `deploy:<대상>`이나 `merge:<저장소>`를 적으면 `lease_take`와 `final_check`가 거절해요. 질문을 거두거나 답이 와도 저절로 풀리지 않고, 답을 읽은 이가 `hold.released`로 풀어요. 뒷일을 열기 **전에** 먼저 걸어요.
- `run.quiet`의 `until`(`quiet_until`)은 늘릴 수만 있고 앞당길 수 없으니, 처음에는 짧게 적고 필요할 때 늘려요.

## 8. 이미 설치한 서버에 규칙 고친 것 넣기

`install-schema.sh`는 이미 올라간 DB에서는 멈춰요. 그 뒤에 고친 것은 `server/sql/upgrade/`의 파일을 번호 순서로 넣어요. 함수와 뷰의 정의를 바꾸므로(003은 `verdict`에 칸 하나를 더해요) 서버는 멈추거나 다시 띄울 것이 없고, 같은 파일을 다시 돌려도 돼요. 단, 나중 번호를 넣은 뒤에 앞 번호를 다시 넣지는 않아요.

새 `server/sql/`을 `/opt/work-pg/sql/`로 복사한 뒤 서버에서 root로 해요.

```sh
cd /opt/work-pg
db() { docker compose exec -T -u postgres db psql -U postgres -d work -X -v ON_ERROR_STOP=1 "$@"; }
# 1) 지금 정의를 남겨 둬요 (되돌릴 때 써요)
db -Atq -c "SELECT pg_get_functiondef(p::regproc) || ';' FROM unnest('{work.claim,work.problems}'::text[]) p" \
  -c "SELECT 'CREATE OR REPLACE VIEW work.v_decisions AS ' || pg_get_viewdef('work.v_decisions'::regclass)" > /root/work-db-before-001.sql
# 2) 넣어요
db -q -f - < sql/upgrade/001-wait-rules.sql
# 3) 확인: t 세 개
db -At -F ' ' -c "SELECT pg_get_functiondef('work.problems'::regproc) LIKE '%run_handed_open%', pg_get_functiondef('work.claim'::regproc) LIKE '%FROM hold%', pg_get_viewdef('work.v_decisions'::regclass) LIKE '%claimed_done%'"
db -c 'SELECT rule, count(*) FROM work.problems() GROUP BY 1 ORDER BY 1'     # 새로 울릴 것을 미리 봐요
# 되돌리기: db -q -1 -f - < /root/work-db-before-001.sql
```

002는 결과를 모르는 배포를 막는 규칙이에요(IYEN-353). 001을 넣은 뒤에 해요.

```sh
db -Atq -c "SELECT pg_get_functiondef(p::regprocedure) || ';' FROM unnest('{work.apply_event(work.event),work.problems(timestamptz),"work.final_check(text,bigint,text,text,timestamptz)"}'::text[]) p" > /root/work-db-before-002.sql
db -q -f - < sql/upgrade/002-unknown-deploy.sql
# 되돌리기: 코드(문지기)를 먼저 되돌린 뒤
db -c 'DROP FUNCTION work.final_check(text,bigint,text,text,timestamptz,text)'
db -q -1 -f - < /root/work-db-before-002.sql
db -c 'REVOKE ALL ON FUNCTION work.final_check(text,bigint,text,text,timestamptz) FROM PUBLIC; GRANT EXECUTE ON FUNCTION work.final_check(text,bigint,text,text,timestamptz) TO work_node'
```

003은 문지기 반박 검토에서 나온 규칙이에요(IYEN-353). 002를 넣은 뒤, 코드보다 먼저 해요. 이 뒤로는 `repo_policy`와 `deploy_target`에 없는 `merge:`·`deploy:` 보류가 거절되니, 두 표를 채운 다음에 넣어요.

```sh
db -Atq -c "SELECT pg_get_functiondef(p::regprocedure) || ';' FROM unnest('{work.apply_event(work.event),\"work.merge_blockers(text,text)\"}'::text[]) p" > /root/work-db-before-003.sql
db -q -f - < sql/upgrade/003-gate-refute.sql
# 되돌리기
db -q -1 -f - < /root/work-db-before-003.sql && db -c 'ALTER TABLE work.verdict DROP COLUMN received'
```

004는 PR 사본과 판정을 적기 시작하기 위한 것이에요(IYEN-353). 003을 넣은 뒤, 코드보다 먼저 해요.

```sh
db -Atq -c "SELECT pg_get_functiondef(p::regprocedure) || ';' FROM unnest('{work.fields(text),work.apply_event(work.event),work.problems(timestamptz),\"work.merge_blockers(text,text)\"}'::text[]) p" > /root/work-db-before-004.sql
db -q -f - < sql/upgrade/004-gate-sync.sql
# 되돌리기: 코드(동기화와 문지기)를 먼저 되돌린 뒤
db -q -1 -f - < /root/work-db-before-004.sql && db -c 'ALTER TABLE work.change DROP COLUMN author; ALTER TABLE work.effect DROP COLUMN settled_no; DROP SEQUENCE work.effect_settled; REVOKE SELECT ON work.repo_policy FROM work_node, work_watch, work_read'
```

### 코드를 받은 뒤 `workd` 다시 띄우기

떠 있는 `workd`는 옛 코드를 그대로 돌려요. 문지기나 `runtime/work/`를 고친 코드를 받으면 **쓰는 기기마다** 다시 띄워요. 옛 `workd`는 `--effect`를 버려서, 문지기를 켠 상태라면 배포가 자기 기록 때문에 거절돼요.

```sh
systemctl --user restart workd && systemctl --user is-active workd          # oracle-1, jomarchy: active
launchctl kickstart -k "gui/$(id -u)/com.iyen.dori.workd" && launchctl list | grep com.iyen.dori.workd   # 맥미니: 첫 칸에 PID
```

## 시험

```sh
backup/bin/get-pg18.sh /tmp/pg18
WORK_DB_PG=/tmp/pg18 test/run.sh           # schema(설계 시험 65개), upgrade(옛 스키마에 적용), deploy(설치·접속·백업·되살리기)
```

서버와 같은 18.7을 임시 폴더에 띄우고(메모리 128MB 설정) 끝나면 지워요. Docker는 쓰지 않아요.

### 005 두 번째 반박 자료 이행

운영 적용은 별도 승인된 릴리스에서 해요. **문지기 OFF를 유지**하고 DB 백업을 보관한 뒤 001 → 002 → 003 → 004 → 005 → 새 코드 순서예요. 이후 앞 번호를 다시 넣지 않아요. 이번 구현 작업에서는 운영 SQL·재시작·설정 변경을 실행하지 않아요.

005는 원본 event/event_result를 변경하지 않아요. 등록된 deploy_target과 `eff:deploy:<대상>:<sha>[:번호]`가 정확히 일치하며, 기존 target도 그 이름 또는 `deploy:`가 빠진 이름일 때만 보정해요. 다른 이름은 추정하지 않고 트랜잭션 전체를 실패시켜 ID를 알려요. confirmed의 현재 결과/근거/occurred_at과 정확히 일치하는 applied 이벤트 하나가 있어야 해요. 증거가 없거나 여러 개면 중단해요.

옛 `event_result.at`은 일반 적용에는 sync 시작 시각, parked 재처리에는 재처리 순간이 적혀 **실제 적용 순서가 아니에요**. `event_id`도 받은 순서라 적용 순서를 증명하지 못해요. 같은 대상에 confirmed가 둘 이상이고 그중 `settled_no`가 없는 행이 하나라도 있으면 `005 ambiguous legacy deployment order`로 전체 이행을 거절하고, 관련 effect·target·event ID와 기존 settled_no를 출력해요. 한 기기에서 시각이 서로 다른 기록이나 현대 순번과 옛 기록이 섞인 경우도 추정하지 않아요.

대상에 confirmed가 하나뿐인 옛 기록은 비교할 순서가 없으므로 번호를 채워요. 서로 다른 대상의 번호 배정에는 effect_id를 쓰며, 대상 간 실제 배포 순서를 뜻하지 않아요. 기존 현대 순번/순서는 보존하고 시퀀스는 최대값 다음 번호를 내요. 이행 거절 때 target 보정과 번호 배정도 모두 롤백돼요. 거절을 무시하고 코드 반영·문지기 켜기를 진행하지 않아요. 기존 NULL 순번이 있는 confirmed는 정규화된 해당 target으로 조회하는 새 `work deployed`에서도 거절하지만, 이것은 이행 거절을 무시해도 된다는 뜻이 아니에요.

```sh
# 기존 db() 함수. gate OFF, 백업 보관, 001..004 완료 후에만 실행.
db -Atq -c "SELECT pg_get_functiondef(p::regprocedure) || ';' FROM unnest('{work.apply_event(work.event),\"work.merge_blockers(text,text)\"}'::text[]) p" > /root/work-db-before-005.sql
# 파생 상태의 보정 전 값을 보존 (원본 event는 건드리지 않음).
db -c 'CREATE TABLE work.effect_before_005 AS TABLE work.effect; REVOKE ALL ON work.effect_before_005 FROM PUBLIC, work_node, work_watch, work_read'
db -q -f - < sql/upgrade/005-gate-refute2.sql
# 감사: NULL confirmed 0행, target 불일치 0행이어야 함. 모름 배포는 실물 대조 필요.
db -c "SELECT effect_id,target,result,settled_no FROM work.effect WHERE kind='deploy' AND (result IS NULL OR (result='confirmed' AND settled_no IS NULL)) ORDER BY effect_id"
db -c "SELECT effect_id,target FROM work.effect WHERE kind='deploy' AND target IS DISTINCT FROM 'deploy:' || substring(effect_id FROM '^eff:deploy:(.+):[0-9a-f]{40}(:[0-9]+)?$')"
db -c "SELECT e.event_id,e.subject,e.occurred_at,r.at AS applied_at,r.result,e.body->>'result' AS outcome FROM work.event e JOIN work.event_result r USING(event_id) WHERE e.kind='effect.settled' ORDER BY r.at,e.event_id"
db -c "SELECT target,effect_id,settled_no FROM work.effect WHERE kind='deploy' AND result='confirmed' ORDER BY target,settled_no DESC NULLS LAST"
```

005가 거절하면 OFF를 유지하고 출력 ID의 event/result와 실제 배포를 대조해요. 관리자 확인 없이 event나 시각을 고쳐 통과시키지 않아요. 복원 불가능한 현재 상태는 승인된 대조/복구 절차가 필요해요. 이행 성공만으로 활성화하지 않으며, 역할/레인 실물 확인과 새 코드의 shadow 검토가 남아요.

되돌리기는 **OFF → 코드 되돌리기 → 저장한 함수 → 파생 보정 되돌리기** 순서예요. 아래 SQL은 005 뒤 새 효과/settle이 전혀 없을 때만 가능해요. 새 효과가 있으면 이 SQL로 덮지 말고 보관 백업과 새 이벤트를 대조하는 별도 복구가 필요해요.

```sh
db -q -1 -f - < /root/work-db-before-005.sql
db -q -1 -c 'UPDATE work.effect f SET target=b.target, settled_no=b.settled_no FROM work.effect_before_005 b WHERE f.effect_id=b.effect_id; DROP FUNCTION work.review_pass(text,text,text)'
# sequence는 되감지 않음. event/event_result와 백업 표는 보관, gate는 OFF 유지.
```
