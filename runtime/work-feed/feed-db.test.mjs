// The feed against the real schema on a temporary PostgreSQL 18 (work-db/test/tmp-pg.sh). Skipped where there is none.
import test,{after,before} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connect} from '../work-watch/db.mjs';
import {createFeed,poster,run} from './feed.mjs';
import {MASK,masker,sha256} from './mask.mjs';
import {snapshot} from './rows.mjs';
import {fakeReceiver} from './fake-receiver.mjs';

const repo=fileURLToPath(new URL('../..',import.meta.url)),pgDir=process.env.WORK_DB_PG||join(homedir(),'.local/share/work-db/pg18');
const skip=!existsSync(join(pgDir,'bin/initdb'))&&'no PostgreSQL 18: set WORK_DB_PG (work-db/backup/bin/get-pg18.sh)';
let dir,sock,env,count=0;
const psql=(db,sql)=>{
 const r=spawnSync('psql',['-h',sock,'-U','postgres','-d',db,'-qAtX','-v','ON_ERROR_STOP=1'],{input:sql,encoding:'utf8',env});
 if(r.status)throw new Error(r.stderr);return r.stdout.trim();
};
const pg=action=>execFileSync(join(repo,'work-db/test/tmp-pg.sh'),[action],{env,stdio:['ignore','ignore','inherit']});
before(()=>{
 if(skip)return;
 dir=mkdtempSync(join(tmpdir(),'work-feed-pg-'));sock=mkdtempSync('/tmp/wfpg.');   // a socket path has to be short
 env={...process.env,WORK_DB_TEST_DIR:dir,WORK_DB_TEST_SOCK:sock,PATH:join(pgDir,'bin')+':'+process.env.PATH,LD_LIBRARY_PATH:join(pgDir,'lib')};
 pg('init');pg('start');
 psql('postgres','CREATE DATABASE base');
 for(const file of ['server/sql/schema.sql','test/seed.sql'])psql('base',readFileSync(join(repo,'work-db',file),'utf8'));
 psql('postgres','CREATE ROLE board LOGIN; GRANT work_read TO board; CREATE ROLE watcher LOGIN; GRANT work_watch TO watcher');
});
after(()=>{if(!dir)return;try{pg('stop');}catch{}rmSync(dir,{recursive:true,force:true});rmSync(sock,{recursive:true,force:true});});

const ob=(extra={})=>({kind:'handoff',title:'할 일',holder:'dev',due_in:'3 hours',...extra});
const lane={kind:'lane',address:'node-b/w1'};

