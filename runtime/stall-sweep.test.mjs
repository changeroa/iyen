import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {classify,etaRunning,signalCommand,stallLine,sweep,turnFailure} from './stall-sweep.mjs';
import {threadOf} from './ticket-thread.mjs';
import {WAIT_LABEL_ID} from './linear-decisions.mjs';

const NOW=Date.parse('2026-12-16T06:00:00Z');
const ts=minAgo=>String((NOW-minAgo*60000)/1000);
const BOT='U0BOT',PO='U0PO',LEAD='U0LEAD',HUMAN='U0HUMAN';
const botIds=new Set([BOT,PO]),owners=new Set([BOT,PO,LEAD,HUMAN]);
const issue={identifier:'IYEN-1',state:{name:'In Progress'},assignee:{name:'dev'}};
const run=(messages,i=issue)=>classify({issue:i,messages,now:NOW,botIds,owners});

test('a bot message that mentions no next owner is a stall',()=>{
 assert.equal(run([{user:BOT,ts:ts(2),text:'테스트 통과했습니다.'}]),'bot ended its turn without a next owner');
});

test('a bot message that hands off to a role, 이연 or says 할 일: 없음 is not a stall',()=>{
 assert.equal(run([{user:BOT,ts:ts(2),text:`<@${PO}> 검토 부탁드립니다.`}]),null);
 assert.equal(run([{user:BOT,ts:ts(2),text:`<@${LEAD}> 끝났습니다.`}]),null);
 assert.equal(run([{user:BOT,ts:ts(2),text:'정리 끝. 할 일: 없음'}]),null);
});

test('a trailing role-session line does not change the verdict',()=>{
 const footer='\n[role-session dev-1798093018.422089-1]';
 for(const text of ['테스트 통과했습니다.',`<@${PO}> 검토 부탁드립니다.`,'정리 끝. 할 일: 없음'])
  assert.equal(run([{user:BOT,ts:ts(2),text:text+footer}]),run([{user:BOT,ts:ts(2),text}]),text);
});

test('a thread quiet for 30 min on an assigned active ticket is a stall unless an ETA still runs',()=>{
 const quiet=[{user:HUMAN,ts:ts(31),text:`<@${BOT}> 이거 해줘`}];
 assert.equal(run(quiet),'no message for 31 min while In Progress');
 assert.equal(run([{user:HUMAN,ts:ts(29),text:'ㅇㅇ'}]),null);
 const eta=[{user:BOT,ts:ts(40),text:`착수합니다. 예상 60분 <@${LEAD}>`}];
 assert.equal(etaRunning(eta,NOW),true);
 assert.equal(run(eta),null);
 assert.equal(run([{user:BOT,ts:ts(90),text:`착수합니다. 예상 60분 <@${LEAD}>`}]),'no message for 90 min while In Progress');
});

test('a bot hold (할 일: 없음) stops the quiet clock until a human writes after it',()=>{
 const hold=[{user:PO,ts:ts(120),text:'보류합니다. 할 일: 없음'},{user:LEAD,ts:ts(100),text:'확인'},{user:PO,ts:ts(90),text:`<@${LEAD}> 확인 부탁드려요`}];
 assert.equal(classify({issue,messages:hold,now:NOW,botIds,owners,lead:LEAD}),null);
 assert.equal(classify({issue,messages:[...hold,{user:HUMAN,ts:ts(60),text:'다시 해'}],now:NOW,botIds,owners,lead:LEAD}),'no message for 60 min while In Progress');
});

test('a quiet ticket outside the active states is left alone; one without an assignee is not',()=>{
 const quiet=[{user:HUMAN,ts:ts(120),text:'보류'}];
 assert.equal(run(quiet,{...issue,state:{name:'Backlog'}}),null);
 assert.equal(run(quiet,{...issue,assignee:null}),'no message for 120 min while In Progress');
});

test('a turn_failed record for an unanswered mention in the ticket thread becomes the stall reason',()=>{
 const thread={channel:'C1',ts:'100.000001'};
 const rec={ts:1,to:'iyen',kind:'turn_failed',role:'dev',key:'C1/100.000001',mention:'200.000001',reason:'turn failed: spawn E2BIG C1/100.000001'};
 const asked=[{user:HUMAN,ts:'100.000001',text:'티켓'},{user:LEAD,ts:'200.000001',text:`<@${BOT}> 해줘`}];
 assert.equal(turnFailure([rec],thread,asked,botIds),rec.reason);
 assert.equal(turnFailure([rec],thread,[...asked,{user:BOT,ts:'300.000001',text:'착수'}],botIds),null);
 assert.equal(turnFailure([{...rec,key:'C1/999.000001'}],thread,asked,botIds),null);
 assert.equal(turnFailure([{...rec,mention:'555.000001'}],thread,asked,botIds),null);
 assert.equal(turnFailure([{...rec,kind:'capped'}],thread,asked,botIds),null);
});

