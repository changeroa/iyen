// The watch against the real schema on a temporary PostgreSQL 18 (work-db/test/tmp-pg.sh). Skipped where there is none.
import test,{after,before} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tick,COMPLETION_MS,OUTAGE_MS} from './watch.mjs';
import {connect} from './db.mjs';
import {outcomeOf} from '../work-ledger/outcome.mjs';
import {apply,check,plan} from '../work-ledger/migrate.mjs';

const repo=fileURLToPath(new URL('../..',import.meta.url)),pgDir=process.env.WORK_DB_PG||join(homedir(),'.local/share/work-db/pg18');
const skip=!existsSync(join(pgDir,'bin/initdb'))&&'no PostgreSQL 18: set WORK_DB_PG (work-db/backup/bin/get-pg18.sh)';
const T0=Date.parse('2026-12-20T03:00:00Z'),MIN=60000;
let dir,sock,env,count=0;
const psql=(db,sql,user='postgres')=>{
 const r=spawnSync('psql',['-h',sock,'-U',user,'-d',db,'-qAtX','-v','ON_ERROR_STOP=1'],{input:sql,encoding:'utf8',env});
 if(r.status)throw new Error(r.stderr);return r.stdout.trim();
};
const pg=action=>execFileSync(join(repo,'work-db/test/tmp-pg.sh'),[action],{env,stdio:['ignore','ignore','inherit']});
before(()=>{
 if(skip)return;
 dir=mkdtempSync(join(tmpdir(),'work-watch-pg-'));sock=mkdtempSync('/tmp/wwpg.');
 env={...process.env,WORK_DB_TEST_DIR:dir,WORK_DB_TEST_SOCK:sock,PATH:join(pgDir,'bin')+':'+process.env.PATH,LD_LIBRARY_PATH:join(pgDir,'lib')};
 pg('init');pg('start');
 psql('postgres','CREATE DATABASE base');
 for(const file of ['server/sql/schema.sql','test/seed.sql'])psql('base',readFileSync(join(repo,'work-db',file),'utf8'));
});
after(()=>{if(!dir)return;try{pg('stop');}catch{}rmSync(dir,{recursive:true,force:true});rmSync(sock,{recursive:true,force:true});});