// A fresh DB written to by an administrator, and a feed that reads it with a login that may only read.
async function world(t,{login='board',timeout=10000}={}){
 const name='f'+(++count);psql('postgres',`CREATE DATABASE ${name} TEMPLATE base`);
 const admin=await connect({host:sock,user:'postgres',database:name});t.after(()=>admin.end());
 const receiver=await fakeReceiver();t.after(()=>receiver.close());
 const seq={},next=node=>{seq[node]=(seq[node]??0)+1;return seq[node];};
 const h={name,admin,receiver,minute:0,logs:[],dbConfig:{host:sock,user:login,database:name},
  events:(node,...list)=>JSON.stringify(list.map(([kind,subject,actor,body={},at=new Date().toISOString()])=>{const n=next(node);return {seq:n,key:kind+':'+node+n,kind,subject,actor,at,body};})),
  async put(node,...list){
   const out=await admin.query('SELECT * FROM work.sync($1,$2::jsonb)',[node,h.events(node,...list)]);
   assert.ok(out.every(r=>r.result==='applied'),JSON.stringify(out));
  },
  beat:(node,...runs)=>admin.query('SELECT work.beat($1,$2::jsonb)',[node,JSON.stringify(runs)]),
  start:()=>createFeed({log:x=>h.logs.push(x),now:()=>h.minute*60000,post:poster({url:receiver.url,token:{clientId:'id',clientSecret:'cs'}},timeout),
   read:()=>snapshot(()=>connect(h.dbConfig),{slack:'https://example.slack.com',mask:masker(h.hosts)})}),
  // Counts, states and times, read from the DB by other statements than the feed's.
  async same(){
   const iso=v=>v?.toISOString()??null;
   /** @type {Record<string,[string,(r:any)=>any[],(r:any)=>any[]]>} */
   const pairs={
    obligation:["SELECT ob_id,state,due_at,closed_at,progress_at,started_at FROM work.obligation WHERE state NOT IN ('done','cancelled') OR closed_at>=now()-interval '1 day'",r=>[r.ob_id,r.state,iso(r.due_at),iso(r.closed_at),iso(r.progress_at),iso(r.started_at)],r=>[r.ob_id,r.state,r.due_at,r.closed_at,r.progress_at,r.started_at]],
    run:["SELECT run_id,outcome,last_seen_at,progress_at,ended_at FROM work.run WHERE ended_at IS NULL OR ended_at>=now()-interval '1 day'",r=>[r.run_id,r.outcome,iso(r.last_seen_at),iso(r.progress_at),iso(r.ended_at)],r=>[r.run_id,r.outcome,r.last_seen_at,r.progress_at,r.ended_at]],
    node:['SELECT node_id,last_sync_at FROM work.node',r=>[r.node_id,iso(r.last_sync_at)],r=>[r.node_id,r.last_sync_at]],
    decision:['SELECT decision_id,asked_at,answered_at FROM work.decision',r=>[r.decision_id,iso(r.asked_at),iso(r.answered_at)],r=>[r.decision_id,r.asked_at,r.answered_at]],
    change:["SELECT change_id,ci,head_at,merged_at FROM work.change WHERE ticket IS NOT NULL",r=>[r.change_id,r.ci,iso(r.head_at),iso(r.merged_at)],r=>[r.change_id,r.ci,r.head_at,r.merged_at]],
   };
   for(const [table,[sql,want,have]] of Object.entries(pairs)){
    const rows=(await admin.query(sql)).map(want).sort();
    assert.deepEqual(receiver.rows(table).map(have).sort(),rows,table);
   }
  }};
 h.feed=h.start();
 return h;
}
const until=async(what,ms)=>{const from=performance.now();while(!what()){if(performance.now()-from>ms)assert.fail('not in time');await sleep(100);}return performance.now()-from;};

