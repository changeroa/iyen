-- PR 사본과 판정을 실제로 적기 시작하면서 고친 것(IYEN-353 기준 10): 만든 이가 적은 통과는 세지 않고, 해당 검사가 없는 PR(ci = 'none')은
-- CI로 막지 않고, '마지막으로 확정된 배포'는 기기 시계가 아니라 DB에 반영된 순서로 고른다. 기록은 그대로고 다시 돌려도 같다.
-- 새로 설치할 때는 필요 없다. 적용 순서는 README 8절.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = work;

ALTER TABLE change ADD COLUMN IF NOT EXISTS author text;
ALTER TABLE effect ADD COLUMN IF NOT EXISTS settled_no bigint;
CREATE SEQUENCE IF NOT EXISTS effect_settled;
GRANT SELECT ON repo_policy TO work_node, work_watch, work_read;

CREATE OR REPLACE FUNCTION fields(k text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT CASE k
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

CREATE OR REPLACE FUNCTION apply_event(e work.event) RETURNS text LANGUAGE plpgsql AS $$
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

CREATE OR REPLACE FUNCTION problems(p_now timestamptz DEFAULT clock_timestamp()) RETURNS TABLE (rule text, subject text, episode text, notify text, since timestamptz, message text)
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

CREATE OR REPLACE FUNCTION merge_blockers(p_change text, p_sha text) RETURNS text[]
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
COMMIT;
