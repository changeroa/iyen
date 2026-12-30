-- 되살리기 연습이 쓰는 표시. 설계의 work 스키마는 건드리지 않는다.
CREATE SCHEMA work_ops;
REVOKE ALL ON SCHEMA work_ops FROM PUBLIC;
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'work_ops_mark') THEN CREATE ROLE work_ops_mark NOLOGIN; END IF; END $$;

-- 쓰기를 잠깐 멈춘 채 표마다 건수를 세고, 바로 그 자리에 되살릴 지점을 찍는다. 이 지점까지 되살리면 건수가 똑같아야 한다.
-- 쓰는 중인 곳이 있으면 0.5초만 기다리고 물러난다(교착 판정 1초보다 짧아 상대를 끊지 않는다). 부르는 쪽이 다시 부른다.
CREATE FUNCTION work_ops.mark(p_name text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '500ms' AS $$
DECLARE t text; n bigint; c jsonb := '{}'; l pg_lsn;
BEGIN
  IF p_name !~ '^[a-z0-9-]{1,60}$' THEN RAISE EXCEPTION 'bad_name'; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'read_committed_required'; END IF;
  EXECUTE (SELECT 'LOCK TABLE ' || string_agg(format('%I.%I', schemaname, tablename), ', ' ORDER BY tablename) || ' IN EXCLUSIVE MODE' FROM pg_tables WHERE schemaname = 'work');
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'work' ORDER BY 1 LOOP
    EXECUTE format('SELECT count(*) FROM work.%I', t) INTO n; c := c || jsonb_build_object(t, n);
  END LOOP;
  l := pg_create_restore_point(p_name);
  PERFORM pg_switch_wal();                -- 이 조각이 바로 백업 기기로 넘어가게 닫는다
  RETURN jsonb_build_object('name', p_name, 'at', clock_timestamp(), 'lsn', l, 'wal_file', pg_walfile_name(l), 'counts', c);
END $$;
REVOKE ALL ON FUNCTION work_ops.mark(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA work_ops TO work_ops_mark;
GRANT EXECUTE ON FUNCTION work_ops.mark(text) TO work_ops_mark;
