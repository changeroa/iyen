-- 에이전트 작업 상태 (PostgreSQL 17 이상, 18.7에서 시험)
-- 원칙
--   1. event는 덧붙이기만 한다. 지금 상태 표는 같은 트랜잭션에서 event로부터 만든다.
--   2. 쓰는 길은 함수뿐이다. 표를 직접 고칠 권한은 아무 프로그램에도 없다.
--   3. 사실(fact)은 끊겨 있어도 로컬에 쌓았다가 순서가 바뀌거나 두 번 와도 같은 결과가 된다.
--      명령(command: 혼자만 해야 하는 일을 잡기)은 연결돼 있을 때만 되고, 끊기면 거절한다.
--   4. 열린 일은 언제나 담당과 기한이 있다(CHECK).
--   5. 글 본문, 비밀값은 넣지 않는다. 링크와 200자 이하 제목만 넣는다.

CREATE SCHEMA work;
SET search_path = work;

-- ───────────── 누가, 어디서
CREATE TABLE node (                      -- 기록을 보내는 기기 하나
  node_id      text PRIMARY KEY CHECK (node_id ~ '^[a-z0-9-]{2,40}$'),
  db_role      name UNIQUE,              -- 이 역할로 접속해야 이 node로 쓸 수 있다
  max_silence  interval NOT NULL DEFAULT '3 min',
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),  -- 한 번도 접속하지 않은 기기도 조용하면 알린다
  last_sync_at timestamptz,              -- 마지막 sync 도착(보낼 것이 없어도 1분마다 온다)
  last_seq     bigint NOT NULL DEFAULT 0, -- 빈틈없이 받은 마지막 번호
  tail_seq     bigint, tail_at timestamptz -- 되살린 뒤 기기가 "내 장부는 여기까지"라고 밝힌 번호
);
CREATE TABLE actor (                     -- 일을 맡을 수 있는 이. owner, iyen, po, plan, design, dev, pm, ext:...
  actor_id   text PRIMARY KEY,
  kind       text NOT NULL CHECK (kind IN ('owner','lead','role_bot','external','program')),
  node_id    text REFERENCES node,       -- 이 이의 기록이 오는 기기. 기기가 조용하면 "멈춤"이 아니라 "모름"으로 본다
  escalate_to text REFERENCES actor
);
CREATE TABLE node_actor (                -- 어느 기기가 누구 이름으로 적을 수 있나. 회장님 답은 이연이 기기만, PO 검수는 봇 기기만
  node_id text REFERENCES node, actor_id text REFERENCES actor, PRIMARY KEY (node_id, actor_id)
);
CREATE TABLE db_state (                  -- 한 줄. 백업에서 되살린 뒤 다시 보내기가 끝날 때까지 명령을 막는다
  one boolean PRIMARY KEY DEFAULT true CHECK (one), backup_at timestamptz, restored_at timestamptz, paused boolean NOT NULL DEFAULT false
);
INSERT INTO db_state DEFAULT VALUES;

-- ───────────── 이벤트 기록 (덧붙이기만)
CREATE TABLE event (
  event_id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  node_id     text NOT NULL REFERENCES node,
  node_seq    bigint NOT NULL CHECK (node_seq > 0),   -- 기기의 로컬 장부 번호(1,2,3…). 빈 번호 = 아직 안 온 기록
  event_key   text NOT NULL UNIQUE CHECK (length(event_key) BETWEEN 3 AND 300), -- 멱등 키
  kind        text NOT NULL,
  subject     text NOT NULL,                           -- 대상의 키(ob:…, msg:…, run:…)
  actor_id    text NOT NULL,
  occurred_at timestamptz NOT NULL,                    -- 일이 일어난 시각(기기 시계)
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  body        jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(body) < 8000),
  UNIQUE (node_id, node_seq)
);
CREATE INDEX event_subject ON event (subject, event_id);

CREATE TABLE event_result (              -- 이 이벤트를 상태에 반영한 결과. parked는 앞 이벤트를 기다리는 중
  event_id  bigint PRIMARY KEY REFERENCES event,
  subject   text NOT NULL,
  result    text NOT NULL CHECK (result IN ('applied','parked','conflict','invalid')),
  detail    text,
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  tried_at  timestamptz,                 -- 보류를 마지막으로 다시 넣어 본 때. 오래된 것부터 돌아가며 본다
  resolved_at timestamptz                -- conflict, invalid를 사람이나 이연이가 처리한 때
);
CREATE INDEX event_result_open ON event_result (subject) WHERE result = 'parked';
CREATE INDEX event_result_bad ON event_result (result) WHERE resolved_at IS NULL AND result <> 'applied';

CREATE TABLE retry_queue (subject text PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp());   -- 방금 앞일이 풀린 대상

CREATE TABLE event_key_clash (           -- 같은 멱등 키에 다른 내용. 조용히 버리지 않는다
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_key text NOT NULL, node_id text NOT NULL, node_seq bigint NOT NULL, incoming_md5 text NOT NULL,   -- 원문은 보낸 기기의 장부에 있다
  at timestamptz NOT NULL DEFAULT clock_timestamp(), resolved_at timestamptz,
  UNIQUE (event_key, node_id, node_seq)
);

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'append_only: %', TG_TABLE_NAME USING ERRCODE = 'AS001'; END $$;
CREATE TRIGGER event_append_only BEFORE UPDATE OR DELETE ON event FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER event_no_truncate BEFORE TRUNCATE ON event FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- ───────────── 받은 글 (본문은 Slack·Telegram이 원본. 여기는 "받았나, 넘겼나, 끝났나"의 사본)
CREATE TABLE message (
  msg_key      text PRIMARY KEY,         -- msg:slack:<채널>/<ts>, msg:telegram:<chat>/<id> … 받는 이마다 하나면 #<받는 이>
  recipient    text NOT NULL REFERENCES actor,
  sender       text NOT NULL,
  posted_at    timestamptz NOT NULL,
  received_at  timestamptz,              -- 수신 프로그램이 로컬에 저장한 때
  handed_at    timestamptz,              -- 모델 세션 기록에서 확인된 때("보냈다"가 아니다)
  closed_at    timestamptz,
  outcome      text CHECK (outcome IN ('replied','no_reply','carried','duplicate')),
  outcome_ref  text,
  CHECK (closed_at IS NULL OR outcome IS NOT NULL),
  CHECK (outcome <> 'replied' OR outcome_ref IS NOT NULL)
);
CREATE INDEX message_open ON message (recipient, posted_at) WHERE closed_at IS NULL;

-- ───────────── 결정 (티켓이 있는 질문의 원본은 Linear 댓글. 누구에게 언제 여쭸고 적용됐나는 여기가 원본)
CREATE TABLE decision (
  decision_id  text PRIMARY KEY,         -- dec:<무엇을 정하나>. 요청한 봇이나 스레드가 달라도 같은 결정은 같은 키
  title        text NOT NULL CHECK (length(title) <= 200),
  decider      text NOT NULL REFERENCES actor DEFAULT 'owner',
  asked_by     text NOT NULL REFERENCES actor,
  asked_at     timestamptz NOT NULL,
  origin_ref   text,                     -- Linear 질문 댓글이나 처음 여쭌 글
  revision     int NOT NULL DEFAULT 0,   -- 답이 바뀌면 오른다
  answer       text CHECK (length(answer) <= 200),
  answer_ref   text,
  answered_at  timestamptz,
  withdrawn_at timestamptz,
  applied_at   timestamptz, applied_ref text,   -- "따로 할 일 없음"을 까닭과 함께 닫을 때
  CHECK (answered_at IS NULL OR (answer ~ '\S' AND answer_ref ~ '\S') IS TRUE)
);

-- ───────────── 일 (요청, 약속, 인계, 전달, 검수, 병합, 배포, 확인 …을 하나로)
CREATE TABLE obligation (
  ob_id        text PRIMARY KEY CHECK (ob_id ~ '^ob:'),
  kind         text NOT NULL CHECK (kind IN ('reply','deliver','handoff','relay','review','accept','merge','deploy','followup','check','investigate')),
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  parent_id    text,                     -- 이 일을 낳은 일. 늦게 올 수 있어 FK 대신 v_problem이 본다
  root_id      text NOT NULL,            -- 맨 처음 요청
  ticket       text,                     -- 티켓 번호 (원본은 Linear)
  source_ref   text,                     -- 이 일이 생긴 글
  report_to    text,                     -- 끝나면 알릴 곳(slack:C/ts)
  requested_by text NOT NULL,
  holder       text NOT NULL REFERENCES actor,        -- 지금 담당
  state        text NOT NULL DEFAULT 'open' CHECK (state IN ('open','claimed_done','done','cancelled')),
  due_at       timestamptz,
  start_by     timestamptz,              -- 이때까지 시작 기록이 없으면 "못 받음"
  decision_id  text,                     -- 이 결정에 따라 하는 일(답이 온 뒤에도 남는다)
  decision_rev int,                      -- 몇 번째 답에 따른 일인가
  wait_decision text,                    -- 이 결정이 나야 움직인다. 답이 오면 비운다
  wait_ob      text,                     -- 이 일이 끝나야 움직인다
  accept_by    text REFERENCES actor,    -- 있으면 담당의 "끝"은 claimed_done이고 이 이가 받아야 done
  accept_within interval NOT NULL DEFAULT '30 min',
  then_next    jsonb NOT NULL DEFAULT '[]',  -- 끝나면 DB가 저절로 여는 다음 일들
  rev          int NOT NULL DEFAULT 1,   -- 담당·기한·기다림이 바뀔 때마다 오른다
  sub_next     jsonb NOT NULL DEFAULT '[]',  -- 이번 제출에 붙은 다음 일. 돌려보내면 버린다
  submission   int NOT NULL DEFAULT 0,   -- 몇 번째 제출인가. 받기·돌려보내기는 이 번호를 댄다
  epoch        bigint NOT NULL DEFAULT 0, -- 잡을 때마다 오르는 번호(DB 시계의 밀리초 이상). 백업에서 되살려도 되감기지 않는다
  claimed_run  text,
  claim_until  timestamptz,
  opened_at    timestamptz NOT NULL,
  started_at   timestamptz,
  progress_at  timestamptz,
  closed_at    timestamptz,
  evidence     text,
  terminal_reason text,                  -- 다음 일이 없는 까닭
  -- 불변 조건 1: 열린 일은 기한이 있다. 담당은 NOT NULL이다.
  CONSTRAINT open_has_due CHECK (state IN ('done','cancelled') OR (due_at IS NOT NULL AND isfinite(due_at))),
  -- 불변 조건 2: 끝난 일은 근거가 있다.
  CONSTRAINT done_has_evidence CHECK (state <> 'done' OR (evidence ~ '\S' AND closed_at IS NOT NULL) IS TRUE),
  CONSTRAINT cancel_has_reason CHECK (state <> 'cancelled' OR (terminal_reason ~ '\S') IS TRUE),
  CONSTRAINT claimed_has_acceptor CHECK (state <> 'claimed_done' OR accept_by IS NOT NULL)
);
CREATE INDEX obligation_due ON obligation (due_at) WHERE state IN ('open','claimed_done');
CREATE INDEX obligation_holder ON obligation (holder) WHERE state IN ('open','claimed_done');
CREATE INDEX obligation_ticket ON obligation (ticket) WHERE state IN ('open','claimed_done');
CREATE INDEX obligation_wait_dec ON obligation (wait_decision) WHERE wait_decision IS NOT NULL;
CREATE INDEX obligation_wait_ob ON obligation (wait_ob) WHERE wait_ob IS NOT NULL;

-- ───────────── 실행 (레인, 봇 턴, 일꾼, 예약 실행, 상설 서비스. 창의 원본은 hc)
CREATE TABLE run (
  run_id       text PRIMARY KEY CHECK (run_id ~ '^run:'),
  kind         text NOT NULL CHECK (kind IN ('lane','turn','worker','job','service','watch')),
  actor_id     text NOT NULL,
  node_id      text NOT NULL REFERENCES node,
  address      text,                     -- <기기>/<창>
  ob_id        text,                     -- 무엇을 하려고 도는가
  service      text,                     -- 늘 떠 있어야 하는 것의 이름. 끝났는데 새 실행이 없으면 알린다
  quiet_until  timestamptz,              -- 일부러 기다리는 중(예약 시각, CI). 그때까지 "진전 없음"을 울리지 않는다
  max_silence  interval NOT NULL DEFAULT '10 min',
  started_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,     -- 프로그램이 확인한 살아 있음
  progress_at  timestamptz,              -- 새 결과가 나온 때(토큰, 파일, 커밋). 살아 있음과 다르다
  ended_at     timestamptz,
  outcome      text CHECK (outcome IN ('ok','failed','killed','lost','timeout','capped','handed','retired')),
  detail       text CHECK (length(detail) <= 300),
  CHECK ((ended_at IS NULL) = (outcome IS NULL)),
  CHECK (kind NOT IN ('service','watch') OR service IS NOT NULL)
);
CREATE INDEX run_live ON run (node_id, last_seen_at) WHERE ended_at IS NULL;
CREATE INDEX run_ob ON run (ob_id, started_at);

-- ───────────── 예약 작업과 "계속 와야 하는 신호"
CREATE TABLE schedule (
  schedule_id  text PRIMARY KEY CHECK (schedule_id ~ '^sch:'),
  title        text NOT NULL,
  holder       text NOT NULL REFERENCES actor,        -- 안 돌면 고칠 이
  node_id      text NOT NULL REFERENCES node,
  every        interval,                 -- 주기. NULL이면 next_due_at만 본다
  grace        interval NOT NULL DEFAULT '5 min',
  used_by      text[] NOT NULL DEFAULT '{}',          -- 끄기 전에 볼 것: 이 결과를 쓰는 작업
  next_due_at  timestamptz,
  last_ok_at   timestamptz,
  last_bad_at  timestamptz,
  last_detail  text,
  set_at       timestamptz NOT NULL,     -- 마지막으로 켜거나 끈 때. 늦게 온 옛 설정이 덮지 않는다
  rev          int NOT NULL DEFAULT 1,
  disabled_at  timestamptz,
  disabled_why text,
  CHECK (disabled_at IS NOT NULL OR next_due_at IS NOT NULL),
  CHECK (disabled_at IS NULL OR disabled_why IS NOT NULL)
);

-- ───────────── 혼자만 써야 하는 것(main 병합, 운영 배포, 시험 서버, 로그인 창)과 막음
CREATE TABLE resource (
  resource_id text PRIMARY KEY,          -- merge:<저장소>, deploy:<대상>, env:<시험 서버>, login:<계정>
  token       bigint NOT NULL DEFAULT 0, -- fencing 번호(DB 시계의 밀리초 이상). 되살려도 되감기지 않는다
  run_id      text, holder text, db_user name, ob_id text, taken_at timestamptz, until timestamptz
);
CREATE TABLE hold (                      -- "답이 오기 전에는 배포 금지" 같은 막음
  hold_id     text PRIMARY KEY,
  resource_id text NOT NULL,
  reason      text NOT NULL,
  decision_id text,                      -- 있으면 답이 와도 저절로 풀지 않는다. 답을 읽은 이가 푼다
  set_by      text NOT NULL REFERENCES actor, set_at timestamptz NOT NULL,
  released_at timestamptz, released_ref text,
  CHECK (released_at IS NULL OR released_ref IS NOT NULL)
);
CREATE INDEX hold_active ON hold (resource_id) WHERE released_at IS NULL;

