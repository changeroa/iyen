import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ALERT_AFTER_MS,createRecovery} from './slack-recovery.mjs';

const START=1800000000000,cfg={stateDir:'/s',ownerUserIds:['owner'],allowedChannels:['C1','C2']};
// Files and Slack outlive a restart; start() is a fresh process on the same files.
function world(api){
 const w={now:START,files:new Map([['/s/slack-recovery.json',{aliveAt:START-900000}]]),got:[],alerts:[],calls:[]};
 w.paused=[];w.moved=[];
 w.start=()=>createRecovery({cfg,token:'t',clock:()=>w.now,
  pause:async ms=>{w.paused.push(ms);w.now+=ms;},move:async(from,to)=>{w.moved.push([from,to]);w.files.delete(from);},
  api:async(token,method,params)=>{w.calls.push({method,...params});return (method==='conversations.list'?null:await api(method,params,w))??{};},
  json:async(p,fallback)=>structuredClone(w.files.get(p)??fallback),atomic:async(p,v)=>{w.files.set(p,structuredClone(v));},
  accept:async(channel,m)=>{w.got.push(channel+' '+m.ts);},alert:async a=>{w.alerts.push(a);}});
 return w;
}
const ts=seconds=>(START/1000+seconds).toFixed(6);
const quiet=t=>{const real=console.error;console.error=()=>{};t.after(()=>{console.error=real;});};

test('reads past 1,000 messages to the oldest one of the gap',async()=>{
 const all=Array.from({length:1500},(_,i)=>({ts:ts(-800+i*0.5)})).reverse();
 const w=world((method,p)=>{
  if(p.channel!=='C1')return {messages:[]};
  const from=Number(p.cursor??0);
  return {messages:all.slice(from,from+100),...(from+100<all.length?{response_metadata:{next_cursor:String(from+100)}}:{})};
 });
 const r=await w.start();await r.reconnected();await r.tick();
 assert.equal(w.got.length,1500);
 assert.ok(w.got.includes('C1 '+all[0].ts)&&w.got.includes('C1 '+all.at(-1).ts));
 assert.equal(r.idle,true);
});

test('a restart in the middle continues from the saved page with the same starting point',async()=>{
 let stop=false;
 const w=world((method,p)=>{
  if(p.channel!=='C1')return {messages:[]};
  if(!p.cursor){stop=true;return {messages:[{ts:ts(-10)}],response_metadata:{next_cursor:'old'}};}
  return {messages:[{ts:ts(-800)}]};
 });
 const first=await w.start();await first.reconnected();await first.tick(()=>stop);
 assert.deepEqual(w.got,['C1 '+ts(-10)]);
 const again=await w.start();
 // The new process reconnects too; that must not move the unfinished read forward.
 w.now+=3600000;await again.reconnected();await again.tick();
 assert.ok(w.got.includes('C1 '+ts(-800))&&w.got.includes('C1 '+ts(-10)));
 assert.equal(again.idle,true);
});

test('a failing place is retried from the same point while the others come in, honoring Retry-After across a restart',async t=>{
 quiet(t);
 let limited=true;
 const w=world((method,p)=>{
  if(method==='conversations.replies'){if(limited)throw Object.assign(new Error('ratelimited'),{httpStatus:429,retryAfter:'120'});return {messages:[{ts:ts(-700)}]};}
  if(p.channel==='C2')return {messages:[{ts:ts(-600)}]};
  return {messages:[{ts:ts(-90000),reply_count:1,latest_reply:ts(-700)}]};
 });
 const r=await w.start();await r.reconnected();await r.tick();
 assert.deepEqual(w.got,['C2 '+ts(-600)]);
 const calls=w.calls.length;
 const restarted=await w.start();w.now+=119000;await restarted.tick();
 assert.equal(w.calls.length,calls);
 limited=false;w.now+=2000;await restarted.tick();
 assert.ok(w.got.includes('C1 '+ts(-700)));
 assert.equal(w.calls.at(-1).oldest,String((START-900000-120000)/1000));
 assert.equal(restarted.idle,true);
});

