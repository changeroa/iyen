import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {classify,etaRunning,stallLine,sweep,threadOf} from './stall-sweep.mjs';
import {WAIT_LABEL_ID} from './linear-decisions.mjs';

const NOW=Date.parse('2026-12-16T06:00:00Z');
const ts=minAgo=>String((NOW-minAgo*60000)/1000);
const BOT='U0XXXXXXX08',PO='U0XXXXXXX04',LEAD='U0XXXXXXX09',HUMAN='U0XXXXXXX10';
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

test('a thread quiet for 30 min on an assigned active ticket is a stall unless an ETA still runs',()=>{
 const quiet=[{user:HUMAN,ts:ts(31),text:`<@${BOT}> 이거 해줘`}];
 assert.equal(run(quiet),'no message for 31 min while In Progress');
 assert.equal(run([{user:HUMAN,ts:ts(29),text:'ㅇㅇ'}]),null);
 const eta=[{user:BOT,ts:ts(40),text:`착수합니다. 예상 60분 <@${LEAD}>`}];
 assert.equal(etaRunning(eta,NOW),true);
 assert.equal(run(eta),null);
 assert.equal(run([{user:BOT,ts:ts(90),text:`착수합니다. 예상 60분 <@${LEAD}>`}]),'no message for 90 min while In Progress');
});

test('quiet tickets outside active states or without an assignee are left alone',()=>{
 const quiet=[{user:HUMAN,ts:ts(120),text:'보류'}];
 assert.equal(run(quiet,{...issue,state:{name:'Backlog'}}),null);
 assert.equal(run(quiet,{...issue,assignee:null}),null);
});

const HOLD='stall-hold-until: 2026-12-23T10:00:00+09:00';
const DEADLINE=Date.parse('2026-12-23T01:00:00Z');

async function sweepFixture(t){
 const dir=await mkdtemp(join(tmpdir(),'stall-sweep-'));
 const config=join(dir,'config.json'),token=join(dir,'token');
 const previousConfig=process.env.DORI_SLACK_CONFIG;
 t.after(async()=>{
  if(previousConfig===undefined)delete process.env.DORI_SLACK_CONFIG;
  else process.env.DORI_SLACK_CONFIG=previousConfig;
  await rm(dir,{recursive:true,force:true});
 });
 await writeFile(token,'fake-token');
 await writeFile(config,JSON.stringify({stateDir:dir,tokenFiles:{CHANNELS_SLACK_USER_TOKEN_464A71ABD30087B4:token}}));
 process.env.DORI_SLACK_CONFIG=config;
 const lookedUp=[];
 t.mock.method(globalThis,'fetch',async url=>{
  assert.equal(url.origin+url.pathname,'https://slack.com/api/conversations.replies');
  lookedUp.push(url.searchParams.get('ts'));
  return Response.json({ok:true,messages:[{user:HUMAN,ts:String((DEADLINE-120*60000)/1000),text:HOLD}]});
 });
 const ticket=(number,description,labels=[])=>({...issue,identifier:`IYEN-${number}`,description,
  labels:{nodes:labels},attachments:{nodes:[{url:`https://iyen.slack.com/archives/C0XXXXXXX11/p1797391018${String(number).padStart(6,'0')}`}]}});
 return {dir,ticket,lookedUp};
}

test('sweep skips a held ticket until the deadline, preserves normal alerts and leaves owner waits alone',async t=>{
 const {dir,ticket,lookedUp}=await sweepFixture(t);
 const issues=[ticket(118,`Context\r\n${HOLD}\r\n`),ticket(88,HOLD,[{id:WAIT_LABEL_ID}]),ticket(1)];
 const runAt=now=>sweep({now,loadIssues:async()=>issues});
 for(const now of [DEADLINE-3600001,DEADLINE-1800001,DEADLINE-1]){
  const result=await runAt(now);
  assert.deepEqual(result.flags.map(f=>f.id),['IYEN-1']);
  if(now===DEADLINE-1800001)assert.equal(result.delivered,null);
  else assert.match(result.delivered.text,/^\[STALL\] IYEN-1 .* while In Progress$/);
 }
 assert.deepEqual(lookedUp.splice(0),Array(3).fill('1797391018.000001'));
 const atDeadline=await runAt(DEADLINE);
 assert.match(atDeadline.delivered.text,/IYEN-118 .* no message for 120 min while In Progress/);
 assert.equal(atDeadline.flags.find(f=>f.id==='IYEN-1').deduped,true);
 const afterDeadline=await runAt(DEADLINE+1);
 assert.equal(afterDeadline.flags.find(f=>f.id==='IYEN-118').deduped,true);
 assert.equal(afterDeadline.delivered,null);
 assert.deepEqual(lookedUp,['1797391018.000118','1797391018.000001','1797391018.000118','1797391018.000001']);
 const seen=JSON.parse(await readFile(join(dir,'stall-sweep.json'),'utf8'));
 assert.deepEqual(seen,{'IYEN-1':DEADLINE-1,'IYEN-118':DEADLINE});
});

test('missing, invalid and duplicate hold fields keep existing stall alerts',async t=>{
 const {ticket}=await sweepFixture(t);
 const descriptions=[undefined,'Just a note','stall-hold-until:',
  'stall-hold-until: 2026-12-23T10:00:00','stall-hold-until: 2026-12-23',
  'stall-hold-until: 2027-02-29T10:00:00+09:00','stall-hold-until: 2026-12-23T24:00:00+09:00',
  'stall-hold-until: 2026-12-23T10:00:00+09:60',`${HOLD}\n${HOLD}`,`${HOLD}\n  stall-hold-until:`,
  `Example: ${HOLD}`];
 const issues=descriptions.map((description,i)=>ticket(i+1,description));
 const {flags,delivered}=await sweep({now:DEADLINE-1,loadIssues:async()=>issues});
 assert.deepEqual(flags.map(f=>f.id),issues.map(i=>i.identifier));
 assert.ok(delivered.text.startsWith('[STALL] IYEN-1 '));
});

test('the thread comes from the Slack attachment or description, and the line lists every flag',()=>{
 const t=threadOf({attachments:{nodes:[{url:'https://github.com/x/y/pull/1'},{url:'https://iyen.slack.com/archives/C0XXXXXXX11/p1797391018153389'}]}});
 assert.deepEqual(t,{channel:'C0XXXXXXX11',ts:'1797391018.153389',url:'https://iyen.slack.com/archives/C0XXXXXXX11/p1797391018153389'});
 assert.equal(threadOf({attachments:{nodes:[]},description:'none'}),null);
 assert.equal(stallLine([{id:'IYEN-1',url:'u1',reason:'r1'},{id:'IYEN-2',url:'u2',reason:'r2'}]),'[STALL] IYEN-1 u1 r1 | IYEN-2 u2 r2');
});