// A fresh DB on a clock the test moves (minutes after T0), the lead's watch and the standby's, and one lead who is told.
async function world(t){
 const name='w'+(++count);psql('postgres',`CREATE DATABASE ${name} TEMPLATE base`);
 const home=mkdtempSync(join(tmpdir(),'work-watch-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
 const db=await connect({host:sock,user:'postgres',database:name});t.after(()=>db.end());
 const seq={},h={name,minute:0,sent:[],logs:[],dead:new Set(),beats:{},db,home,
  iso:(m=h.minute)=>new Date(T0+m*MIN).toISOString(),
  // Events of one node at the present minute: [kind, subject, actor, body, key?].
  async put(node,...events){
   const rows=events.map(([kind,subject,actor,body={},key])=>({seq:seq[node]=(seq[node]??0)+1,key:key??kind+':'+subject+':'+node+seq[node],kind,subject,actor,at:h.iso(),body}));
   return db.query('SELECT * FROM work.sync($1,$2::jsonb,$3)',[node,JSON.stringify(rows),h.iso()]);
  },
  skipSeq(node){seq[node]=(seq[node]??0)+1;return seq[node];},
  async alive(){for(const n of ['node-a','node-b','node-c'])if(!h.dead.has(n))await db.query('SELECT work.beat($1,$2::jsonb,$3)',[n,JSON.stringify((h.beats[n]??[]).map(b=>({seen_at:h.iso(),...b}))),h.iso()]);},
  look(who='lead',{node=who==='lead'?'node-a':'node-b',send,open,role=who}={}){
   return tick({cfg:{mode:'on',role,node,stateFile:join(home,node+'.json')},now:T0+h.minute*MIN,dbNow:()=>h.iso(),mine:h.mine??(async()=>null),log:x=>h.logs.push(x),
    open:open??(()=>connect({host:sock,user:'postgres',database:name})),sender:{find:async()=>new Map(),send:async m=>{const ref=await send?.(m);h.sent.push({...m,from:who,minute:h.minute});return ref??'ref:'+m.id;}}});
  },
  async until(minute,step=1){while(h.minute<minute){h.minute=Math.min(minute,h.minute+step);await h.alive();await h.look('lead');await h.look('standby');}},
  lines:label=>h.sent.flatMap(m=>m.text.split('\n')).filter(l=>l.startsWith(label?'- ['+label+']':'- [')),
  alerts:rule=>db.query('SELECT * FROM work.alert WHERE rule=$1 ORDER BY alert_id',[rule]),
 };
 await h.alive();
 return h;
}
const ob=(holder,extra={})=>({kind:'handoff',title:'할 일',holder,due_in:'3 hours',...extra});
const lane={kind:'lane',address:'node-b/w1'};
const pr={repo:'r',head_sha:'s1',ci:'success',ci_sha:'s1'};

// rule: [label, last silent minute, minute it must have rung, what happens at minute 0, what ends it]
const RULES={
 node_silent:['모름',2,4,h=>h.dead.add('node-b'),h=>h.dead.delete('node-b')],
 not_handed:['글이 안 들어감',10,11,h=>h.put('node-a',['message.received','msg:slack:C/1#iyen','receiver',{recipient:'iyen',sender:'owner',posted_at:h.iso()}]),h=>h.put('node-a',['message.handed','msg:slack:C/1#iyen','receiver'])],
 not_started:['시작 안 함',10,11,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{start_within:'10 min'})]),h=>h.put('node-b',['run.started','run:1','dev',{...lane,ob_id:'ob:x'}])],
 overdue:['기한 지남',30,31,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{due_in:'30 min'})]),h=>h.put('node-b',['ob.done','ob:x','dev',{evidence:'링크',terminal:'끝'}])],
 overdue_up:['기한 30분 넘김',60,61,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{due_in:'30 min'})]),h=>h.put('node-b',['ob.done','ob:x','dev',{evidence:'링크',terminal:'끝'}])],
 run_ended_open:['끝났는데 일이 남음',16,18,h=>h.put('node-b',['ob.open','ob:x','dev',ob('dev')],['run.started','run:1','dev',{...lane,ob_id:'ob:x'}],['run.ended','run:1','dev',{outcome:'failed'}]),h=>h.put('node-b',['run.started','run:2','dev',{...lane,ob_id:'ob:x'}])],
 run_handed_open:['넘긴 일이 멈춤',10,11,h=>h.put('node-b',['ob.open','ob:x','dev',ob('dev')],['run.started','run:1','dev',{...lane,ob_id:'ob:x'}],['run.ended','run:1','dev',{outcome:'handed'}]),h=>h.put('node-a',['ob.change','ob:x','iyen',{base_rev:1,holder:'po',why:'넘김'}])],
 run_silent:['신호 끊김',10,11,h=>h.put('node-b',['run.started','run:1','dev',lane]),h=>{h.beats['node-b']=[{run:'run:1'}];}],
 run_no_progress:['진전 없음',20,21,h=>{h.beats['node-b']=[{run:'run:1'}];return h.put('node-b',['run.started','run:1','dev',lane]);},h=>{h.beats['node-b']=[{run:'run:1',progress_at:h.iso()}];}],
 service_down:['꺼짐',2,3,h=>h.put('node-a',['run.started','run:s1','iyen',{kind:'service',service:'svc'}],['run.ended','run:s1','iyen',{outcome:'failed'}]),h=>h.put('node-a',['run.started','run:s2','iyen',{kind:'service',service:'svc'}])],
 lease_long:['자리 오래 씀',60,61,async h=>{[{v:h.token}]=await h.db.query("SELECT work.lease_take('merge:r','run:1','dev',NULL,'4 hours',$1)::text AS v",[h.iso()]);},h=>h.db.query("SELECT work.lease_release('merge:r',$1::bigint)",[h.token])],
 wait_missing:['없는 것을 기다림',10,11,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{wait_ob:'ob:none'})]),h=>h.put('node-a',['ob.open','ob:none','iyen',ob('dev')])],
 wait_cycle:['서로 기다림',0,1,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{wait_ob:'ob:y'})],['ob.open','ob:y','iyen',ob('dev',{wait_ob:'ob:x'})]),h=>h.put('node-a',['ob.change','ob:x','iyen',{base_rev:1,wait_ob:null,why:'풀기'}])],
 wait_overdue:['오래 기다림',1470,1471,h=>h.put('node-a',['ob.open','ob:y','iyen',ob('dev',{due_in:'9 days'})],['ob.open','ob:x','iyen',ob('dev',{wait_ob:'ob:y',due_in:'30 min'})]),h=>h.put('node-a',['ob.change','ob:x','iyen',{base_rev:1,wait_ob:null,why:'풀기'}])],
 ci_stuck:['검사 멈춤',40,41,h=>h.put('node-a',['change.seen','pr:r#1','iyen',{...pr,ci:'pending'}]),h=>h.put('node-a',['change.seen','pr:r#1','iyen',pr])],
 schedule_missed:['예약 안 돎',35,36,h=>h.put('node-a',['schedule.set','sch:x','iyen',{title:'작업',holder:'iyen',every:'1 day',next_due_at:h.iso(30)}]),h=>h.put('node-a',['schedule.ok','sch:x','iyen'])],
 schedule_failed:['예약 실패',0,1,h=>h.put('node-a',['schedule.set','sch:x','iyen',{title:'작업',holder:'iyen',every:'1 day'}],['schedule.bad','sch:x','iyen',{detail:'종료 코드 1'}]),h=>h.put('node-a',['schedule.ok','sch:x','iyen'])],
 effect_unknown:['보냈는지 모름',2,3,h=>h.put('node-b',['effect.intended','eff:1','dev',{kind:'slack_post',target:'C'}]),h=>h.put('node-b',['effect.settled','eff:1','dev',{result:'confirmed',ref:'r'}])],
 effect_failed:['못 보냄',0,1,h=>h.put('node-b',['effect.intended','eff:1','dev',{kind:'slack_post',target:'C'}],['effect.settled','eff:1','dev',{result:'failed'}]),h=>h.put('node-b',['effect.settled','eff:1','dev',{result:'confirmed',ref:'r'}])],
 decision_not_sent:['여쭌 글 없음',5,6,h=>h.put('node-a',['decision.asked','dec:x','iyen',{title:'고르기'}]),h=>h.put('node-a',...asked('dec:x').slice(1))],
 decision_unapplied:['답 적용 안 됨',10,11,h=>h.put('node-a',...asked('dec:x'),['decision.answered','dec:x','owner',{answer:'가',ref:'r',revision:1}]),h=>h.put('node-a',['decision.applied','dec:x','iyen',{ref:'r',revision:1}])],
 ticket_without_next:['다음 담당 없음',10,11,h=>h.put('node-a',['ticket.seen','AB-1','iyen',{state:'In Progress',title:'티켓',updated_at:h.iso()}]),h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{ticket:'AB-1'})])],
 ready_to_merge:['병합 기다림',15,16,h=>h.put('node-a',['change.seen','pr:r#1','iyen',pr],['change.verdict','pr:r#1','iyen',{head_sha:'s1',gate:'review',result:'pass',ref:'r'}]),h=>h.put('node-a',['ob.open','ob:m','iyen',ob('dev',{kind:'merge',source_ref:'pr:r#1'})])],
 record_conflict:['기록 어긋남',0,1,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev')],['ob.cancelled','ob:x','iyen',{why:'그만'}],['ob.cancelled','ob:x','iyen',{why:'또'},'k:bad']),h=>h.db.query("SELECT work.resolve_record('k:bad','봤음')")],
 record_invalid:['기록 틀림',0,1,h=>h.put('node-a',['ob.open','ob:x','iyen',{kind:'handoff',title:'기한 없음',holder:'dev'},'k:bad']),h=>h.db.query("SELECT work.resolve_record('k:bad','봤음')")],
 record_parked:['기록 기다림',5,6,h=>h.put('node-b',['message.handed','msg:slack:C/9#dev','dev']),h=>h.put('node-b',['message.received','msg:slack:C/9#dev','dev',{recipient:'dev',sender:'someone',posted_at:h.iso()}])],
 record_gap:['기록 빈틈',5,6,async h=>{h.gap=h.skipSeq('node-c');await h.put('node-c',['ob.open','ob:x','iyen',ob('dev')]);},h=>h.db.query("SELECT * FROM work.sync('node-c',$1::jsonb,$2)",[JSON.stringify([{seq:h.gap,key:'late',kind:'ob.open',subject:'ob:late',actor:'iyen',at:h.iso(),body:ob('dev')}]),h.iso()])],
 key_clash:['키 겹침',0,1,h=>h.put('node-a',['ob.open','ob:x','iyen',ob('dev'),'k:same'],['ob.open','ob:x','iyen',ob('po'),'k:same']),h=>h.db.query("SELECT work.resolve_record('k:same','봤음')")],
};
const asked=dec=>[['decision.asked',dec,'iyen',{title:'고르기'}],['effect.intended','eff:q:'+dec,'iyen',{kind:'slack_post',target:'C',ob_id:dec,recipient:'owner'}],['effect.settled','eff:q:'+dec,'iyen',{result:'confirmed',ref:'r'}]];

