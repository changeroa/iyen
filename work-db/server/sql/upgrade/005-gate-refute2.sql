-- IYEN-353 second refutation: derived legacy deploy repair, independent reviews.
-- Apply 001..004 first. Failure rolls the entire transaction back; reconcile reported IDs while gate stays OFF.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = work;
LOCK TABLE effect, event, event_result IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE gate_effect_map ON COMMIT DROP AS
SELECT f.effect_id, f.target, d.resource_id AS normalized
FROM effect f LEFT JOIN deploy_target d ON
  f.effect_id ~ '^eff:deploy:.+:[0-9a-f]{40}(:[0-9]+)?$'
  AND d.resource_id = 'deploy:' || substring(f.effect_id FROM '^eff:deploy:(.+):[0-9a-f]{40}(:[0-9]+)?$')
WHERE f.kind = 'deploy';
DO $$ DECLARE bad text; BEGIN
  SELECT string_agg(effect_id, ', ' ORDER BY effect_id) INTO bad FROM gate_effect_map
    WHERE normalized IS NULL OR target NOT IN (normalized, substr(normalized, 8));
  IF bad IS NOT NULL THEN RAISE EXCEPTION '005 unmappable/ambiguous deploy targets: %', bad; END IF;
END $$;
UPDATE effect f SET target = m.normalized FROM gate_effect_map m WHERE f.effect_id = m.effect_id AND f.target IS DISTINCT FROM m.normalized;

-- Identify evidence for the current state, not its relative application order.
-- Old sync stored its batch start in event_result.at, while retry_parked stored
-- clock_timestamp(). Thus neither at nor event_id proves settlement order.
CREATE TEMP TABLE gate_settlement ON COMMIT DROP AS
SELECT f.effect_id, f.target, f.settled_no, e.event_id
FROM effect f JOIN event e ON e.subject = f.effect_id AND e.kind = 'effect.settled'
JOIN event_result r USING (event_id)
WHERE f.kind = 'deploy' AND f.result = 'confirmed'
  AND r.result = 'applied' AND e.body->>'result' = f.result
  AND e.occurred_at = f.settled_at AND (e.body->>'ref') IS NOT DISTINCT FROM f.ref;
DO $$ DECLARE bad text; BEGIN
  SELECT string_agg(f.effect_id, ', ' ORDER BY f.effect_id) INTO bad FROM effect f
    WHERE f.kind = 'deploy' AND f.result = 'confirmed'
      AND (SELECT count(*) FROM gate_settlement s WHERE s.effect_id = f.effect_id) <> 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION '005 unrecoverable settlement evidence: %', bad; END IF;
  -- Without a persisted number, any second confirmed effect on the same target
  -- needs an ordering proof the old schema did not retain. Even distinct times,
  -- one node, or a mixture of numbered and legacy rows cannot supply that proof.
  SELECT string_agg(format('%s target=%s event=%s settled_no=%s', s.effect_id,
      s.target, s.event_id, coalesce(s.settled_no::text, 'NULL')), '; ' ORDER BY s.target, s.effect_id)
    INTO bad FROM gate_settlement s
    WHERE s.target IN (SELECT target FROM gate_settlement GROUP BY target
      HAVING count(*) > 1 AND bool_or(settled_no IS NULL));
  IF bad IS NOT NULL THEN RAISE EXCEPTION '005 ambiguous legacy deployment order: %. Keep gate OFF; reconcile against deployment evidence before retrying.', bad; END IF;
END $$;
-- Each remaining legacy target has only one confirmed effect: no relative
-- order to reconstruct. IDs allocate numbers across unrelated targets only.
-- Existing modern settled_no values and their relative order stay untouched.
WITH ranked AS (SELECT effect_id, row_number() OVER (ORDER BY effect_id) AS n, count(*) OVER () AS total FROM gate_settlement WHERE settled_no IS NULL),
base AS (SELECT least(coalesce(min(settled_no), 1), 1) AS first FROM effect WHERE settled_no IS NOT NULL)
UPDATE effect f SET settled_no = base.first - ranked.total - 1 + ranked.n FROM ranked, base WHERE f.effect_id = ranked.effect_id;
SELECT setval('work.effect_settled', greatest((SELECT last_value FROM work.effect_settled), coalesce((SELECT max(settled_no) FROM effect), 1)), true);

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
    IF b->>'result' = 'pass' AND ak = 'program' THEN RETURN 'conflict:program_verdict'; END IF;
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

