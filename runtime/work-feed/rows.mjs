// What is read from the work DB and what of it may leave. Only the columns named in TABLES are sent; `refs` are read to
// make links and are not sent themselves.
import {masker,sha256} from './mask.mjs';

export const DB_MS=10000;
export const fail=(code,extra={})=>Object.assign(new Error(code),{code,...extra});

/** @typedef {{slack?:string,mask?:ReturnType<typeof masker>}} Options what the config file says about links and masking */

const OBS=`(SELECT * FROM work.obligation WHERE state IN ('open','claimed_done') OR closed_at>now()-interval '24 hours')`;
const TABLES={
 obligation:{from:`${OBS} t`,
  fields:{ob_id:'id',root_id:'id',kind:'word',holder:'id',state:'word',ticket:'id',title:'title',opened_at:'time',started_at:'time',progress_at:'time',closed_at:'time',due_at:'time',wait_ob:'id',wait_decision:'id'},
  refs:['source_ref','report_to']},
 // The window link of IYEN-410, only for the runs work.sessions looks at. Another run has null: not observed.
 // A run that should have a window and has none says why, as a code only: what work.sessions shows as its reason.
 run:{from:`(SELECT r.*,l.window_id,l.window_link,CASE WHEN l.window_link='unresolved' THEN (SELECT CASE WHEN e IN ('hc_unavailable','timeout','bad_response') THEN e WHEN e IS NOT NULL THEN 'bad_response' END
    FROM (SELECT coalesce(s.error,s.failed->>split_part(r.address,'/',2)) AS e FROM work.window_scan s WHERE s.node_id=split_part(r.address,'/',1)) x) END AS window_reason
   FROM work.run r LEFT JOIN work.v_current_run c USING (run_id) LEFT JOIN work.v_window_link l ON l.run_id=c.run_id) t WHERE ended_at IS NULL OR ended_at>now()-interval '24 hours' OR run_id IN (
   SELECT DISTINCT ON (r.ob_id) r.run_id FROM work.run r JOIN work.obligation o USING (ob_id) WHERE o.state IN ('open','claimed_done') ORDER BY r.ob_id,r.started_at DESC,r.run_id DESC)`,
  fields:{run_id:'id',kind:'word',actor_id:'id',ob_id:'id',node_id:'id',started_at:'time',last_seen_at:'time',progress_at:'time',ended_at:'time',quiet_until:'time',max_silence:'seconds',outcome:'word',window_id:'id',window_link:'word',window_reason:'word'}},
 // Windows a sent run is or could have been linked to. Disconnecting a window (its run ended and a newer one took its
 // place, or its task closed) does not stop it changing, so it is read as long as its run is sent. address, born_ms and run_ids stay here. Every scan moves the two times, and each
 // row sent is a write there, so they are not part of the hash. A window the looks of its machine have passed by for
 // over three minutes is unknown.
 window:{from:`(SELECT w.window_id,w.node_id,CASE WHEN w.reason IS NULL AND s.error IS NULL AND w.observed_at<s.ok_at-interval '180 seconds' THEN 'unknown' ELSE w.state END AS state,
    w.reason,w.observed_at,w.tried_at FROM work.window w LEFT JOIN work.window_scan s USING (node_id)) t WHERE window_id IN (SELECT k.window_id FROM work.v_window_candidate k JOIN work.run r USING (run_id)
    WHERE r.ended_at IS NULL OR r.ended_at>now()-interval '24 hours' OR k.run_id IN (SELECT run_id FROM work.v_current_run))`,
  fields:{window_id:'id',node_id:'id',state:'word',reason:'word',observed_at:'time',tried_at:'time'},unhashed:['observed_at','tried_at']},
 // hc_ok_at is when hc there last answered, by the DB, never when this was read or sent.
 node:{from:'(SELECT n.node_id,n.last_sync_at,n.max_silence,s.ok_at AS hc_ok_at,s.error AS hc_error FROM work.node n LEFT JOIN work.window_scan s USING (node_id)) t',
  fields:{node_id:'id',last_sync_at:'time',max_silence:'seconds',hc_ok_at:'time',hc_error:'word'}},
 decision:{from:`work.decision t WHERE (answered_at IS NULL AND withdrawn_at IS NULL) OR answered_at>now()-interval '24 hours' OR withdrawn_at>now()-interval '24 hours'`,
  fields:{decision_id:'id',decider:'id',title:'title',asked_at:'time',answered_at:'time',withdrawn_at:'time',applied_at:'time'},
  refs:['origin_ref','answer_ref','applied_ref']},
 change:{from:`work.change t WHERE ticket IN (SELECT ticket FROM ${OBS} o)`,
  fields:{change_id:'id',ticket:'id',ci:'word',head_at:'time',merged_at:'time',closed_at:'time'}},
};
const select=({from,fields,refs=[]})=>`SELECT ${[...Object.entries(fields).map(([name,type])=>type==='seconds'?`round(extract(epoch FROM t.${name}))::float8 AS ${name}`:'t.'+name),...refs.map(r=>'t.'+r)].join(',')} FROM ${from}`;