test('timeouts and cut-off pages keep the place pending, and 30 minutes of that alerts once',async t=>{
 quiet(t);
 let broken=true;
 const w=world((method,p)=>{
  if(p.channel!=='C1'||!broken)return {messages:[]};
  return {messages:[],has_more:true};
 });
 const r=await w.start();await r.reconnected();await r.tick();
 assert.equal(r.idle,false);assert.equal(w.alerts.length,0);
 w.now+=ALERT_AFTER_MS;await r.tick();w.now+=60000;await r.tick();
 const after=await w.start();w.now+=60000;await after.tick();
 assert.deepEqual(w.alerts,[{startedAt:START,targets:['C1']}]);
 broken=false;w.now+=60000;await after.tick();
 assert.equal(after.idle,true);
});

test('a second gap while the first page is being read is read afterwards',async()=>{
 let again;
 const w=world(async(method,p,w)=>{
  if(p.channel!=='C1')return {messages:[]};
  if(!again){w.now+=600000;again=r.reconnected();await again;return {messages:[{ts:ts(-10)}]};}
  return {messages:[{ts:ts(300)},{ts:ts(-10)}]};
 });
 const r=await w.start();await r.reconnected();await r.tick();
 assert.ok(w.got.includes('C1 '+ts(300)));
 assert.equal(r.idle,true);
});

test('a place that stays broken does not silence the alert for a later delay',async t=>{
 quiet(t);
 let broken=false;
 const w=world((method,p)=>{
  if(p.channel==='C2'||(p.channel==='C1'&&broken))throw new Error('channel_not_found');
  return {messages:[]};
 });
 const r=await w.start();await r.reconnected();await r.tick();
 w.now+=ALERT_AFTER_MS;await r.tick();
 w.now+=86400000;broken=true;const later=w.now;await r.reconnected();await r.tick();
 w.now+=ALERT_AFTER_MS;await r.tick();w.now+=60000;await r.tick();
 assert.deepEqual(w.alerts,[{startedAt:START,targets:['C2']},{startedAt:later,targets:['C1']}]);
});

test('a first start has no earlier point and reads nothing',async()=>{
 const w=world(()=>({messages:[]}));w.files.clear();
 const r=await w.start();await r.reconnected();await r.tick();
 assert.equal(w.calls.length,0);
});

test('recovery requests are spaced 1.2 seconds apart',async()=>{
 const w=world(()=>({messages:[]}));
 const r=await w.start();await r.reconnected();await r.tick();
 assert.equal(w.calls.length,3);
 assert.deepEqual(w.paused,[1200,1200]);
});

test('a broken state file is set aside and recovery starts empty',async t=>{
 quiet(t);
 for(const broken of [()=>{throw new SyntaxError('Unexpected end of JSON input');},()=>null,()=>({pending:null})]){
  const w=world(()=>({messages:[]}));
  const r=await createRecovery({cfg,token:'t',clock:()=>w.now,api:async()=>({messages:[]}),accept:async()=>{},alert:async()=>{},
   json:async()=>broken(),atomic:async(p,v)=>{w.files.set(p,v);},move:async(from,to)=>{w.moved.push([from,to]);}});
  assert.equal(r.aliveAt,null);assert.equal(r.idle,true);
  assert.deepEqual(w.moved,[['/s/slack-recovery.json','/s/slack-recovery.json.broken-'+START]]);
  await r.reconnected();assert.equal(w.files.get('/s/slack-recovery.json').aliveAt,START);
 }
});

test('a place that can never be read is dropped with one log line and no alert, others are retried',async t=>{
 const lines=[],real=console.error;console.error=line=>lines.push(line);t.after(()=>{console.error=real;});
 for(const slackError of ['channel_not_found','not_in_channel','is_archived','thread_not_found','internal_error']){
  lines.length=0;
  const w=world((method,p)=>{
   if(p.channel!=='C2')return {messages:[]};
   throw Object.assign(new Error('conversations.history:'+slackError),{slackError});
  });
  const r=await w.start();await r.reconnected();await r.tick();
  const retried=slackError==='internal_error';
  assert.equal(r.idle,!retried,slackError);
  assert.deepEqual(lines,[(retried?'recovery_failed':'recovery_dropped')+' C2 conversations.history:'+slackError]);
  w.now+=ALERT_AFTER_MS;await r.tick();
  assert.equal(w.alerts.length,retried?1:0,slackError);
 }
});