test('the thread comes from the Slack attachment or description, and the line lists every flag',()=>{
 const t=threadOf({attachments:{nodes:[{url:'https://github.com/x/y/pull/1'},{url:'https://iyen.slack.com/archives/C0THREAD/p1797391018153389'}]}});
 assert.deepEqual(t,{channel:'C0THREAD',ts:'1797391018.153389',url:'https://iyen.slack.com/archives/C0THREAD/p1797391018153389'});
 assert.equal(threadOf({attachments:{nodes:[]},description:'none'}),null);
 assert.equal(stallLine([{id:'IYEN-1',url:'u1',reason:'r1'},{id:'IYEN-2',url:'u2',reason:'r2'}]),'[STALL] IYEN-1 u1 r1 | IYEN-2 u2 r2');
});

const ROLES=['po','pm','plan','design','dev'];
const CH='C0T',ROOT='1797000000.000001',KEY=CH+'/'+ROOT,LINK=`https://iyen.slack.com/archives/${CH}/p${ROOT.replace('.','')}`;
const min=n=>NOW+n*60000;
const post=(minute,user,text)=>({user,ts:(min(minute)/1000).toFixed(6),text});
const STOPPED=post(-1,BOT,'화면 연결이 아직 남아 있습니다.');
const turnIn=(thread,extra={})=>({channel:CH,thread,mention:'m',receivedAt:NOW,...extra});

// Runs the real sweep on a virtual clock. h holds what Slack, Linear and oracle-1 would return.
function setup(t,h={}){
 const dir=mkdtempSync(join(tmpdir(),'stall-')),saved={fetch:globalThis.fetch,now:Date.now,config:process.env.DORI_SLACK_CONFIG};
 t.after(()=>{globalThis.fetch=saved.fetch;Date.now=saved.now;
  if(saved.config===undefined)delete process.env.DORI_SLACK_CONFIG;else process.env.DORI_SLACK_CONFIG=saved.config;
  rmSync(dir,{recursive:true});});
 writeFileSync(dir+'/token','x');
 writeFileSync(dir+'/cfg.json',JSON.stringify({userSecret:'T',tokenFiles:{T:dir+'/token'},stateDir:dir,trustedBotUserIds:[BOT,PO],selfUserId:LEAD,ownerUserIds:[HUMAN]}));
 process.env.DORI_SLACK_CONFIG=dir+'/cfg.json';
 Object.assign(h,{state:dir+'/stall-sweep.json',reads:0,messages:[STOPPED],turns:[],alerts:[],active:null,pending:[],age:5000,...h});
 globalThis.fetch=async url=>{
  const page=Number(new URL(url).searchParams.get('cursor')??0),size=h.page??200;
  const next=page+size<h.messages.length?String(page+size):'';
  return Response.json({ok:true,messages:h.messages.slice(page,page+size),response_metadata:{next_cursor:next}});
 };
 h.at=async(minute,{description='',labels=[]}={})=>{
  const now=min(minute);Date.now=()=>now;
  const row=role=>({version:1,role,updatedAt:now-h.age,active:role==='dev'?h.active:null,pending:role==='dev'?h.pending:[]});
  const r=await sweep({now,
   loadIssues:async()=>[{identifier:'IYEN-1',state:{name:h.issueState??'In Progress'},labels:{nodes:labels},attachments:{nodes:[{url:LINK}]},description}],
   loadSignals:async()=>{h.reads++;return h.down?'':[...ROLES.map(role=>role+'\t'+JSON.stringify(row(role))),
    ...[...h.turns,...h.alerts].map(x=>JSON.stringify(x))].join('\n');}});
  return r.delivered?.text??null;
 };
 return h;
}

test('no alert while a role bot runs or is queued in the thread; the alert comes once that ends',async t=>{
 const h=setup(t,{active:turnIn(ROOT,{startedAt:NOW})});
 assert.equal(await h.at(0),null);
 Object.assign(h,{active:null,pending:[turnIn(ROOT)]});
 assert.equal(await h.at(30),null);
 Object.assign(h,{active:turnIn('1797000009.000001',{startedAt:NOW}),pending:[]});
 assert.match(await h.at(60),/without a next owner$/,'a turn in another thread does not count');
 assert.equal(h.reads,3,'one read of oracle-1 per sweep');
});

test('a turn_failed record does not alert while the retry runs',async t=>{
 const h=setup(t,{messages:[post(-1,HUMAN,`<@${BOT}> 해줘`)],active:turnIn(ROOT,{startedAt:NOW})});
 h.alerts=[{to:'iyen',kind:'turn_failed',key:KEY,mention:h.messages[0].ts,reason:'turn failed: x'}];
 assert.equal(await h.at(0),null);
 h.active=null;
 assert.match(await h.at(30),/turn failed: x$/);
});

test('a turn that ends between the Slack read and the run signal is judged by the next sweep',async t=>{
 const h=setup(t,{turns:[{key:KEY,endedAt:NOW+1000}]});
 assert.equal(await h.at(0),null);
 assert.match(await h.at(30),/without a next owner$/);
});

