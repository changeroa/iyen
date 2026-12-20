import test from 'node:test';
import assert from 'node:assert/strict';
import {loadOpenIssues, recheckHeldHandoff, reportHandoffs, unresolvedHandoff} from './bot-overdue-handoff.mjs';
import {WAIT_LABEL_ID} from './linear-decisions.mjs';

const key = 'C0TEST/1797000000.000001';
const ts = '1797000005.000001';
const nowMs = 1797000120000;
const text = '첫 검수는 통과입니다. 다음 검수는 두 번째 화면입니다.';
const message = {user:'UPLAN', ts, text};
const turn = {key, role:'plan', startedAt:1797000001000, endedAt:1797000005300, outcome:'replied'};
const hit = options => unresolvedHandoff({key, nowMs, messages:[message], turns:[turn], runningKeys:new Set(),
 users:{plan:'UPLAN'}, owners:new Set(['UDESIGN','ULEAD']), ...options});

test('only a completed response with explicit next work and no handoff is a candidate', () => {
 assert.deepEqual(hit(), {role:'plan', ts, endedAt:turn.endedAt});
 for (const options of [
  {runningKeys:new Set([key])}, {nowMs:turn.endedAt-1}, {turns:[]},
  {turns:[{...turn, startedAt:turn.endedAt}]}, {turns:[{...turn, outcome:'silent'}]},
  {turns:[turn,{...turn, role:'dev', outcome:'failed', endedAt:turn.endedAt+1}]},
  {messages:[{...message, user:'UOTHER'}]},
  {messages:[{...message, text:'첫 검수는 통과입니다.'}]},
  {messages:[{...message, text:`${text} <@UDESIGN> 확인 부탁드립니다.`}]},
  {messages:[{...message, text:`${text} / 할 일: 없음 / 종료`}]},
  {messages:[{...message, text:`${text} 재개 전까지 보류합니다.`}]},
  {messages:[message,{user:'UHUMAN',ts:'1797000010.000001',text:'확인했습니다.'}]},
 ]) assert.equal(hit(options), null, JSON.stringify(options));
});

test('owner waits and closed or unrelated issues do not alert; a timed hold resumes at expiry', async () => {
 const issue = {identifier:'FIXTURE-1', state:{name:'To Do'},
  attachments:{nodes:[{url:'https://example.slack.com/archives/C0TEST/p1797000000000001'}]}};
 const records = [];
 const report = (issue, at) => reportHandoffs({candidates:new Map([[key, hit()]]), held:{}, nowMs:at,
  say:(dedupeKey, line) => records.push({dedupeKey,line}), loadIssues:async () => [issue]});
 await report({...issue, state:{name:'Done'}}, nowMs);
 await report({...issue, attachments:{nodes:[]}}, nowMs);
 await report({...issue, labels:{nodes:[{id:WAIT_LABEL_ID}]}}, nowMs);
 const held = {...issue, description:`stall-hold-until: ${new Date(nowMs).toISOString()}`};
 await report(held, nowMs-1);
 assert.deepEqual(records, []);
 await report(held, nowMs);
 assert.equal(records[0].dedupeKey, `H${key}/${ts}`);
 assert.match(records[0].line, /^MENTION_MISSING_HANDOFF plan .* FIXTURE-1 /);
});

test('a saved hold is rechecked after the turn ages out and consumed on a definitive result', async () => {
 const expires = nowMs + 8*3600e3;
 const issue = {identifier:'FIXTURE-1', state:{name:'In Progress'},
  description:`https://example.slack.com/archives/C0TEST/p1797000000000001\nstall-hold-until: ${new Date(expires).toISOString()}`};
 const alerts = [];
 let reads = 0;
 const sweep = ({at=expires, held={}, candidates=new Map(), messages=[message], runningKeys=new Set(),
  turns=[], partial=false, issues=[issue]}={}) => reportHandoffs({candidates, held, nowMs:at,
  say:(dedupeKey) => alerts.push(dedupeKey), loadIssues:async () => issues,
  recheck:(key,pending) => recheckHeldHandoff({key,pending,runningKeys,turns,nowMs:at,
   users:{plan:'UPLAN'},owners:new Set(['UDESIGN']),readReplies:async () => {
    reads++;return {messages,has_more:partial};
   }})});
 const saved = await sweep({at:nowMs,candidates:new Map([[key,hit()]])});
 assert.deepEqual(await sweep({at:expires-1,held:saved}),saved);
 assert.equal(reads,0);
 assert.deepEqual(await sweep({held:saved,runningKeys:new Set([key])}),saved);
 assert.deepEqual(await sweep({held:saved,partial:true}),saved);
 assert.deepEqual(await sweep({held:saved,messages:[message,{ts:'1797000010.000001',text:'<@UDESIGN>'}]}),{});
 assert.deepEqual(await sweep({held:saved,messages:[{...message,text:`${text} <@UDESIGN>`}]}),{});
 assert.deepEqual(await sweep({held:saved,turns:[{endedAt:expires-1}]}),{});
 assert.deepEqual(await sweep({held:saved,issues:[]}),{});
 assert.deepEqual(await sweep({held:saved,issues:[{...issue,state:{name:'Done'}}]}),{});
 assert.deepEqual(alerts,[]);
 const consumed = await sweep({held:saved});
 assert.deepEqual(consumed,{});
 await sweep({at:expires+120000,held:consumed});
 assert.deepEqual(alerts,[`H${key}/${ts}`]);
});

test('issue lookup follows pagination and rejects a stalled cursor', async () => {
 const cursors = [];
 const read = async (_query,{after}) => {
  cursors.push(after);
  return {issues:{nodes:[{identifier:after ?? 'first'}],pageInfo:{hasNextPage:!after,endCursor:'second'}}};
 };
 assert.deepEqual(await loadOpenIssues(read), [{identifier:'first'},{identifier:'second'}]);
 assert.deepEqual(cursors, [null,'second']);
 await assert.rejects(loadOpenIssues(async () => ({issues:{nodes:[],pageInfo:{hasNextPage:true}}})), /linear_lookup_incomplete/);
});