test('every rule of the schema has a case here',{skip},()=>{
 const sql=readFileSync(join(repo,'work-db/server/sql/schema.sql'),'utf8'),body=sql.slice(sql.indexOf('CREATE FUNCTION problems'),sql.indexOf('CREATE FUNCTION watch'));
 const rules=new Set([...body.matchAll(/^\s*SELECT '([a-z_]+)'/gm)].map(m=>m[1]));
 rules.delete('record_');for(const r of ['conflict','invalid','parked'])rules.add('record_'+r);
 assert.deepEqual(Object.keys(RULES).sort(),[...rules].sort());
});
for(const [rule,[label,quiet,at,raise,end]] of Object.entries(RULES))test(`${rule} rings once, for the lead, and closes when it is over (1, 2)`,{skip},async t=>{
 const h=await world(t),n=rule==='wait_cycle'?2:1;   // both works in a circle are named
 await raise(h);
 if(quiet>200)h.minute=quiet-1;
 await h.until(quiet);
 assert.deepEqual(h.lines(label),[],'too early');
 await h.until(at);
 assert.equal(h.lines(label).length,n);
 await h.until(at+8);
 assert.equal(h.lines(label).length,n,'rang again');
 const before=await h.alerts(rule);
 assert.equal(before.length,n);assert.ok(before.every(a=>a.delivered_at&&!a.cleared_at));
 await end(h);await h.until(at+9);
 assert.ok((await h.alerts(rule)).every(a=>a.cleared_at),'still open');
 assert.equal(h.lines(label).length,n);
});

