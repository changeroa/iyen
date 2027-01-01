import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {classify,etaRunning,signalCommand,stallLine,sweep,turnFailure,linearIssues} from './stall-sweep.mjs';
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

const ROLES=['po','pm','plan','design','dev','bd'];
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
  const query=new URL(url).searchParams,root=query.get('ts');
  const all=h.threads?h.threads[root]:h.messages;
  if(!all)return Response.json({ok:false,error:'thread_not_found'});
  // As Slack does past one page: the newest replies come first and every page starts with the root again.
  const page=Number(query.get('cursor')??0),size=(h.page??200)-1,[first,...replies]=all,end=replies.length-page*size;
  const next=end>size?String(page+1):'';
  return Response.json({ok:true,messages:[first,...replies.slice(Math.max(0,end-size),end)],response_metadata:{next_cursor:next}});
 };
 h.at=async(minute,{description='',labels=[]}={})=>{
  const now=min(minute);Date.now=()=>now;
  const row=role=>({version:1,role,updatedAt:now-h.age,active:role==='dev'?h.active:null,pending:role==='dev'?h.pending:[]});
  const r=await sweep({now,roleBots:ROLE_BOTS,
   loadIssues:async()=>[{identifier:'IYEN-1',state:{name:h.issueState??'In Progress'},labels:{nodes:labels},attachments:{nodes:(h.links??[LINK]).map(url=>({url}))},description}],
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

test('while the DB watch is on and running a stop goes to its record, and rings again once that watch stops (IYEN-352)',async t=>{
 const h=setup(t),dir=h.state.replace('/stall-sweep.json',''),was=process.env.WORK_WATCH_CONFIG;
 process.env.WORK_WATCH_CONFIG=dir+'/watch.json';t.after(()=>{if(was===undefined)delete process.env.WORK_WATCH_CONFIG;else process.env.WORK_WATCH_CONFIG=was;});
 writeFileSync(dir+'/watch.json','{"mode":"on"}');writeFileSync(dir+'/watch-state.json',JSON.stringify({lastOkAt:new Date(NOW).toISOString()}));
 assert.equal(await h.at(0),null);
 assert.equal(await h.at(30),null);
 const record=readFileSync(dir+'/old-watch.jsonl','utf8').trim().split('\n').map(l=>JSON.parse(l));
 assert.deepEqual(record.map(r=>[r.source,r.key,r.rang]),[['stall-sweep','IYEN-1',false]]);
 h.messages.push(post(100,BOT,'하나 더 고쳤습니다.'));
 assert.ok(await h.at(120));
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

const DAYS4=-4*24*60;
const NEXT=`<@${PO}> 검토 부탁드립니다.`;
// Root and two old posts fill the older page; `recent` and one more fill the newer one.
const long=(older,recent)=>[post(DAYS4-30,HUMAN,'해줘'),post(DAYS4-20,BOT,NEXT),older,post(-20,HUMAN,'계속해 주세요'),recent];

test('the newest post counts in a thread longer than one Slack page',async t=>{
 const h=setup(t,{page:3,messages:long(post(DAYS4,BOT,NEXT),post(-7,BOT,NEXT))});
 assert.equal(await h.at(0),null);
});

test('a newest bot post without a next owner is reported although an older page ends with a handoff',async t=>{
 const h=setup(t,{page:3,messages:long(post(DAYS4,BOT,NEXT),post(-7,BOT,'정리했습니다.'))});
 assert.match(await h.at(0),/without a next owner$/);
});

test('three or more pages are judged by time and the repeated root counts once',async t=>{
 const h=setup(t,{page:2,messages:long(post(DAYS4,BOT,NEXT),post(-7,BOT,NEXT))});
 assert.equal(await h.at(0),null);
 assert.match(await h.at(30),/no message for 37 min while In Progress$/);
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
 for(const name of ['검수','In Review','Backlog'])assert.equal(run(quiet,{...issue,state:{name}}),null,name);
});

test('a quiet Ready ticket is alerted once, after its running turn ends',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-31,BOT,NEXT)],active:turnIn(ROOT,{startedAt:NOW})});
 assert.equal(await h.at(0),null);
 h.active=null;h.turns=[{key:KEY,endedAt:min(1)}];
 assert.match(await h.at(30),/no message for 61 min while Ready$/);
 for(const m of [90,600])assert.equal(await h.at(m),null);
});

test('the 결정 대기 label keeps a quiet Ready ticket out',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-31,BOT,NEXT)]});
 assert.equal(await h.at(0,{labels:[{id:WAIT_LABEL_ID}]}),null);
});

