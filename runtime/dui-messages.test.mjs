import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deliver,reply} from './dui-messages.mjs';
import {readEvent} from './inbox.mjs';

const question={id:'m:1',kind:'question',contextType:'board',contextId:'b1',text:'이 보드는 언제 끝나요?',createdAt:'2026-12-21T07:00:00.000Z'};

// The board server: a message stays pending until it is acknowledged, and a reply id is stored once.
function server(messages,{failAcks=0}={}){
 const pending=new Map(messages.map(m=>[m.id,m])),acks=[],replies=new Map();
 const http=async(path,init)=>{
  if(path==='?state=pending')return Response.json({messages:[...pending.values()]});
  const [,id,action]=path.split('/').map(decodeURIComponent),body=JSON.parse(init.body);
  if(action==='received'){
   acks.push({id,...body});
   if(failAcks-->0)return Response.json({},{status:503});
   pending.delete(id);return Response.json({id,receivedAt:body.receivedAt});
  }
  const fresh=!replies.has(body.replyId);replies.set(body.replyId,{id,text:body.text});
  return Response.json({replyId:body.replyId},{status:fresh?201:200});
 };
 return {http,acks,replies};
}

test('a lost ack is retried with the first received time and never makes a second event',async()=>{
 const inboxDir=await mkdtemp(join(tmpdir(),'dui-messages-')),s=server([question],{failAcks:1});
 const first=await deliver({http:s.http,inboxDir,now:Date.parse('2026-12-21T07:00:10Z')});
 const second=await deliver({http:s.http,inboxDir,now:Date.parse('2026-12-21T07:00:25Z')});
 assert.deepEqual([...first,...second].map(r=>[r.fresh,r.ackStatus]),[[true,503],[false,200]]);
 assert.deepEqual(s.acks.map(a=>[a.id,a.receivedAt]),[['m:1','2026-12-21T07:00:10.000Z'],['m:1','2026-12-21T07:00:10.000Z']]);
 assert.deepEqual(await deliver({http:s.http,inboxDir}),[]);
 assert.equal((await readdir(inboxDir)).length,1);
 const event=readEvent(inboxDir,'dui-msg-m_1');
 assert.deepEqual([event.status,event.owner,event.message],['pending',true,question]);
});

test('sending the same answer twice stores one reply under the original message',async()=>{
 const s=server([]);
 await reply({http:s.http,id:'m:1',text:'내일이요'});
 await reply({http:s.http,id:'m:1',text:'내일이요'});
 assert.deepEqual([...s.replies.values()],[{id:'m:1',text:'내일이요'}]);
});