-- Existing reviewer permissions; both the client clock and DB receipt order must conclude pass.
CREATE OR REPLACE FUNCTION review_pass(p_change text, p_sha text, p_gate text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = work, pg_temp AS $$
  SELECT c.author IS NOT NULL AND p_sha = c.head_sha AND
    (SELECT v.result FROM verdict v JOIN actor a ON a.actor_id = v.by_actor
      WHERE v.change_id = c.change_id AND v.head_sha = p_sha AND v.gate = p_gate
        AND (v.result = 'fail' OR (a.kind <> 'program' AND v.by_actor <> c.author)) ORDER BY v.at DESC, v.result LIMIT 1) = 'pass' AND
    (SELECT v.result FROM verdict v JOIN actor a ON a.actor_id = v.by_actor
      WHERE v.change_id = c.change_id AND v.head_sha = p_sha AND v.gate = p_gate
        AND (v.result = 'fail' OR (a.kind <> 'program' AND v.by_actor <> c.author)) ORDER BY v.received DESC LIMIT 1) = 'pass'
  FROM change c WHERE c.change_id = p_change $$;

-- 병합해도 되나. 지금 머리 커밋을 기준으로만 본다. 되면 빈 배열, 아니면 까닭들.
CREATE OR REPLACE FUNCTION merge_blockers(p_change text, p_sha text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = work, pg_temp AS $$
  SELECT CASE WHEN c.change_id IS NULL THEN ARRAY['unknown_change'] ELSE array_remove(ARRAY[
    CASE WHEN c.merged_at IS NOT NULL THEN 'already_merged' WHEN c.closed_at IS NOT NULL THEN 'closed' END,
    CASE WHEN p_sha IS DISTINCT FROM c.head_sha THEN 'head_moved:' || c.head_sha END,
    CASE WHEN y.repo IS NULL THEN 'no_policy:' || c.repo END,
    CASE WHEN coalesce(y.ci_required, true) AND (c.ci NOT IN ('success','none') OR c.ci_sha IS DISTINCT FROM c.head_sha) THEN 'ci:' || c.ci || CASE WHEN c.ci_sha IS DISTINCT FROM c.head_sha THEN '(다른 커밋)' ELSE '' END END,
    (SELECT 'missing:' || string_agg(g, ',') FROM unnest(y.required) g                 -- 같은 시각에 엇갈린 판정이면 불통과로 본다
      -- 적은 기기의 시각으로도, DB가 받은 순서로도 마지막이 통과여야 한다. 시계가 느린 기기의 나중 불통과가 묻히지 않는다.
      WHERE (SELECT v.result FROM verdict v WHERE v.change_id = c.change_id AND v.head_sha = c.head_sha AND v.gate = g AND (v.result = 'fail' OR (v.by_actor IS DISTINCT FROM c.author AND EXISTS (SELECT FROM actor a WHERE a.actor_id = v.by_actor AND a.kind <> 'program'))) ORDER BY v.at DESC, v.result LIMIT 1) IS DISTINCT FROM 'pass'
         OR (SELECT v.result FROM verdict v WHERE v.change_id = c.change_id AND v.head_sha = c.head_sha AND v.gate = g AND (v.result = 'fail' OR (v.by_actor IS DISTINCT FROM c.author AND EXISTS (SELECT FROM actor a WHERE a.actor_id = v.by_actor AND a.kind <> 'program'))) ORDER BY v.received DESC LIMIT 1) IS DISTINCT FROM 'pass'),
    (SELECT 'held:' || string_agg(h.reason, ',') FROM hold h WHERE h.released_at IS NULL AND h.resource_id IN (c.change_id, 'merge:' || c.repo))
  ], NULL) END FROM (SELECT 1) one LEFT JOIN change c ON c.change_id = p_change LEFT JOIN repo_policy y ON y.repo = c.repo $$;


REVOKE ALL ON FUNCTION review_pass(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION review_pass(text,text,text) TO work_node;
COMMIT;