-- ───────────── PR 줄 (PR·CI의 원본은 GitHub. "어느 커밋을 누가 통과시켰나"는 여기가 원본)
-- 저장소마다 무엇을 통과해야 하나. 이벤트로는 못 바꾸고 관리자만 바꾼다. 없는 저장소는 병합할 수 없다.
CREATE TABLE repo_policy (
  repo text PRIMARY KEY, required text[] NOT NULL CHECK (cardinality(required) > 0 AND array_position(required, NULL) IS NULL AND NOT '' = ANY(required)), ci_required boolean NOT NULL DEFAULT true,
  renamed_to text REFERENCES repo_policy   -- 이름이 바뀐 옛 저장소만 적는다. 새 PR은 읽어 오지 않는다
);
CREATE TABLE deploy_target (resource_id text PRIMARY KEY CHECK (resource_id LIKE 'deploy:%'), repo text NOT NULL REFERENCES repo_policy);   -- 어느 배포가 어느 저장소의 것인가
CREATE TABLE change (
  change_id  text PRIMARY KEY,           -- pr:<저장소>#<번호>
  repo       text NOT NULL, ticket text,
  head_sha   text NOT NULL, head_at timestamptz NOT NULL,
  ci         text NOT NULL DEFAULT 'pending' CHECK (ci IN ('pending','success','failure','none')),
  ci_sha     text, seen_at timestamptz NOT NULL,       -- head_at은 이 커밋·검사 상태가 시작된 때, seen_at은 마지막으로 본 때
  merged_at  timestamptz, merged_sha text, closed_at timestamptz,
  author     text                        -- PR을 만든 이. 알 때만. 만든 이가 적은 통과는 세지 않는다
);
CREATE TABLE verdict (
  change_id text NOT NULL, head_sha text NOT NULL, gate text NOT NULL,
  result text NOT NULL CHECK (result IN ('pass','fail')),
  by_actor text NOT NULL, ref text NOT NULL, at timestamptz NOT NULL,
  received bigint GENERATED ALWAYS AS IDENTITY,   -- DB가 받은 순서
  PRIMARY KEY (change_id, head_sha, gate, by_actor, at, result)
);

-- ───────────── 티켓 사본 (원본은 Linear)
CREATE TABLE ticket (
  ticket text PRIMARY KEY, state text NOT NULL, title text, updated_at timestamptz NOT NULL CHECK (isfinite(updated_at)), synced_at timestamptz NOT NULL
);

-- ───────────── 밖으로 나가는 효과 (글, 병합, 배포). "했는지 모름"을 실패와 구별한다
CREATE SEQUENCE effect_settled;          -- 결과가 DB에 반영된 순서. 기기 시계와 상관없이 '마지막 배포'를 가린다
CREATE TABLE effect (
  effect_id   text PRIMARY KEY CHECK (effect_id ~ '^eff:'),   -- 멱등 키. 같은 뜻의 보내기는 같은 키
  kind        text NOT NULL,             -- slack_post, telegram, merge, deploy, linear …
  target      text NOT NULL, by_actor text NOT NULL, ob_id text,
  recipient   text,                      -- 누구에게 보냈나(owner 등)
  intended_at timestamptz NOT NULL,      -- 보내기 전에 적는다
  settled_at  timestamptz,
  result      text CHECK (result IN ('confirmed','failed','given_up')),  -- NULL = 결과 모름. given_up은 까닭을 ref에
  ref         text,                      -- 보낸 글 ts, 병합 SHA, 배포 번호
  settled_no  bigint,
  CHECK ((settled_at IS NULL) = (result IS NULL)),
  CHECK (result = 'failed' OR result IS NULL OR ref IS NOT NULL)
);
CREATE INDEX effect_unknown ON effect (intended_at) WHERE settled_at IS NULL;

-- ───────────── 알림. 멈춤 하나에 알림 하나
CREATE TABLE alert (
  alert_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rule       text NOT NULL, subject text NOT NULL,
  episode    text NOT NULL,              -- 같은 멈춤이면 같은 값
  notify     text NOT NULL REFERENCES actor,
  message    text NOT NULL,
  raised_at  timestamptz NOT NULL,
  send_by text, send_until timestamptz,  -- 보내는 중인 곳. 감시 두 곳이 같은 알림을 두 번 보내지 않는다
  delivered_at timestamptz, delivered_ref text, late_ref text,   -- late_ref: 풀린 뒤나 맡은 시간이 지난 뒤 온 영수증
  cleared_at timestamptz                 -- 조건이 사라진 때. 전달 전에 사라지면 보내지 않는다
);
CREATE UNIQUE INDEX alert_once ON alert (rule, subject, episode) WHERE cleared_at IS NULL;   -- 열린 멈춤 하나에 하나. 풀렸다 다시 멈추면 새 알림

