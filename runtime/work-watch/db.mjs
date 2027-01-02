// What the watch reads and calls in the work DB. The DB judges (work.problems); this file never reads message text.
import {readFileSync} from 'node:fs';

// Half the time the DB allows: a node reports every minute, and what it began just before it died must not ring as
// stopped in the minutes until the DB calls it silent.
const SILENT=`(SELECT node_id FROM work.node WHERE coalesce(last_sync_at,registered_at) < t.now - max_silence/2)`;
// problems() already leaves out deadlines, missed schedules and lost signals of a node that stopped reporting. These
// rules still judge it by records that may be waiting on that node, so they are held until it reports again.
const UNKNOWN=`EXISTS (
  SELECT FROM work.run r LEFT JOIN work.obligation o ON o.ob_id=r.ob_id LEFT JOIN work.actor h ON h.actor_id=o.holder
   WHERE r.run_id=CASE WHEN a.rule='service_down' THEN a.episode ELSE a.subject END AND a.rule IN ('run_no_progress','run_ended_open','run_handed_open','service_down')
    AND (r.node_id IN ${SILENT} OR (a.rule IN ('run_ended_open','run_handed_open') AND h.node_id IN ${SILENT}))
 ) OR ((a.rule IN ('effect_unknown','decision_not_sent','decision_unapplied','ticket_without_next','ci_stuck','ready_to_merge')
   OR (a.rule='wait_overdue' AND EXISTS (SELECT FROM work.decision d WHERE d.decision_id=a.subject)))
  AND (SELECT e.node_id FROM work.event e WHERE e.subject=a.subject ORDER BY e.event_id DESC LIMIT 1) IN ${SILENT})`;
// A silent spell clears these alerts and brings the very same stop back afterwards (the episode holds its time).
const AGAIN=`CASE WHEN a.rule IN ('overdue','overdue_up','schedule_missed','run_silent','run_no_progress') THEN (SELECT b.delivered_ref FROM work.alert b
  WHERE (b.rule,b.subject,b.episode)=(a.rule,a.subject,a.episode) AND b.alert_id<a.alert_id AND b.delivered_at IS NOT NULL ORDER BY b.alert_id DESC LIMIT 1) END`;
const PENDING=`WITH t AS (SELECT coalesce($1::timestamptz,clock_timestamp()) AS now)
 SELECT a.alert_id::text AS id,a.rule,a.subject,a.episode,a.notify,a.message,a.raised_at,a.send_by,coalesce(a.send_until>t.now,false) AS leased,t.now,
  ${UNKNOWN} AS unknown,${AGAIN} AS told_ref
 FROM work.alert a CROSS JOIN t WHERE a.cleared_at IS NULL AND a.delivered_at IS NULL ORDER BY a.raised_at,a.alert_id`;
// Deadlines of this machine's own actors, kept for the time the DB cannot be reached. The episode is the one problems() gives.
const DEADLINES=`SELECT v.ob_id,v.title,v.who,v.due_at,(extract(epoch FROM v.due_at)*1000)::bigint::text||v.state AS episode,
  EXISTS (SELECT FROM work.alert a WHERE a.rule='overdue' AND a.subject=v.ob_id AND a.episode=(extract(epoch FROM v.due_at)*1000)::bigint::text||v.state AND a.delivered_at IS NOT NULL) AS told
 FROM work.v_open v JOIN work.actor c ON c.actor_id=v.who WHERE c.node_id=$1 AND v.waits_for IS NULL ORDER BY v.due_at`;
const HISTORY=`SELECT a.alert_id::text AS id,a.rule,a.subject,a.message,a.raised_at,a.cleared_at,a.delivered_at,coalesce(o.holder,r.actor_id) AS who,o.ob_id,o.ticket,o.source_ref,o.report_to
 FROM work.alert a LEFT JOIN work.run r ON r.run_id=CASE WHEN a.rule='service_down' THEN a.episode ELSE a.subject END
  LEFT JOIN work.obligation o ON o.ob_id=coalesce(r.ob_id,a.subject)
 WHERE a.raised_at<$2 AND coalesce(a.cleared_at,'infinity')>$1 ORDER BY a.alert_id`;

/** query(sql,params) -> rows. now is for tests; the DB uses its own clock for every other login. */
export function workDb(query,{now=()=>null}={}){
 return {
  watch:()=>query('SELECT work.watch(coalesce($1::timestamptz,clock_timestamp()))',[now()]),
  pending:()=>query(PENDING,[now()]),
  deadlines:node=>query(DEADLINES,[node]),
  take:async sender=>(await query('SELECT alert_id::text AS id FROM work.alert_take($1,1000,coalesce($2::timestamptz,clock_timestamp()))',[sender,now()])).map(r=>r.id),
  sent:async(id,sender,ref)=>(await query('SELECT work.alert_sent($1::bigint,$2,$3,coalesce($4::timestamptz,clock_timestamp())) AS r',[id,sender,ref,now()]))[0].r,
  history:(from,to)=>query(HISTORY,[from,to]),
  ticketWork:()=>query(`SELECT ticket,due_at FROM work.obligation WHERE state IN ('open','claimed_done') AND ticket IS NOT NULL`),
 };
}

// The files work-db makes: host:port:database:user:password, password in hex. pg's own reading of them is going away.
function passwordOf({passfile,host,port,user}){
 const fields=readFileSync(passfile,'utf8').split('\n').map(l=>l.split(':')).find(([h,p,,u])=>(h==='*'||h===host)&&(p==='*'||p===String(port))&&u===user);
 if(!fields?.[4])throw new Error('no_password_for_this_login');
 return fields[4];
}

/** db: {host,port,user,ca,passfile,database}. TLS is checked like sslmode=verify-full; a socket folder as host skips it (tests). */
export async function connect(db){
 const {default:pg}=await import('pg');
 let ssl=false,password;
 if(!db.host.startsWith('/')){
  if(!db.ca||!db.passfile)throw new Error('db_ca_and_passfile_required');
  password=passwordOf(db);
  // pg names no server for an IP address, and TLS would then compare the certificate with "localhost".
  ssl={ca:readFileSync(db.ca,'utf8'),host:db.host,rejectUnauthorized:true};
 }
 const client=new pg.Client({host:db.host,port:db.port,user:db.user,password,database:db.database??'work',ssl,application_name:'work-watch',
  connectionTimeoutMillis:5000,statement_timeout:10000,query_timeout:15000});
 // Without a listener a connection lost between two queries would end the process before it can write its state.
 client.on('error',()=>{});
 try{await client.connect();}catch(e){client.end().catch(()=>{});throw e;}
 return {query:async(sql,params)=>(await client.query(sql,params)).rows,end:()=>client.end().catch(()=>{})};
}
