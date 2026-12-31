import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {database,PG} from './fixtures.mjs';
import {connect} from './db.mjs';
import {wakeSnapshot} from './wake-query.mjs';
import {signalsOf} from '../work-wake.mjs';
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
 assert.deepEqual(await wakeSnapshot({connected:()=>true},1),{healthy:false,reason:'db_unavailable'});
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