-- ═════════════ 이벤트 → 상태
-- 반환: applied | parked:<기다리는 것> | conflict:<까닭>. 틀린 값은 예외 → sync가 invalid로 적는다.
-- 같은 대상을 "기다리기 시작"하는 쪽과 "끝내는" 쪽이 서로 못 보고 지나가지 않게, 둘 다 이 잠금을 먼저 잡고 나서 읽는다.
CREATE FUNCTION dep_lock(p text) RETURNS void LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock(hashtextextended('dep:' || p, 0)) $$;
CREATE FUNCTION bad(p text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '%', p USING ERRCODE = '23514'; END $$;
-- 이벤트로 번호를 올릴 때는 이벤트의 시각을 쓴다. 되살린 뒤 다시 넣어도 처음과 같은 번호가 나온다.
CREATE FUNCTION event_ms(prev bigint, t timestamptz) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT greatest(prev + 1, floor(extract(epoch FROM t) * 1000)::bigint) $$;
CREATE FUNCTION later_ms(prev bigint) RETURNS bigint LANGUAGE sql VOLATILE AS $$ SELECT greatest(prev + 1, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) $$;

-- 보류한 것이 있으면 줄에 넣는다. 다시 넣어 보기는 sync 끝과 heal이 한다(함수가 자기를 겹겹이 부르지 않게).
CREATE FUNCTION enqueue(p text) RETURNS void LANGUAGE sql AS $$ INSERT INTO work.retry_queue (subject) SELECT p WHERE EXISTS (SELECT FROM work.event_result WHERE subject = p AND result = 'parked') ON CONFLICT DO NOTHING $$;

-- 기다리는 대상이 이미 끝났으면 기다림을 푼다. 열 때, 바꿀 때, 그리고 매분 heal()이 부른다.
CREATE FUNCTION unwait(p_ob text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE work.obligation o SET wait_decision = NULL, due_at = greatest(o.due_at, greatest(o.opened_at, d.answered_at, d.withdrawn_at) + interval '30 min'), decision_rev = nullif(d.revision, 0), rev = rev + 1
    FROM work.decision d WHERE o.ob_id = p_ob AND d.decision_id = o.wait_decision AND (d.answered_at IS NOT NULL OR d.withdrawn_at IS NOT NULL);
  UPDATE work.obligation o SET wait_ob = NULL, due_at = greatest(o.due_at, w.closed_at + interval '30 min'), rev = o.rev + 1
    FROM work.obligation w WHERE o.ob_id = p_ob AND w.ob_id = o.wait_ob AND w.state IN ('done','cancelled');
  PERFORM work.enqueue(p_ob);
END $$;

CREATE FUNCTION open_ob(p_id text, b jsonb, p_actor text, p_at timestamptz) RETURNS text LANGUAGE plpgsql AS $$
DECLARE d timestamptz := coalesce((b->>'due_at')::timestamptz, p_at + (b->>'due_in')::interval); st timestamptz := p_at + (b->>'start_within')::interval;
BEGIN
  IF d IS NULL THEN PERFORM work.bad('due_required'); END IF;
  IF b->>'wait_ob' = p_id THEN PERFORM work.bad('waits_for_itself'); END IF;
  IF b ? 'wait_decision' THEN PERFORM work.dep_lock(b->>'wait_decision'); END IF;
  IF b ? 'wait_ob' THEN PERFORM work.dep_lock(b->>'wait_ob'); END IF;
  INSERT INTO work.obligation (ob_id, kind, title, parent_id, root_id, ticket, source_ref, report_to, requested_by, holder, due_at, start_by,
     decision_id, wait_decision, wait_ob, accept_by, accept_within, then_next, opened_at)
  VALUES (p_id, b->>'kind', b->>'title', b->>'parent_id', coalesce(b->>'root_id', b->>'parent_id', p_id), b->>'ticket', b->>'source_ref', b->>'report_to',
     coalesce(b->>'requested_by', p_actor), b->>'holder', d, st, coalesce(b->>'decision_id', b->>'wait_decision'), b->>'wait_decision', b->>'wait_ob',
     b->>'accept_by', coalesce((b->>'accept_within')::interval, '30 min'), coalesce(b->'then_next','[]'), p_at)
  ON CONFLICT (ob_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'conflict:already_open';
  END IF;
  UPDATE work.obligation SET started_at = (SELECT min(started_at) FROM work.run WHERE ob_id = p_id),              -- 실행 기록이 먼저 도착했을 때
    decision_rev = (SELECT nullif(revision, 0) FROM work.decision x WHERE x.decision_id = obligation.decision_id AND x.answered_at <= p_at) WHERE ob_id = p_id;   -- 답보다 먼저 연 일은 그 답의 적용으로 치지 않는다
  PERFORM work.unwait(p_id);
  RETURN 'applied';
END $$;

-- 딸린 일들을 연다. 하나라도 못 열면 부모의 완료까지 되돌린다. 인계가 조용히 사라지지 않는다.
CREATE FUNCTION open_children(p_list jsonb, p_prefix text, p_common jsonb, p_actor text, p_at timestamptz) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n jsonb; i int := 0; k text;
BEGIN
  FOR n IN SELECT * FROM jsonb_array_elements(p_list) LOOP
    i := i + 1; k := coalesce(n->>'ob_id', p_prefix || i);
    IF work.open_ob(k, p_common || n, p_actor, p_at) <> 'applied' THEN PERFORM work.bad('next_key_taken: ' || k); END IF;
    PERFORM work.enqueue(k);
  END LOOP;
  RETURN i;
END $$;

CREATE FUNCTION after_close(o work.obligation, p_at timestamptz) RETURNS void LANGUAGE plpgsql AS $$
DECLARE w text;
BEGIN
  IF o.state = 'done' THEN
    PERFORM work.open_children(o.then_next || o.sub_next, o.ob_id || '>', jsonb_strip_nulls(jsonb_build_object('parent_id', o.ob_id, 'root_id', o.root_id, 'ticket', o.ticket, 'source_ref', o.evidence, 'report_to', o.report_to)), o.holder, p_at);
  END IF;
  FOR w IN SELECT ob_id FROM work.obligation WHERE wait_ob = o.ob_id AND state IN ('open','claimed_done') ORDER BY ob_id LOOP PERFORM work.unwait(w); END LOOP;
END $$;

-- 번호가 맞나. 잡은 실행이 있으면 그 번호여야 한다.
CREATE FUNCTION epoch_ok(o work.obligation, p bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN p IS NULL THEN o.claimed_run IS NULL ELSE p = o.epoch END $$;

-- 일을 끝내는 길은 이것 하나다.
CREATE FUNCTION close_ob(p_id text, b jsonb, p_actor text, p_at timestamptz) RETURNS text LANGUAGE plpgsql AS $$
DECLARE o work.obligation; k text; nx jsonb := coalesce(b->'next','[]');
BEGIN
  PERFORM work.dep_lock(p_id);
  SELECT * INTO o FROM work.obligation WHERE ob_id = p_id FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:ob'; END IF;
  IF o.state <> 'open' THEN RETURN 'conflict:' || o.state; END IF;
  SELECT kind INTO k FROM work.actor WHERE actor_id = p_actor;
  IF p_actor <> o.holder AND k NOT IN ('lead','program') THEN RETURN 'parked:not_holder'; END IF;
  IF NOT work.epoch_ok(o, (b->>'epoch')::bigint) THEN RETURN 'conflict:stale_epoch'; END IF;
  IF coalesce(b->>'evidence','') !~ '\S' THEN RETURN 'conflict:evidence_required'; END IF;
  IF o.wait_decision IS NOT NULL OR o.wait_ob IS NOT NULL THEN RETURN 'parked:waiting'; END IF;       -- 기다리던 답이 늦게 도착하는 중일 수 있다
  IF jsonb_array_length(o.then_next || nx) = 0 AND coalesce(b->>'terminal','') !~ '\S' AND o.kind <> 'reply' THEN RETURN 'conflict:next_required'; END IF;
  UPDATE work.obligation SET sub_next = nx, evidence = b->>'evidence', terminal_reason = b->>'terminal', submission = submission + 1, rev = rev + 1, claimed_run = NULL, claim_until = NULL,
    state = CASE WHEN accept_by IS NULL THEN 'done' ELSE 'claimed_done' END,
    due_at = CASE WHEN accept_by IS NULL THEN due_at ELSE p_at + accept_within END, closed_at = CASE WHEN accept_by IS NULL THEN p_at END
  WHERE ob_id = p_id RETURNING * INTO o;
  IF o.state = 'done' THEN PERFORM work.after_close(o, p_at); END IF;
  RETURN 'applied';
END $$;

-- 종류마다 받는 칸. 이 밖의 칸이나 300자 넘는 글은 저장하지 않고 거절한다. 본문과 비밀값이 섞여 들어오지 못한다.
CREATE FUNCTION fields(k text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT CASE k
  WHEN 'message.received' THEN '{recipient,sender,posted_at,reply}' WHEN 'message.handed' THEN '{}' WHEN 'message.closed' THEN '{outcome,ref,reason,carry,epoch}'
  WHEN 'ob.open' THEN '{kind,title,holder,due_at,due_in,start_within,parent_id,root_id,ticket,source_ref,report_to,requested_by,decision_id,wait_decision,wait_ob,accept_by,accept_within,then_next,from_sender}'
  WHEN 'ob.claimed' THEN '{run,epoch,until}' WHEN 'ob.started' THEN '{epoch}' WHEN 'ob.progress' THEN '{epoch}' WHEN 'ob.change' THEN '{base_rev,holder,due_at,wait_decision,wait_ob,start_within,why}'
  WHEN 'ob.done' THEN '{epoch,evidence,terminal,next}' WHEN 'ob.accepted' THEN '{submission,evidence}' WHEN 'ob.rejected' THEN '{submission,why,due_at}' WHEN 'ob.cancelled' THEN '{why}'
  WHEN 'run.started' THEN '{kind,address,ob_id,max_silence,service}' WHEN 'run.quiet' THEN '{until,why}' WHEN 'run.ended' THEN '{outcome,detail}'
  WHEN 'decision.asked' THEN '{title,decider,ref}' WHEN 'decision.answered' THEN '{answer,ref,revision}' WHEN 'decision.withdrawn' THEN '{why}' WHEN 'decision.applied' THEN '{ref,revision}'
  WHEN 'schedule.set' THEN '{title,holder,node,every,grace,used_by,next_due_at}' WHEN 'schedule.ok' THEN '{next_due_at}' WHEN 'schedule.bad' THEN '{detail}' WHEN 'schedule.disabled' THEN '{why,consumers_checked}'
  WHEN 'change.seen' THEN '{repo,ticket,head_sha,ci,ci_sha,author}' WHEN 'change.verdict' THEN '{head_sha,gate,result,ref}' WHEN 'change.merged' THEN '{sha}' WHEN 'change.closed' THEN '{}'
  WHEN 'ticket.seen' THEN '{state,title,updated_at}' WHEN 'hold.set' THEN '{resource,reason,decision_id}' WHEN 'hold.released' THEN '{ref}'
  WHEN 'effect.intended' THEN '{kind,target,ob_id,recipient}' WHEN 'effect.settled' THEN '{result,ref}' END::text[] $$;
CREATE FUNCTION body_error(k text, b jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE
  WHEN work.fields(k) IS NULL THEN 'unknown_kind' WHEN jsonb_typeof(b) <> 'object' THEN 'body_not_object'
  WHEN EXISTS (SELECT FROM jsonb_object_keys(b) f WHERE NOT f = ANY(work.fields(k))) THEN 'unknown_field: ' || (SELECT string_agg(left(f,40), ',') FROM jsonb_object_keys(b) f WHERE NOT f = ANY(work.fields(k)))
  WHEN EXISTS (SELECT FROM jsonb_path_query(b, 'strict $.**') v WHERE jsonb_typeof(v) = 'string' AND length(v #>> '{}') > 300) THEN 'text_too_long'
  WHEN EXISTS (SELECT FROM jsonb_path_query(b, 'strict $.**') v WHERE jsonb_typeof(v) = 'string' AND (v #>> '{}') ~* '^\s*[+-]?infinity\s*$') THEN 'not_finite'
  WHEN EXISTS (SELECT FROM jsonb_path_query(b, 'strict $.*.**') v CROSS JOIN LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(v) = 'object' THEN v ELSE '{}' END) f
    WHERE NOT f = ANY(array_remove(work.fields('ob.open'), 'from_sender') || '{ob_id}')) THEN 'unknown_field_in_child' END $$;

CREATE FUNCTION apply_event(e work.event) RETURNS text LANGUAGE plpgsql AS $$
DECLARE b jsonb := e.body; o work.obligation; r work.run; d work.decision; s work.schedule; h work.hold; f work.effect; res text; ak text; w text;
BEGIN
  SELECT kind INTO ak FROM actor WHERE actor_id = e.actor_id;
  CASE e.kind
  -- 받은 글
  WHEN 'message.received' THEN
    INSERT INTO message (msg_key, recipient, sender, posted_at, received_at) VALUES (e.subject, b->>'recipient', b->>'sender', (b->>'posted_at')::timestamptz, e.occurred_at)
    ON CONFLICT (msg_key) DO UPDATE SET received_at = least(message.received_at, excluded.received_at);
    IF b ? 'reply' AND NOT EXISTS (SELECT FROM obligation WHERE ob_id = 'ob:reply:' || e.subject) THEN   -- 답해야 하는 글이면 답할 일이 함께 생긴다
      PERFORM open_ob('ob:reply:' || e.subject, (b->'reply') || jsonb_build_object('kind','reply','holder', b->>'recipient','requested_by', b->>'sender','source_ref', e.subject), e.actor_id, (b->>'posted_at')::timestamptz);
      PERFORM enqueue('ob:reply:' || e.subject);
    END IF;
  WHEN 'message.handed' THEN
    UPDATE message SET handed_at = least(handed_at, e.occurred_at) WHERE msg_key = e.subject; IF NOT FOUND THEN RETURN 'parked:message'; END IF;
    UPDATE obligation SET started_at = least(started_at, e.occurred_at) WHERE ob_id = 'ob:reply:' || e.subject;
  WHEN 'message.closed' THEN
    PERFORM 1 FROM message WHERE msg_key = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:message'; END IF;
    IF EXISTS (SELECT FROM message WHERE msg_key = e.subject AND closed_at IS NOT NULL) THEN RETURN 'conflict:already_closed'; END IF;
    IF b->>'outcome' = 'carried' AND jsonb_array_length(coalesce(b->'carry','[]')) = 0 THEN RETURN 'conflict:carry_required'; END IF;
    IF b->>'outcome' IN ('no_reply','duplicate') AND coalesce(b->>'reason','') !~ '\S' THEN RETURN 'conflict:reason_required'; END IF;
    IF EXISTS (SELECT FROM obligation WHERE ob_id = 'ob:reply:' || e.subject AND state = 'open') THEN
      res := close_ob('ob:reply:' || e.subject, jsonb_strip_nulls(jsonb_build_object('evidence', coalesce(b->>'ref', b->>'reason', '이어 갈 일로 넘김'), 'terminal', coalesce(b->>'reason','답함'), 'epoch', b->'epoch')), e.actor_id, e.occurred_at);
      IF res <> 'applied' THEN RETURN res; END IF;
    END IF;
    UPDATE message SET closed_at = e.occurred_at, outcome = b->>'outcome', outcome_ref = b->>'ref' WHERE msg_key = e.subject;
    PERFORM open_children(coalesce(b->'carry','[]'), 'ob:carry:' || e.subject || ':', jsonb_build_object('source_ref', e.subject), e.actor_id, e.occurred_at);

  -- 일
  WHEN 'ob.open' THEN
    -- 부른 쪽(slack-post --ask)과 받은 쪽(브리지)이 같은 글에 같은 키를 쓴다. 부른 쪽이 뜻을 더 잘 알므로 그 내용으로 채운다.
    IF e.subject LIKE 'ob:reply:%' AND (b->>'from_sender')::boolean IS TRUE THEN
      SELECT * INTO o FROM obligation WHERE ob_id = e.subject FOR UPDATE;
      IF FOUND THEN
        IF o.state <> 'open' THEN RETURN 'conflict:' || o.state; ELSIF o.holder <> b->>'holder' THEN RETURN 'conflict:other_holder'; END IF;
        IF NOT b ?| '{due_at,due_in}' THEN PERFORM bad('due_required'); END IF;
        UPDATE obligation SET kind = b->>'kind', title = b->>'title', ticket = b->>'ticket', report_to = b->>'report_to', due_at = coalesce((b->>'due_at')::timestamptz, e.occurred_at + (b->>'due_in')::interval),
          start_by = e.occurred_at + (b->>'start_within')::interval, accept_by = b->>'accept_by', then_next = coalesce(b->'then_next','[]') WHERE ob_id = e.subject;
        RETURN 'applied';
      END IF;
    END IF;
    RETURN open_ob(e.subject, b, e.actor_id, e.occurred_at);
  WHEN 'ob.claimed' THEN                                 -- claim()이 성공한 뒤 로컬 장부에도 남긴 것. 평소에는 아무 일도 안 하고, 되살린 뒤 다시 보낼 때만 점유를 되돌린다
    SELECT * INTO o FROM obligation WHERE ob_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:ob'; END IF;
    IF (SELECT paused FROM db_state) AND o.state = 'open' AND (b->>'epoch')::bigint <> o.epoch THEN
      IF b->>'run' IS NULL OR isfinite((b->>'until')::timestamptz) IS NOT TRUE THEN RETURN 'conflict:run_and_until_required'; END IF;
      IF (b->>'epoch')::bigint < o.epoch OR (SELECT (b->>'epoch')::bigint BETWEEN extract(epoch FROM backup_at) * 1000 AND extract(epoch FROM restored_at) * 1000 FROM db_state) IS NOT TRUE THEN RETURN 'conflict:claim_not_restored'; END IF;
      UPDATE obligation SET epoch = (b->>'epoch')::bigint, claimed_run = b->>'run', claim_until = (b->>'until')::timestamptz WHERE ob_id = e.subject;
    END IF;
  WHEN 'ob.started', 'ob.progress' THEN
    SELECT * INTO o FROM obligation WHERE ob_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:ob'; END IF;
    IF o.state = 'open' AND NOT epoch_ok(o, (b->>'epoch')::bigint) THEN RETURN 'conflict:stale_epoch'; END IF;
    UPDATE obligation SET started_at = least(started_at, e.occurred_at), progress_at = greatest(progress_at, e.occurred_at) WHERE ob_id = e.subject;
  WHEN 'ob.change' THEN                                  -- 담당·기한·기다림 바꾸기. 바꾸는 이가 본 rev를 낸다
    IF b->>'wait_ob' = e.subject THEN RETURN 'conflict:waits_for_itself'; END IF;
    IF b->>'wait_decision' IS NOT NULL THEN PERFORM dep_lock(b->>'wait_decision'); END IF;
    IF b->>'wait_ob' IS NOT NULL THEN PERFORM dep_lock(b->>'wait_ob'); END IF;
    SELECT * INTO o FROM obligation WHERE ob_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:ob'; END IF;
    IF o.state IN ('done','cancelled') THEN RETURN 'conflict:closed'; END IF;
    IF (b->>'base_rev')::int > o.rev THEN RETURN 'parked:rev'; ELSIF (b->>'base_rev')::int IS DISTINCT FROM o.rev THEN RETURN 'conflict:stale_rev'; END IF;
    IF coalesce(b->>'why','') !~ '\S' THEN RETURN 'conflict:why_required'; END IF;
    UPDATE obligation SET holder = coalesce(b->>'holder', holder), due_at = coalesce((b->>'due_at')::timestamptz, due_at),
      wait_decision = CASE WHEN b ? 'wait_decision' THEN b->>'wait_decision' ELSE wait_decision END, decision_id = coalesce(b->>'wait_decision', decision_id),
      wait_ob = CASE WHEN b ? 'wait_ob' THEN b->>'wait_ob' ELSE wait_ob END,
      claimed_run = CASE WHEN b ? 'holder' THEN NULL ELSE claimed_run END, claim_until = CASE WHEN b ? 'holder' THEN NULL ELSE claim_until END,
      epoch = CASE WHEN b ? 'holder' THEN event_ms(epoch, e.occurred_at) ELSE epoch END, started_at = CASE WHEN b ? 'holder' THEN NULL ELSE started_at END,
      start_by = CASE WHEN b ? 'start_within' THEN e.occurred_at + (b->>'start_within')::interval WHEN b ? 'holder' THEN NULL ELSE start_by END,
      rev = rev + 1 WHERE ob_id = e.subject;
    PERFORM unwait(e.subject);
  WHEN 'ob.done' THEN RETURN close_ob(e.subject, b, e.actor_id, e.occurred_at);
  WHEN 'ob.accepted', 'ob.rejected' THEN
    PERFORM dep_lock(e.subject);
    SELECT * INTO o FROM obligation WHERE ob_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:ob'; END IF;
    IF ((b->>'submission') ~ '^[0-9]{1,6}$') IS NOT TRUE THEN RETURN 'conflict:submission_required'; END IF;
    IF (b->>'submission')::int > o.submission THEN RETURN 'parked:submission'; ELSIF (b->>'submission')::int < o.submission THEN RETURN 'conflict:stale_submission'; END IF;
    IF o.state <> 'claimed_done' THEN RETURN 'conflict:' || o.state; END IF;
    IF e.actor_id <> o.accept_by THEN RETURN 'conflict:not_acceptor'; END IF;
    IF e.kind = 'ob.accepted' AND (o.wait_decision IS NOT NULL OR o.wait_ob IS NOT NULL) THEN RETURN 'parked:waiting'; END IF;   -- 검수 중에 걸린 기다림
    IF e.kind = 'ob.accepted' THEN
      UPDATE obligation SET state = 'done', closed_at = e.occurred_at, evidence = coalesce(b->>'evidence', evidence), rev = rev + 1 WHERE ob_id = e.subject RETURNING * INTO o;
      PERFORM after_close(o, e.occurred_at);
    ELSE
      IF coalesce(b->>'why','') !~ '\S' THEN RETURN 'conflict:why_required'; END IF;
      UPDATE obligation SET state = 'open', due_at = coalesce((b->>'due_at')::timestamptz, e.occurred_at + '1 hour'), evidence = NULL, terminal_reason = NULL, sub_next = '[]', started_at = NULL, start_by = NULL,
        epoch = event_ms(epoch, e.occurred_at), rev = rev + 1 WHERE ob_id = e.subject;
    END IF;
  WHEN 'ob.cancelled' THEN
    PERFORM dep_lock(e.subject);
    SELECT * INTO o FROM obligation WHERE ob_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:ob'; END IF;
    IF o.state IN ('done','cancelled') THEN RETURN 'conflict:' || o.state; END IF;
    UPDATE obligation SET state = 'cancelled', closed_at = e.occurred_at, terminal_reason = b->>'why', claimed_run = NULL, claim_until = NULL, rev = rev + 1 WHERE ob_id = e.subject RETURNING * INTO o;
    PERFORM after_close(o, e.occurred_at);

  -- 실행 (살아 있음과 진전은 beat로)
  WHEN 'run.started' THEN
    INSERT INTO run (run_id, kind, actor_id, node_id, address, ob_id, service, max_silence, started_at, last_seen_at)
    VALUES (e.subject, b->>'kind', e.actor_id, e.node_id, b->>'address', b->>'ob_id', b->>'service', coalesce((b->>'max_silence')::interval,'10 min'), e.occurred_at, e.occurred_at)
    ON CONFLICT (run_id) DO NOTHING; IF NOT FOUND THEN RETURN 'conflict:already_started'; END IF;
    UPDATE obligation SET started_at = least(started_at, e.occurred_at) WHERE ob_id = b->>'ob_id';
  WHEN 'run.quiet' THEN
    IF coalesce(b->>'why','') !~ '\S' OR NOT isfinite((b->>'until')::timestamptz) THEN RETURN 'conflict:why_and_until_required'; END IF;
    UPDATE run SET quiet_until = greatest(quiet_until, (b->>'until')::timestamptz) WHERE run_id = e.subject; IF NOT FOUND THEN RETURN 'parked:run'; END IF;
  WHEN 'run.ended' THEN
    SELECT * INTO r FROM run WHERE run_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:run'; END IF;
    IF r.ended_at IS NOT NULL AND r.outcome <> 'lost' THEN RETURN 'conflict:already_ended'; END IF;    -- '사라짐'으로 적은 것은 실제 결과가 오면 바로잡는다
    UPDATE run SET ended_at = e.occurred_at, outcome = b->>'outcome', detail = left(b->>'detail', 300), last_seen_at = greatest(last_seen_at, e.occurred_at) WHERE run_id = e.subject;

  -- 결정. 회장님께 여쭙는 이는 이연이뿐이다(LEAD.md). 답은 정할 사람 이름으로, 원문 링크와 함께만 적힌다.
  WHEN 'decision.asked' THEN
    IF ak <> 'lead' THEN RETURN 'conflict:only_lead_asks'; END IF;
    INSERT INTO decision (decision_id, title, decider, asked_by, asked_at, origin_ref) VALUES (e.subject, b->>'title', coalesce(b->>'decider','owner'), e.actor_id, e.occurred_at, b->>'ref')
    ON CONFLICT (decision_id) DO NOTHING; IF NOT FOUND THEN RETURN 'conflict:already_asked'; END IF;
  WHEN 'decision.answered' THEN
    PERFORM dep_lock(e.subject);
    SELECT * INTO d FROM decision WHERE decision_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:decision'; END IF;
    IF e.actor_id <> d.decider THEN RETURN 'conflict:not_decider'; END IF;
    IF coalesce(b->>'answer','') !~ '\S' OR coalesce(b->>'ref','') !~ '\S' THEN RETURN 'conflict:answer_and_ref_required'; END IF;
    IF coalesce((b->>'revision')::int, 1) > d.revision + 1 THEN RETURN 'parked:revision'; ELSIF coalesce((b->>'revision')::int, 1) <= d.revision THEN RETURN 'conflict:stale_revision'; END IF;
    UPDATE decision SET answer = b->>'answer', answer_ref = b->>'ref', answered_at = e.occurred_at, revision = d.revision + 1, applied_at = NULL, applied_ref = NULL WHERE decision_id = e.subject;
    FOR w IN SELECT ob_id FROM obligation WHERE wait_decision = e.subject ORDER BY ob_id LOOP PERFORM unwait(w); END LOOP;
  WHEN 'decision.withdrawn' THEN
    PERFORM dep_lock(e.subject);
    UPDATE decision SET withdrawn_at = e.occurred_at WHERE decision_id = e.subject AND answered_at IS NULL AND withdrawn_at IS NULL;
    IF NOT FOUND THEN IF EXISTS (SELECT FROM decision WHERE decision_id = e.subject) THEN RETURN 'conflict:already_settled'; END IF; RETURN 'parked:decision'; END IF;
    FOR w IN SELECT ob_id FROM obligation WHERE wait_decision = e.subject ORDER BY ob_id LOOP PERFORM unwait(w); END LOOP;
  WHEN 'decision.applied' THEN
    IF coalesce(b->>'ref','') !~ '\S' THEN RETURN 'conflict:ref_required'; END IF;
    SELECT * INTO d FROM decision WHERE decision_id = e.subject FOR UPDATE; IF NOT FOUND OR (b->>'revision')::int > d.revision THEN RETURN 'parked:decision'; END IF;
    IF (b->>'revision')::int IS DISTINCT FROM d.revision THEN RETURN 'conflict:stale_revision'; END IF;      -- 이전 답을 적용한 기록이 새 답을 덮지 않는다
    UPDATE decision SET applied_at = e.occurred_at, applied_ref = b->>'ref' WHERE decision_id = e.subject AND answered_at IS NOT NULL; IF NOT FOUND THEN RETURN 'parked:decision'; END IF;

  -- 예약 작업
  WHEN 'schedule.set' THEN
    INSERT INTO schedule (schedule_id, title, holder, node_id, every, grace, used_by, next_due_at, set_at)
    VALUES (e.subject, b->>'title', b->>'holder', coalesce(b->>'node', e.node_id), (b->>'every')::interval, coalesce((b->>'grace')::interval,'5 min'),
      ARRAY(SELECT jsonb_array_elements_text(coalesce(b->'used_by','[]'))), coalesce((b->>'next_due_at')::timestamptz, e.occurred_at + (b->>'every')::interval), e.occurred_at)
    ON CONFLICT (schedule_id) DO UPDATE SET title = excluded.title, holder = excluded.holder, node_id = excluded.node_id, every = excluded.every, grace = excluded.grace,
      used_by = excluded.used_by, next_due_at = excluded.next_due_at, set_at = excluded.set_at, disabled_at = NULL, disabled_why = NULL, rev = schedule.rev + 1 WHERE schedule.set_at < excluded.set_at OR (schedule.set_at = excluded.set_at AND schedule.disabled_at IS NULL);
    IF NOT FOUND THEN RETURN 'conflict:older_than_current'; END IF;
  WHEN 'schedule.ok', 'schedule.bad' THEN
    SELECT * INTO s FROM schedule WHERE schedule_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:schedule'; END IF;
    IF e.occurred_at < s.set_at THEN RETURN 'applied'; END IF;               -- 설정을 바꾸기 전의 결과
    IF e.kind = 'schedule.ok' THEN
      UPDATE schedule SET last_ok_at = greatest(last_ok_at, e.occurred_at), next_due_at = greatest(next_due_at, coalesce((b->>'next_due_at')::timestamptz, e.occurred_at + every)),
        disabled_at = CASE WHEN every IS NULL AND NOT b ? 'next_due_at' THEN e.occurred_at ELSE disabled_at END, disabled_why = CASE WHEN every IS NULL AND NOT b ? 'next_due_at' THEN '한 번짜리, 끝남' ELSE disabled_why END WHERE schedule_id = e.subject;
    ELSE UPDATE schedule SET last_detail = CASE WHEN e.occurred_at >= coalesce(last_bad_at, '-infinity') THEN left(b->>'detail',300) ELSE last_detail END, last_bad_at = greatest(last_bad_at, e.occurred_at) WHERE schedule_id = e.subject; END IF;
  WHEN 'schedule.disabled' THEN
    SELECT * INTO s FROM schedule WHERE schedule_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:schedule'; END IF;
    IF s.set_at > e.occurred_at THEN RETURN 'conflict:older_than_current'; END IF;
    IF cardinality(s.used_by) > 0 AND NOT coalesce((b->>'consumers_checked')::boolean, false) THEN RETURN 'conflict:used_by ' || array_to_string(s.used_by, ','); END IF;
    UPDATE schedule SET disabled_at = e.occurred_at, disabled_why = b->>'why', set_at = e.occurred_at, rev = rev + 1 WHERE schedule_id = e.subject;

  -- PR, 판정, 티켓, 막음
  WHEN 'change.seen' THEN                                -- PR 사실은 동기화 프로그램이나 이연이만 적는다
    IF ak NOT IN ('program','lead') THEN RETURN 'conflict:not_allowed'; END IF;
    INSERT INTO change (change_id, repo, ticket, head_sha, head_at, seen_at, ci, ci_sha, author) VALUES (e.subject, b->>'repo', b->>'ticket', b->>'head_sha', e.occurred_at, e.occurred_at, coalesce(b->>'ci','pending'), b->>'ci_sha', b->>'author')
    ON CONFLICT (change_id) DO UPDATE SET head_sha = excluded.head_sha, head_at = CASE WHEN change.head_sha = excluded.head_sha AND change.ci = excluded.ci THEN change.head_at ELSE excluded.head_at END,
      seen_at = excluded.seen_at, ci_sha = excluded.ci_sha,                     -- 같은 시각에 엇갈린 관측이면 순서를 알 수 없으니 다음 관측까지 '아직'으로 둔다
      ci = CASE WHEN change.seen_at = excluded.seen_at AND (change.head_sha, change.ci, change.ci_sha) IS DISTINCT FROM (excluded.head_sha, excluded.ci, excluded.ci_sha) THEN 'pending' ELSE excluded.ci END, ticket = coalesce(excluded.ticket, change.ticket),
      author = coalesce(excluded.author, change.author), closed_at = CASE WHEN change.merged_at IS NULL THEN NULL ELSE change.closed_at END   -- 다시 연 PR은 열린 것으로 본다
      WHERE change.seen_at <= excluded.seen_at;   -- 늦게 온 옛 관측이 새 것을 덮지 않는다
  WHEN 'change.verdict' THEN
    IF b->>'result' = 'pass' AND EXISTS (SELECT FROM change WHERE change_id = e.subject AND author = e.actor_id) THEN RETURN 'conflict:self_verdict'; END IF;
    INSERT INTO verdict VALUES (e.subject, b->>'head_sha', b->>'gate', b->>'result', e.actor_id, b->>'ref', e.occurred_at) ON CONFLICT DO NOTHING;
  WHEN 'change.merged', 'change.closed' THEN
    IF ak NOT IN ('program','lead') THEN RETURN 'conflict:not_allowed'; END IF;
    IF e.kind = 'change.merged' AND coalesce(b->>'sha','') !~ '\S' THEN RETURN 'conflict:sha_required'; END IF;
    PERFORM 1 FROM change WHERE change_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:change'; END IF;
    IF e.kind = 'change.merged' AND EXISTS (SELECT FROM change WHERE change_id = e.subject AND merged_sha IS NOT NULL) THEN
      RETURN CASE WHEN EXISTS (SELECT FROM change WHERE change_id = e.subject AND merged_sha = b->>'sha') THEN 'applied' ELSE 'conflict:merged_with_other_sha' END; END IF;
    UPDATE change SET merged_at = CASE WHEN e.kind = 'change.merged' THEN e.occurred_at ELSE merged_at END, merged_sha = coalesce(b->>'sha', merged_sha), closed_at = least(closed_at, e.occurred_at) WHERE change_id = e.subject;
  WHEN 'ticket.seen' THEN
    INSERT INTO ticket VALUES (e.subject, b->>'state', left(b->>'title',200), (b->>'updated_at')::timestamptz, e.occurred_at)
    ON CONFLICT (ticket) DO UPDATE SET state = excluded.state, title = excluded.title, updated_at = excluded.updated_at, synced_at = excluded.synced_at WHERE ticket.updated_at <= excluded.updated_at;
  WHEN 'hold.set' THEN
    -- 병합·배포 자리는 아는 이름에만 건다. 없는 이름에 걸면 아무것도 막지 않는데 걸린 줄 안다.
    IF b->>'resource' LIKE 'merge:%' AND NOT EXISTS (SELECT FROM repo_policy WHERE 'merge:' || repo = b->>'resource') THEN
      RETURN 'conflict:unknown_place 아는 이름: ' || coalesce((SELECT string_agg('merge:' || repo, ', ' ORDER BY repo) FROM repo_policy), '없음'); END IF;
    IF b->>'resource' LIKE 'deploy:%' AND NOT EXISTS (SELECT FROM deploy_target WHERE resource_id = b->>'resource') THEN
      RETURN 'conflict:unknown_place 아는 이름: ' || coalesce((SELECT string_agg(resource_id, ', ' ORDER BY resource_id) FROM deploy_target), '없음'); END IF;
    INSERT INTO hold (hold_id, resource_id, reason, decision_id, set_by, set_at) VALUES (e.subject, b->>'resource', b->>'reason', b->>'decision_id', e.actor_id, e.occurred_at) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 'conflict:hold_id_used'; END IF;         -- 새 막음은 새 번호로. 조용히 사라지지 않는다
  WHEN 'hold.released' THEN
    SELECT * INTO h FROM hold WHERE hold_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:hold'; END IF;
    IF h.released_at IS NOT NULL THEN RETURN 'conflict:already_released'; END IF;
    IF e.actor_id <> h.set_by AND ak NOT IN ('lead','owner') THEN RETURN 'conflict:not_allowed'; END IF;
    IF coalesce(b->>'ref','') !~ '\S' THEN RETURN 'conflict:ref_required'; END IF;
    UPDATE hold SET released_at = e.occurred_at, released_ref = b->>'ref' WHERE hold_id = e.subject;

  -- 밖으로 나간 효과. confirmed는 끝, given_up은 confirmed로만, failed는 더 새 결과로만 바뀐다.
  WHEN 'effect.intended' THEN
    INSERT INTO effect (effect_id, kind, target, by_actor, ob_id, recipient, intended_at) VALUES (e.subject, b->>'kind', b->>'target', e.actor_id, b->>'ob_id', b->>'recipient', e.occurred_at)
    -- 실패로 끝난 것을 다시 하면 결과를 다시 모른다. 다시 실행하기 전에 적어야 모름이 남는다.
    ON CONFLICT (effect_id) DO UPDATE SET settled_at = NULL, result = NULL, ref = NULL, by_actor = excluded.by_actor, intended_at = excluded.intended_at
      WHERE effect.result = 'failed' AND excluded.intended_at > effect.settled_at;
    IF NOT FOUND THEN RETURN 'conflict:already_intended'; END IF;
  WHEN 'effect.settled' THEN
    SELECT * INTO f FROM effect WHERE effect_id = e.subject FOR UPDATE; IF NOT FOUND THEN RETURN 'parked:effect'; END IF;
    -- 다시 하기 전의 실행이 남긴 실패가 늦게 와도 지금 것을 끝내지 않는다.
    IF f.result IS NULL AND b->>'result' = 'failed' AND e.occurred_at < f.intended_at THEN RETURN 'applied'; END IF;
    IF f.result = 'confirmed' OR (f.result = 'given_up' AND b->>'result' <> 'confirmed') OR (f.result = 'failed' AND b->>'result' <> 'confirmed' AND e.occurred_at < f.settled_at) THEN
      RETURN CASE WHEN f.result = b->>'result' THEN 'applied' ELSE 'conflict:already_' || f.result END; END IF;
    UPDATE effect SET settled_at = e.occurred_at, result = b->>'result', ref = b->>'ref', settled_no = nextval('work.effect_settled') WHERE effect_id = e.subject;
  ELSE RETURN 'conflict:unknown_kind';
  END CASE;
  RETURN 'applied';
END $$;

-- 보류한 이벤트를 다시 넣어 본다. 하나라도 들어가면 처음부터 다시. 결과 줄을 먼저 잠가 두 곳이 같은 것을 두 번 넣지 않는다.
CREATE FUNCTION retry_parked(p_subject text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE id bigint; e work.event; res text; moved boolean; n int := 0;
BEGIN
  LOOP
    moved := false; n := n + 1;
    FOR id IN SELECT r.event_id FROM work.event_result r JOIN work.event ev USING (event_id) WHERE r.subject = p_subject AND r.result = 'parked' ORDER BY ev.occurred_at, ev.node_seq LOOP
      PERFORM 1 FROM work.event_result WHERE event_id = id AND result = 'parked' FOR UPDATE SKIP LOCKED; CONTINUE WHEN NOT FOUND;
      SELECT * INTO e FROM work.event WHERE event_id = id;
      BEGIN res := work.apply_event(e);
      EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN res := 'invalid:' || SQLERRM; END;
      IF res NOT LIKE 'parked%' THEN
        UPDATE work.event_result SET result = split_part(res, ':', 1), detail = nullif(substr(res, length(split_part(res, ':', 1)) + 2), ''), at = clock_timestamp() WHERE event_id = id; moved := true; EXIT;
      END IF;
    END LOOP;
    EXIT WHEN NOT moved OR n > 200;
  END LOOP;
  UPDATE work.event_result SET tried_at = clock_timestamp() WHERE subject = p_subject AND result = 'parked';
END $$;
CREATE FUNCTION drain(p_max int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE x text;
BEGIN
  FOR i IN 1..p_max LOOP
    DELETE FROM work.retry_queue WHERE subject = (SELECT subject FROM work.retry_queue ORDER BY at, subject LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING subject INTO x;
    EXIT WHEN x IS NULL; PERFORM work.retry_parked(x);
  END LOOP;
END $$;

-- 매분 스스로 고친다: 엇갈린 커밋으로 남은 보류와 기다림, 끝난 실행이 쥔 일.
CREATE FUNCTION heal() RETURNS void LANGUAGE plpgsql SET search_path = work, pg_temp AS $$
DECLARE x text;
BEGIN
  FOR x IN SELECT o.ob_id FROM work.obligation o LEFT JOIN work.decision d ON d.decision_id = o.wait_decision LEFT JOIN work.obligation w ON w.ob_id = o.wait_ob
    WHERE o.state IN ('open','claimed_done') AND (d.answered_at IS NOT NULL OR d.withdrawn_at IS NOT NULL OR w.state IN ('done','cancelled')) ORDER BY o.ob_id LOOP PERFORM work.unwait(x); END LOOP;
  PERFORM work.drain(1000);
  FOR x IN SELECT subject FROM work.event_result WHERE result = 'parked' GROUP BY subject ORDER BY min(coalesce(tried_at, '-infinity')), subject LIMIT 300 LOOP PERFORM work.retry_parked(x); END LOOP;   -- 오래 안 본 것부터
  UPDATE work.obligation o SET claimed_run = NULL, claim_until = NULL, epoch = work.later_ms(o.epoch) FROM work.run r      -- 끝난 지 5분 된 실행의 번호는 무효로
    WHERE r.run_id = o.claimed_run AND r.ended_at < clock_timestamp() - interval '5 min' AND o.state = 'open';
END $$;

-- 시각을 넣어 부르는 것은 시험(superuser)뿐이다. 그 밖에는 언제나 DB 시계를 쓴다. 기기 시계가 틀려도 lease와 감시는 흔들리지 않는다.
CREATE FUNCTION is_super() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT rolsuper FROM pg_roles WHERE rolname = session_user $$;
CREATE FUNCTION clock(p timestamptz) RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT CASE WHEN work.is_super() THEN p ELSE clock_timestamp() END $$;
-- 명령 앞에서 보는 것: 되살린 뒤 정리가 끝났나, 옛 사진(REPEATABLE READ)으로 읽고 있지 않나.
CREATE FUNCTION guard() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'read_committed_required' USING ERRCODE = 'AS041'; END IF;
  IF (SELECT paused FROM work.db_state) THEN RAISE EXCEPTION 'restoring' USING ERRCODE = 'AS040'; END IF;
END $$;

-- ═════════════ 쓰기 창구 1: 사실 묶음 보내기 (로컬 장부가 부른다)
-- p_events: [{seq, key, kind, subject, actor, at, body}]. 이벤트마다 결과를 돌려준다. 잘못된 하나가 나머지를 막지 않는다.
CREATE FUNCTION sync(p_node text, p_events jsonb, p_now timestamptz DEFAULT clock_timestamp()) RETURNS TABLE (seq bigint, result text, detail text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
#variable_conflict use_column
DECLARE x jsonb; e work.event; res text; old work.event; n work.node;
BEGIN
  p_now := clock(p_now);
  SELECT * INTO n FROM node WHERE node_id = p_node FOR UPDATE;          -- 한 기기의 묶음은 한 줄로
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_node: %', p_node USING ERRCODE = 'AS002'; END IF;
  IF NOT is_super() AND n.db_role IS DISTINCT FROM session_user THEN RAISE EXCEPTION 'node_mismatch: %', p_node USING ERRCODE = 'AS003'; END IF;
  -- 이 묶음이 건드릴 "기다림" 잠금을 이름 순서로 먼저 잡는다. 두 기기가 반대 순서로 잡아 서로 막는 일을 줄인다. 그래도 나는 교착(40P01)은 같은 묶음을 다시 보내면 된다.
  PERFORM dep_lock(k) FROM (SELECT DISTINCT k FROM jsonb_array_elements(p_events) z CROSS JOIN LATERAL (VALUES (z->>'subject'), ('ob:reply:' || (z->>'subject')), (z->'body'->>'wait_ob'), (z->'body'->>'wait_decision')) v(k)
    WHERE k IS NOT NULL AND z->>'kind' IN ('ob.open','ob.change','ob.done','ob.accepted','ob.rejected','ob.cancelled','message.closed','decision.answered','decision.withdrawn') ORDER BY k) q;
  FOR x IN SELECT * FROM jsonb_array_elements(p_events) LOOP
    seq := NULL; detail := NULL; e := NULL;
    BEGIN
      seq := (x->>'seq')::bigint;
      res := CASE WHEN x->>'at' IS NULL THEN 'at_required' WHEN NOT isfinite((x->>'at')::timestamptz) THEN 'at_not_finite'
        WHEN NOT EXISTS (SELECT FROM node_actor WHERE node_id = p_node AND actor_id = x->>'actor') THEN 'actor_not_allowed' ELSE body_error(x->>'kind', coalesce(x->'body','{}')) END;
      IF res IS NOT NULL THEN PERFORM bad(res); END IF;
      INSERT INTO event (node_id, node_seq, event_key, kind, subject, actor_id, occurred_at, recorded_at, body)
      VALUES (p_node, seq, x->>'key', x->>'kind', x->>'subject', x->>'actor', least((x->>'at')::timestamptz, p_now), p_now, coalesce(x->'body','{}'))
      ON CONFLICT (event_key) DO NOTHING RETURNING * INTO e;             -- 다른 기기가 같은 키를 넣는 중이면 끝나기를 기다린다
      IF e.event_id IS NULL THEN                                          -- 이미 있는 키
        SELECT * INTO old FROM event WHERE event_key = x->>'key';
        IF (old.kind, old.subject, old.actor_id, old.body) = (x->>'kind', x->>'subject', x->>'actor', coalesce(x->'body','{}')) THEN result := 'duplicate'; SELECT nullif(concat_ws(':', q.result, q.detail), 'applied') INTO detail FROM event_result q WHERE q.event_id = old.event_id;   -- 처음에 거절됐으면 그 까닭을 다시 알려 준다
        ELSE INSERT INTO event_key_clash (event_key, node_id, node_seq, incoming_md5) VALUES (x->>'key', p_node, seq, md5(x::text)) ON CONFLICT DO NOTHING; result := 'key_clash'; END IF;
        IF old.node_id <> p_node OR old.node_seq <> seq THEN              -- 번호는 썼으니 빈틈으로 보이지 않게 자리를 채운다
          INSERT INTO event (node_id, node_seq, event_key, kind, subject, actor_id, occurred_at, recorded_at, body)
          VALUES (p_node, seq, 'dup:' || p_node || ':' || seq, 'noop', old.subject, x->>'actor', p_now, p_now, jsonb_build_object('dup_of', x->>'key')) ON CONFLICT DO NOTHING;
        END IF;
        RETURN NEXT; CONTINUE;
      END IF;
      BEGIN
        res := apply_event(e);
      EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN res := 'invalid:' || SQLERRM;   -- 상태 반영만 되돌리고 원본 이벤트는 남긴다
      END;
      result := split_part(res, ':', 1); detail := nullif(substr(res, length(result) + 2), '');
      INSERT INTO event_result (event_id, subject, result, detail, at) VALUES (e.event_id, e.subject, result, detail, p_now);
      IF result = 'applied' THEN PERFORM enqueue(e.subject); PERFORM drain(20); END IF;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN  -- 이벤트 자체가 틀렸다. 자리와 까닭만 남긴다. 거절한 내용은 저장하지 않는다
      result := 'refused'; detail := left(SQLERRM, 300);
      IF seq IS NOT NULL THEN
        INSERT INTO event (node_id, node_seq, event_key, kind, subject, actor_id, occurred_at, recorded_at, body)
        VALUES (p_node, seq, 'refused:' || p_node || ':' || seq || ':' || md5(x::text), 'refused', left(coalesce(x->>'subject','?'),200), left(coalesce(x->>'actor','?'),60), p_now, p_now, jsonb_build_object('error', detail, 'kind', left(x->>'kind',60)))
        ON CONFLICT DO NOTHING RETURNING * INTO e;
        IF e.event_id IS NOT NULL THEN INSERT INTO event_result (event_id, subject, result, detail, at) VALUES (e.event_id, e.subject, 'invalid', detail, p_now);
        ELSIF NOT EXISTS (SELECT FROM event WHERE event_key = 'refused:' || p_node || ':' || seq || ':' || md5(x::text)) THEN detail := 'seq_reused: ' || detail; END IF;
      END IF;                                                             -- seq_reused: 로컬 장부가 번호를 되감았다. 보내는 쪽이 멈추고 알린다
    END;
    RETURN NEXT;
  END LOOP;
  UPDATE node SET last_sync_at = greatest(last_sync_at, p_now),
    last_seq = coalesce((SELECT max(s) FROM (SELECT node_seq s, row_number() OVER (ORDER BY node_seq) rn FROM event WHERE node_id = p_node AND node_seq > n.last_seq) q WHERE s = n.last_seq + rn), n.last_seq)
  WHERE node_id = p_node;
END $$;

-- 살아 있음 신호. 잦고 잃어도 되므로 event에 남기지 않는다. [{run, seen_at, progress_at}]
CREATE FUNCTION beat(p_node text, p_runs jsonb, p_now timestamptz DEFAULT clock_timestamp()) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
DECLARE c int;
BEGIN
  p_now := clock(p_now);
  UPDATE node SET last_sync_at = greatest(last_sync_at, p_now) WHERE node_id = p_node AND (is_super() OR db_role = session_user);
  IF NOT FOUND THEN RAISE EXCEPTION 'node_mismatch: %', p_node USING ERRCODE = 'AS003'; END IF;
  UPDATE run r SET last_seen_at = greatest(r.last_seen_at, least((x->>'seen_at')::timestamptz, p_now)), progress_at = CASE WHEN x->>'progress_at' IS NULL THEN r.progress_at ELSE greatest(r.progress_at, least((x->>'progress_at')::timestamptz, p_now)) END
  FROM jsonb_array_elements(p_runs) x WHERE r.run_id = x->>'run' AND r.node_id = p_node AND r.ended_at IS NULL;
  GET DIAGNOSTICS c = ROW_COUNT; RETURN c;
END $$;

-- ═════════════ 쓰기 창구 2: 명령 (연결돼 있을 때만)
CREATE TABLE command_log (               -- 누가 언제 무엇을 잡았나. 덧붙이기만
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), db_user name NOT NULL DEFAULT session_user,
  command text NOT NULL, subject text NOT NULL, run_id text, token bigint, until timestamptz, note text
);
CREATE TRIGGER command_append_only BEFORE UPDATE OR DELETE ON command_log FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION ttl_ok(p_run text, p_ttl interval) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF coalesce(p_run,'') !~ '\S' OR p_ttl IS NULL OR p_ttl NOT BETWEEN '10 sec' AND '4 hours' THEN RAISE EXCEPTION 'run_and_ttl_required (10초~4시간)' USING ERRCODE = 'AS030'; END IF; END $$;

-- 일을 잡는다. 이미 살아 있는 실행이 잡고 있거나 그 일에 막음(hold)이 있으면 거절. 돌려주는 epoch를 완료 때 함께 낸다.
CREATE FUNCTION claim(p_ob text, p_run text, p_ttl interval DEFAULT '15 min', p_now timestamptz DEFAULT clock_timestamp()) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
DECLARE v bigint; o obligation; h hold;
BEGIN
  p_now := clock(p_now); PERFORM guard(); PERFORM ttl_ok(p_run, p_ttl);
  UPDATE obligation SET claimed_run = p_run, claim_until = p_now + p_ttl, epoch = CASE WHEN claimed_run = p_run THEN epoch ELSE later_ms(epoch) END
  WHERE ob_id = p_ob AND state = 'open' AND wait_decision IS NULL AND wait_ob IS NULL AND NOT EXISTS (SELECT FROM hold WHERE resource_id = p_ob AND released_at IS NULL) AND (claimed_run IS NULL OR claimed_run = p_run OR coalesce(claim_until, '-infinity') < p_now
    OR EXISTS (SELECT FROM run WHERE run_id = claimed_run AND ended_at IS NOT NULL)) RETURNING epoch INTO v;
  IF FOUND THEN INSERT INTO command_log (command, subject, run_id, token, until) VALUES ('claim', p_ob, p_run, v, p_now + p_ttl); RETURN v; END IF;
  SELECT * INTO o FROM obligation WHERE ob_id = p_ob;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found: %', p_ob USING ERRCODE = 'AS010';
  ELSIF o.state <> 'open' THEN RAISE EXCEPTION 'not_open: %', o.state USING ERRCODE = 'AS011';
  ELSIF o.wait_decision IS NOT NULL OR o.wait_ob IS NOT NULL THEN RAISE EXCEPTION 'waiting: %', coalesce(o.wait_decision, o.wait_ob) USING ERRCODE = 'AS012'; END IF;
  SELECT * INTO h FROM hold WHERE resource_id = p_ob AND released_at IS NULL ORDER BY set_at LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'held: % (%)', h.reason, h.hold_id USING ERRCODE = 'AS020';
  ELSE RAISE EXCEPTION 'claimed_by: % until %', o.claimed_run, o.claim_until USING ERRCODE = 'AS013'; END IF;
END $$;

-- 혼자만 쓰는 것을 잡는다. 막음이 있으면 거절. 돌려주는 token은 잡은 접속 역할만 쓸 수 있다.
CREATE FUNCTION lease_take(p_resource text, p_run text, p_holder text, p_ob text DEFAULT NULL, p_ttl interval DEFAULT '10 min', p_now timestamptz DEFAULT clock_timestamp()) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
DECLARE v bigint; r resource; h hold; mine boolean;
BEGIN
  p_now := clock(p_now); PERFORM guard(); PERFORM ttl_ok(p_run, p_ttl);
  INSERT INTO resource (resource_id) VALUES (p_resource) ON CONFLICT DO NOTHING;
  SELECT * INTO r FROM resource WHERE resource_id = p_resource FOR UPDATE;
  SELECT * INTO h FROM hold WHERE resource_id = p_resource AND released_at IS NULL ORDER BY set_at LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'held: % (%)', h.reason, h.hold_id USING ERRCODE = 'AS020'; END IF;
  mine := r.run_id IS NOT NULL AND r.run_id = p_run AND r.db_user = session_user;
  IF r.run_id IS NOT NULL AND NOT mine AND r.until > p_now THEN RAISE EXCEPTION 'busy: % until %', r.run_id, r.until USING ERRCODE = 'AS021'; END IF;
  UPDATE resource SET token = CASE WHEN mine AND r.until > p_now THEN token ELSE later_ms(token) END, run_id = p_run, holder = p_holder, db_user = session_user, ob_id = p_ob,
    taken_at = CASE WHEN mine AND r.until > p_now THEN taken_at ELSE p_now END, until = p_now + p_ttl
  WHERE resource_id = p_resource RETURNING token INTO v;
  INSERT INTO command_log (command, subject, run_id, token, until) VALUES ('lease', p_resource, p_run, v, p_now + p_ttl);
  RETURN v;
END $$;
-- 밖에 효과를 내기 바로 앞에서 부른다. 빈 배열일 때만 진행한다. 자리, 막음, PR 조건을 한 번에 본다.
--   merge:<repo>   → p_change와 p_sha가 필요하고 merge_blockers까지 본다
--   deploy:<대상>  → p_sha가 병합된 것으로 기록된 커밋이어야 한다
CREATE FUNCTION final_check(p_resource text, p_token bigint, p_change text DEFAULT NULL, p_sha text DEFAULT NULL, p_now timestamptz DEFAULT clock_timestamp(), p_effect text DEFAULT NULL) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
DECLARE out text[] := '{}'; c change;
BEGIN
  p_now := clock(p_now); PERFORM guard();
  IF NOT EXISTS (SELECT FROM resource WHERE resource_id = p_resource AND token = p_token AND run_id IS NOT NULL AND until > p_now AND (db_user = session_user OR is_super())) THEN out := out || 'lease_lost'::text; END IF;
  out := out || ARRAY(SELECT 'held:' || reason FROM hold WHERE released_at IS NULL AND resource_id = p_resource);
  IF p_resource LIKE 'merge:%' THEN
    SELECT * INTO c FROM change WHERE change_id = p_change;
    IF p_change IS NULL OR c.repo IS DISTINCT FROM substr(p_resource, 7) THEN out := out || 'change_of_this_repo_required'::text; ELSE out := out || merge_blockers(p_change, p_sha); END IF;
  ELSIF p_resource LIKE 'deploy:%' THEN
    -- 결과를 모르는 배포가 있으면 다른 커밋도, 다른 기기에서도 나가지 않는다. p_effect는 지금 하려는 이 배포 자신.
    out := out || ARRAY(SELECT 'deploy_unknown:' || effect_id FROM effect WHERE kind = 'deploy' AND target = p_resource AND settled_at IS NULL AND effect_id IS DISTINCT FROM p_effect);
    SELECT z.* INTO c FROM deploy_target t JOIN change z ON z.repo = t.repo WHERE t.resource_id = p_resource AND z.merged_sha = p_sha AND z.merged_at IS NOT NULL AND (p_change IS NULL OR z.change_id = p_change) LIMIT 1;
    IF NOT EXISTS (SELECT FROM deploy_target WHERE resource_id = p_resource) THEN out := out || 'unknown_deploy_target'::text;
    ELSIF c.change_id IS NULL THEN out := out || 'sha_not_merged_in_this_repo'::text;
    ELSE out := out || ARRAY(SELECT 'held:' || reason FROM hold WHERE released_at IS NULL AND resource_id = c.change_id); END IF;
  END IF;
  RETURN out;
END $$;
CREATE FUNCTION lease_release(p_resource text, p_token bigint) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = work, pg_temp AS $$
  WITH u AS (UPDATE resource SET run_id = NULL, until = NULL WHERE resource_id = p_resource AND token = p_token AND (db_user = session_user OR is_super()) RETURNING 1) SELECT EXISTS (SELECT FROM u) $$;

-- 어긋난 기록(conflict, invalid, 같은 키 다른 내용)을 확인하고 닫는다. 원본은 그대로 남는다.
CREATE FUNCTION resolve_record(p_event_key text, p_why text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
DECLARE hit boolean;
BEGIN
  IF coalesce(p_why,'') = '' THEN RAISE EXCEPTION 'why_required' USING ERRCODE = 'AS030'; END IF;
  UPDATE event_result r SET resolved_at = clock_timestamp(), result = CASE WHEN r.result = 'parked' THEN 'conflict' ELSE r.result END FROM event e WHERE e.event_id = r.event_id AND e.event_key = p_event_key AND r.result <> 'applied' AND r.resolved_at IS NULL; hit := FOUND;   -- parked도 그만 기다리기로 할 수 있다
  UPDATE event_key_clash SET resolved_at = clock_timestamp() WHERE event_key = p_event_key AND resolved_at IS NULL; hit := hit OR FOUND;
  IF hit THEN INSERT INTO command_log (command, subject, note) VALUES ('resolve', p_event_key, p_why); END IF;
  RETURN hit;
END $$;
-- 백업에서 되살린 직후 관리자가 부른다. 명령을 멈추고, 자리를 비운다. 번호는 DB 시계에서 나오므로 옛 번호와 겹치지 않는다.
-- 그다음 기기들이 last_seq 뒤를 다시 보낸다. 모두 보낸 것을 확인하면 resume()으로 명령을 다시 연다.
CREATE FUNCTION after_restore() RETURNS TABLE (node text, resend_after bigint) LANGUAGE plpgsql SET search_path = work, pg_temp AS $$
BEGIN
  UPDATE db_state SET backup_at = coalesce(greatest((SELECT max(at) FROM command_log), (SELECT max(recorded_at) FROM event)), 'epoch'), restored_at = clock_timestamp(), paused = true;
  UPDATE resource SET run_id = NULL, until = NULL;
  UPDATE node SET last_sync_at = NULL, registered_at = clock_timestamp(), tail_seq = NULL, tail_at = NULL;
  UPDATE alert SET send_by = NULL, send_until = NULL WHERE delivered_at IS NULL;
  INSERT INTO command_log (command, subject) VALUES ('after_restore', '-');
  RETURN QUERY SELECT node_id, last_seq FROM work.node;
END $$;
-- 기기가 자기 장부의 마지막 번호를 밝힌다. 심박만 보내고 "다 보냈다"가 되지 않게.
CREATE FUNCTION declare_tail(p_node text, p_seq bigint) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
BEGIN
  UPDATE node SET tail_seq = p_seq, tail_at = clock_timestamp() WHERE node_id = p_node AND p_seq >= 0 AND (is_super() OR db_role = session_user);
  IF NOT FOUND THEN RAISE EXCEPTION 'node_mismatch: %', p_node USING ERRCODE = 'AS003'; END IF;
END $$;
CREATE FUNCTION resume(p_skip text[] DEFAULT '{}') RETURNS void LANGUAGE plpgsql SET search_path = work, pg_temp AS $$
DECLARE m text;
BEGIN
  SELECT string_agg(node_id || '(' || last_seq || '/' || coalesce(tail_seq::text, '모름') || ')', ', ') INTO m FROM node
    WHERE NOT node_id = ANY(p_skip) AND (tail_at > (SELECT restored_at FROM db_state) AND last_seq >= tail_seq) IS NOT TRUE;
  IF m IS NOT NULL THEN RAISE EXCEPTION 'nodes_not_resent: %', m USING ERRCODE = 'AS040'; END IF;
  PERFORM watch(); UPDATE db_state SET paused = false; INSERT INTO command_log (command, subject, note) VALUES ('resume', '-', array_to_string(p_skip, ','));
END $$;

-- 병합해도 되나. 지금 머리 커밋을 기준으로만 본다. 되면 빈 배열, 아니면 까닭들.
CREATE FUNCTION merge_blockers(p_change text, p_sha text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = work, pg_temp AS $$
  SELECT CASE WHEN c.change_id IS NULL THEN ARRAY['unknown_change'] ELSE array_remove(ARRAY[
    CASE WHEN c.merged_at IS NOT NULL THEN 'already_merged' WHEN c.closed_at IS NOT NULL THEN 'closed' END,
    CASE WHEN p_sha IS DISTINCT FROM c.head_sha THEN 'head_moved:' || c.head_sha END,
    CASE WHEN y.repo IS NULL THEN 'no_policy:' || c.repo END,
    CASE WHEN coalesce(y.ci_required, true) AND (c.ci NOT IN ('success','none') OR c.ci_sha IS DISTINCT FROM c.head_sha) THEN 'ci:' || c.ci || CASE WHEN c.ci_sha IS DISTINCT FROM c.head_sha THEN '(다른 커밋)' ELSE '' END END,
    (SELECT 'missing:' || string_agg(g, ',') FROM unnest(y.required) g                 -- 같은 시각에 엇갈린 판정이면 불통과로 본다
      -- 적은 기기의 시각으로도, DB가 받은 순서로도 마지막이 통과여야 한다. 시계가 느린 기기의 나중 불통과가 묻히지 않는다.
      WHERE (SELECT v.result FROM verdict v WHERE v.change_id = c.change_id AND v.head_sha = c.head_sha AND v.gate = g AND (v.result = 'fail' OR v.by_actor IS DISTINCT FROM c.author) ORDER BY v.at DESC, v.result LIMIT 1) IS DISTINCT FROM 'pass'
         OR (SELECT v.result FROM verdict v WHERE v.change_id = c.change_id AND v.head_sha = c.head_sha AND v.gate = g AND (v.result = 'fail' OR v.by_actor IS DISTINCT FROM c.author) ORDER BY v.received DESC LIMIT 1) IS DISTINCT FROM 'pass'),
    (SELECT 'held:' || string_agg(h.reason, ',') FROM hold h WHERE h.released_at IS NULL AND h.resource_id IN (c.change_id, 'merge:' || c.repo))
  ], NULL) END FROM (SELECT 1) one LEFT JOIN change c ON c.change_id = p_change LEFT JOIN repo_policy y ON y.repo = c.repo $$;

-- ═════════════ 감시: 이 표만 보고 판정한다
CREATE FUNCTION ep(t timestamptz) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN isfinite(t) THEN (extract(epoch FROM t) * 1000)::bigint::text ELSE '-' END $$;   -- 세션 시간대와 상관없는 회차 값
-- 묶은 알림의 회차: 날이 바뀌거나 밀린 수가 두 배가 되면 다시 알린다. 오래 막힌 한 건이 새로 밀리는 것을 가리지 않게.
CREATE FUNCTION queue_ep(t timestamptz, n bigint) RETURNS text LANGUAGE sql STABLE AS $$ SELECT to_char(t AT TIME ZONE 'Asia/Seoul', 'YYYYMMDD') || '/' || floor(log(2, n::numeric))::int $$;
CREATE FUNCTION same_or_smaller(p text, a text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT p ~ '^\d{8}/\d+$' AND a ~ '^\d{8}/\d+$' AND left(p,8) = left(a,8) AND substr(p,10)::int <= substr(a,10)::int $$;
CREATE FUNCTION problems(p_now timestamptz DEFAULT clock_timestamp()) RETURNS TABLE (rule text, subject text, episode text, notify text, since timestamptz, message text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = work, pg_temp AS $$
  WITH silent AS (SELECT node_id, coalesce(last_sync_at, registered_at) AS seen FROM node WHERE coalesce(last_sync_at, registered_at) < p_now - max_silence),
  live AS (SELECT * FROM obligation WHERE state IN ('open','claimed_done')),
  -- 기록이 안 오는 기기의 담당은 "멈춤"이 아니라 "모름"이다. 기기 알림 하나로 갈음한다.
  known AS (SELECT l.*, CASE WHEN l.state = 'claimed_done' THEN l.accept_by ELSE l.holder END AS who FROM live l
            WHERE NOT EXISTS (SELECT FROM actor a JOIN silent s USING (node_id) WHERE a.actor_id = CASE WHEN l.state = 'claimed_done' THEN l.accept_by ELSE l.holder END)),
  ready AS (SELECT * FROM known WHERE wait_decision IS NULL AND wait_ob IS NULL)
  -- 이연이가 도는 기기나 이연이 자신이 멈추면 이연이에게 알려 봐야 소용없다. 다른 기기의 감시가 회장님께 바로 알린다.
  SELECT 'node_silent', node_id, ep(seen), CASE WHEN node_id = (SELECT node_id FROM actor WHERE actor_id = 'iyen') THEN 'owner' ELSE 'iyen' END, seen, node_id || '에서 기록이 오지 않아요' FROM silent
  UNION ALL  -- 받은 글이 모델 세션에 들어가지 않음. 답할 일이 없는 잡담은 세지 않고, 받는 이마다 하나로 묶는다
  SELECT 'not_handed', m.recipient || CASE WHEN m.sender = 'owner' THEN ':owner' ELSE '' END, queue_ep(p_now, count(*)), CASE WHEN m.recipient = 'iyen' AND m.sender = 'owner' THEN 'owner' ELSE coalesce(max(a.escalate_to),'iyen') END, min(m.received_at),
    m.recipient || '이(가) 못 받은 글 ' || count(*) || '개. 가장 오래된 것: ' || (array_agg(m.msg_key ORDER BY m.received_at))[1]
    FROM (SELECT msg_key, recipient, received_at, handed_at, closed_at, CASE WHEN sender = 'owner' THEN 'owner' ELSE '-' END AS sender FROM message) m JOIN actor a ON a.actor_id = m.recipient
    WHERE m.closed_at IS NULL AND m.handed_at IS NULL AND m.received_at < p_now - interval '10 min' AND NOT EXISTS (SELECT FROM silent s WHERE s.node_id = a.node_id)
      AND (m.sender = 'owner' OR EXISTS (SELECT FROM live l WHERE l.ob_id = 'ob:reply:' || m.msg_key AND l.start_by IS NULL)) GROUP BY m.recipient, m.sender = 'owner', m.sender
  UNION ALL  -- 맡겼는데 시작 기록이 없음. 줄이 밀린 것은 담당마다 알림 하나
  SELECT 'not_started', k.who, queue_ep(p_now, count(*)), coalesce(a.escalate_to,'iyen'), min(k.start_by), k.who || ' 줄에 시작 못 한 일 ' || count(*) || '건. 가장 오래된 것: ' || (array_agg(k.title || ' (' || k.ob_id || ')' ORDER BY k.start_by))[1]
    FROM ready k JOIN actor a ON a.actor_id = k.who WHERE k.state = 'open' AND k.start_by < p_now AND k.started_at IS NULL GROUP BY k.who, a.escalate_to
  UNION ALL  -- 기한이 지남
  SELECT 'overdue', ob_id, ep(due_at) || state, k.who, k.due_at, k.who || ' 기한 지남: ' || k.title FROM ready k WHERE k.due_at < p_now
  UNION ALL  -- 기한이 지나고 30분이 더 지나도 그대로면 위로
  SELECT 'overdue_up', ob_id, ep(due_at) || state, a.escalate_to, k.due_at, k.who || ' 기한이 30분 넘게 지남: ' || k.title FROM ready k JOIN actor a ON a.actor_id = k.who
    WHERE a.escalate_to IS NOT NULL AND k.due_at < p_now - interval '30 min'
  UNION ALL  -- 기다리는 대상이 어디에도 없음
  SELECT 'wait_missing', ob_id, rev::text, 'iyen', k.opened_at, '기다리는 대상이 기록에 없어요: ' || coalesce(k.wait_decision, k.wait_ob) || ' ← ' || k.title FROM known k
    WHERE k.opened_at < p_now - interval '10 min' AND ((k.wait_decision IS NOT NULL AND NOT EXISTS (SELECT FROM decision d WHERE d.decision_id = k.wait_decision)) OR (k.wait_ob IS NOT NULL AND NOT EXISTS (SELECT FROM obligation w WHERE w.ob_id = k.wait_ob)))
  UNION ALL  -- 서로가 서로를 기다림
  SELECT 'wait_cycle', c.ob_id, '1', 'iyen', c.opened_at, '서로 기다리고 있어 아무도 못 움직여요: ' || c.title FROM live c WHERE c.wait_ob IS NOT NULL AND EXISTS (
    WITH RECURSIVE w(id, n) AS (SELECT c.wait_ob, 1 UNION ALL SELECT o.wait_ob, n + 1 FROM w JOIN live o ON o.ob_id = w.id WHERE o.wait_ob IS NOT NULL AND n < 30 AND w.id <> c.ob_id) SELECT FROM w WHERE id = c.ob_id)
  UNION ALL  -- 다른 일을 기다리며 기한을 하루 넘김(서로 기다리는 고리도 여기서 드러난다)
  SELECT 'wait_overdue', ob_id, ep(due_at), 'iyen', k.due_at, '하루 넘게 다른 일을 기다려요: ' || k.title || ' ← ' || k.wait_ob FROM known k WHERE k.wait_ob IS NOT NULL AND k.due_at < p_now - interval '1 day'
  UNION ALL  -- 답을 기다리는 일이 기한을 하루 넘김. 질문 하나에 알림 하나로 묶고, 여쭌 이연이에게만 알린다
  SELECT 'wait_overdue', d.decision_id, '1', 'iyen', min(l.due_at), '답을 기다리다 기한을 하루 넘긴 일 ' || count(*) || '건: ' || d.title || ' (' || d.decision_id || '). 가장 오래된 것: ' || (array_agg(l.title || ' (' || l.ob_id || ')' ORDER BY l.due_at))[1]
    FROM live l JOIN decision d ON d.decision_id = l.wait_decision WHERE l.due_at < p_now - interval '1 day' GROUP BY d.decision_id, d.title
  UNION ALL  -- 실행이 끝났는데 일은 열려 있고 이어받은 실행이 없음
  SELECT 'run_ended_open', r.run_id, '1', 'iyen', r.ended_at, r.run_id || ' 이(가) ' || r.outcome || '(으)로 끝났는데 일이 열려 있어요: ' || o.title FROM run r JOIN live o ON o.ob_id = r.ob_id
    WHERE r.ended_at < p_now - interval '1 min' AND r.outcome <> 'handed' AND o.state = 'open' AND NOT EXISTS (SELECT FROM run n WHERE n.ob_id = r.ob_id AND n.started_at > r.started_at)
  UNION ALL  -- 넘기고 끝났는데(handed) 10분 동안 새 실행도 담당 변경도 없음
  SELECT 'run_handed_open', r.run_id, '1', 'iyen', r.ended_at, r.run_id || ' 이(가) 넘기고 끝났는데 10분 넘게 이어받은 이가 없어요: ' || o.title FROM run r JOIN live o ON o.ob_id = r.ob_id
    WHERE r.ended_at < p_now - interval '10 min' AND r.outcome = 'handed' AND o.state = 'open' AND NOT EXISTS (SELECT FROM run n WHERE n.ob_id = r.ob_id AND n.started_at > r.started_at)
      AND NOT EXISTS (SELECT FROM event e JOIN event_result x USING (event_id) WHERE e.subject = r.ob_id AND e.kind = 'ob.change' AND e.body->>'holder' IS NOT NULL AND e.occurred_at >= r.ended_at AND x.result = 'applied')
  UNION ALL  -- 늘 떠 있어야 하는 것이 끝난 채로 새 실행이 없음
  SELECT 'service_down', r.service, r.run_id, CASE WHEN r.actor_id = 'iyen' THEN 'owner' ELSE 'iyen' END, r.ended_at, r.service || ' 이(가) 꺼진 채예요 (' || r.outcome || ')' FROM run r
    WHERE r.service IS NOT NULL AND r.ended_at < p_now - interval '2 min' AND r.outcome <> 'retired' AND NOT EXISTS (SELECT FROM run n WHERE n.service = r.service AND n.started_at > r.started_at)
  UNION ALL  -- 도는 줄 아는데 살아 있다는 신호가 없음
  SELECT 'run_silent', r.run_id, ep(r.last_seen_at), CASE WHEN r.service IS NOT NULL AND r.actor_id = 'iyen' THEN 'owner' ELSE 'iyen' END, r.last_seen_at, r.run_id || ' 살아 있다는 신호가 끊겼어요' FROM run r
    WHERE r.ended_at IS NULL AND r.last_seen_at < p_now - r.max_silence AND NOT EXISTS (SELECT FROM silent s WHERE s.node_id = r.node_id)
  UNION ALL  -- 살아 있는데 진전이 없음. 첫 진전이 나오기 전이면 시작한 때부터 센다
  SELECT 'run_no_progress', r.run_id, ep(coalesce(r.progress_at, r.started_at)), 'iyen', coalesce(r.progress_at, r.started_at), r.run_id || ' 켜져 있는데 20분 넘게 새 결과가 없어요' FROM run r
    WHERE r.ended_at IS NULL AND r.kind IN ('lane','turn','worker') AND r.last_seen_at >= p_now - r.max_silence AND greatest(r.progress_at, r.started_at, r.quiet_until) < p_now - interval '20 min'
  UNION ALL  -- 자리를 한 시간 넘게 쥐고 있음. 뒤에 줄이 있는지와 상관없이 본다
  SELECT 'lease_long', resource_id, token::text, 'iyen', taken_at, resource_id || ' 을(를) ' || run_id || ' 이(가) 한 시간 넘게 쓰고 있어요' FROM resource WHERE run_id IS NOT NULL AND until > p_now AND taken_at < p_now - interval '1 hour'
  UNION ALL  -- 예약 작업이 안 돌았거나 실패함
  SELECT 'schedule_missed', schedule_id, ep(next_due_at), holder, next_due_at, title || ' 이(가) 제때 돌지 않았어요' FROM schedule s
    WHERE disabled_at IS NULL AND next_due_at + grace < p_now AND NOT EXISTS (SELECT FROM silent x WHERE x.node_id = s.node_id)
  UNION ALL  -- 다시 성공할 때까지 알림 하나
  SELECT 'schedule_failed', schedule_id, ep(last_ok_at), holder, last_bad_at, title || ' 실패: ' || coalesce(last_detail,'') FROM schedule WHERE disabled_at IS NULL AND last_bad_at > coalesce(last_ok_at, '-infinity')
  UNION ALL  -- 보냈는지, 됐는지 모름
  SELECT 'effect_unknown', effect_id, ep(intended_at), by_actor, intended_at, kind || ' 결과를 모르는 채예요: ' || target FROM effect WHERE settled_at IS NULL AND intended_at < p_now - interval '2 min'
  UNION ALL
  SELECT 'effect_failed', effect_id, ep(settled_at), by_actor, settled_at, kind || ' 보내지 못했어요: ' || target FROM effect e WHERE result = 'failed'
  UNION ALL  -- 여쭌 글이 정할 사람에게 나간 기록이 없음
  SELECT 'decision_not_sent', decision_id, '1', asked_by, asked_at, '회장님께 나간 글이 없어요: ' || title FROM decision d
    WHERE answered_at IS NULL AND withdrawn_at IS NULL AND asked_at < p_now - interval '5 min' AND NOT EXISTS (SELECT FROM effect f WHERE f.ob_id = d.decision_id AND f.kind IN ('slack_post','telegram') AND f.recipient = d.decider AND f.result = 'confirmed')
  UNION ALL  -- 답은 왔는데 그 결정에 따른 일도, "할 일 없음"이라는 기록도 없음
  SELECT 'decision_unapplied', decision_id, revision::text, asked_by, answered_at, '답이 왔는데 적용할 일이 없어요: ' || title FROM decision d
    WHERE answered_at < p_now - interval '10 min' AND applied_at IS NULL AND NOT EXISTS (SELECT FROM obligation o WHERE o.decision_id = d.decision_id AND o.state <> 'cancelled' AND o.decision_rev = d.revision)
  UNION ALL  -- 움직이는 티켓인데 맡은 일이 없음
  SELECT 'ticket_without_next', t.ticket, t.state || ep(t.updated_at), 'iyen', t.updated_at, t.ticket || ' ' || t.state || '인데 다음 담당이 없어요' FROM ticket t
    WHERE t.state IN ('Ready','In Progress','검수') AND t.updated_at < p_now - interval '10 min' AND NOT EXISTS (SELECT FROM live l WHERE l.ticket = t.ticket)
  UNION ALL  -- 병합 조건이 다 찼는데 병합할 일이 없음
  SELECT 'ready_to_merge', c.change_id, c.head_sha, 'iyen', c.head_at, c.change_id || ' 병합해도 되는데 맡은 이가 없어요' FROM change c
    WHERE c.merged_at IS NULL AND c.closed_at IS NULL AND merge_blockers(c.change_id, c.head_sha) = '{}' AND NOT EXISTS (SELECT FROM live l WHERE l.kind = 'merge' AND l.source_ref = c.change_id)
  UNION ALL  -- 검사가 시작을 안 했거나 끝나지 않음
  SELECT 'ci_stuck', c.change_id, c.head_sha, 'iyen', c.head_at, c.change_id || ' 검사가 40분 넘게 끝나지 않아요' FROM change c LEFT JOIN repo_policy y USING (repo) WHERE c.merged_at IS NULL AND c.closed_at IS NULL AND coalesce(y.ci_required, true) AND c.ci = 'pending' AND c.head_at < p_now - interval '40 min'
  UNION ALL  -- 기록끼리 어긋남
  SELECT 'record_' || r.result, e.event_key, '1', 'iyen', r.at, e.kind || ' ' || e.subject || ' 반영 안 됨: ' || coalesce(r.detail,'') FROM event_result r JOIN event e USING (event_id)
    WHERE r.resolved_at IS NULL AND (r.result IN ('conflict','invalid') OR (r.result = 'parked' AND r.at < p_now - interval '5 min'))
  UNION ALL  -- 번호가 비어 있음: 이 기기의 기록이 덜 왔다
  SELECT 'record_gap', n.node_id, n.last_seq::text, 'iyen', min(e.recorded_at), n.node_id || ' 기록 ' || (n.last_seq + 1) || '번이 오지 않았어요' FROM node n JOIN event e ON e.node_id = n.node_id AND e.node_seq > n.last_seq
    GROUP BY n.node_id, n.last_seq HAVING min(e.recorded_at) < p_now - interval '5 min'
  UNION ALL
  SELECT 'key_clash', event_key, id::text, 'iyen', at, '같은 키로 다른 내용이 왔어요: ' || event_key FROM event_key_clash WHERE resolved_at IS NULL
$$;

-- 1분마다. 스스로 고칠 것은 고치고, 새 문제는 알림으로 만들고, 사라진 문제는 닫는다. 열린 알림 수를 돌려준다.
CREATE FUNCTION watch(p_now timestamptz DEFAULT clock_timestamp()) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
BEGIN
  p_now := clock(p_now);
  PERFORM pg_advisory_xact_lock(hashtext('work.watch'));   -- 감시가 두 곳에서 돌아도 판정은 한 줄로
  PERFORM heal();
  WITH p AS MATERIALIZED (SELECT q.rule, q.subject, coalesce(q.episode,'-') AS episode,
      CASE WHEN a.kind IN ('owner','lead','role_bot') THEN q.notify ELSE 'iyen' END AS notify, coalesce(q.message, q.rule) AS message     -- 받을 수 없는 이(프로그램, 바깥 봇, 모르는 이름)면 이연이에게
    FROM problems(p_now) q LEFT JOIN actor a ON a.actor_id = q.notify),
  gone AS (UPDATE alert a SET cleared_at = p_now WHERE cleared_at IS NULL AND NOT EXISTS (SELECT FROM p WHERE (p.rule, p.subject) = (a.rule, a.subject) AND (p.episode = a.episode OR same_or_smaller(p.episode, a.episode))) RETURNING alert_id)
  INSERT INTO alert (rule, subject, episode, notify, message, raised_at) SELECT p.rule, p.subject, p.episode, p.notify, p.message, p_now FROM p
    WHERE NOT EXISTS (SELECT FROM alert a WHERE a.cleared_at IS NULL AND (p.rule, p.subject) = (a.rule, a.subject) AND same_or_smaller(p.episode, a.episode)) ON CONFLICT DO NOTHING;   -- 줄이 줄었다고 새로 알리지 않는다
  RETURN (SELECT count(*) FROM alert WHERE cleared_at IS NULL);
END $$;
-- 보낼 알림을 2분 동안 맡는다. 다른 감시는 같은 것을 받지 못한다. 보내다 죽으면 2분 뒤 다른 곳이 맡되, 먼저 eff:alert:<번호> 영수증을 찾는다.
CREATE FUNCTION alert_take(p_sender text, p_limit int DEFAULT 20, p_now timestamptz DEFAULT clock_timestamp()) RETURNS SETOF alert
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
BEGIN
  p_now := clock(p_now); IF (SELECT paused FROM db_state) THEN RETURN; END IF;      -- 되살리는 중에는 옛 알림을 보내지 않는다
  RETURN QUERY UPDATE alert SET send_by = p_sender, send_until = p_now + interval '2 min' WHERE alert_id IN (SELECT alert_id FROM alert WHERE cleared_at IS NULL AND delivered_at IS NULL AND (send_until IS NULL OR send_until < p_now)
    ORDER BY (notify = 'owner') DESC, raised_at, alert_id LIMIT p_limit FOR UPDATE SKIP LOCKED) RETURNING *;
END $$;
-- 영수증을 적는다. ok = 맡은 시간 안에 보냄. late = 그사이 풀렸거나 시간이 지남(영수증은 남기고, 다른 곳이 또 보냈을 수 있다). refused = 맡은 적 없음, 영수증 없음.
CREATE FUNCTION alert_sent(p_alert bigint, p_sender text, p_ref text, p_now timestamptz DEFAULT clock_timestamp()) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
BEGIN
  p_now := clock(p_now); IF coalesce(p_ref,'') !~ '\S' THEN RETURN 'refused'; END IF;
  UPDATE alert SET delivered_at = p_now, delivered_ref = p_ref WHERE alert_id = p_alert AND send_by = p_sender AND send_until > p_now AND delivered_at IS NULL AND cleared_at IS NULL;
  IF FOUND THEN RETURN 'ok'; END IF;
  UPDATE alert SET late_ref = p_ref WHERE alert_id = p_alert AND send_by = p_sender AND delivered_at IS NULL; RETURN CASE WHEN FOUND THEN 'late' ELSE 'refused' END;
END $$;

-- ═════════════ 읽기: 누가 무엇을 들고 있나
CREATE VIEW v_open AS
  SELECT ob_id, kind, title, ticket, CASE WHEN state = 'claimed_done' THEN accept_by ELSE holder END AS who, state, due_at, coalesce(wait_decision, wait_ob) AS waits_for, claimed_run, root_id, rev, epoch, report_to, source_ref
  FROM obligation WHERE state IN ('open','claimed_done') ORDER BY due_at;
CREATE VIEW v_decisions AS SELECT d.*, (SELECT count(*) FROM obligation o WHERE o.wait_decision = d.decision_id AND o.state IN ('open','claimed_done')) AS blocks FROM decision d WHERE answered_at IS NULL AND withdrawn_at IS NULL;

-- ═════════════ hc 창 관측 (IYEN-410). 사실 장부(event)를 거치지 않는 지금 상태이고, 각 기기의 workd가 observe()로만 적는다.
CREATE TABLE IF NOT EXISTS work.window_scan (   -- 기기마다 한 줄: 마지막으로 물어본 때와 성공한 때
  node_id text PRIMARY KEY REFERENCES work.node,
  tried_at timestamptz NOT NULL, ok_at timestamptz,
  error text CHECK (error IN ('hc_unavailable','timeout','bad_response')),
  failed jsonb                                  -- 마지막 성공 때 읽지 못한 창: {주소: 이유}
);
CREATE TABLE IF NOT EXISTS work.window (        -- 창의 한 회차. born_ms = 0은 닫힌 뒤에야 알게 된 창(본 적 없음)
  window_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id text NOT NULL REFERENCES work.node, address text NOT NULL CHECK (address ~ '^t[0-9a-z]+$'), born_ms bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('working','stopped','gone','unknown')),   -- 마지막으로 성공한 관측
  reason text CHECK (reason IN ('hc_unavailable','timeout','bad_response','no_report')),
  observed_at timestamptz, tried_at timestamptz NOT NULL, gone_at timestamptz,
  run_ids text[] NOT NULL DEFAULT '{}',         -- 창의 work.run 라벨에 적힌 실행
  UNIQUE (node_id, address, born_ms)
);

-- 지금 볼 실행: 끝나지 않은 것 모두, 그런 것이 없는 열린 업무는 가장 최근에 끝난 것 하나.
CREATE OR REPLACE VIEW work.v_current_run AS
  SELECT run_id, ob_id FROM work.run WHERE ended_at IS NULL
  UNION ALL
  (SELECT DISTINCT ON (r.ob_id) r.run_id, r.ob_id FROM work.run r JOIN work.obligation o ON o.ob_id = r.ob_id AND o.state IN ('open','claimed_done')
   WHERE NOT EXISTS (SELECT FROM work.run x WHERE x.ob_id = r.ob_id AND x.ended_at IS NULL) ORDER BY r.ob_id, r.started_at DESC, r.run_id DESC);

-- 실행과 이어질 수 있는 창: 주소가 같고 실행 시작 뒤 60초보다 늦게 생기지 않았거나, 라벨에 실행이 적힌 창.
CREATE OR REPLACE VIEW work.v_window_candidate AS
  SELECT r.run_id, w.window_id FROM work.run r JOIN work.window w
    ON r.address = w.node_id || '/' || w.address AND w.born_ms <= extract(epoch FROM r.started_at + interval '60 seconds') * 1000
  UNION
  SELECT r.run_id, w.window_id FROM work.window w CROSS JOIN LATERAL unnest(w.run_ids) u(run_id) JOIN work.run r ON r.run_id = u.run_id;

-- 실행마다 연결 하나. 살아 있는 창이 둘 이상이면 고르지 않는다. IYEN-365가 보내는 window_id, window_link도 이것이다.
CREATE OR REPLACE VIEW work.v_window_link AS
  SELECT r.run_id, CASE WHEN x.live >= 2 THEN NULL ELSE x.window_id END AS window_id,
    CASE WHEN x.live >= 2 THEN 'ambiguous' WHEN x.window_id IS NOT NULL THEN 'linked' WHEN r.address ~ '^[a-z0-9-]+/t[0-9a-z]+$' THEN 'unresolved' ELSE 'none' END AS window_link
  FROM work.run r LEFT JOIN (
    SELECT c.run_id, w.window_id, count(*) FILTER (WHERE w.state <> 'gone') OVER (PARTITION BY c.run_id) AS live,
      row_number() OVER (PARTITION BY c.run_id ORDER BY (w.state = 'gone'), w.born_ms DESC, w.observed_at DESC, w.window_id) AS n
    FROM work.v_window_candidate c JOIN work.window w ON w.window_id = c.window_id
  ) x ON x.run_id = r.run_id AND x.n = 1;

-- p_scan: {age_ms, error, windows: [{address, born_ms, status, run_ids} | {address, bad: true}]}. windows는 살아 있는 창 전부다.
-- 관측 시각은 DB 시계에서 age_ms(hc를 부른 뒤 지난 시간)를 뺀 값이라 기기 시계에 흔들리지 않는다.
CREATE OR REPLACE FUNCTION work.observe(p_node text, p_scan jsonb, p_now timestamptz DEFAULT clock_timestamp()) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = work, pg_temp AS $$
DECLARE v_at timestamptz; err text := p_scan->>'error'; x jsonb; ids text[]; addr text; born bigint; st text;
BEGIN
  p_now := clock(p_now);
  PERFORM 1 FROM node WHERE node_id = p_node AND (is_super() OR db_role = session_user);
  IF NOT FOUND THEN RAISE EXCEPTION 'node_mismatch: %', p_node USING ERRCODE = 'AS003'; END IF;
  v_at := p_now - make_interval(secs => greatest(coalesce((p_scan->>'age_ms')::numeric, 0), 0)::double precision / 1000);
  PERFORM pg_advisory_xact_lock(hashtextextended('window:' || p_node, 0));
  IF EXISTS (SELECT FROM window_scan WHERE node_id = p_node AND tried_at > v_at) THEN RETURN; END IF;   -- 늦게 온 옛 관측
  INSERT INTO window_scan AS s (node_id, tried_at, ok_at, error) VALUES (p_node, v_at, CASE WHEN err IS NULL THEN v_at END, err)
  ON CONFLICT (node_id) DO UPDATE SET tried_at = excluded.tried_at, ok_at = coalesce(excluded.ok_at, s.ok_at), error = excluded.error, failed = NULL;
  IF err IS NOT NULL THEN
    UPDATE work.window SET reason = err, tried_at = v_at WHERE node_id = p_node;
    RETURN;
  END IF;
  IF jsonb_typeof(p_scan->'windows') IS DISTINCT FROM 'array' THEN PERFORM bad('windows_required'); END IF;
  -- 처음부터 못 읽은 창은 window 행이 없으므로 이유를 여기에 남긴다.
  UPDATE window_scan SET failed = (SELECT jsonb_object_agg(y->>'address', coalesce(y->>'error', 'bad_response'))
    FROM jsonb_array_elements(p_scan->'windows') y WHERE (y->>'bad')::boolean AND y->>'address' IS NOT NULL) WHERE node_id = p_node;
  FOR x IN SELECT * FROM jsonb_array_elements(p_scan->'windows') LOOP
    addr := x->>'address';
    CONTINUE WHEN addr IS NULL OR addr !~ '^t[0-9a-z]+$';
    IF (x->>'bad')::boolean IS TRUE OR coalesce(x->>'born_ms', '') !~ '^[0-9]{1,15}$' THEN
      UPDATE work.window SET reason = coalesce(x->>'error', 'bad_response'), tried_at = v_at WHERE node_id = p_node AND address = addr AND state <> 'gone';
      CONTINUE;
    END IF;
    born := (x->>'born_ms')::bigint;
    ids := ARRAY(SELECT DISTINCT v FROM jsonb_array_elements_text(coalesce(x->'run_ids', '[]')) v WHERE v ~ '^run:' ORDER BY v);
    st := CASE WHEN x->>'status' IS NULL THEN 'unknown' WHEN x->>'status' = 'working' THEN 'working' ELSE 'stopped' END;
    -- 상태를 보고하지 않고 실행과도 상관없는 셸은 적지 않는다.
    CONTINUE WHEN x->>'status' IS NULL AND cardinality(ids) = 0
      AND NOT EXISTS (SELECT FROM work.window WHERE node_id = p_node AND address = addr AND born_ms = born)
      AND NOT EXISTS (SELECT FROM run r JOIN v_current_run c USING (run_id) WHERE r.address = p_node || '/' || addr);
    INSERT INTO work.window AS w (node_id, address, born_ms, state, reason, observed_at, tried_at, run_ids)
    VALUES (p_node, addr, born, st, CASE WHEN x->>'status' IS NULL THEN 'no_report' END, v_at, v_at, ids)
    ON CONFLICT (node_id, address, born_ms) DO UPDATE SET state = excluded.state, reason = excluded.reason, observed_at = v_at, tried_at = v_at, gone_at = NULL,
      -- 라벨에서 빠진 실행은 아직 볼 것이거나 끝난 지 하루가 안 됐으면 남긴다.
      run_ids = ARRAY(SELECT v FROM unnest(excluded.run_ids) v UNION
        SELECT v FROM unnest(w.run_ids) v WHERE EXISTS (SELECT FROM v_current_run c WHERE c.run_id = v) OR NOT EXISTS (SELECT FROM run r WHERE r.run_id = v AND r.ended_at < v_at - interval '24 hours') ORDER BY 1);
  END LOOP;
  -- 목록에 없는 창(같은 주소의 다른 회차 포함)은 없는 창이다.
  UPDATE work.window w SET state = 'gone', reason = NULL, observed_at = v_at, tried_at = v_at, gone_at = coalesce(w.gone_at, v_at)
  WHERE w.node_id = p_node AND NOT EXISTS (SELECT FROM jsonb_array_elements(p_scan->'windows') y
    WHERE y->>'address' = w.address AND ((y->>'bad')::boolean IS TRUE OR y->>'born_ms' = w.born_ms::text OR coalesce(y->>'born_ms', '') !~ '^[0-9]{1,15}$'));
  -- 한 번도 보지 못하고 닫힌 레인 창.
  INSERT INTO work.window (node_id, address, born_ms, state, observed_at, tried_at, gone_at)
  SELECT DISTINCT p_node, split_part(r.address, '/', 2), 0, 'gone', v_at, v_at, v_at FROM run r JOIN v_current_run c USING (run_id)
  WHERE r.address ~ '^[a-z0-9-]+/t[0-9a-z]+$' AND split_part(r.address, '/', 1) = p_node AND r.started_at < v_at - interval '60 seconds'
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(p_scan->'windows') y WHERE y->>'address' = split_part(r.address, '/', 2))
    AND NOT EXISTS (SELECT FROM v_window_candidate k WHERE k.run_id = r.run_id)
  ON CONFLICT (node_id, address, born_ms) DO NOTHING;
  DELETE FROM work.window w WHERE w.node_id = p_node AND w.state = 'gone' AND w.gone_at < v_at - interval '24 hours'
    AND NOT EXISTS (SELECT FROM v_window_candidate k JOIN v_current_run c USING (run_id) WHERE k.window_id = w.window_id);
END $$;

-- work 한 표와 360이 함께 쓰는 조회. 업무·실행마다 한 줄, 어느 쪽에도 안 이어진 창은 따로 한 줄. 아무것도 바꾸지 않는다.
-- window_state: 마지막 시도가 성공했고 180초 안이면 그 값, 아니면 unknown. prev_state는 300초까지만 보인다.
CREATE OR REPLACE FUNCTION work.sessions(p_now timestamptz DEFAULT clock_timestamp()) RETURNS TABLE (
  ob_id text, kind text, title text, holder text, ob_state text, due_at timestamptz, source_ref text, waits text[],
  run_id text, run_live boolean, window_id uuid, node_id text, address text, window_link text, window_state text, reason text, prev_state text,
  observed_at timestamptz, watched boolean, shared int, priority int)
LANGUAGE sql STABLE SET search_path = work, pg_temp AS $$
  WITH pair AS (
    SELECT o.ob_id, c.run_id FROM obligation o LEFT JOIN v_current_run c ON c.ob_id = o.ob_id WHERE o.state IN ('open','claimed_done')
    UNION ALL
    SELECT NULL, c.run_id FROM v_current_run c JOIN v_window_link l USING (run_id)
    WHERE l.window_link <> 'none' AND NOT EXISTS (SELECT FROM obligation o WHERE o.ob_id = c.ob_id AND o.state IN ('open','claimed_done'))
  ), linked AS (
    SELECT p.ob_id, p.run_id, l.window_link, l.window_id, r.run_id IS NOT NULL AND r.ended_at IS NULL AS run_live, r.quiet_until,
      CASE WHEN r.address ~ '^[a-z0-9-]+/t[0-9a-z]+$' THEN r.address END AS at_address
    FROM pair p LEFT JOIN run r ON r.run_id = p.run_id LEFT JOIN v_window_link l ON l.run_id = p.run_id
    UNION ALL
    SELECT NULL, NULL, NULL, w.window_id, NULL, NULL, NULL FROM work.window w
    WHERE NOT EXISTS (SELECT FROM pair p JOIN v_window_candidate k ON k.run_id = p.run_id WHERE k.window_id = w.window_id)
  ), seen AS (
    SELECT x.*, o.kind, o.title, o.holder, o.state AS ob_state, o.due_at, o.source_ref,
      array_remove(ARRAY[CASE WHEN o.wait_decision IS NOT NULL THEN 'decision' END, CASE WHEN o.wait_ob IS NOT NULL THEN 'ob' END,
        CASE WHEN x.quiet_until > p_now THEN 'quiet' END,
        CASE WHEN EXISTS (SELECT FROM change h WHERE h.ticket = o.ticket AND h.ci = 'pending' AND h.merged_at IS NULL AND h.closed_at IS NULL) THEN 'ci' END], NULL) AS waits,
      coalesce(w.node_id, split_part(x.at_address, '/', 1)) AS node_id, coalesce(w.address, split_part(x.at_address, '/', 2)) AS address,
      w.state AS last_state, w.observed_at,
      -- 이어야 할 창을 못 찾았는데 그 기기나 그 창의 조회가 실패했다면 그것이 이유다.
      CASE WHEN x.window_link = 'unresolved' THEN (SELECT coalesce(s.error, s.failed->>split_part(x.at_address, '/', 2)) FROM window_scan s WHERE s.node_id = split_part(x.at_address, '/', 1)) ELSE w.reason END AS reason, coalesce(w.reason IS NULL AND w.observed_at >= p_now - interval '180 seconds', false) AS fresh
    FROM linked x LEFT JOIN obligation o ON o.ob_id = x.ob_id LEFT JOIN work.window w ON w.window_id = x.window_id
  ), judged AS (
    SELECT s.*, CASE WHEN s.window_id IS NOT NULL THEN CASE WHEN s.fresh THEN s.last_state ELSE 'unknown' END WHEN s.window_link = 'unresolved' THEN 'unknown' END AS window_state,
      CASE WHEN NOT s.fresh AND s.last_state <> 'unknown' AND s.observed_at >= p_now - interval '300 seconds' THEN s.last_state END AS prev_state
    FROM seen s
  )
  SELECT j.ob_id, j.kind, j.title, j.holder, j.ob_state, j.due_at, j.source_ref, j.waits, j.run_id, j.run_live, j.window_id, j.node_id, j.address,
    j.window_link, j.window_state, j.reason, j.prev_state, j.observed_at,
    j.node_id IS NULL OR EXISTS (SELECT FROM window_scan s WHERE s.node_id = j.node_id),
    CASE WHEN j.window_id IS NULL OR j.run_id IS NULL THEN 0 ELSE count(j.run_id) OVER (PARTITION BY j.window_id)::int END,
    CASE WHEN j.due_at < p_now THEN 1
      WHEN j.window_state = 'gone' AND (j.ob_id IS NOT NULL OR j.run_live) THEN 2
      WHEN j.window_state = 'stopped' AND (j.ob_id IS NOT NULL OR j.run_live) AND cardinality(j.waits) = 0 THEN 3
      ELSE 4 END
  FROM judged j ORDER BY 21, j.due_at NULLS LAST, j.node_id, j.address, j.ob_id, j.run_id
$$;

-- ═════════════ 권한: 표는 읽기만, 쓰기는 함수로만
REVOKE ALL ON ALL TABLES IN SCHEMA work FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA work FROM PUBLIC;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'work_node')  THEN CREATE ROLE work_node  NOLOGIN; END IF;  -- 기기의 로컬 장부, 명령
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'work_lead')  THEN CREATE ROLE work_lead  NOLOGIN; END IF;  -- 어긋난 기록을 닫는 이연이
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'work_watch') THEN CREATE ROLE work_watch NOLOGIN; END IF;  -- 감시
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'work_read')  THEN CREATE ROLE work_read  NOLOGIN; END IF;  -- 현황판
END $$;
GRANT USAGE ON SCHEMA work TO work_node, work_lead, work_watch, work_read;
-- 이벤트 본문은 현황판에 주지 않는다.
GRANT SELECT ON message, obligation, run, decision, schedule, resource, hold, repo_policy, change, verdict, ticket, effect, alert, node, actor, v_open, v_decisions TO work_node, work_watch, work_read;
GRANT SELECT ON event, event_result, event_key_clash TO work_watch, work_lead;
GRANT EXECUTE ON FUNCTION sync(text, jsonb, timestamptz), beat(text, jsonb, timestamptz), claim(text, text, interval, timestamptz), lease_take(text, text, text, text, interval, timestamptz),
  final_check(text, bigint, text, text, timestamptz, text), lease_release(text, bigint), merge_blockers(text, text), declare_tail(text, bigint) TO work_node;
GRANT EXECUTE ON FUNCTION resolve_record(text, text) TO work_lead;
GRANT EXECUTE ON FUNCTION problems(timestamptz), watch(timestamptz), alert_take(text, int, timestamptz), alert_sent(bigint, text, text, timestamptz) TO work_watch;
GRANT SELECT ON work.window_scan, work.window, work.v_current_run, work.v_window_candidate, work.v_window_link TO work_node, work_watch, work_read;
GRANT EXECUTE ON FUNCTION work.observe(text, jsonb, timestamptz) TO work_node;
GRANT EXECUTE ON FUNCTION work.sessions(timestamptz) TO work_node, work_watch, work_read;
