import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classify,etaRunning,stallLine,turnFailure} from './stall-sweep.mjs';
import {threadOf} from './ticket-thread.mjs';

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
