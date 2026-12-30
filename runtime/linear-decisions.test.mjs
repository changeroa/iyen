import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ask,isWaiting,parseResult,recordDecision,waits,WAIT_LABEL_ID} from './linear-decisions.mjs';

const question=(id,minute,q='배포를 승인할까요?')=>({id,url:`https://linear.app/iyen-team/issue/IYEN-1#comment-${id}`,createdAt:new Date(Date.UTC(2026,11,16,0,minute)).toISOString(),
 body:`[decision-question:v1]\n- 질문: ${q}\n- 선택지 1: 승인\n- 선택지 2: 보류\n- 추천: 1\n- 이유: 운영 영향이 없습니다.`});

// One in-memory Linear issue behind the same read/write calls the module makes; writes can fail or be lost on demand.
function linear({labels=[WAIT_LABEL_ID],comments=[question('q1',0)],failRemove=0,loseComments=false,nextPage=false}={}){
 const s={labels:[...labels],comments:[...comments],writes:[]};let n=0;
 const node=()=>({id:'i1',identifier:'IYEN-1',title:'배포',url:'https://linear.app/iyen-team/issue/IYEN-1',state:{name:'In Progress'},assignee:null,
  labels:{nodes:s.labels.map(id=>({id}))},comments:{pageInfo:{hasNextPage:false},nodes:s.comments}});
 const read=async q=>q.includes('issues(')?{issues:{pageInfo:{hasNextPage:nextPage},nodes:s.labels.includes(WAIT_LABEL_ID)?[node()]:[]}}:{issue:node()};
 const write=async(q,v)=>{
  const op=/(commentCreate|issueRemoveLabel|issueAddLabel)/.exec(q)[1];s.writes.push(op);
  if(op==='commentCreate'){const id=`c${++n}`;if(!loseComments)s.comments.push({id,url:`https://linear.app/c/${id}`,body:v.i.body,createdAt:new Date(Date.UTC(2026,11,16,1,n)).toISOString()});return {commentCreate:{success:true,comment:{id}}};}
  if(op==='issueRemoveLabel'){if(failRemove-->0)throw new Error('linear_write_failed:503');s.labels=s.labels.filter(l=>l!==v.l);return {issueRemoveLabel:{success:true}};}
  s.labels.push(v.l);return {issueAddLabel:{success:true}};
 };
 return {s,read,write};
}
const answer={key:'IYEN-1',questionId:'q1',decision:'1 승인',decidedAt:'2026-12-16T07:00:00.000Z',source:'decision-inbox'};
const results=s=>s.comments.map(parseResult).filter(Boolean);

test('only the 결정 대기 label id makes an issue wait; comments and other labels do not',async()=>{
 assert.equal(isWaiting({labels:{nodes:[{id:WAIT_LABEL_ID}]}}),true);
 assert.equal(isWaiting({labels:{nodes:[{id:'other'}]},comments:{nodes:[question('q1',0)]}}),false);
 const open=await waits(linear({comments:[question('q1',0,'예전 질문'),question('q2',5,'새 질문')]}).read);
 assert.deepEqual(open.map(w=>[w.key,w.question.id,w.question.question,w.question.rec]),[['IYEN-1','q2','새 질문','1']]);
 assert.deepEqual(await waits(linear({labels:[]}).read),[]);
});

test('a partial page is an error, never an empty wait list',async()=>{
 await assert.rejects(waits(linear({nextPage:true}).read),/linear_lookup_incomplete/);
});

test('an answer writes one result comment, then removes only the label',async()=>{
 const l=linear();
 const r=await recordDecision({...answer,read:l.read,write:l.write});
 assert.deepEqual({wrote:r.wrote,revision:r.revision,labelRemoved:r.labelRemoved},{wrote:true,revision:1,labelRemoved:true});
 assert.deepEqual(results(l.s).map(x=>[x.questionId,x.revision,x.decidedAt,x.source,x.decision]),[['q1',1,answer.decidedAt,'decision-inbox','1 승인']]);
 assert.deepEqual(l.s.writes,['commentCreate','issueRemoveLabel']);
});

