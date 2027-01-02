import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,before,test} from 'node:test';
import {database,PG} from './fixtures.mjs';
import {connect} from './db.mjs';
import {wakeSnapshot} from './wake-query.mjs';
import {createWorkWake,signalsOf} from '../work-wake.mjs';
import {list} from '../inbox.mjs';
import {inboxSender} from '../work-watch/send.mjs';
import {tick} from '../work-watch/watch.mjs';
const options={skip:PG?false:'WORK_DB_PG is not set'};
let pg,conn;
before(async()=>{if(PG){pg=database();conn=await connect(pg.config());}});
after(async()=>{await conn?.end();pg?.stop();});
const query=()=>wakeSnapshot({connected:()=>true,query:conn.query});
const open=(id,extra='')=>pg.sql(`INSERT INTO work.obligation(ob_id,kind,title,root_id,requested_by,holder,due_at,opened_at ${extra?', '+extra.split('=')[0]:''})
 VALUES('ob:${id}','check','${id}','ob:${id}','iyen','iyen',now()+interval '1 hour',now() ${extra?', '+extra.slice(extra.indexOf('=')+1):''})`);

test('same-snapshot node silence and local backlog prevent any holds',options,async()=>{
 assert.equal((await query()).healthy,false);
 pg.sql('UPDATE work.node SET last_sync_at=clock_timestamp()');assert.equal((await query()).healthy,true);
 pg.sql("UPDATE work.node SET last_sync_at=clock_timestamp()-max_silence-interval '1 second' WHERE node_id='bot-test'");
 assert.equal((await query()).healthy,false);
 pg.sql("UPDATE work.node SET last_sync_at=clock_timestamp(); UPDATE work.node SET last_sync_at=clock_timestamp()-max_silence-interval '1 second' WHERE node_id='mac-test'");
 assert.equal((await query()).healthy,false);
 pg.sql('UPDATE work.node SET last_sync_at=clock_timestamp()');
 assert.deepEqual(await wakeSnapshot({connected:()=>true},1),{healthy:false,reason:'db_unavailable',cause:'pending_records'});
 assert.deepEqual(await wakeSnapshot({connected:()=>false}),{healthy:false,reason:'db_unavailable',cause:'not_connected'});
});

test('assignment, claimed_done acceptance, overdue alert and failed waited runs have stable separate IDs',options,async()=>{
 open('turn');open('accept');open('deadline');open('wait');open('dependency');
 pg.sql("UPDATE work.obligation SET holder='dev',state='claimed_done',accept_by='iyen',submission=1 WHERE ob_id='ob:accept'; UPDATE work.obligation SET wait_ob='ob:dependency' WHERE ob_id='ob:wait'");
 pg.sql("INSERT INTO work.run(run_id,kind,actor_id,node_id,ob_id,started_at,last_seen_at,ended_at,outcome) VALUES('run:dep','lane','dev','bot-test','ob:dependency',now(),now(),now(),'failed')");
 pg.sql("INSERT INTO work.alert(rule,subject,episode,notify,message,raised_at) VALUES('overdue','ob:deadline','episode','iyen','late',now())");
 const result=await query(),signals=signalsOf(result,Date.now());
 assert.ok(signals.some(s=>s.ob_id==='ob:accept'&&s.reason==='accept'));
 assert.ok(signals.some(s=>s.ob_id==='ob:deadline'&&s.reason==='overdue'));
 assert.ok(signals.some(s=>s.ob_id==='ob:wait'&&s.reason==='wait_ended'&&s.outcome==='failed'));
 assert.deepEqual(signals.map(s=>s.key),signalsOf(await query(),Date.now()).map(s=>s.key));
});