test('an unexpired stall-hold-until keeps a quiet Ready ticket out',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-31,BOT,NEXT)]});
 assert.equal(await h.at(0,{description:'stall-hold-until: '+new Date(min(120)).toISOString()}),null);
});

test('a bot 할 일: 없음 hold keeps a quiet Ready ticket out',async t=>{
 const h=setup(t,{issueState:'Ready',messages:[post(-40,PO,'보류합니다. 할 일: 없음'),post(-31,BOT,NEXT)]});
 assert.equal(await h.at(0),null);
});

const PLAN='U0PLAN';
const ROLE_BOTS=new Map([[PO,'PO'],[PLAN,'기획']]);
const ASK=post(0,PO,`<@${PLAN}> 재검증 부탁드립니다.`);
const review=(t,h={})=>setup(t,{issueState:'검수',messages:[ASK],...h});
const holdUntil=n=>({description:'stall-hold-until: '+new Date(min(n)).toISOString()});

test('검수: an unanswered role mention alerts at 30 min with ticket, thread and role, not at 29',async t=>{
 const h=review(t);
 assert.equal(await h.at(29),null);
 assert.equal(await h.at(30),`[STALL] IYEN-1 ${LINK} 접수 안 됨: 기획 30분째 답 없음`);
});

test('검수: the clock starts at the last mention, and posts, ETA or 할 일: 없음 by others do not stop it',async t=>{
 const h=review(t,{messages:[ASK,post(10,PO,`<@${PLAN}> 다시 부탁드립니다.`),post(20,PO,`착수: 정리 / 예상 90분`),post(39,BOT,'할 일: 없음')]});
 assert.equal(await h.at(39),null);
 assert.match(await h.at(40),/접수 안 됨: 기획 30분째/);
});

test('검수: any later post by the mentioned bot answers it; each of two mentioned bots is judged alone',async t=>{
 const both=post(0,HUMAN,`<@${PO}> <@${PLAN}|기획> 확인해 주세요.`);
 assert.equal(await review(t,{messages:[ASK,post(3,PLAN,'착수: 재검증 / 예상 5분')]}).at(60),null);
 assert.match(await review(t,{messages:[both,post(3,PLAN,'통과입니다.')]}).at(60),/접수 안 됨: PO 60분째 답 없음$/);
 assert.match(await review(t,{messages:[both]}).at(60),/PO 60분째 답 없음, 기획 60분째 답 없음$/);
 assert.equal(await review(t,{messages:[post(0,PLAN,`제 담당 <@${PLAN}>`)]}).at(60),null,'a self mention');
});

test('검수: a quiet thread without an unanswered role mention is left alone',async t=>{
 for(const messages of [[STOPPED],[post(-600,HUMAN,'실사용 지켜보는 중입니다.')],[post(-600,PO,`<@${LEAD}> Done 요청드립니다.`)],
  [ASK,post(3,PLAN,'착수')]])assert.equal(await review(t,{messages}).at(600),null,messages[0].text);
});

test('검수: an unexpired hold does not hide an unanswered mention, and the same stop is reported once',async t=>{
 const h=review(t);
 assert.ok(await h.at(30,holdUntil(5000)));
 for(const m of [60,90,600,3000])assert.equal(await h.at(m,holdUntil(5000)),null,String(m));
 assert.equal(await review(t,{messages:[STOPPED]}).at(60,holdUntil(5000)),null,'held without a mention');
});

test('검수: the 결정 대기 label and a running or queued turn keep the mention quiet',async t=>{
 assert.equal(await review(t).at(60,{labels:[{id:WAIT_LABEL_ID}]}),null);
 assert.equal(await review(t,{active:turnIn(ROOT,{startedAt:NOW})}).at(60),null);
 assert.equal(await review(t,{pending:[turnIn(ROOT)]}).at(60),null);
});

test('검수: without a run signal the due mention is reported even when others just posted',async t=>{
 const h=review(t,{down:true,messages:[ASK,post(29,HUMAN,'ㅇㅇ')]});
 assert.match(await h.at(30),/접수 안 됨: 기획 30분째 답 없음 \(run signal unavailable\)$/);
});

test('검수: a mention that falls due after an alert is reported at once, not after 60 min',async t=>{
 const h=review(t,{messages:[ASK,post(5,HUMAN,`<@${PO}> 봐 주세요`)]});
 assert.match(await h.at(30),/접수 안 됨: 기획 30분째 답 없음$/);
 assert.match(await h.at(35),/기획 35분째 답 없음, PO 30분째 답 없음$/);
 for(const m of [60,89,90,600])assert.equal(await h.at(m),null,String(m));
});