test('a decision that waits for its answer, and work that waits for it within its deadline, never ring (1)',{skip},async t=>{
 const h=await world(t);
 await h.put('node-a',...asked('dec:x'),['ob.open','ob:x','iyen',ob('dev',{due_in:'73 hours',wait_decision:'dec:x',ticket:'AB-1'})],['ticket.seen','AB-1','iyen',{state:'In Progress',title:'티켓',updated_at:h.iso()}]);
 await h.until(4*1440,97);
 assert.deepEqual(h.sent,[]);
 await h.put('node-a',['decision.answered','dec:x','owner',{answer:'가',ref:'r',revision:1}]);
 await h.until(h.minute+32,8);
 assert.equal(h.lines('기한 지남').length,1);
});

test('works that wait for one answer past their deadlines ring once for the question, for the lead (9)',{skip},async t=>{
 const h=await world(t);
 await h.put('node-a',...asked('dec:x'),...[10,20,30].map(n=>['ob.open','ob:'+n,'iyen',ob('dev',{due_in:n+' min',wait_decision:'dec:x'})]));
 h.minute=1449;await h.until(1450);assert.deepEqual(h.sent,[]);
 await h.until(1451);
 assert.equal(h.lines().length,1);assert.match(h.lines('오래 기다림')[0],/고르기.*dec:x/);
 await h.put('node-a',['ob.cancelled','ob:10','iyen',{why:'그만'}]);
 await h.until(5*1440,97);assert.equal(h.lines().length,1);
 const [a]=await h.alerts('wait_overdue');assert.deepEqual([a.subject,a.notify,a.cleared_at],['dec:x','iyen',null]);
 await h.put('node-a',['decision.answered','dec:x','owner',{answer:'가',ref:'r',revision:1}]);
 await h.until(h.minute+1);assert.ok((await h.alerts('wait_overdue'))[0].cleared_at);
});