test('a failed label removal keeps one result comment and the rerun retries only the removal',async()=>{
 const l=linear({failRemove:1});
 await assert.rejects(recordDecision({...answer,read:l.read,write:l.write}),/linear_write_failed/);
 assert.equal(l.s.labels.includes(WAIT_LABEL_ID),true);
 const again=await recordDecision({...answer,source:'dm',read:l.read,write:l.write});
 assert.deepEqual({wrote:again.wrote,labelRemoved:again.labelRemoved},{wrote:false,labelRemoved:true});
 assert.equal(results(l.s).length,1);
 assert.deepEqual(l.s.writes,['commentCreate','issueRemoveLabel','issueRemoveLabel']);
});

test('a changed decision is revision 2; an unconfirmed write keeps the label',async()=>{
 const l=linear({labels:[]});
 await recordDecision({...answer,read:l.read,write:l.write});
 const changed=await recordDecision({...answer,decision:'2 보류',read:l.read,write:l.write});
 assert.deepEqual([changed.revision,changed.skipped],[2,'not_waiting']);
 const lost=linear({loseComments:true});
 await assert.rejects(recordDecision({...answer,read:lost.read,write:lost.write}),/result_not_confirmed/);
 assert.deepEqual([lost.s.labels,lost.s.writes],[[WAIT_LABEL_ID],['commentCreate']]);
});

test('a late answer to an older question never clears the newer question label',async()=>{
 const l=linear({comments:[question('q1',0),question('q2',5)]});
 const r=await recordDecision({...answer,read:l.read,write:l.write});
 assert.deepEqual([r.wrote,r.labelRemoved,r.skipped],[true,false,'newer_question_open']);
 assert.equal(l.s.labels.includes(WAIT_LABEL_ID),true);
});

test('bad source or time is refused before any write',async()=>{
 const l=linear();
 await assert.rejects(recordDecision({...answer,source:'slack',read:l.read,write:l.write}),/source_invalid/);
 await assert.rejects(recordDecision({...answer,decidedAt:'2026-12-16 07:00',read:l.read,write:l.write}),/decided_at_invalid/);
 assert.deepEqual(l.s.writes,[]);
});

test('ask stores the question before the label and refuses an issue that already waits',async()=>{
 const l=linear({labels:[],comments:[]});
 const r=await ask({key:'IYEN-1',body:question('x',0).body,read:l.read,write:l.write});
 assert.deepEqual([l.s.writes,l.s.labels,r.questionId],[['commentCreate','issueAddLabel'],[WAIT_LABEL_ID],'c1']);
 await assert.rejects(ask({key:'IYEN-1',body:question('x',0).body,read:l.read,write:l.write}),/already_waiting/);
 await assert.rejects(ask({key:'IYEN-1',body:'[decision-question:v1]\n- 질문: 뭐할까요?',read:l.read,write:l.write}),/question_format_invalid/);
});

// IYEN-347: more than one page is read to the end, and a page that cannot be read fails the whole lookup.
const listed=(n,next,cursor)=>({pageInfo:{hasNextPage:next,endCursor:cursor},nodes:[{identifier:`IYEN-${n}`,title:'t',url:'u',state:null,assignee:null,
  labels:{nodes:[{id:WAIT_LABEL_ID}]},comments:{pageInfo:{hasNextPage:false},nodes:[]}}]});
test('waits reads every page of the list',async()=>{
  const read=async q=>({issues:q.includes('after:"c1"')?listed(2,false,null):listed(1,true,'c1')});
  assert.deepEqual((await waits(read)).map(w=>w.key),['IYEN-1','IYEN-2']);
});
test('waits fails when a later page cannot be read',async()=>{
  const read=async q=>{if(q.includes('after:'))throw new Error('linear_lookup_failed:500');return {issues:listed(1,true,'c1')};};
  await assert.rejects(waits(read),/linear_lookup_failed/);
});
test('every page of decision comments is read before the open question is chosen',async()=>{
  const comment=(id,at)=>({id,url:id,createdAt:at,body:'[decision-question:v1]\n- 질문: '+id});
  const first={...listed(1,false,null).nodes[0],comments:{pageInfo:{hasNextPage:true,endCursor:'c1'},nodes:[comment('old','2026-01-01')]}};
  const read=async q=>q.includes('issues(')?{issues:{pageInfo:{hasNextPage:false},nodes:[first]}}:
    {issue:{comments:{pageInfo:{hasNextPage:false},nodes:[comment('new','2026-01-02')]}}};
  assert.equal((await waits(read))[0].question.id,'new');
});
