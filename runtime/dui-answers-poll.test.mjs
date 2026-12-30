import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deliver,eventText,linearTarget} from './dui-answers-poll.mjs';

const answer={decisionId:'IYEN-83:thread',ticket:'IYEN-83',label:'a 새 스레드',memo:null,question:'답을 어디에 올릴까요?',answeredAt:'2026-12-16T07:00:00.000Z'};

// A fake /api/answers that keeps answers pending until they are acked, and can fail acks on demand.
function server(answers,{failAcks=0}={}){
 const pending=new Map(answers.map(a=>[a.decisionId,a]));const acks=[];
 const http=async(path,init)=>{
  if(path==='/pending')return new Response(JSON.stringify({answers:[...pending.values()]}),{status:200});
  const id=decodeURIComponent(path.split('/')[1]);acks.push(id);
  if(failAcks-->0)return new Response('{}',{status:503});
  if(pending.get(id)?.answeredAt!==JSON.parse(init.body).answeredAt)return new Response('{}',{status:409});
  pending.delete(id);return new Response('{}',{status:200});
 };
 return {http,acks,pending};
}

test('each answer becomes one inbox event and is acked; a failed ack retries without a second event',async()=>{
 const inboxDir=await mkdtemp(join(tmpdir(),'dui-answers-'));
 const s=server([answer],{failAcks:1});
 const first=await deliver({http:s.http,inboxDir});
 assert.deepEqual(first.map(x=>[x.fresh,x.acked]),[[true,false]]);
 const second=await deliver({http:s.http,inboxDir});
 assert.deepEqual(second.map(x=>[x.fresh,x.acked]),[[false,true]]);
 assert.deepEqual(await deliver({http:s.http,inboxDir}),[]);
 const files=await readdir(inboxDir);
 assert.equal(files.length,1);
 const e=JSON.parse(await readFile(join(inboxDir,files[0]),'utf8'));
 assert.deepEqual({source:e.source,owner:e.owner,status:e.status},{source:'dori-watch',owner:true,status:'pending'});
 assert.equal(e.text,eventText(answer));
 assert.match(e.text,/^\[DUI 결정\] IYEN-83:thread · IYEN-83 · 선택: a 새 스레드 · 메모: 없음 · /);
});

test('an answer to a Linear question is acked only after Linear records it; a failed write retries without a second event',async()=>{
 const qid='43c67bcb-e385-4487-96b8-826a8cac2559';
 const linearAnswer={...answer,decisionId:`IYEN-80:q-${qid}`,ticket:'IYEN-80',label:'1 승인',memo:'보존 기간 확인'};
 assert.deepEqual(linearTarget(linearAnswer.decisionId),{key:'IYEN-80',questionId:qid});
 assert.equal(linearTarget(answer.decisionId),null);
 const inboxDir=await mkdtemp(join(tmpdir(),'dui-answers-'));
 const s=server([linearAnswer]);const calls=[];let fail=1;
 const record=async a=>{calls.push(a);if(fail-->0)throw new Error('linear_write_failed:503');return {labelRemoved:true};};
 const first=await deliver({http:s.http,inboxDir,record});
 assert.deepEqual(first.map(x=>[x.fresh,x.acked,x.linear?.error]),[[true,false,'linear_write_failed:503']]);
 assert.deepEqual(s.acks,[]);
 const second=await deliver({http:s.http,inboxDir,record});
 assert.deepEqual(second.map(x=>[x.fresh,x.acked,x.linear?.labelRemoved]),[[false,true,true]]);
 assert.equal((await readdir(inboxDir)).length,1);
 assert.deepEqual(calls[1],{key:'IYEN-80',questionId:qid,decision:'1 승인 (메모: 보존 기간 확인)',decidedAt:answer.answeredAt,source:'decision-inbox'});
});

test('a changed answer is a new event; dry-run writes and acks nothing',async()=>{
 const inboxDir=await mkdtemp(join(tmpdir(),'dui-answers-'));
 await deliver({http:server([answer]).http,inboxDir});
 const changed={...answer,label:'b 현행 유지',memo:'지금 문구가 나아요',answeredAt:'2026-12-16T07:05:00.000Z'};
 const dry=server([changed]);
 assert.deepEqual((await deliver({http:dry.http,inboxDir,dryRun:true})).map(x=>x.fresh),[true]);
 assert.deepEqual(dry.acks,[]);
 await deliver({http:server([changed]).http,inboxDir});
 assert.equal((await readdir(inboxDir)).length,2);
});

// IYEN-240: the asking agent collects its own answer, so it never enters the lead's inbox.
test('an agentQuestion answer is recorded in Linear and acked without an inbox event',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ans-'));
 const answer={id:'a1',decisionId:'IYEN-1:q-00000000-0000-4000-8000-000000000000',label:'1',answeredAt:'2026-12-30T00:00:00Z',agentQuestion:true};
 const acked=[],recorded=[];
 const http=async(path,init)=>{if(init?.method==='POST'){acked.push(path);return Response.json({});}return Response.json({answers:[answer]});};
 await deliver({http,record:async a=>{recorded.push(a);return {};},inboxDir:dir});
 assert.equal(recorded.length,1);assert.equal(acked.length,1);assert.deepEqual(await readdir(dir),[]);
});