test('an answer that may be waiting on a silent machine, or a next run there, does not ring as missing (3)',{skip},async t=>{
 const h=await world(t);
 await h.put('node-a',...asked('dec:x'),['ob.open','ob:q','iyen',ob('dev',{due_in:'10 min',wait_decision:'dec:x'})]);
 h.minute=1445;await h.alive();
 await h.put('node-b',['ob.open','ob:x','dev',ob('dev')],['run.started','run:1','dev',{...lane,ob_id:'ob:x'}],['run.ended','run:1','dev',{outcome:'handed'}]);
 h.dead.add('node-a').add('node-b');
 await h.until(1475);
 assert.ok((await h.alerts('wait_overdue')).length&&(await h.alerts('run_handed_open')).length);
 assert.deepEqual([...h.lines('오래 기다림'),...h.lines('넘긴 일이 멈춤')],[]);
 h.dead.clear();await h.until(1480);
 assert.deepEqual([h.lines('오래 기다림').length,h.lines('넘긴 일이 멈춤').length],[1,1]);
});

test('run.quiet holds "no progress" until its time and no longer (1)',{skip},async t=>{
 const h=await world(t);h.beats['node-b']=[{run:'run:1'}];
 await h.put('node-b',['run.started','run:1','dev',lane],['run.quiet','run:1','dev',{until:h.iso(120),why:'예약 시각'}]);
 await h.until(140,5);assert.deepEqual(h.sent,[]);
 await h.until(141);assert.equal(h.lines('진전 없음').length,1);
});

test('two watches at the same moment never send the same alert (2)',{skip},async t=>{
 const h=await world(t);
 await h.put('node-a',...Array.from({length:60},(_,i)=>['ob.open','ob:'+i,'iyen',ob(i%2?'dev':'po',{due_in:'1 min'})]));
 h.minute=2;await h.alive();
 // Both as "lead": nothing but the DB keeps them apart.
 for(let i=0;i<4;i++){await Promise.all([h.look('lead'),h.look('standby',{role:'lead'})]);}
 const keys=h.lines('기한 지남').map(l=>/ob:\d+/.exec(l)[0]);
 assert.equal(keys.length,60);assert.equal(new Set(keys).size,60);
});

test('the standby is silent while the lead machine sends, and takes over after three minutes (2)',{skip},async t=>{
 const h=await world(t);await h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{due_in:'1 min'})]);
 for(h.minute=2;h.minute<5;h.minute++){await h.alive();await h.look('standby');}
 assert.deepEqual(h.sent,[]);
 h.minute=5;await h.alive();await h.look('standby');await h.look('lead');
 assert.deepEqual(h.sent.map(m=>m.from),['standby']);
});

test('a text that went out before the DB was lost is confirmed later, not sent again (2)',{skip},async t=>{
 const h=await world(t);await h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{due_in:'1 min'})]);
 h.minute=2;await h.alive();
 const open=async()=>{const c=await connect({host:sock,user:'postgres',database:h.name});return {...c,query:(sql,p)=>sql.includes('alert_sent')?Promise.reject(new Error('gone')):c.query(sql,p)};};
 await assert.rejects(h.look('lead',{open}),/gone/);
 assert.equal(h.sent.length,1);
 await h.until(20);
 assert.equal(h.lines('기한 지남').length,1);
 assert.ok((await h.alerts('overdue'))[0].delivered_at);
});

test('a failed send is tried again until it goes out',{skip},async t=>{
 const h=await world(t);await h.put('node-a',['ob.open','ob:x','iyen',ob('dev',{due_in:'1 min'})]);
 h.minute=2;await h.alive();await h.look('lead',{send:async()=>{throw new Error('send_failed 1');}});
 assert.deepEqual(h.sent,[]);
 assert.equal(JSON.parse(readFileSync(join(h.home,'node-a.json'),'utf8')).lastOkAt,undefined);   // so the old watches ring
 await h.until(10);assert.equal(h.lines('기한 지남').length,1);
 assert.ok(!h.sent[0].text.includes('두 번 보일'));
});

