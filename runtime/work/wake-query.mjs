// A single PostgreSQL statement: health and the lead's turn must describe the same snapshot.
// No new timer/monitor is created here: deadlines come from work.v_open and work.alert.
export const WAKE_SNAPSHOT = `WITH health AS (
 SELECT count(*) FILTER (WHERE a.actor_id='iyen')>0 AND count(*) FILTER (WHERE a.kind='role_bot')>0
  AND bool_and(n.node_id IS NOT NULL AND n.last_sync_at IS NOT NULL
   AND n.last_sync_at >= clock_timestamp()-n.max_silence) AS healthy
 FROM work.actor a LEFT JOIN work.node n ON n.node_id=a.node_id
 WHERE a.actor_id='iyen' OR a.kind='role_bot'
), turns AS (
 SELECT o.ob_id,o.kind,o.title,o.ticket,o.source_ref,o.report_to,o.rev,o.submission,o.epoch,o.state,o.due_at,o.started_at,
  v.waits_for,
  CASE WHEN o.state='claimed_done' THEN 'accept' ELSE 'turn' END AS reason,
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.alert_id::text,'rule',a.rule,'subject',a.subject,
   'episode',a.episode,'raised_at',a.raised_at,'delivered_at',a.delivered_at)) FROM work.alert a
   WHERE a.cleared_at IS NULL AND a.subject=o.ob_id),'[]'::jsonb) AS alerts,
  coalesce((SELECT jsonb_agg(jsonb_build_object('key',x.key,'outcome',x.outcome)) FROM (
   SELECT r.run_id||'/'||r.ended_at::text AS key,r.outcome FROM work.run r WHERE r.ob_id=o.wait_ob AND r.ended_at IS NOT NULL
   UNION ALL
   SELECT 'ci:'||c.change_id||'/'||c.head_sha||'/'||c.ci,c.ci
    FROM work.obligation w JOIN work.change c ON w.source_ref IN
     (c.change_id,'https://github.com/'||c.repo||'/pull/'||split_part(c.change_id,'#',2))
    WHERE w.ob_id=o.wait_ob AND c.ci IN ('success','failure','none') AND c.ci_sha=c.head_sha
   UNION ALL
   SELECT 'review:'||v.change_id||'/'||v.head_sha||'/'||v.received::text,v.result
    FROM work.obligation w JOIN work.change c ON w.source_ref IN
     (c.change_id,'https://github.com/'||c.repo||'/pull/'||split_part(c.change_id,'#',2))
    JOIN work.verdict v ON v.change_id=c.change_id AND v.head_sha=c.head_sha
    WHERE w.ob_id=o.wait_ob AND w.kind='review'
  ) x),'[]'::jsonb) AS ended
 FROM work.obligation o JOIN work.v_open v USING(ob_id)
 WHERE v.who='iyen'
), busy AS (
 -- Role bots at work on something in time. A live run on late, closed, undated or unnamed work leaves that unknown.
 SELECT r.actor_id FROM work.run r JOIN work.actor a ON a.actor_id=r.actor_id AND a.kind='role_bot'
  LEFT JOIN work.obligation o ON o.ob_id=r.ob_id
 WHERE r.ended_at IS NULL AND r.service IS NULL AND r.last_seen_at >= clock_timestamp()-r.max_silence
 GROUP BY r.actor_id
 HAVING bool_and(coalesce(o.holder=r.actor_id AND o.state='open' AND o.due_at >= clock_timestamp(),false))
), waiting AS (
 -- The subjects a watch alert gives to their queue: the bot itself, or one work it has not started. That this work
 -- is late does not count: waiting its turn is what made it late.
 SELECT actor_id AS subject FROM busy
 UNION ALL
 SELECT o.ob_id FROM work.obligation o JOIN busy ON busy.actor_id=o.holder WHERE o.state='open' AND o.started_at IS NULL
)
SELECT jsonb_build_object('healthy',coalesce((SELECT healthy FROM health),false),
 'at',clock_timestamp(),'turns',coalesce((SELECT jsonb_agg(to_jsonb(t)) FROM turns t),'[]'::jsonb),
 'waiting',coalesce((SELECT jsonb_agg(subject) FROM waiting),'[]'::jsonb)) AS snapshot`;

export async function wakeSnapshot(db, pending = 0) {
 if (!db.connected()) return {healthy:false,reason:'db_unavailable',cause:'not_connected'};
 if (pending) return {healthy:false,reason:'db_unavailable',cause:'pending_records'};
 const [row] = await db.query(WAKE_SNAPSHOT, []);
 return row?.snapshot ?? {healthy:false,reason:'invalid_snapshot'};
}