test('one stop is alerted once; a new post or a new turn makes a new stop',async t=>{
 const h=setup(t);
 assert.ok(await h.at(0));
 for(const m of [30,60,90,600])assert.equal(await h.at(m),null);
 h.messages.push(post(610,LEAD,'확인할게요'));
 assert.equal(await h.at(630),null,'20 min after the post');
 assert.match(await h.at(660),/no message for 50 min/);
 assert.equal(await h.at(720),null);
 h.turns=[{key:'C0T/1.1',endedAt:min(725)}];
 assert.equal(await h.at(750),null,'a turn in another thread');
 h.turns.push({key:KEY,outcome:'silent',endedAt:min(755)});
 assert.ok(await h.at(780));
 assert.equal(await h.at(900),null);
});

test('a new stop within 60 min of the last alert waits for the 60 min to pass',async t=>{
 const h=setup(t);
 assert.ok(await h.at(0));
 h.messages.push(post(5,BOT,'하나 더 고쳤습니다.'));
 assert.equal(await h.at(30),null);
 assert.ok(await h.at(60));
 assert.equal(await h.at(120),null);
});

test('a hold that ran out is a new stop',async t=>{
 const h=setup(t),description='stall-hold-until: '+new Date(min(120)).toISOString();
 assert.ok(await h.at(0));
 assert.equal(await h.at(90,{description}),null);
 assert.ok(await h.at(120,{description}));
 assert.equal(await h.at(180,{description}),null);
});

test('without a fresh run signal the alert waits for 30 quiet minutes and says so, once',async t=>{
 for(const missing of [{down:true},{age:30_000}]){
  const h=setup(t,missing);
  assert.equal(await h.at(0),null);
  assert.match(await h.at(30),/without a next owner \(run signal unavailable\)$/);
  Object.assign(h,{down:false,age:5000});
  assert.equal(await h.at(90),null,'the returning signal does not repeat it');
 }
});

test('lost, broken or old state: every stop is reported at most once more, never dropped',async t=>{
 for(const content of [null,'{"IYEN-1":','null','{"IYEN-1":"x"}',JSON.stringify({'IYEN-1':min(9999)})]){
  const h=setup(t);
  if(content!==null)writeFileSync(h.state,content);
  assert.ok(await h.at(0),String(content));
  assert.equal(await h.at(60),null,String(content));
  assert.deepEqual(JSON.parse(readFileSync(h.state,'utf8')),{'IYEN-1':NOW});
 }
});

test('the newest post counts in a thread longer than one Slack page',async t=>{
 const h=setup(t,{page:1,messages:[STOPPED,post(-1,BOT,`<@${PO}> 검토 부탁드립니다.`)]});
 assert.equal(await h.at(0),null);
});

test('oracle-1 is asked for all three records in one command that succeeds without the files',()=>{
 for(const part of ['turn-state-','turns.jsonl','alerts.jsonl'])assert.ok(signalCommand.includes(part));
 assert.ok(signalCommand.endsWith('; true'));
});

const HANDOFF=`<@${PO}> 검토 부탁드립니다.`;
const ready={...issue,state:{name:'Ready'}};

test('a Ready ticket quiet after a handoff is a stall at 31 min, not at 29 min',()=>{
 assert.equal(run([{user:BOT,ts:ts(31),text:HANDOFF}],ready),'no message for 31 min while Ready');
 assert.equal(run([{user:BOT,ts:ts(29),text:HANDOFF}],ready),null);
});

test('a running ETA keeps a quiet Ready ticket out',()=>{
 assert.equal(run([{user:BOT,ts:ts(31),text:`착수: 구현 / 예상 60분 ${HANDOFF}`}],ready),null);
});

test('the quiet clock covers To Do, Ready and In Progress, not 검수 or Backlog',()=>{
 const quiet=[{user:BOT,ts:ts(31),text:HANDOFF}];
 for(const name of ['To Do','Ready','In Progress'])assert.equal(run(quiet,{...issue,state:{name}}),`no message for 31 min while ${name}`);
 for(const name of ['검수','Backlog'])assert.equal(run(quiet,{...issue,state:{name}}),null,name);
});

test('a quiet Ready ticket is alerted once, after its running turn ends',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-31,BOT,HANDOFF)],active:turnIn(ROOT,{startedAt:NOW})});
 assert.equal(await h.at(0),null);
 h.active=null;h.turns=[{key:KEY,endedAt:min(1)}];
 assert.match(await h.at(30),/no message for 61 min while Ready$/);
 for(const m of [90,600])assert.equal(await h.at(m),null);
});

test('the 결정 대기 label keeps a quiet Ready ticket out',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-31,BOT,HANDOFF)]});
 assert.equal(await h.at(0,{labels:[{id:WAIT_LABEL_ID}]}),null);
});

test('an unexpired stall-hold-until keeps a quiet Ready ticket out',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-31,BOT,HANDOFF)]});
 assert.equal(await h.at(0,{description:'stall-hold-until: '+new Date(min(120)).toISOString()}),null);
});

test('a bot 할 일: 없음 hold keeps a quiet Ready ticket out',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-40,PO,'보류합니다. 할 일: 없음'),post(-31,BOT,HANDOFF)]});
 assert.equal(await h.at(0),null);
});