test('a silent machine is "모름" once; its work does not ring as stopped, before or after it returns (3)',{skip},async t=>{
 const h=await world(t);h.beats['node-b']=[{run:'run:1'}];
 await h.put('node-b',['run.started','run:1','dev',lane],['ob.open','ob:x','dev',ob('dev',{due_in:'25 min'})],['run.started','run:2','dev',{...lane,ob_id:'ob:x'}],
  ['run.ended','run:2','dev',{outcome:'ok'}],['run.started','run:s','dev',{kind:'service',service:'bridge'}]);
 await h.put('node-b',['ob.open','ob:late','dev',ob('dev',{due_in:'5 min'})]);
 h.beats['node-b'].push({run:'run:s'});
 await h.until(6);
 assert.deepEqual(h.lines().map(l=>/\[(.+?)\]/.exec(l)[1]),['기한 지남']);
 // The last thing heard: the service ended and a send began.
 h.minute=7;await h.put('node-b',['run.ended','run:s','dev',{outcome:'failed'}],['effect.intended','eff:1','dev',{kind:'slack_post',target:'C'}]);
 h.dead.add('node-b');
 await h.until(120);
 assert.deepEqual(h.lines().map(l=>/\[(.+?)\]/.exec(l)[1]),['기한 지남','모름']);
 // It comes back with what really happened; the deadline told before the silence is not told again.
 h.dead.delete('node-b');h.beats['node-b']=[{run:'run:1',progress_at:h.iso()}];
 await h.put('node-b',['run.started','run:s2','dev',{kind:'service',service:'bridge'}],['effect.settled','eff:1','dev',{result:'confirmed',ref:'r'}],['ob.done','ob:x','dev',{evidence:'링크',terminal:'끝'}]);
 h.beats['node-b'].push({run:'run:s2'});
 await h.until(124);
 assert.equal(h.lines('기한 지남').length,1);
 assert.deepEqual(h.lines().map(l=>/\[(.+?)\]/.exec(l)[1]).filter(l=>!['기한 지남','모름','기한 30분 넘김'].includes(l)),[]);
});

test('a finished worker told by its completion notice rings here only if nobody goes on (8)',{skip},async t=>{
 const h=await world(t),end=(n,key)=>h.put('node-b',['ob.open',key,'dev',ob('dev')],['run.started','run:'+n,'dev',{...lane,ob_id:key}],['run.ended','run:'+n,'dev',{outcome:'ok'}]);
 await end(1,'ob:handled');await end(2,'ob:left');
 await h.until(5);
 await h.put('node-b',['ob.done','ob:handled','dev',{evidence:'링크',terminal:'끝'}]);
 await h.until(COMPLETION_MS/MIN+10);
 const lines=h.lines();
 assert.equal(lines.length,1);assert.match(lines[0],/끝났는데 일이 남음.*run:2/);
});

test('with the DB stopped the lead is told after five minutes, once, and kept deadlines go on (4)',{skip},async t=>{
 const h=await world(t);
 await h.put('node-a',['ob.open','ob:told','iyen',ob('iyen',{due_in:'2 min'})],['ob.open','ob:kept','iyen',ob('iyen',{due_in:'9 min',title:'대조표'})],['ob.open','ob:done','iyen',ob('iyen',{due_in:'9 min'})],['ob.open','ob:dev','iyen',ob('dev',{due_in:'9 min'})]);
 await h.until(4);assert.equal(h.sent.length,1);
 h.sent.length=0;await h.db.end();pg('stop');
 const down=async minute=>{while(h.minute<minute){h.minute++;await h.look('lead');await h.look('standby');}};
 h.mine=async()=>new Set(['ob:kept','ob:other']);         // workd: ob:done was finished here meanwhile
 try{
  await down(9);assert.deepEqual(h.sent,[]);
  await down(10);
  assert.match(h.sent[0].text,/작업 DB에 닿지 않아요/);assert.equal((h.minute-5)*MIN,OUTAGE_MS);
  await down(60);
  assert.equal(h.sent.length,2);assert.match(h.sent[1].text,/대조표 · ob:kept/);assert.ok(h.sent.every(m=>m.from==='lead'));
 }finally{pg('start');}
 // Back: the deadline that rang from the copy is confirmed in the DB and does not ring a second time.
 h.db=await connect({host:sock,user:'postgres',database:h.name});
 const query=(sql,p)=>h.db.query(sql,p);
 for(const n of ['node-a','node-b','node-c'])await query("SELECT work.beat($1,'[]'::jsonb,$2)",[n,h.iso()]);
 await h.look('lead');
 const rows=await query("SELECT subject,delivered_ref FROM work.alert WHERE rule='overdue' AND delivered_at IS NOT NULL ORDER BY subject");
 assert.ok(rows.some(r=>r.subject==='ob:kept'));
 assert.ok(!h.sent.slice(2).some(m=>/\[기한 지남\].*(ob:kept|ob:told)/.test(m.text)));
 await h.db.end();
});

