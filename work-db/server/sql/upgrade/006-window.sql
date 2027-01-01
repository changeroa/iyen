-- hc 창 상태를 작업 상태 DB에 모으기(IYEN-410): 표 window_scan·window, 뷰 셋, observe()·sessions(). 있던 기록은 건드리지 않고 다시 돌려도 같다.
-- 새로 설치할 때는 필요 없다. 적용 순서는 README 8절.
BEGIN;
SET LOCAL lock_timeout = '5s';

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

REVOKE ALL ON work.window_scan, work.window, work.v_current_run, work.v_window_candidate, work.v_window_link FROM PUBLIC;
REVOKE ALL ON FUNCTION work.observe(text, jsonb, timestamptz), work.sessions(timestamptz) FROM PUBLIC;
GRANT SELECT ON work.window_scan, work.window, work.v_current_run, work.v_window_candidate, work.v_window_link TO work_node, work_watch, work_read;
GRANT EXECUTE ON FUNCTION work.observe(text, jsonb, timestamptz) TO work_node;
GRANT EXECUTE ON FUNCTION work.sessions(timestamptz) TO work_node, work_watch, work_read;
COMMIT;