const ALLOWED=/^(?:(?:[a-z0-9-]+\.)*slack\.com|linear\.app|github\.com)$/;
/** A reference as an https link of the three allowed sites, or null. slack is the workspace address of the config file. */
export function linkOf(ref,{slack,mask}){
 const at=/^(?:msg:)?slack:([A-Z0-9]+)\/(\d+)\.(\d{6})(?:#.*)?$/.exec(ref??'');
 if(at)return slack?`${slack}/archives/${at[1]}/p${at[2]}${at[3]}`:null;
 if(!/^https:\/\/\S+$/.test(ref??''))return null;
 let url,plain;
 try{url=new URL(ref);plain=decodeURIComponent(url.href);}catch{return null;}
 // The rest of an issue's address repeats its title. A webhook address is a secret as a whole.
 if(!ALLOWED.test(url.hostname)||url.port||url.username||url.password||url.hostname==='hooks.slack.com')return null;
 // Without the slashes: a path of short parts is not one long base64 string.
 if(![url.href,plain].every(text=>mask.clean(text.slice('https://'.length).replaceAll('/',' '))))return null;
 return url.href.replace(/^(https:\/\/linear\.app\/[^/]+\/issue\/[A-Z0-9]+-\d+)\/[^#?]*/,'$1');
}

export function toRow(table,raw,{slack,mask=masker()}=/** @type {Options} */({})){
 const {fields,refs,unhashed=[]}=TABLES[table],data={};
 const as={
  id:mask.id,title:mask.title,word:v=>v,seconds:v=>v,
  // infinity and years past 9999 have no ISO form the receiver takes.
  time:v=>v instanceof Date&&v.getUTCFullYear()>0&&v.getUTCFullYear()<10000?v.toISOString():null,
 };
 for(const [name,type] of Object.entries(fields))data[name]=as[type](raw[name]??null);
 if(refs)data.links=[...new Set(refs.map(r=>linkOf(raw[r],{slack,mask})).filter(Boolean))];
 return {table,id:data[Object.keys(fields)[0]],hash:sha256(JSON.stringify(data,(key,value)=>unhashed.includes(key)?undefined:value)),data};
}

/** One look at the DB as of one moment: {asOf, rows}. open() -> {query,end}. Never longer than `timeout`, whatever the DB does. */
export async function snapshot(open,{slack,mask,timeout=DB_MS}=/** @type {Options&{timeout?:number}} */({})){
 let db,timer,over=false;
 const read=async()=>{
  db=await open();
  if(over){db.end();return;}
  await db.query(`SET application_name='work-feed'; SET statement_timeout=${timeout}; SET transaction_timeout=${timeout}`);
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const [{now}]=await db.query('SELECT now()'),raw=[];
  for(const [table,spec] of Object.entries(TABLES))for(const row of await db.query(select(spec)))raw.push([table,row]);
  await db.query('COMMIT');
  return {asOf:now.toISOString(),rows:raw.map(([table,row])=>toRow(table,row,{slack,mask}))};
 };
 try{
  return await Promise.race([read(),new Promise((_,no)=>{timer=setTimeout(()=>no(fail('db_timeout')),timeout);})]);
 }finally{over=true;clearTimeout(timer);db?.end();}
}