test('a login with only the watch role can do all of it',{skip},async t=>{
 const h=await world(t);psql('postgres','CREATE ROLE watcher LOGIN; GRANT work_watch TO watcher');
 // No test clock for this login: the DB uses its own.
 const now=new Date();psql(h.name,`UPDATE work.node SET last_sync_at=now()`);
 await h.db.query('SELECT * FROM work.sync($1,$2::jsonb)',['node-a',JSON.stringify([{seq:1,key:'key:1',kind:'ob.open',subject:'ob:x',actor:'iyen',at:new Date(now-3600000).toISOString(),body:ob('iyen',{due_in:'1 min'})}])]);
 const open=()=>connect({host:sock,user:'watcher',database:h.name});
 await tick({cfg:{mode:'on',role:'lead',node:'node-a',stateFile:join(h.home,'s.json')},open,mine:async()=>null,log:x=>h.logs.push(x),
  sender:{find:async()=>new Map(),send:async m=>{h.sent.push(m);return 'r';}}});
 assert.deepEqual(h.logs,[]);assert.equal(h.lines('기한 지남').length,1);
 assert.ok((await h.alerts('overdue'))[0].delivered_at);
});

test('the DB takes every outcome the ledger makes, opens what is carried on, and refuses an end without one (6)',{skip},async t=>{
 const h=await world(t),config={mode:'on',actors:['iyen','dev']},now=T0;
 const close=async(id,args)=>{
  const msg=`msg:slack:C/${id}#iyen`;
  const [,r]=await h.put('node-a',['message.received',msg,'receiver',{recipient:'iyen',sender:'owner',posted_at:h.iso(),reply:{title:'답하기',due_in:'30 min'}}],['message.closed',msg,'iyen',args?outcomeOf({source:'slack'},args,{now,config}):{}]);
  return r.result+(r.detail?':'+r.detail:'');
 };
 assert.equal(await close(1,['--replied','slack:C/9']),'applied');
 assert.equal(await close(2,['--no-reply','인사라 답이 필요 없어요']),'applied');
 assert.equal(await close(3,['--carry','대조표 채우기','--by','2h','--to','dev']),'applied');
 assert.equal(await close(4,['--replied','slack:C/9','--carry','하나','--by','1h','--carry','둘','--by','3d']),'applied');
 assert.match(await close(5),/^(invalid|conflict)/);
 const open=await h.db.query("SELECT ob_id,holder,due_at FROM work.obligation WHERE state='open' ORDER BY ob_id");
 assert.deepEqual(open.map(o=>[o.ob_id,o.holder,(o.due_at-T0)/MIN]),[['ob:carry:msg:slack:C/3#iyen:1','dev',120],['ob:carry:msg:slack:C/4#iyen:1','iyen',60],['ob:carry:msg:slack:C/4#iyen:2','iyen',4320],['ob:reply:msg:slack:C/5#iyen','iyen',30]]);
 await h.put('node-a',['ob.open','ob:x','iyen',ob('dev')]);
 const done=async body=>{const [r]=await h.put('node-b',['ob.done','ob:x','dev',body]);return r.detail??r.result;};
 assert.equal(await done({terminal:'끝'}),'evidence_required');
 assert.equal(await done({evidence:'링크'}),'next_required');
 assert.equal(await done({evidence:'링크',next:[ob('po',{title:'검수'})]}),'applied');
 assert.equal((await h.db.query("SELECT holder FROM work.obligation WHERE parent_id='ob:x' AND state='open'"))[0].holder,'po');
});