test('a current-head failed CI and failed review wake a waiting lead, stale-head results do not',options,async()=>{
 open('ci');open('ciwait');open('review');open('reviewwait');
 pg.sql("UPDATE work.obligation SET source_ref='pr:o/r#1' WHERE ob_id IN ('ob:ci','ob:review'); UPDATE work.obligation SET kind='review' WHERE ob_id='ob:review'; UPDATE work.obligation SET wait_ob='ob:ci' WHERE ob_id='ob:ciwait'; UPDATE work.obligation SET wait_ob='ob:review' WHERE ob_id='ob:reviewwait'");
 pg.sql("INSERT INTO work.change(change_id,repo,head_sha,head_at,ci,ci_sha,seen_at) VALUES('pr:o/r#1','o/r','new',now(),'failure','old',now()); INSERT INTO work.verdict(change_id,head_sha,gate,result,by_actor,ref,at) VALUES('pr:o/r#1','old','review','fail','dev','ref',now())");
 assert.equal(signalsOf(await query()).filter(s=>['ob:ciwait','ob:reviewwait'].includes(s.ob_id)).length,0);
 pg.sql("UPDATE work.change SET ci_sha='new'; INSERT INTO work.verdict(change_id,head_sha,gate,result,by_actor,ref,at) VALUES('pr:o/r#1','new','review','fail','dev','ref',now())");
 const signals=signalsOf(await query());assert.ok(signals.some(s=>s.ob_id==='ob:ciwait'&&s.outcome==='failure'));assert.ok(signals.some(s=>s.ob_id==='ob:reviewwait'&&s.outcome==='fail'));
 pg.sql("UPDATE work.change SET ci='success'; INSERT INTO work.verdict(change_id,head_sha,gate,result,by_actor,ref,at) VALUES('pr:o/r#1','new','review','pass','dev','ref',now())");
 const passed=signalsOf(await query());assert.ok(passed.some(s=>s.ob_id==='ob:ciwait'&&s.outcome==='success'));assert.ok(passed.some(s=>s.ob_id==='ob:reviewwait'&&s.outcome==='pass'));
});

// The real watch writes the alert, the real snapshot judges it. `late` minutes are after the deadline, `seen` minutes ago.
const work=(id,who,{started=false,late=-60}={})=>pg.sql(`INSERT INTO work.obligation(ob_id,kind,title,root_id,requested_by,holder,due_at,start_by,opened_at,started_at)
 VALUES('ob:${id}','handoff','${id} 완료 확인 요청','ob:${id}','iyen','${who}',now()+interval '${-late} min',now()-interval '1 min',now()-interval '20 min',${started?"now()-interval '15 min'":'NULL'})`);
const run=(who,ob,{seen=0,ended=false,id=who,age=15}={})=>pg.sql(`INSERT INTO work.run(run_id,kind,actor_id,node_id,ob_id,started_at,last_seen_at,ended_at,outcome)
 VALUES('run:${id}','turn','${who}','bot-test',${ob?`'ob:${ob}'`:'NULL'},now()-interval '${age} min',now()-interval '${seen} min',${ended?"now(),'ok'":'NULL,NULL'})`);
