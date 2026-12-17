import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classify,etaRunning,stallLine,threadOf} from './stall-sweep.mjs';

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

test('the thread comes from the Slack attachment or description, and the line lists every flag',()=>{
 const t=threadOf({attachments:{nodes:[{url:'https://github.com/x/y/pull/1'},{url:'https://iyen.slack.com/archives/C0XXXXXXX11/p1797391018153389'}]}});
 assert.deepEqual(t,{channel:'C0XXXXXXX11',ts:'1797391018.153389',url:'https://iyen.slack.com/archives/C0XXXXXXX11/p1797391018153389'});
 assert.equal(threadOf({attachments:{nodes:[]},description:'none'}),null);
 assert.equal(stallLine([{id:'IYEN-1',url:'u1',reason:'r1'},{id:'IYEN-2',url:'u2',reason:'r2'}]),'[STALL] IYEN-1 u1 r1 | IYEN-2 u2 r2');
});