test('what was open in the old books is open in the DB, each with a holder and a time (7)',{skip},async t=>{
 const h=await world(t),alarms=join(h.home,'alarms'),worklog=join(h.home,'worklog.jsonl'),paths={worklog,alarms},actors=['iyen','dev','po'];
 const add=(id,title)=>JSON.stringify({op:'add',id,at:h.iso(),title,source:'slack:C/'+id});
 mkdirSync(alarms);
 writeFileSync(worklog,[add('0000000a','대조표'),add('0000000b','끝난 일'),JSON.stringify({op:'close',id:'0000000b',at:h.iso(),result:'끝'}),add('0000000c','둘째')].join('\n')+'\n{"op":"ad');
 for(const [id,state] of [['a1','armed'],['a2','fired'],['a3','armed']])writeFileSync(join(alarms,id+'.json'),JSON.stringify({id,note:'다시 보기\n둘째 줄',due:h.iso(600),state,createdAt:h.iso()}));
 // The work command as INTERFACE.md gives it, answered by the real DB.
 const work=async args=>{
  const opt=name=>args[args.indexOf('--'+name)+1];
  if(args[0]==='mine')return {ok:true,value:await h.db.query('SELECT ob_id,kind,title,due_at,state,waits_for,source_ref,rev,epoch FROM work.v_open WHERE who=$1',[opt('who')])};
  if(args[0]==='show')return (await h.db.query('SELECT 1 FROM work.obligation WHERE ob_id=$1',[args[1]])).length?{ok:true,value:{}}:{ok:false,code:'NOT_FOUND'};
  const [r]=await h.put('node-a',['ob.open',opt('key'),'iyen',{kind:opt('kind'),title:opt('title'),holder:opt('to'),due_at:opt('by'),source_ref:opt('source')}]);
  return r.result==='applied'?{ok:true,value:{ob_id:opt('key'),due_at:opt('by'),queued:true}}:{ok:false,code:r.detail==='already_open'?'ALREADY_OPEN':'REFUSED'};
 };
 const draft=plan(paths);
 assert.equal(draft.length,4);
 await assert.rejects(apply(draft,{work,actors,now:T0}),/holder_and_due_required/);
 assert.equal((await check(paths,{work,actors})).onlyOld.length,4);
 draft[0].holder='dev';draft[0].due=h.iso(90);
 assert.equal((await apply(draft,{work,actors,fill:true,now:T0})).opened.length,4);
 const again=await apply(draft,{work,actors,fill:true,now:T0});
 assert.deepEqual([again.opened.length,again.already.length],[0,4]);
 assert.deepEqual(await check(paths,{work,actors}),{old:4,moved:4,onlyOld:[],closedInNew:[],incomplete:[],equal:true});
 const rows=await h.db.query("SELECT holder,due_at,title FROM work.obligation ORDER BY ob_id");
 assert.equal(rows.length,4);assert.ok(rows.every(r=>r.holder&&r.due_at));assert.ok(rows.every(r=>!r.title.includes('둘째 줄')));
 // Something written only to the old book afterwards shows up.
 writeFileSync(worklog,add('0000000d','나중 일')+'\n');
 assert.deepEqual((await check(paths,{work,actors})).onlyOld,['ob:worklog:0000000d']);
});

test('tickets against the real DB with the watch login: no work and another deadline are told; a matching one rings as overdue (13)',{skip},async t=>{
 const h=await world(t);
 await h.put('node-a',['ob.open','ob:391','iyen',ob('dev',{ticket:'IYEN-391',due_in:'8 hours'})],['ob.open','ob:383','iyen',ob('dev',{ticket:'IYEN-383',due_in:'30 min'})]);
 const issue=(identifier,min)=>({identifier,url:'u',state:{name:'In Progress'},description:'stall-hold-until: '+h.iso(min)});
 const issues=[issue('IYEN-391',5),issue('IYEN-383',30),issue('IYEN-333',5)];
 psql('postgres',`DO $$ BEGIN CREATE ROLE ticket_watcher LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$; GRANT work_watch TO ticket_watcher`);
 const c=await connect({host:sock,user:'ticket_watcher',database:h.name});t.after(()=>c.end());
 const {workDb}=await import('./db.mjs');
 assert.deepEqual((await workDb(c.query).ticketWork()).map(w=>w.ticket).sort(),['IYEN-383','IYEN-391']);
 const look=()=>tick({cfg:{mode:'on',role:'lead',node:'node-a',stateFile:join(h.home,'n.json')},now:T0+h.minute*MIN,dbNow:()=>h.iso(),mine:async()=>null,log:x=>h.logs.push(x),tickets:async()=>issues,
  open:()=>connect({host:sock,user:'postgres',database:h.name}),sender:{find:async()=>new Map(),send:async m=>{h.sent.push(m);return 'r:'+m.id;}}});
 while(h.minute<45){h.minute++;await h.alive();await look();}
 assert.deepEqual(h.lines('티켓과 DB가 다름').map(l=>/IYEN-\d+/.exec(l)[0]).sort(),['IYEN-333','IYEN-391']);
 assert.match(h.lines('기한 지남')[0],/담당 dev/);
});