test('what is in scope: open and lately closed work, its last run, its changes, every node',{skip},async t=>{
 const h=await world(t),old=new Date(Date.now()-30*3600000).toISOString(),older=new Date(Date.now()-31*3600000).toISOString();
 await h.put('node-b',['ob.open','ob:open','dev',ob({ticket:'AB-1',due_in:'9 days',source_ref:'msg:slack:C0123456789/1700000000.000100#dev',report_to:'https://github.com/example/app/pull/1'}),older],
  ['ob.open','ob:new','dev',ob({ticket:'AB-2'})],['ob.cancelled','ob:new','dev',{why:'그만'}],['ob.open','ob:old','dev',ob({ticket:'AB-3'}),older],['ob.cancelled','ob:old','dev',{why:'그만'},old],
  ['run.started','run:1','dev',{...lane,ob_id:'ob:open'},older],['run.ended','run:1','dev',{outcome:'ok'},older],['run.started','run:2','dev',{...lane,ob_id:'ob:open'},old],['run.ended','run:2','dev',{outcome:'failed'},old],
  ['run.started','run:3','dev',{...lane,ob_id:'ob:old'},old],['run.ended','run:3','dev',{outcome:'ok'},old],['run.started','run:4','dev',lane,old],['run.started','run:5','dev',lane],['run.ended','run:5','dev',{outcome:'ok'}]);
 await h.put('node-a',...['AB-1','AB-2','AB-3'].map((ticket,i)=>['change.seen','pr:example/app#'+i,'iyen',{repo:'example/app',ticket,head_sha:'s'}]),
  ['decision.asked','dec:open','iyen',{title:'고르기'},old],['decision.asked','dec:old','iyen',{title:'고르기'},older],['decision.withdrawn','dec:old','iyen',{},old],['decision.asked','dec:new','iyen',{title:'고르기'}],
  ['decision.answered','dec:new','owner',{answer:'가',ref:'https://linear.app/x/issue/AB-1/slug#comment-1',revision:1}]);
 await h.feed.round();
 const ids=table=>h.receiver.rows(table).map(r=>Object.values(r)[0]).sort();
 assert.deepEqual(ids('obligation'),['ob:new','ob:open']);assert.deepEqual(ids('run'),['run:2','run:4','run:5']);
 assert.deepEqual(ids('change'),['pr:example/app#0','pr:example/app#1']);assert.deepEqual(ids('decision'),['dec:new','dec:open']);assert.deepEqual(ids('node'),['node-a','node-b','node-c']);
 assert.deepEqual(h.receiver.rows('obligation').find(r=>r.ob_id==='ob:open').links,['https://example.slack.com/archives/C0123456789/p1700000000000100','https://github.com/example/app/pull/1']);
 assert.deepEqual(h.receiver.rows('decision').find(r=>r.decision_id==='dec:new').links,['https://linear.app/x/issue/AB-1#comment-1']);
 assert.equal(h.receiver.rows('run')[0].max_silence,600);
 assert.match(h.logs.at(-1),/mismatch=0/);
});