test('검수: every attached thread is checked, a reply link reads its root, and a description link is not checked',async t=>{
 const second='1797000500.000001',url=`https://iyen.slack.com/archives/${CH}/p${second.replace('.','')}`;
 const reply=`https://iyen.slack.com/archives/${CH}/p1797000999000001?thread_ts=${second}&cid=${CH}`;
 const gone=`https://iyen.slack.com/archives/${CH}/p1797000111000001`;
 const threads={[ROOT]:[ASK,post(3,PLAN,'통과')],[second]:[ASK]};
 assert.equal(await review(t,{threads,links:[LINK,gone,reply]}).at(60),`[STALL] IYEN-1 ${url} 접수 안 됨: 기획 60분째 답 없음`);
 assert.equal(await review(t,{threads,links:[LINK]}).at(60,{description:'근거: '+url}),null);
});

test('검수: IYEN-172, PO asked 기획 at 12:16, no answer, hold still set',async t=>{
 const at=hhmm=>Date.parse(`2026-12-25T${hhmm}:00+09:00`),minute=hhmm=>(at(hhmm)-NOW)/60000;
 const h=review(t,{messages:[post(minute('12:16'),PO,`<@${PLAN}> 수용 기준 6을 다섯 사례에 재검증해 주세요.`)]});
 const hold={description:'stall-hold-until: 2026-12-25T18:00:00+09:00'};
 assert.equal(await h.at(minute('12:45'),hold),null);
 assert.match(await h.at(minute('12:46'),hold),/접수 안 됨: 기획 30분째/);
});

test('검수: an answer on a newer page than the mention counts, and an old answer does not cover a new mention',async t=>{
 const h=review(t,{page:3,messages:[post(-200,HUMAN,'검수'),ASK,post(10,PO,'확인 중'),post(20,PO,'확인 중'),post(25,PLAN,'확인했습니다.')]});
 assert.equal(await h.at(60),null);
 h.messages=[post(-200,HUMAN,'검수'),post(-190,PLAN,'확인했습니다.'),post(-180,PO,'확인 중'),post(-10,PO,'확인 중'),ASK];
 assert.match(await h.at(30),/접수 안 됨: 기획 30분째 답 없음$/);
});

test('IYEN-347: open tickets past the first page are all read, and an unreadable page fails the sweep',async()=>{
 const page=(from,n,next)=>({issues:{pageInfo:{hasNextPage:next,endCursor:next?'c'+from:null},nodes:Array.from({length:n},(_,i)=>({identifier:'IYEN-'+(from+i)}))}});
 const all=await linearIssues(async q=>q.includes('after:"c1"')?page(101,3,false):page(1,100,true));
 assert.equal(all.length,103);assert.equal(all.at(-1).identifier,'IYEN-103');
 await assert.rejects(linearIssues(async q=>{if(q.includes('after:'))throw new Error('linear_lookup_failed:500');return page(1,100,true);}),/linear_lookup_failed/);
 await assert.rejects(linearIssues(async()=>page(1,100,true)),/linear_lookup_incomplete:stall/);
});

test('a close target is told once in 24 hours, and the sweep changes nothing (IYEN-443)',async t=>{
 const h=setup(t,{});
 const url='https://github.com/o/r/pull/5',queries=[];
 const page=nodes=>({pageInfo:{hasNextPage:false},nodes});
 const readGithub=async q=>{queries.push(q);return {repository:q.includes('issues(states:OPEN')?{issues:page([])}
  :{defaultBranchRef:{name:'main'},pullRequests:page([{url,title:'시험 (닫을 예정)',closingIssuesReferences:{nodes:[]}}])}};};
 const readLinear=async q=>{queries.push(q);return {a0:page([])};};
 const told=async minute=>{
  Date.now=()=>min(minute);
  const r=await sweep({now:min(minute),roleBots:ROLE_BOTS,closeRepos:['o/r'],readGithub,readLinear,loadIssues:async()=>[],loadSignals:async()=>''});
  return r.delivered?.text??null;
 };
 assert.match(await told(0),/닫을 대상/);
 assert.equal(await told(15),null);
 assert.equal(await told(24*60-1),null);
 assert.match(await told(24*60),/닫을 대상/);
 assert.equal(queries.some(q=>q.trimStart().startsWith('mutation')),false);
});
