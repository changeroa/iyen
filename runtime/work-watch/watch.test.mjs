// The parts of the watch that need no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadConfig} from './config.mjs';
import {recordOld} from './old-watch.mjs';
import {compare,daily,judge,refs,week} from './compare.mjs';
import {commandSender,idOf,inboxSender,mark} from './send.mjs';
import {line,mineFrom,tick} from './watch.mjs';
import {mismatches} from './tickets.mjs';
import {enqueue,list} from '../inbox.mjs';

const NOW=Date.parse('2026-12-20T03:00:00Z'),MIN=60000,DAY=1440*MIN;
function home(t,cfg){
 const dir=mkdtempSync(join(tmpdir(),'work-watch-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'watch.json');if(cfg)writeFileSync(file,JSON.stringify(cfg));
 return {dir,file,load:()=>loadConfig(file),state:s=>writeFileSync(join(dir,'watch-state.json'),JSON.stringify(s)),old:()=>readFileSync(join(dir,'old-watch.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l))};
}
const env=(t,values)=>{for(const [k,v] of Object.entries(values)){const was=process.env[k];process.env[k]=v;t.after(()=>was===undefined?delete process.env[k]:process.env[k]=was);}};

test('with no switch file the watch does nothing and the old watches ring as before (8)',async t=>{
 const h=home(t);
 assert.equal(h.load().mode,'off');
 assert.equal(recordOld('stall-sweep',[{key:'a',text:'x'}],{load:h.load}),false);
 assert.equal(existsSync(join(h.dir,'old-watch.jsonl')),false);
 await tick({cfg:h.load(),open:()=>assert.fail('opened')});
 const r=spawnSync(process.execPath,[fileURLToPath(new URL('watch.mjs',import.meta.url))],{env:{...process.env,WORK_WATCH_CONFIG:h.file},encoding:'utf8'});
 assert.deepEqual([r.status,r.stdout,r.stderr],[0,'','']);
});

test('the old watches go quiet only while the new one is on and sees the DB, and leave a record (4, 8)',t=>{
 const f=[{key:'a',text:'AB-1 멈춤'}],ask=(cfg,lastOkAt)=>{const h=home(t,cfg);if(lastOkAt)h.state({lastOkAt:new Date(lastOkAt).toISOString()});return [recordOld('stall-sweep',f,{now:NOW,load:h.load}),h];};
 assert.equal(ask({mode:'shadow'},NOW)[0],false);
 const [quiet,h]=ask({mode:'on'},NOW-MIN);
 assert.equal(quiet,true);assert.deepEqual(h.old(),[{at:new Date(NOW).toISOString(),source:'stall-sweep',key:'a',text:'AB-1 멈춤',rang:false}]);
 assert.equal(ask({mode:'on'},NOW-11*MIN)[0],false);
 assert.equal(ask({mode:'on'})[0],false);
 t.mock.method(console,'error',()=>{});
 const broken=home(t);writeFileSync(broken.file,'{');
 assert.equal(recordOld('stall-sweep',f,{load:broken.load}),false);
});

test('an outage shorter than five minutes is not told; only the lead machine tells one (4)',async t=>{
 const h=home(t,{mode:'on',node:'node-a'}),sent=[];
 const down=async(minute,role='lead')=>tick({cfg:{...h.load(),role},now:NOW+minute*MIN,open:async()=>{throw Object.assign(new Error('x'),{code:'ECONNREFUSED'});},mine:async()=>null,log:()=>{},sender:{send:async m=>{sent.push(m);return 'r';}}});
 const up=minute=>tick({cfg:h.load(),now:NOW+minute*MIN,open:async()=>({query:async()=>[],end:async()=>{}}),log:()=>{},sender:{}});
 await down(0);await down(4);await up(5);await down(6);await down(10);assert.deepEqual(sent,[]);
 await down(11);await down(12);await down(300);
 assert.equal(sent.length,1);assert.match(sent[0].text,/ECONNREFUSED/);
 await up(301);await down(302);await down(307);assert.equal(sent.length,2);
 const s=home(t,{mode:'on',node:'node-b'});h.load=s.load;
 await down(0,'standby');await down(30,'standby');assert.equal(sent.length,2);
});

test('the inbox takes an alert once, and finds one that another machine posted to Slack (2)',async t=>{
 const h=home(t),inbox=join(h.dir,'inbox');env(t,{DORI_INBOX_DIR:inbox,DORI_CONFIG:join(h.dir,'none.json')});
 const s=await inboxSender(),id=idOf(['1-a','2-b']);
 assert.equal(id,idOf(['2-b','1-a']));
 const ref=await s.send({id,text:'본문 '+mark('1-a')});await s.send({id,text:'본문 '+mark('1-a')});
 assert.equal(list(inbox).length,1);assert.equal(list(inbox)[0].class,'needed');assert.equal(ref,'inbox:'+list(inbox)[0].eventId);
 enqueue({source:'slack',id:'s1',text:'[감시] '+mark('7-z')},inbox);
 assert.deepEqual([...await s.find(['1-a','7-z','9-q'])],[['1-a',ref],['7-z','inbox:slack-s1']].sort((a,b)=>a[0]<b[0]?-1:1).filter(Boolean));
});

test('the send command gets the text as one argument, and its failure says nothing of it',async()=>{
 const node=process.execPath,s=commandSender([node,'-e','console.log("SENT "+process.argv[1])','<@BOT> {text} {id}']);
 assert.equal(await s.send({id:'i1',text:'가 $& "나" {id}'}),'SENT <@BOT> 가 $& "나" {id} i1');
 const e=await commandSender([node,'-e','process.exit(3)','{text}']).send({id:'i',text:'비밀'}).catch(e=>e);
 assert.equal(e.message,'send_failed 3');
 assert.throws(()=>commandSender(['slack-post']),/needs/);
});

test('a title cannot become a mention or a second line',()=>{
 const text=line({id:'3',rule:'overdue',subject:'ob:x',notify:'dev',message:'dev 기한 지남: <!channel> 가\n나',raised_at:new Date(NOW)});
 assert.doesNotMatch(text,/[<>\n]/);assert.match(text,/^- \[기한 지남\] .* · ob:x · 담당 dev \(알림 3-\w+\)$/);
});

test('the copy of deadlines is used whenever workd gives no list',async t=>{
 const h=home(t),bin=(name,out,code=0)=>{const f=join(h.dir,name);writeFileSync(f,`#!/bin/sh\nprintf '%s' '${out}'\nexit ${code}\n`,{mode:0o755});return mineFrom(f)('iyen');};
 assert.deepEqual(await bin('a','[{"ob_id":"ob:x"}]'),new Set(['ob:x']));
 assert.deepEqual(await bin('b','{"items":[{"ob_id":"ob:x"}],"stale_since":"t"}'),new Set(['ob:x']));
 for(const [out,code] of [['[]',0],['{"error":"OFFLINE"}',1],['',0],['[{"ob_id":"ob:x"}]',1]])assert.equal(await bin('c'+code+out.length,out,code),null,out);
 assert.equal(await mineFrom(join(h.dir,'none'))('iyen'),null);
});

const alert=(id,extra)=>({id:String(id),rule:'overdue',subject:'ob:'+id,message:'m',raised_at:new Date(NOW),cleared_at:null,delivered_at:new Date(NOW),...extra});
test('an old finding is matched by ticket, thread or stuck role, near its time (5)',()=>{
 assert.deepEqual([...refs('AB-12 https://x.slack.com/archives/C1/p1700000000000100 C1/1700000001.000200')],['AB-12','1700000000.000100','1700000001.000200']);
 const old=(key,text,at=NOW)=>({at:new Date(at).toISOString(),source:'bot-overdue',key,text});
 const alerts=[alert(1,{ticket:'AB-1'}),alert(2,{source_ref:'slack:C1/1700000001.000200',cleared_at:new Date(NOW+MIN)}),alert(3,{rule:'not_started',subject:'dev'}),alert(4,{ticket:'AB-4',delivered_at:null}),alert(5,{ticket:'AB-5',rule:'effect_unknown'})];
 const r=compare([old('a','AB-1 멈춤'),old('b','NORESULT po C1/1700000001.000200'),old('c','NOETA dev C2/1700000009.000200'),old('d','AB-4 멈춤'),old('e','AB-5 멈춤'),
  old('b2','NORESULT po C1/1700000001.000200',NOW+4*3600000),old('f','AB-9 멈춤')],alerts);
 assert.deepEqual(r.both.map(f=>[f.key.split(/[:@]/)[1],f.alerts]),[['a',['1']],['b',['2']],['c',['3']]]);
 assert.deepEqual(r.oldOnly.map(f=>f.key.split(/[:@]/)[1]),['d','e','b2','f']);
 assert.deepEqual(r.newOnly.map(a=>[a.id,a.sent]),[['4',false],['5',true]]);
});

test('each day gets one file, the lead is asked about old-only findings, and seven clean days pass (5)',async t=>{
 const h=home(t,{mode:'on',node:'node-a'}),sent=[],start=Date.parse('2026-12-01T00:00:00+09:00');
 h.state({onSince:new Date(start-MIN).toISOString()});
 writeFileSync(join(h.dir,'old-watch.jsonl'),[[2,'AB-1 멈춤'],[4,'AB-2 멈춤']].map(([d,text])=>JSON.stringify({at:new Date(start+d*DAY+MIN).toISOString(),source:'stall-sweep',key:text.slice(0,4),text})).join('\n')+'\n');
 const run=day=>daily({cfg:h.load(),now:start+day*DAY+9*60*MIN,db:{history:async()=>[]},sender:{send:async m=>sent.push(m)}});
 assert.deepEqual(await run(1),['2026-11-30','2026-12-01']);
 assert.deepEqual(await run(1),[]);
 assert.deepEqual(await run(5),['2026-12-02','2026-12-03','2026-12-04','2026-12-05']);     // days the job missed
 assert.deepEqual(sent.map(m=>m.id),['watch-diff-2026-12-03','watch-diff-2026-12-05']);
 const at=day=>week(h.load(),start+day*DAY+9*60*MIN);
 assert.equal(at(5).clean,0);                                          // nobody judged yet
 const key=(day,i=0)=>JSON.parse(readFileSync(join(h.dir,'watch-diff',day+'.json'),'utf8')).oldOnly[i].key;
 judge({cfg:h.load(),day:'2026-12-05',key:key('2026-12-05'),verdict:'false',why:'답이 이미 나갔음'});
 judge({cfg:h.load(),day:'2026-12-03',key:key('2026-12-03'),verdict:'real',why:'정말 멈췄음'});
 assert.equal(at(5).clean,2);
 assert.throws(()=>judge({cfg:h.load(),day:'2026-12-05',key:'없음',verdict:'false',why:'x'}),/no_such/);
 assert.throws(()=>judge({cfg:h.load(),day:'2026-12-05',key:'x',verdict:'false',why:' '}),/usage/);
 await run(9);assert.deepEqual([at(9).clean,at(9).passed],[6,false]);
 await run(10);assert.deepEqual([at(10).clean,at(10).passed],[7,true]);
 assert.equal(at(12).clean,0);                                         // a day without a file ends the row
});

test('after the watch was off, the days before it came back on do not count (5)',async t=>{
 const h=home(t,{mode:'on',node:'node-a'}),start=Date.parse('2026-12-01T00:00:00+09:00');
 const run=(day,onSince)=>{h.state({onSince:new Date(onSince).toISOString()});return daily({cfg:h.load(),now:start+day*DAY+MIN,db:{history:async()=>[]},sender:{}});};
 await run(6,start);assert.equal(week(h.load(),start+6*DAY+MIN).clean,6);
 await run(7,start+6*DAY+60*MIN);assert.equal(week(h.load(),start+7*DAY+MIN).clean,0);
 await tick({cfg:{...h.load(),mode:'off'}});
 assert.deepEqual(JSON.parse(readFileSync(join(h.dir,'watch-state.json'),'utf8')),{});
});

const issue=(identifier,state,hold)=>({identifier,url:'https://linear.app/x/'+identifier,state:{name:state},description:hold?'본문\nstall-hold-until: '+hold:'본문'});
const held=at=>new Date(at).toISOString();
const work=(ticket,at)=>({ticket,due_at:new Date(at)});

test('a ticket the DB does not know, or knows with another deadline, differs (13)',()=>{
 const past=held(NOW-60*MIN),ahead=held(NOW+60*MIN);
 const found=mismatches([issue('IYEN-391','In Progress',past),issue('IYEN-333','Ready',past),issue('IYEN-1','검수',past),issue('IYEN-2','Ready'),issue('IYEN-3','In Progress'),
  issue('IYEN-4','Ready',ahead),issue('IYEN-5','To Do'),issue('IYEN-6','검수'),issue('IYEN-7','In Progress',past),issue('IYEN-8','In Progress'),issue('IYEN-9','Ready',ahead)],
  [work('IYEN-391',NOW+420*MIN),work('IYEN-7',NOW-60*MIN+1000),work('IYEN-7',NOW+DAY),work('IYEN-8',NOW+DAY),work('IYEN-9',NOW+DAY)],NOW);
 assert.deepEqual(found.map(f=>f.ticket),['IYEN-391','IYEN-333','IYEN-1','IYEN-2','IYEN-3']);
 assert.match(found[0].message,/미룬 시각\(12-20 11:00\)이 지났는데 DB 기한은 12-20 19:00/);
 assert.match(found[3].message,/Ready인데 DB에 열린 일이 없음/);
});

test('the lead is told a difference once after ten minutes; an unread Linear changes nothing (13)',async t=>{
 const h=home(t,{mode:'on',node:'node-a'}),sent=[],logs=[];
 let issues=[issue('IYEN-333','Ready')],dues=[],broken=false,failSend=false,reads=0;
 const look=(minute,role='lead')=>tick({cfg:{...h.load(),role},now:NOW+minute*MIN,log:x=>logs.push(x),
  tickets:async()=>{reads++;if(broken)throw new Error('linear_lookup_failed:500');return issues;},
  open:async()=>({query:async sql=>sql.includes('FROM work.obligation WHERE state')?dues:[],end:async()=>{}}),
  sender:{send:async m=>{if(failSend)throw new Error('send_failed 1');sent.push(m);return 'r';}}});
 const state=()=>JSON.parse(readFileSync(join(h.dir,'watch-state.json'),'utf8'));
 await look(0,'standby');assert.equal(reads,0);
 await look(0);await look(1);await look(5);assert.deepEqual([reads,sent.length],[2,0]);
 failSend=true;await look(10);assert.notEqual(state().lastOkAt,new Date(NOW+10*MIN).toISOString());     // so the old watches ring
 failSend=false;await look(15);
 assert.equal(sent.length,1);assert.match(sent[0].text,/\[티켓과 DB가 다름\] IYEN-333 Ready인데.*\(알림 T-IYEN-333-/);
 await look(20);broken=true;issues=[];await look(25);
 assert.equal(state().ticketLog[0].cleared_at,null);assert.match(logs.at(-1),/linear_unreadable/);
 assert.equal(sent.length,1);
 broken=false;issues=[issue('IYEN-333','Ready')];dues=[work('IYEN-333',NOW+DAY)];await look(30);
 assert.ok(state().ticketLog[0].cleared_at);assert.deepEqual(state().tickets,{});
 dues=[];await look(35);await look(45);assert.equal(sent.length,2);
});

test('what the Linear comparison told pairs with an old finding of the same ticket (13, 5)',async t=>{
 const h=home(t,{mode:'on',node:'node-a'}),start=Date.parse('2026-12-01T00:00:00+09:00'),at=new Date(start+60*MIN).toISOString();
 h.state({onSince:new Date(start-MIN).toISOString(),ticketLog:[{id:'T-AB-1',rule:'ticket_db',subject:'AB-1',ticket:'AB-1',message:'AB-1 x',raised_at:at,delivered_at:at,cleared_at:null}]});
 writeFileSync(join(h.dir,'old-watch.jsonl'),JSON.stringify({at,source:'stall-sweep',key:'AB-1',text:'AB-1 멈춤'})+'\n');
 await daily({cfg:h.load(),now:start+DAY+MIN,db:{history:async()=>[]},sender:{send:async()=>assert.fail('old only')}});
 assert.deepEqual(JSON.parse(readFileSync(join(h.dir,'watch-diff','2026-12-01.json'),'utf8')).both[0].alerts,['T-AB-1']);
});