test('the program itself, at its real pace: a state change and a bare beat arrive within a minute, and again after a restart',{skip,timeout:240000},async t=>{
 const h=await world(t,{login:'watcher'}),home=mkdtempSync(join(tmpdir(),'work-feed-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
 writeFileSync(join(home,'token.json'),JSON.stringify({clientId:'the-client-id',clientSecret:'the-client-secret'}),{mode:0o600});
 writeFileSync(join(home,'feed.json'),JSON.stringify({url:h.receiver.url,serviceToken:join(home,'token.json'),db:h.dbConfig}),{mode:0o600});
 let out='',child;
 const launch=()=>{child=spawn(process.execPath,[fileURLToPath(new URL('feed.mjs',import.meta.url))],{env:{...process.env,WORK_FEED_CONFIG:join(home,'feed.json')}});for(const s of [child.stdout,child.stderr])s.on('data',d=>{out+=d;});};
 t.after(()=>child.kill());
 await h.put('node-b',['ob.open','ob:x','dev',ob()],['run.started','run:1','dev',{...lane,ob_id:'ob:x'}]);
 launch();await until(()=>h.receiver.requests.length>=2,10000);await h.same();
 // Only a beat: nothing of it is in work.event.
 const progress=new Date().toISOString(),events=psql(h.name,'SELECT count(*) FROM work.event');
 await h.beat('node-b',{run:'run:1',seen_at:progress,progress_at:progress});
 assert.equal(psql(h.name,'SELECT count(*) FROM work.event'),events);
 const beat=await until(()=>h.receiver.rows('run')[0].progress_at===progress,60000);
 await h.put('node-b',['ob.done','ob:x','dev',{evidence:'링크',terminal:'끝'}]);
 const change=await until(()=>h.receiver.rows('obligation')[0].state==='done',60000);
 // The machine's row goes once a minute.
 const [{last_sync_at}]=await h.admin.query("SELECT last_sync_at FROM work.node WHERE node_id='node-b'");
 await until(()=>h.receiver.rows('node').find(n=>n.node_id==='node-b').last_sync_at===last_sync_at.toISOString(),90000);
 await h.same();
 t.diagnostic(`beat ${Math.round(beat)} ms, state ${Math.round(change)} ms`);
 child.kill();await new Promise(done=>child.once('exit',done));
 await h.put('node-b',['ob.open','ob:y','dev',ob()]);
 launch();await until(()=>h.receiver.rows('obligation').length===2,10000);await h.same();
 assert.ok(!/client|127\.0\.0\.1|wfpg/.test(out),out);
});

test('a transaction with the earlier event number that commits last is not lost, and neither is there twice',{skip},async t=>{
 const h=await world(t),slow=await connect({host:sock,user:'postgres',database:h.name});t.after(()=>slow.end());
 await slow.query('BEGIN');
 const [r]=await slow.query('SELECT * FROM work.sync($1,$2::jsonb)',['node-b',h.events('node-b',['ob.open','ob:first','dev',ob()])]);assert.equal(r.result,'applied');
 await h.put('node-a',['ob.open','ob:second','iyen',ob()]);
 await h.feed.round();
 assert.deepEqual(h.receiver.rows('obligation').map(o=>o.ob_id),['ob:second']);
 await slow.query('COMMIT');
 const order=(await h.admin.query("SELECT subject FROM work.event WHERE kind='ob.open' ORDER BY event_id")).map(e=>e.subject);
 assert.deepEqual(order,['ob:first','ob:second']);
 await h.feed.round();await h.feed.round();
 assert.deepEqual(h.receiver.rows('obligation').map(o=>o.ob_id).sort(),['ob:first','ob:second']);
 const kept=[...h.receiver.store.values()].filter(o=>o.table==='obligation');assert.deepEqual(kept.map(o=>o.writes),[1,1]);
 await h.same();
});

test('after ten minutes without the receiver, and after a restart of the feed, both sides are the same',{skip},async t=>{
 const h=await world(t);
 await h.put('node-b',['ob.open','ob:x','dev',ob({ticket:'AB-1'})],['ob.open','ob:y','dev',ob()],['run.started','run:1','dev',{...lane,ob_id:'ob:x'}]);
 await h.put('node-a',['change.seen','pr:r#1','iyen',{repo:'r',ticket:'AB-1',head_sha:'s'}],['decision.asked','dec:x','iyen',{title:'고르기'}]);
 await h.feed.round();await h.same();
 h.receiver.mode='dead';
 for(let i=0;i<30;i++){                       // thirty rounds of twenty seconds
  h.minute+=1/3;
  await h.beat('node-b',{run:'run:1',seen_at:new Date().toISOString(),progress_at:new Date().toISOString()});
  if(i===3)await h.put('node-b',['ob.done','ob:y','dev',{evidence:'링크',terminal:'끝'}]);
  if(i===9)await h.put('node-b',['ob.open','ob:z','dev',ob()],['ob.progress','ob:x','dev']);
  if(i===20)await h.put('node-a',['decision.answered','dec:x','owner',{answer:'가',ref:'r',revision:1}],['change.merged','pr:r#1','iyen',{sha:'s'}]);
  await assert.rejects(h.feed.round());
 }
 h.receiver.mode='ok';h.minute+=1;await h.feed.round();
 await h.same();assert.match(h.logs.at(-1),/^manifest rows=9 mismatch=0 missing=0 removed=0$/);
 await h.put('node-b',['ob.cancelled','ob:z','dev',{why:'그만'}],['run.ended','run:1','dev',{outcome:'ok'}]);
 h.feed=h.start();await h.feed.round();
 await h.same();assert.match(h.logs.at(-1),/mismatch=0/);
 // The receiver lost its store: the next list says how much, and one round later it is whole.
 h.receiver.store.clear();h.minute+=10;await h.feed.round();
 assert.match(h.logs.at(-1),/mismatch=9 missing=9/);
 await h.feed.round();await h.same();
});

test('text, detail, address, secrets and internal addresses in the DB are in no request, and the DB is as it was',{skip},async t=>{
 const h=await world(t);h.hosts=['buildbox'];
 const secrets={token:'ghp'+'_abcd1234efgh5678',key:'sk'+'-proj-abcd1234efgh',hex:'0123456789abcdef'.repeat(2),jwt:'eyJ'+'hbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl',pass:'hunter2hunter2',ip:'10.11.12.13',ip6:'fd12:3456::7',host:'db.prod.internal',own:'buildbox',
  text:'본문그대로',address:'node-b/창주소',detail:'실패한까닭',answer:'답의내용',evidence:'근거의내용',why:'그만둔까닭',service:'상설이름'};
 const all=`${secrets.token} ${secrets.key} ${secrets.hex} ${secrets.jwt} password=${secrets.pass} ${secrets.ip} ${secrets.ip6} ${secrets.host}`;
 await h.put('node-b',['ob.open','ob:x','dev',ob({title:`점검 ${all} ${secrets.own}`.slice(0,200),source_ref:secrets.text,report_to:'https://github.com/a/b?token='+secrets.token,ticket:'AB '+secrets.ip})],
  ['ob.open','ob:'+secrets.token,'dev',ob({title:'가'.repeat(180)+' '+secrets.hex.slice(0,19),wait_ob:'ob:x'})],['ob.open','ob:c','dev',ob()],['ob.cancelled','ob:c','dev',{why:secrets.why}],
  ['ob.open','ob:d','dev',ob()],['ob.done','ob:d','dev',{evidence:secrets.evidence,terminal:secrets.why,next:[ob()]}],
  ['run.started','run:'+secrets.ip,'dev',{kind:'service',service:secrets.service,address:secrets.address,ob_id:'ob:'+secrets.token}],['run.started','run:2','dev',lane],['run.ended','run:2','dev',{outcome:'failed',detail:secrets.detail}]);
 await h.put('node-a',['change.seen','pr:'+secrets.host,'iyen',{repo:secrets.own,ticket:'AB '+secrets.ip,head_sha:secrets.hex}],
  ['decision.asked','dec:x','iyen',{title:'😀'.repeat(150)+all.slice(0,45),ref:secrets.text}],['decision.answered','dec:x','owner',{answer:secrets.answer,ref:secrets.text,revision:1}]);
 // Without the check, titles may be longer than 200 as well.
 await h.admin.query("ALTER TABLE work.obligation DROP CONSTRAINT obligation_title_check");await h.admin.query("UPDATE work.obligation SET title=repeat('나',300) WHERE ob_id='ob:c'");
 const dump=()=>spawnSync('pg_dump',['-h',sock,'-U','postgres','-n','work','--data-only','--restrict-key=x',h.name],{encoding:'utf8',env,maxBuffer:1<<26});
 const before=dump();assert.equal(before.status,0,before.stderr);
 await h.feed.round();h.minute=10;await h.feed.round();
 const sent=h.receiver.requests.map(r=>r.body).join('\n');
 for(const [name,value] of Object.entries(secrets))assert.ok(!sent.includes(value)&&!sent.includes(JSON.stringify(value).slice(1,-1)),name+' was sent');
 for(const column of ['detail','address','evidence','terminal_reason','answer','body','service','source_ref','report_to','head_sha'])assert.ok(!sent.includes(`"${column}":`),column);
 const obs=Object.fromEntries(h.receiver.rows('obligation').map(o=>[o.ob_id,o])),hashed=sha256('ob:'+secrets.token);
 assert.ok(obs['ob:x'].title.startsWith('점검 '+MASK));assert.deepEqual(obs['ob:x'].links,[]);
 assert.equal([...obs['ob:c'].title].length,200);
 assert.ok(h.receiver.rows('run').some(r=>r.ob_id===hashed));assert.equal(obs[hashed].wait_ob,'ob:x');
 assert.equal(h.receiver.rows('change')[0].ticket,obs['ob:x'].ticket);
 assert.equal(dump().stdout,before.stdout);
});

test('while the receiver is dead or hangs, sync and beat neither fail nor wait, and no transaction is open',{skip},async t=>{
 const h=await world(t,{timeout:1500}),slowest=[];
 await h.put('node-b',['ob.open','ob:x','dev',ob()],['run.started','run:1','dev',lane]);
 for(const mode of ['hang','dead']){
  h.receiver.mode=mode;const seen=h.receiver.requests.length;
  const round=assert.rejects(h.feed.round(),mode==='hang'?/timeout/i:undefined);
  if(mode==='hang')await until(()=>h.receiver.requests.length>seen,5000);
  let worst=0;
  for(let i=0;i<20;i++){
   const from=performance.now();
   await h.put('node-b',['ob.progress','ob:x','dev']);await h.beat('node-b',{run:'run:1',seen_at:new Date().toISOString()});
   worst=Math.max(worst,performance.now()-from);
  }
  if(mode==='hang')assert.deepEqual(await h.admin.query("SELECT state FROM pg_stat_activity WHERE application_name IN ('work-feed','work-watch') AND usename='board'"),[]);
  assert.ok(worst<1000,`${worst} ms`);slowest.push(Math.round(worst));
  await round;
 }
 t.diagnostic(`slowest sync+beat: hang ${slowest[0]} ms, dead ${slowest[1]} ms`);
});

test('the look is one READ ONLY REPEATABLE READ transaction that holds up no writer, and the DB ends it if it stays',{skip},async t=>{
 const h=await world(t);let inside;
 const open=async()=>{const c=await connect(h.dbConfig);return {end:c.end,query:async(sql,p)=>{
  const rows=await c.query(sql,p);
  if(/FROM work\.run/.test(sql)){
   [inside]=await c.query("SELECT current_setting('transaction_read_only') ro,current_setting('transaction_isolation') iso,current_setting('transaction_timeout') max,pg_current_xact_id_if_assigned()::text xid");
   await h.put('node-b',['ob.open','ob:meanwhile','dev',ob()]);await h.beat('node-b');       // while the transaction is open
  }
  return rows;}};};
 const {rows}=await snapshot(open,{});
 assert.deepEqual(inside,{ro:'on',iso:'repeatable read',max:'10s',xid:null});
 assert.ok(!rows.some(r=>r.id==='ob:meanwhile'));
 assert.equal(rows.find(r=>r.id==='node-b').data.last_sync_at,null);    // as of the same moment as the rest
 // The feed's machine freezes inside the transaction: the DB lets go by itself.
 const frozen=await connect(h.dbConfig);t.after(()=>frozen.end());
 await frozen.query("SET transaction_timeout=300");await frozen.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await frozen.query('SELECT 1');
 await sleep(600);await assert.rejects(frozen.query('SELECT 1'));
});

test('a DB that is gone sends nothing, and the loop goes on by itself when it is back',{skip},async t=>{
 const h=await world(t),stop=new AbortController();
 await h.put('node-b',['ob.open','ob:x','dev',ob()]);
 const loop=run({round:h.feed.round,log:x=>h.logs.push(x),every:100,signal:stop.signal});
 await until(()=>h.receiver.requests.length>=3,5000);
 await h.admin.end();pg('stop');
 await until(()=>h.logs.some(l=>l.startsWith('feed_failed')),5000);
 const seen=h.receiver.requests.length;await sleep(500);assert.equal(h.receiver.requests.length,seen);
 pg('start');await until(()=>h.logs.includes('feed_ok_again'),10000);
 stop.abort();await loop;
 h.admin=await connect({host:sock,user:'postgres',database:h.name});
 assert.equal(h.receiver.rows('obligation').length,1);assert.ok(h.logs.filter(l=>l.startsWith('feed_failed')).length<=3);
 await h.admin.end();
});

test('hc windows: only those of runs sent, the same values as work.sessions, and a failure removes nothing',{skip},async t=>{
 const h=await world(t),started=new Date(Date.now()-600000).toISOString();
 await h.put('node-b',['ob.open','ob:x','dev',ob()],['run.started','run:1','dev',{...lane,address:'node-b/t1',ob_id:'ob:x'},started],
  ['run.started','run:2','dev',{...lane,address:'node-b/t2',ob_id:'ob:x'},started],['run.ended','run:2','dev',{outcome:'ok'},started]);
 const born=Date.now()-700000,win=(address,status)=>({address,born_ms:born,status,run_ids:[]});
 const observe=scan=>h.admin.query('SELECT work.observe($1,$2::jsonb)',['node-b',JSON.stringify({age_ms:0,...scan})]);
 // run:1's window comes first. run:2 ended a while ago; its window is sent too, and t9, which no run has, is not.
 const sent=()=>{const runs=Object.fromEntries(h.receiver.rows('run').map(r=>[r.run_id,r])),first=w=>Number(w.window_id===runs['run:1']?.window_id);
  return {runs,windows:h.receiver.rows('window').sort((a,b)=>first(b)-first(a))};};
 await observe({windows:[win('t1','working'),win('t2','working'),win('t9','working')]});
 await h.feed.round();
 let {windows,runs}=sent();
 assert.equal(windows.length,2);assert.deepEqual(Object.keys(windows[0]).sort(),['node_id','observed_at','reason','state','tried_at','window_id']);
 assert.deepEqual([runs['run:1'].window_id,runs['run:1'].window_link],[windows[0].window_id,'linked']);
 assert.deepEqual([runs['run:2'].window_id,runs['run:2'].window_link],[null,null]);
 const [seen]=await h.admin.query("SELECT window_id,window_state,observed_at FROM work.sessions() WHERE run_id='run:1'");
 assert.deepEqual([seen.window_id,seen.window_state,seen.observed_at.toISOString()],[windows[0].window_id,windows[0].state,windows[0].observed_at]);
 // The same cases as the receiver judges, asked of the DB.
 for(const c of JSON.parse(readFileSync(new URL('window-judgment.json',import.meta.url),'utf8'))){
  await h.admin.query("UPDATE work.window SET state=$1,reason=$2,observed_at='2027-01-01T00:00:00Z'",[c.state,c.reason]);
  const [row]=await h.admin.query("SELECT window_state FROM work.sessions($1) WHERE run_id='run:1'",[new Date(Date.parse('2027-01-01T00:00:00Z')+c.age*1000).toISOString()]);
  assert.equal(row.window_state,c.current,c.name);
 }
 await observe({windows:[win('t1','working')]});
 await observe({error:'timeout'});
 await h.feed.round();
 ({windows,runs}=sent());
 assert.deepEqual([windows[0].state,windows[0].reason,runs['run:1'].window_link],['working','timeout','linked']);
 await observe({windows:[]});
 h.feed=h.start();await h.feed.round();
 assert.deepEqual([sent().windows[0].state,sent().windows[0].reason],['gone',null]);
});

test('an unchanged window is written once in ten minutes, a machine at most once a minute, and failures say only a code',{skip},async t=>{
 const h=await world(t),started=new Date(Date.now()-600000).toISOString(),born=Date.now()-700000;
 await h.put('node-b',['ob.open','ob:x','dev',ob()],['run.started','run:1','dev',{...lane,address:'node-b/t1',ob_id:'ob:x'},started],
  ['run.started','run:5','dev',{...lane,address:'node-b/t5',ob_id:'ob:x'},started]);
 const observe=scan=>h.admin.query('SELECT work.observe($1,$2::jsonb)',['node-b',JSON.stringify({age_ms:0,...scan})]);
 const there=[{address:'t1',born_ms:born,status:'working',run_ids:[]},{address:'t5',bad:true,error:'timeout'}];
 const writes=(table,id)=>h.receiver.store.get(table+'\n'+id).writes;
 const round=async()=>{await h.feed.round();h.minute+=1/3;};
 const node=()=>h.receiver.rows('node').find(n=>n.node_id==='node-b'),run=id=>h.receiver.rows('run').find(r=>r.run_id===id);
 const scanned=async()=>(await h.admin.query("SELECT ok_at FROM work.window_scan WHERE node_id='node-b'"))[0].ok_at.toISOString();
 await observe({windows:there});await round();
 const [window]=h.receiver.rows('window');
 assert.deepEqual([node().hc_ok_at,node().hc_error],[await scanned(),null]);
 assert.deepEqual([run('run:1').window_reason,run('run:5').window_link,run('run:5').window_reason],[null,'unresolved','timeout']);
 for(let i=0;i<30;i++){await observe({windows:there});await round();}
 assert.equal(writes('window',window.window_id),1);
 assert.equal(writes('node','node-b'),11);                     // the first, then one a minute
 assert.ok(Date.parse(await scanned())-Date.parse(node().hc_ok_at)<60000);
 assert.match(h.logs.at(-1),/mismatch=0/);
 // A failing look is told at once, and the time of the last good one stays.
 const good=await scanned();
 await observe({error:'hc_unavailable'});await round();
 assert.deepEqual([node().hc_ok_at,node().hc_error,run('run:5').window_reason],[good,'hc_unavailable','hc_unavailable']);
 assert.equal(writes('window',window.window_id),2);
 // No scan at all: the time does not move however often the feed sends.
 const before=writes('node','node-b');
 for(let i=0;i<9;i++)await round();
 assert.deepEqual([node().hc_ok_at,writes('node','node-b')],[good,before]);
 // One window the good looks have passed by.
 await observe({windows:there});await round();
 await h.admin.query("UPDATE work.window SET observed_at=now()-interval '200 seconds'");
 const old=writes('window',window.window_id);
 await round();await round();
 assert.deepEqual([h.receiver.rows('window')[0].state,writes('window',window.window_id)],['unknown',old+1]);
 // Gone is one write.
 await observe({windows:[]});await round();await observe({windows:[]});await round();
 assert.deepEqual([h.receiver.rows('window')[0].state,writes('window',window.window_id)],['gone',old+2]);
});

// An ended run that a newer one has replaced is no longer looked at, but its window goes on changing (IYEN-365).
test('the window of an ended run is still sent when it changes, and the comparison counts it',{skip},async t=>{
 const h=await world(t),started=new Date(Date.now()-600000).toISOString(),born=Date.now()-700000;
 await h.put('node-b',['ob.open','ob:x','dev',ob()],['run.started','run:1','dev',{...lane,address:'node-b/t1',ob_id:'ob:x'},started]);
 const observe=windows=>h.admin.query('SELECT work.observe($1,$2::jsonb)',['node-b',JSON.stringify({age_ms:0,windows})]);
 const win=(address,status)=>({address,born_ms:born,status,run_ids:[]});
 const round=async()=>{await h.feed.round();h.minute+=1/3;};
 h.feed=h.start();
 await observe([win('t1','working')]);await round();
 const [first]=h.receiver.rows('window'),sent=()=>h.receiver.rows('window').find(w=>w.window_id===first.window_id);
 await h.put('node-b',['run.ended','run:1','dev',{outcome:'ok'}],['run.started','run:2','dev',{...lane,address:'node-b/t2',ob_id:'ob:x'}]);
 await observe([win('t1','idle')]);await round();
 assert.equal(sent().state,'stopped');
 await observe([]);await round();
 assert.equal(sent().state,'gone');
 // The receiver holds something else than the DB: the next comparison says so and puts it right.
 h.receiver.store.get('window\n'+first.window_id).hash='0'.repeat(64);
 h.minute+=10;await round();
 assert.match(h.logs.at(-1),/mismatch=1 /);
 await round();
 assert.equal(h.receiver.store.get('window\n'+first.window_id).hash===('0'.repeat(64)),false);
});