const busy=(who,{queue=1,late,queueLate,...more}={})=>{
 work(who+'-now',who,{started:true,late});run(who,who+'-now',more);
 for(let i=0;i<queue;i++)work(who+'-next'+i,who,{late:queueLate});
};
const CASES={
 'the original case: dev works on 400 in time and nine wait':['hold',()=>busy('dev',{queue:9})],
 'another bot in the same place':['hold',()=>busy('pm')],
 'two bots that both work in time':['hold',()=>{busy('dev');busy('design');}],
 'an idle bot':['wake',()=>work('dev-next','dev')],
 'a bot whose run has ended':['wake',()=>busy('dev',{ended:true})],
 'a run with no sign of life for too long':['wake',()=>busy('dev',{seen:11})],
 'a run that names no work':['wake',()=>{work('dev-next','dev');run('dev',null);}],
 'a run on work that was given to someone else':['wake',()=>{busy('dev');pg.sql("UPDATE work.obligation SET holder='pm' WHERE ob_id='ob:dev-now'");}],
 'present work past its deadline':['wake',()=>busy('dev',{late:1})],
 'waiting work past its own deadline':['hold',()=>busy('dev',{queueLate:1}),/기한 지남/],
 'waiting work half an hour past its deadline':['hold',()=>busy('dev',{queueLate:31}),/기한 30분 넘김/],
 'waiting work past its deadline of an idle bot':['wake',()=>work('dev-next','dev',{late:1}),/기한 지남/],
 'a second run on late work':['wake',()=>{busy('dev');work('dev-old','dev',{started:true,late:1});run('dev','dev-old',{id:'dev2'});}],
 'late work of the lead beside a normal wait':['wake',()=>{busy('dev');work('own','iyen',{late:1});},/iyen 기한 지남/],
 'a lane of the lead with no progress beside a normal wait':['wake',()=>{busy('dev');work('lane','iyen',{started:true});run('iyen','lane',{id:'lane',age:30});},/진전 없음/],
 'one alert with a normal wait and an idle bot':['wake',()=>{busy('dev');work('pm-next','pm');}],
};
// A fresh inbox that the watch and the gate share, and a database with nothing in it.
function world(t){
 const dir=mkdtempSync(join(tmpdir(),'wake-queue-')),inbox=join(dir,'inbox');mkdirSync(inbox);
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 for(const [key,value] of Object.entries({DORI_INBOX_DIR:inbox,DORI_CONFIG:join(dir,'absent.json')})){
  const old=process.env[key];process.env[key]=value;t.after(()=>old===undefined?delete process.env[key]:process.env[key]=old);
 }
 pg.sql(`TRUNCATE work.obligation,work.run,work.alert,work.change,work.verdict; UPDATE work.node SET last_sync_at=clock_timestamp();
  INSERT INTO work.actor VALUES('pm','role_bot','bot-test','iyen'),('design','role_bot','bot-test','iyen') ON CONFLICT DO NOTHING`);
 return {inbox,watch:async()=>tick({cfg:{mode:'on',node:'mac-test',role:'lead',stateFile:join(dir,'watch.txt')},open:()=>connect(pg.config('postgres')),sender:await inboxSender(),log:()=>{}})};
}
for(const [name,[verdict,arrange,label=/시작 안 함/]] of Object.entries(CASES))test('watch alert, '+name+': '+verdict,options,async t=>{
 const {inbox,watch}=world(t);
 arrange();
 await watch();
 const [alert,...rest]=list(inbox);
 assert.equal(alert.source,'overdue');assert.match(alert.text,label);assert.equal(rest.length,0);
 const gate=createWorkWake({dir:inbox,cfg:{},readConfig:()=>({mode:'on'}),query});
 gate.refresh();await gate.ready;
 const now=Date.now(),passed=gate.gate(list(inbox),false,now,list(inbox));
 assert.equal(passed.length,verdict==='hold'?0:1);
 const kept=list(inbox)[0];
 assert.equal(kept.text,alert.text);assert.equal(kept.eventId,alert.eventId);
 // What is not a normal wait keeps the path it had: no verdict that would let it interrupt a working lead.
 assert.equal(kept.wakeGate?.verdict,verdict==='hold'?'hold':undefined);
});

// What was open at the switch-on is written down and not told. Late work among it is the watch's to tell, whichever comes first.
for(const order of ['gate first','watch first','together'])test('switch-on with late work of the lead: the watch tells it once, '+order,options,async t=>{
 const {inbox,watch}=world(t);work('late','iyen',{late:1});work('fine','iyen');pg.sql("UPDATE work.obligation SET start_by=NULL");
 const gate=createWorkWake({dir:inbox,cfg:{},readConfig:()=>({mode:'on'}),query});
 const start=async()=>{gate.refresh();await gate.ready;await gate.collect();};
 if(order==='gate first'){await start();assert.equal(list(inbox).length,0);await watch();}
 else if(order==='watch first'){await watch();await start();}
 else await Promise.all([start(),watch()]);
 // A restart reads the database again, now with the alert delivered.
 const again=createWorkWake({dir:inbox,cfg:{},readConfig:()=>({mode:'on'}),query});
 again.refresh();await again.ready;await again.collect();await watch();
 const items=list(inbox);
 assert.equal(items.length,1);assert.equal(items[0].source,'overdue');assert.match(items[0].text,/\[기한 지남\].*ob:late/);assert.doesNotMatch(items[0].text,/ob:fine/);
 assert.equal(again.gate(items,false,Date.now(),items).length,1,'not held');
 assert.equal(pg.sql("SELECT count(*) FROM work.alert WHERE subject='ob:late' AND rule='overdue' AND delivered_at IS NOT NULL"),'1');
});
