-- 이미 올라가 있는 스키마에 problems(), claim(), v_decisions의 새 정의를 넣는다. 표와 기록, 권한은 그대로다.
-- 다시 돌려도 같은 결과다. 새로 설치할 때는 필요 없다(schema.sql에 이미 있다). 적용 순서는 README 8절.
BEGIN;
SET LOCAL lock_timeout = '5s';   -- 오래 읽는 접속이 있으면 줄을 세우지 않고 물러난다. 다시 돌리면 된다
SET LOCAL search_path = work;

CREATE OR REPLACE FUNCTION claim(p_ob text, p_run text, p_ttl interval DEFAULT '15 min', p_now timestamptz DEFAULT clock_timestamp()) RETURNS bigint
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
  SELECT 'effect_unknown', effect_id, '1', by_actor, intended_at, kind || ' 결과를 모르는 채예요: ' || target FROM effect WHERE settled_at IS NULL AND intended_at < p_now - interval '2 min'
  UNION ALL
  SELECT 'effect_failed', effect_id, '1', by_actor, settled_at, kind || ' 보내지 못했어요: ' || target FROM effect e WHERE result = 'failed'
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
  SELECT 'ci_stuck', c.change_id, c.head_sha, 'iyen', c.head_at, c.change_id || ' 검사가 40분 넘게 끝나지 않아요' FROM change c LEFT JOIN repo_policy y USING (repo) WHERE c.merged_at IS NULL AND c.closed_at IS NULL AND coalesce(y.ci_required, true) AND c.ci IN ('pending','none') AND c.head_at < p_now - interval '40 min'
  UNION ALL  -- 기록끼리 어긋남
  SELECT 'record_' || r.result, e.event_key, '1', 'iyen', r.at, e.kind || ' ' || e.subject || ' 반영 안 됨: ' || coalesce(r.detail,'') FROM event_result r JOIN event e USING (event_id)
    WHERE r.resolved_at IS NULL AND (r.result IN ('conflict','invalid') OR (r.result = 'parked' AND r.at < p_now - interval '5 min'))
  UNION ALL  -- 번호가 비어 있음: 이 기기의 기록이 덜 왔다
  SELECT 'record_gap', n.node_id, n.last_seq::text, 'iyen', min(e.recorded_at), n.node_id || ' 기록 ' || (n.last_seq + 1) || '번이 오지 않았어요' FROM node n JOIN event e ON e.node_id = n.node_id AND e.node_seq > n.last_seq
    GROUP BY n.node_id, n.last_seq HAVING min(e.recorded_at) < p_now - interval '5 min'
  UNION ALL
  SELECT 'key_clash', event_key, id::text, 'iyen', at, '같은 키로 다른 내용이 왔어요: ' || event_key FROM event_key_clash WHERE resolved_at IS NULL
$$;

CREATE OR REPLACE VIEW v_decisions AS SELECT d.*, (SELECT count(*) FROM obligation o WHERE o.wait_decision = d.decision_id AND o.state IN ('open','claimed_done')) AS blocks FROM decision d WHERE answered_at IS NULL AND withdrawn_at IS NULL;
COMMIT;
