import {code} from './home.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {channel,subscribe,unsubscribe} from 'node:diagnostics_channel';
import {createLeadPane} from './lead-pane.mjs';
import {slackPrompt} from './inbox-prompts.mjs';

const composer=(text='',working=false)=>
 (working?'── Working (esc to interrupt)':'────────────────')+'\n❯ '+text+'\n────────────────\nfooter\n';
let sequence=0;

// Run the real service dispatch loop with a virtual inbox and pane transport.
// Receipts and composer transitions are driven explicitly, never by wall time.
async function service({working=false,input='',maxVisibleInputChars=Infinity,cfg={},configFile='/Users/iyen/.dori/slack-runtime.json',qa=true,events=true,pollInbox=async()=>({created:0,polledAt:'poll-time'}),slack=null,seed={},errors=null,clock=null}={}){
 const files=new Map(Object.entries(seed)),calls=[],timers=[];
 const stateDir='/virtual',now=new Date().toISOString();
 let view=composer(input,working);
 const lead=createLeadPane({settle:async()=>{},run:async args=>{
  calls.push(args);
  if(args[0]==='agent')return {code:0,out:JSON.stringify({result:{agent:{agent:'pi',agent_status:working?'working':'idle'}}})};
  if(args[1]==='read')return {code:0,out:view};
  if(args[1]==='send-text')view=args[3].length>maxVisibleInputChars?'──── ↑ 1 more ────\n'+args[3].slice(-maxVisibleInputChars)+'\n────────────────':composer(args[3],working);
  if(args[1]==='send-keys')view=composer('',true);
  return {code:0,out:''};
 }});
 const h={
  cfg:{enabled:true,stateDir,leadPane:'wZ:p1',selfUserId:'self',teamId:'team',userSecret:'user-secret',appSecret:'app-secret',...cfg},
  configFile,files,calls,timers,lead,pollInbox,secrets:[],apiCalls:[],handlers:new Map(),exits:[],
  json:async(path,fallback)=>structuredClone(files.has(path)?files.get(path):fallback),
  atomic:async(path,value)=>{files.set(path,structuredClone(value));},
  readFile:async path=>{if(files.has(path))return files.get(path);throw Object.assign(new Error('missing'),{code:'ENOENT'});},
  writeFile:async(path,value)=>{files.set(path,value);},
  unlink:async path=>{files.delete(path);},
  readdir:async path=>[...files.keys()].filter(p=>p.startsWith(path+'/')).map(p=>p.slice(path.length+1)),
  api:async(token,method,arguments_)=>{
   h.apiCalls.push(method);
   if(method==='auth.test'){if(h.offline)throw new Error('fetch failed');return {user_id:h.cfg.selfUserId,team_id:h.cfg.teamId};}
   if(slack&&method.startsWith('conversations.'))return slack(method,arguments_);
   assert.equal(method,'apps.connections.open');
   return {url:'wss://test.invalid'};
  },
  setInterval:(fn,ms)=>{const timer={fn,ms};timers.push(timer);clock?.add(timer,ms,true);return timer;},
  clearInterval:timer=>{timer.cleared=true;},
  setTimeout:(fn,ms)=>clock?clock.add({fn},ms,false):0,clearTimeout:timer=>{if(timer)timer.cleared=true;},
  process:{pid:1,on:(sig,fn)=>h.handlers.set(sig,fn),exit:code=>h.exits.push(code)},
  WebSocket:clock?fakeSocket(clock):class{addEventListener(){} close(){}},
  logs:[],
  console:{log:message=>h.logs.push(message),error:message=>{if(!errors)throw new Error(message);errors.push(message);}}
 };
 if(events)for(const [id,ts] of [['Ev1','1'],['Ev2','2']])files.set(stateDir+'/inbox/'+id+'.json',{id,ts,qa,status:'pending',receivedAt:now});
 globalThis.__slackQueueTest=h;
 const prefix='queue-test-'+ ++sequence+':';
 const url=new URL('./slack-service.mjs',import.meta.url).href;
 const sources={
  './slack-common.mjs':`const h=globalThis.__slackQueueTest; export const config=async()=>h.cfg, selectedConfigPath=()=>h.configFile, secret=async(cfg,name)=>{h.secrets.push(name);return '';}, api=h.api, atomic=h.atomic, json=h.json;`,
  './service-lock.mjs':`const h=globalThis.__slackQueueTest; export const lockOrExit=async path=>{h.files.set(path,h.process.pid);return async()=>{h.files.delete(path);};};`,
  './slack-poller.mjs':`const h=globalThis.__slackQueueTest; export const pollInbox=h.pollInbox;`,
  './lead-pane.mjs':`const h=globalThis.__slackQueueTest; export const leadState=h.lead.leadState, deliver=h.lead.deliver;`,
  'node:fs/promises':`const h=globalThis.__slackQueueTest; export const readdir=h.readdir, readFile=h.readFile, writeFile=h.writeFile, unlink=h.unlink;`
 };
 const source=await readFile(new URL(url),'utf8');
 const hooks=registerHooks({
  resolve(specifier,context,next){
   if(context.parentURL?.startsWith(url)&&Object.hasOwn(sources,specifier))return {url:prefix+specifier,shortCircuit:true};
   return next(specifier,context);
  },
  load(path,context,next){
   if(path.startsWith(prefix))return {format:'module',source:sources[path.slice(prefix.length)],shortCircuit:true};
   if(path.startsWith(url))return {format:'module',source:'const {setInterval,clearInterval,setTimeout,clearTimeout,process,WebSocket,console}=globalThis.__slackQueueTest;\n'+source+'\nexport {dispatch,poll,receive,accept,recovery,probe};',shortCircuit:true};
   return next(path,context);
  }
 });
 let dispatch,poll,receive,accept,recovery,probe;
 try{({dispatch,poll,receive,accept,recovery,probe}=await import(url+'?queue-test='+sequence));}finally{hooks.deregister();delete globalThis.__slackQueueTest;}
 return {...h,online:value=>{h.offline=!value;},tick:dispatch,poll,receive,accept,recovery,probe,event:id=>files.get(stateDir+'/inbox/'+id+'.json')};
}

test('untrusted bot calls are not dispatched and notify the lead once per day; trusted bots dispatch',async()=>{
 const h=await service({events:false,cfg:{leadTransport:'monitor',ownerUserIds:['OWNER'],allowedChannels:['C1'],nameCallChannels:['C1'],requireMention:true,trustedBotUserIds:['RB']}});
 const sha=()=>createHash('sha256').update(JSON.stringify(h.cfg.trustedBotUserIds)).digest('hex');const before=sha();
 const bot={type:'message',user:'NB',bot_id:'B9',bot_profile:{name:'helper'},channel:'C1',ts:'5.000001',text:'이연아 확인해줘'};
 await h.receive({event_id:'EvBot1',event:bot});
 await h.receive({event_id:'EvBot2',event:{...bot,ts:'6.000001',text:'<@self> 다시'}});
 const inbox=[...h.files.keys()].filter(p=>p.startsWith('/virtual/inbox/')&&p.endsWith('.json'));
 assert.equal(inbox.length,1);
 const notice=h.files.get(inbox[0]);
 assert.match(notice.id,/^botcheck-NB-\d{8}$/);
 assert.equal(notice.source,'dori-watch');
 assert.ok(notice.text.startsWith('[새 봇 수신 확인] NB (helper) https://slack.com/archives/C1/p5000001'));
 assert.equal(h.logs.filter(l=>l.startsWith('BOT_NOT_TRUSTED NB C1')).length,2);
 assert.equal(h.logs.filter(l=>l.startsWith('BOT_NOTICE ')).length,1);
 assert.equal(h.logs.some(l=>l.startsWith('INBOUND ')),false);
 await h.receive({event_id:'EvRB',event:{...bot,user:'RB',ts:'7.000001',text:'<@self> 안녕'}});
 assert.equal(h.event('C1.7.000001').user,'RB');
 assert.ok(h.logs.includes('INBOUND C1.7.000001 C1'));
 assert.equal(h.logs.some(l=>l.startsWith('BOT_NOT_TRUSTED RB')),false);
 assert.deepEqual(h.cfg.trustedBotUserIds,['RB']);
 assert.equal(sha(),before);
 assert.deepEqual(h.files.get('/virtual/slack-health.json').trustedBotUserIds,['RB']);
});

test('external Socket Mode queues without touching the local dispatch loop or watch cursor',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'slack-external-')),old=process.env.DORI_INBOX_DIR;
 process.env.DORI_INBOX_DIR=dir;
 t.after(async()=>{
  if(old===undefined)delete process.env.DORI_INBOX_DIR;else process.env.DORI_INBOX_DIR=old;
  await rm(dir,{recursive:true,force:true});
 });
 const h=await service({cfg:{dispatch:'external',ownerUserIds:['owner'],allowedChannels:['C1']}});
 h.files.set('/virtual/watch.log','LANE_CLOSED example\n');
 await h.receive({event_id:'Ev3',event:{type:'message',channel:'C1',user:'owner',ts:'3.1',text:'test'}});
 await h.tick();
 assert.equal(JSON.parse(await readFile(join(dir,'slack-C1.3.1.json'),'utf8')).class,'owner');
 assert.equal(h.event('C1.3.1'),undefined);
 assert.equal(h.files.has('/virtual/watch-cursor.json'),false);
 assert.equal(h.calls.length,0);
});

test('monitor delivery advances the receipt queue without a terminal',async()=>{
 const h=await service({cfg:{leadTransport:'monitor'},input:'unavailable terminal'});
 await h.tick();
 assert.equal(h.event('Ev1').status,'submitted');
 assert.ok(h.logs.includes('DORI_EVENT_READY /virtual/inbox/Ev1.json.prompt.txt'));
 assert.equal(h.calls.length,0);
 await h.tick();
 assert.equal(h.logs.filter(line=>line.startsWith('DORI_EVENT_READY ')).length,1);
 h.files.set('/virtual/receipts/Ev1.accept.json',{at:new Date().toISOString()});
 await h.tick();
 assert.equal(h.event('Ev1').status,'processing');
 h.files.set('/virtual/receipts/Ev1.finish.json',{at:new Date().toISOString()});
 await h.tick();
 assert.equal(h.event('Ev1').status,'handled');
 assert.equal(h.event('Ev2').status,'submitted');
 assert.ok(h.logs.includes('DORI_EVENT_READY /virtual/inbox/Ev2.json.prompt.txt'));
 assert.equal(h.calls.length,0);
});

for(const working of [false,true]){
 test((working?'busy empty composer queues':'idle composer delivers')+' and keeps one active event',async()=>{
  const h=await service({working});
  await h.tick();
  assert.equal(h.event('Ev1').status,'submitted');
  assert.equal(h.files.get('/virtual/slack-health.json').lastDispatch.queued,working);
  assert.equal(h.event('Ev2').status,'pending');
  assert.equal(h.files.get('/virtual/active-event.json').id,'Ev1');
  await h.tick();
  assert.equal(h.calls.filter(c=>c[1]==='send-text').length,1);
  h.files.set('/virtual/receipts/Ev1.accept.json',{at:new Date().toISOString()});
  await h.tick();
  assert.equal(h.event('Ev1').status,'processing');
  assert.equal(h.calls.filter(c=>c[1]==='send-text').length,1);
  h.files.set('/virtual/receipts/Ev1.finish.json',{at:new Date().toISOString()});
  await h.tick();
  assert.equal(h.event('Ev1').status,'handled');
  assert.equal(h.event('Ev2').status,'submitted');
  assert.equal(h.files.get('/virtual/active-event.json').id,'Ev2');
  assert.equal(h.calls.filter(c=>c[1]==='send-text').length,2);
 });
}

test('busy user text leaves pending events for RETRY without typing',async()=>{
 const h=await service({working:true,input:'owner draft'});
 await h.tick();
 assert.equal(h.event('Ev1').status,'pending');
 assert.equal(h.event('Ev2').status,'pending');
 assert.deepEqual(h.files.get('/virtual/active-event.json')??{},{});
 assert.equal(h.calls.filter(c=>c[1]==='send-text'||c[1]==='send-keys').length,0);
});

// Reproduces a narrow OmO composer that hides the first line of long pasted prompts.
test('event instructions survive a clipped composer through a short private-file prompt',async()=>{
 const h=await service({maxVisibleInputChars:180});
 await h.tick();
 assert.equal(h.event('Ev1').status,'submitted');
 const instructions=h.files.get('/virtual/inbox/Ev1.json.prompt.txt');
 assert.ok(instructions.length>180);
 assert.match(instructions,/DORI_QA_EVENT Ev1/);
 assert.match(instructions,/accept --event Ev1/);
 assert.match(instructions,/finish --event Ev1/);
 const sent=h.calls.find(c=>c[1]==='send-text')[3];
 assert.ok(sent.length<=180);
 assert.ok(sent.includes('/virtual/inbox/Ev1.json.prompt.txt'));
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,1);
});

for(const qa of [false,true])test('actual '+(qa?'QA':'Slack')+' instruction file pins every CLI operation to selected config',async()=>{
 const configFile='/Users/iyen/.dori/slack-dat-runtime.json';
 const h=await service({qa,configFile,cfg:{teamId:'DAT',stateDir:'/dat-state'}});
 // Existing harness inbox follows its configured state directory below.
 for(const id of ['Ev1','Ev2']){
  const e=h.files.get('/virtual/inbox/'+id+'.json');h.files.delete('/virtual/inbox/'+id+'.json');
  h.files.set('/dat-state/inbox/'+id+'.json',e);
 }
 await h.tick();
 const text=h.files.get('/dat-state/inbox/Ev1.json.prompt.txt');
 const prefix="DORI_SLACK_CONFIG='"+configFile+"' "+code+"/bin/slack";
 assert.ok(text.includes('For EVERY Slack CLI operation'));
 assert.ok(text.includes(prefix+' accept --event Ev1'));
 assert.ok(text.includes(prefix+' finish --event Ev1'));
 if(!qa)assert.ok(text.includes('using '+prefix));
 assert.equal(text.includes('/Users/iyen/.dori/slack-runtime.json'),false);
 assert.equal(h.files.has('/virtual/active-event.json'),false);
 assert.equal(h.files.get('/dat-state/active-event.json').teamId,'DAT');
});

test('default instruction file explicitly selects existing iyen config',async()=>{
 const h=await service({qa:false});await h.tick();
 const text=h.files.get('/virtual/inbox/Ev1.json.prompt.txt');
 assert.ok(text.includes("DORI_SLACK_CONFIG='/Users/iyen/.dori/slack-runtime.json' "+code+"/bin/slack accept"));
 assert.deepEqual(h.secrets,['user-secret','app-secret']);
 assert.deepEqual(h.apiCalls,['auth.test','apps.connections.open']);
});

test('poll transport skips app credentials/socket, dispatches intake, and stops polling',async()=>{
 let calls=0;
 const h=await service({cfg:{transport:'poll',pollIntervalMs:12345},pollInbox:async deps=>{
  calls++;assert.equal(deps.cfg.transport,'poll');
  assert.equal(typeof deps.api,'function');assert.equal(typeof deps.atomic,'function');
  return {created:2,polledAt:'test-poll-time'};
 }});
 assert.equal(calls,1);
 assert.deepEqual(h.secrets,['user-secret']);assert.deepEqual(h.apiCalls,['auth.test']);
 assert.equal(h.timers.some(t=>t.ms===10000),false);
 assert.equal(h.event('Ev1').status,'submitted');
 const health=h.files.get('/virtual/slack-health.json');
 assert.equal(health.connected,true);assert.equal(health.created,2);assert.equal(health.polledAt,'test-poll-time');
 const timer=h.timers.find(t=>t.ms===12345);assert.ok(timer);
 h.handlers.get('SIGTERM')();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(timer.cleared,true);assert.deepEqual(h.exits,[0]);
 await h.poll();assert.equal(calls,1);
});

test('poll failures are sanitized, recover, and overlapping polls are suppressed',async()=>{
 let calls=0,release,fail=true;
 const h=await service({cfg:{transport:'poll'},events:false,pollInbox:async()=>{
  calls++;
  if(fail)throw new Error('private-cookie-must-not-appear');
  await new Promise(resolve=>{release=resolve;});
  return {created:0,polledAt:'recovered'};
 }});
 let health=h.files.get('/virtual/slack-health.json');
 assert.equal(health.connected,false);assert.equal(health.error,'poll_failed');
 assert.equal(JSON.stringify(health).includes('private-cookie'),false);
 fail=false;
 const pending=h.poll();await new Promise(resolve=>setImmediate(resolve));
 await h.poll();assert.equal(calls,2);release();await pending;
 health=h.files.get('/virtual/slack-health.json');
 assert.equal(health.connected,true);assert.equal(health.error,null);assert.equal(health.polledAt,'recovered');
 assert.ok(h.timers.some(t=>t.ms===15000));
});

// Slack as recovery reads it: history lists parents newest first, replies only inside their thread.
const fakeSlack=messages=>(method,p)=>{
 if(method==='conversations.list')return {channels:[{id:'D1',user:'owner'}]};
 const own=messages.filter(m=>m.in===p.channel);
 const rows=method==='conversations.replies'
  ?own.filter(m=>m.ts===p.ts||(m.thread_ts===p.ts&&Number(m.ts)>Number(p.oldest)))
  :own.filter(m=>!m.thread_ts).map(m=>{const replies=own.filter(r=>r.thread_ts===m.ts);return replies.length?{...m,reply_count:replies.length,latest_reply:replies.at(-1).ts}:m;});
 return {messages:rows.map(({in:_,thread_ts,...m})=>({type:'message',...m,...(thread_ts?{thread_ts}:{})}))};
};
const recoveryCfg={ownerUserIds:['owner'],allowedChannels:['C1'],requireMention:true,leadTransport:'monitor',recoveryPaceMs:0};
const inbox=h=>[...h.files].filter(([p])=>p.startsWith('/virtual/inbox/')&&p.endsWith('.json')).map(([,e])=>e);

test('a reconnect brings in the five kinds of missed message once each, marked late',async()=>{
 const now=Date.now()/1000,at=seconds=>(now+seconds).toFixed(6);
 const messages=[
  {in:'D1',user:'owner',ts:at(-600),text:'DM'},
  {in:'D1',user:'owner',ts:at(-90000),text:'old DM parent'},
  {in:'D1',user:'owner',ts:at(-590),thread_ts:at(-90000),text:'DM thread reply'},
  {in:'C1',user:'peer',ts:at(-580),text:'<@self> mention'},
  {in:'C1',user:'peer',ts:at(-86400*3),text:'watched parent'},
  {in:'C1',user:'peer',ts:at(-570),thread_ts:at(-86400*3),text:'watched reply'},
  {in:'C1',user:'peer',ts:at(-86400*2),text:'unwatched parent'},
  {in:'C1',user:'peer',ts:at(-560),thread_ts:at(-86400*2),text:'<@self> reply'},
  {in:'C1',user:'peer',ts:at(-550),text:'not for the lead'}];
 const seed={'/virtual/slack-recovery.json':{aliveAt:Date.now()-900000},'/virtual/slack-threads.json':[{channel:'C1',rootTs:at(-86400*3)}]};
 const h=await service({events:false,cfg:recoveryCfg,slack:fakeSlack(messages),seed});
 // One of them arrived live first; Slack may also deliver it again afterwards.
 const live={event_id:'EvLive',event:{type:'message',channel:'C1',user:'peer',ts:messages[3].ts,text:'<@self> mention'}};
 await h.receive(live);
 await h.recovery.reconnected();
 await h.recovery.tick();
 await h.receive({...live,event_id:'EvAgain'});
 // The other order: recovery first, the live delivery of the same message afterwards.
 await h.receive({event_id:'EvLate',event:{type:'message',channel:'D1',user:'owner',ts:messages[0].ts,text:'DM'}});
 const got=inbox(h);
 assert.deepEqual(got.map(e=>e.text).sort(),['<@self> mention','<@self> reply','DM','DM thread reply','watched reply']);
 for(const e of got.filter(e=>e.text!=='<@self> mention')){
  assert.equal(e.late,true,e.text);assert.equal(e.recovered,true,e.text);assert.match(e.postedAtKst,/^\d{4}-\d\d-\d\d \d\d:\d\d KST$/);
 }
 assert.equal(h.recovery.idle,true);
});

test('a message received as posted carries no late mark, and the lead prompt says when a late one was posted',async()=>{
 const h=await service({events:false,cfg:recoveryCfg});
 const ts=(Date.now()/1000).toFixed(6);
 await h.receive({event_id:'EvNow',event:{type:'message',channel:'D1',user:'owner',ts,text:'now'}});
 assert.equal(h.event('D1.'+ts).late,undefined);assert.equal(h.event('D1.'+ts).recovered,undefined);
 const e=h.event('D1.'+ts);
 assert.doesNotMatch(slackPrompt(e,'/p','slack'),/late/);
 assert.match(slackPrompt({...e,late:true,postedAtKst:'2026-12-25 19:30 KST'},'/p','slack'),/posted at 2026-12-25 19:30 KST/);
});

test('a socket left open over an outage is replaced once Slack is reachable again',async()=>{
 const h=await service({events:false});
 const opens=()=>h.apiCalls.filter(m=>m==='apps.connections.open').length;
 await h.probe();assert.equal(opens(),1);
 h.online(false);await h.probe();assert.equal(opens(),1);
 h.online(true);await h.probe();assert.equal(opens(),2);
});

test('poll intake that failed for a while recovers the gap under its own item names',async()=>{
 const ts=(Date.now()/1000-600).toFixed(6);let down=true;
 const h=await service({events:false,cfg:{...recoveryCfg,transport:'poll',pollOwnerDms:true,teamId:'team'},
  seed:{'/virtual/slack-recovery.json':{aliveAt:Date.now()-900000}},
  slack:fakeSlack([{in:'D1',user:'owner',ts,text:'during outage'}]),
  pollInbox:async()=>{if(down)throw new Error('fetch failed');return {created:0,polledAt:'t'};}});
 down=false;await h.poll();await h.recovery.tick();
 assert.equal(h.event('poll-team-D1-'+ts.replace('.','-')).recovered,true);
});

test('messages already handled under their old Ev ids are not brought in again by recovery or redelivery',async()=>{
 const at=seconds=>(Date.now()/1000+seconds).toFixed(6),done=at(-3600),missed=at(-60);
 const old={id:'Ev9',channel:'D1',ts:done,text:'deploy',status:'handled'};
 const h=await service({events:false,cfg:recoveryCfg,
  seed:{'/virtual/slack-recovery.json':{aliveAt:Date.now()-7200000},'/virtual/inbox/Ev9.json':old},
  slack:fakeSlack([{in:'D1',user:'owner',ts:done,text:'deploy'},{in:'D1',user:'owner',ts:missed,text:'new'}])});
 await h.recovery.reconnected();await h.recovery.tick();
 await h.receive({event_id:'EvAgain',event:{type:'message',channel:'D1',user:'owner',ts:done,text:'deploy'}});
 assert.deepEqual(inbox(h).map(e=>e.id).sort(),['D1.'+missed,'Ev9']);
});

test('the unified inbox is matched by workspace source, and a broken item does not stop reception',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'slack-known-')),previous=process.env.DORI_INBOX_DIR;
 process.env.DORI_INBOX_DIR=dir;
 t.after(async()=>{
  if(previous===undefined)delete process.env.DORI_INBOX_DIR;else process.env.DORI_INBOX_DIR=previous;
  await rm(dir,{recursive:true,force:true});
 });
 const errors=[],broken={get channel(){throw new SyntaxError('broken item');}};
 const h=await service({events:false,errors,cfg:{...recoveryCfg,dispatch:'external'},seed:{
  [dir+'/slack-Ev1.json']:{id:'Ev1',source:'slack',channel:'D1',ts:'3.1'},
  [dir+'/slack-dat-Ev2.json']:{id:'Ev2',source:'slack-dat',channel:'D1',ts:'4.1'},
  [dir+'/slack-bad.json']:broken}});
 for(const ts of ['3.1','4.1'])await h.receive({event_id:'EvNew'+ts,event:{type:'message',channel:'D1',user:'owner',ts,text:'x'}});
 assert.deepEqual((await readdir(dir)).filter(n=>n.endsWith('.json')),['slack-D1.4.1.json']);
 assert.equal(errors.length,1);
});

const settle=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};
// Virtual time for Date.now and the service's timers, one second at a time.
function virtualClock(t){
 t.mock.timers.enable({apis:['Date'],now:1800000000000});
 const timers=[],clock={sockets:[],
  add(timer,ms,repeat){Object.assign(timer,{at:Date.now()+ms,every:repeat?ms:0});timers.push(timer);return timer;},
  async advance(seconds){
   for(let i=0;i<seconds;i++){
    t.mock.timers.tick(1000);
    for(const timer of [...timers]){
     if(timer.cleared||timer.at>Date.now())continue;
     if(timer.every)timer.at+=timer.every;else timer.cleared=true;
     timer.fn();
    }
    await settle();
   }
  }};
 return clock;
}
// close() only records the call: a dead peer never answers, so 'close' arrives only when a test emits it.
const fakeSocket=clock=>class{
 static OPEN=1;
 constructor(){this.readyState=1;this.closed=0;this.listeners={};this.openedAt=Date.now();clock.sockets.push(this);}
 addEventListener(name,fn){this.listeners[name]=fn;}
 send(){}
 close(){this.closed++;this.readyState=2;}
 async emit(name,data){if(name==='close')this.readyState=3;await this.listeners[name]?.(data===undefined?{}:{data:JSON.stringify(data)});await settle();}
};
const silentCfg={...recoveryCfg,recoveryPaceMs:0};

test('a socket that goes silent without close is replaced within two minutes, again and again',async t=>{
 const clock=virtualClock(t),messages=[];
 const h=await service({events:false,clock,cfg:silentCfg,slack:fakeSlack(messages)});
 const [first]=clock.sockets;
 await first.emit('message',{type:'hello'});
 const lastData=Date.now(),at=()=>(Date.now()/1000).toFixed(6);
 await clock.advance(10);
 const parent=at();messages.push({in:'C1',user:'peer',ts:parent,text:'<@self> channel'});
 await clock.advance(1);messages.push({in:'C1',user:'peer',ts:at(),thread_ts:parent,text:'<@self> thread reply'});
 await clock.advance(1);messages.push({in:'D1',user:'owner',ts:at(),text:'owner DM'});
 await clock.advance(108);
 assert.equal(clock.sockets.length,2);
 const second=clock.sockets[1];
 assert.ok(second.openedAt-lastData<120000);
 assert.equal(first.closed,1);
 await second.emit('message',{type:'hello'});
 const secondData=Date.now();
 assert.equal(h.logs.filter(l=>l==='SOCKET_READY').length,2);
 assert.equal(h.files.get('/virtual/slack-health.json').connected,true);
 await h.recovery.tick();
 const texts=()=>inbox(h).map(e=>e.text).sort();
 const expected=['<@self> channel','<@self> thread reply','owner DM'];
 assert.deepEqual(texts(),expected);

 const {in:channel,...late}=messages[0];
 await first.emit('message',{type:'events_api',payload:{event_id:'EvOld',event:{...late,type:'message',channel}}});
 await first.emit('message',{type:'hello'});
 await first.emit('error');await first.emit('close');
 await clock.advance(20);
 assert.deepEqual(texts(),expected);
 assert.equal(clock.sockets.length,2);
 assert.equal(h.logs.filter(l=>l==='SOCKET_READY').length,2);

 // The second one dies the same way, and so does the third before it ever says hello.
 await clock.advance(100);
 assert.equal(clock.sockets.length,3);
 assert.ok(clock.sockets[2].openedAt-secondData<120000);
 await clock.advance(120);
 assert.equal(clock.sockets.length,4);
});

test('pings or messages keep a quiet socket, without extra Slack calls',async t=>{
 const clock=virtualClock(t),h=await service({events:false,clock,cfg:silentCfg});
 const [socket]=clock.sockets;
 await socket.emit('message',{type:'hello'});
 for(let i=0;i<10;i++){await clock.advance(60);channel('undici:websocket:ping').publish({payload:Buffer.alloc(0)});}
 for(let i=0;i<10;i++){await clock.advance(60);await socket.emit('message',{type:'other'});}
 assert.equal(clock.sockets.length,1);
 assert.equal(h.apiCalls.filter(m=>m==='apps.connections.open').length,1);
});

test('a disconnect message and close reconnect as before, and nothing reconnects after SIGTERM',async t=>{
 const clock=virtualClock(t),h=await service({events:false,clock,cfg:silentCfg});
 const [first]=clock.sockets;
 await first.emit('message',{type:'hello'});
 await first.emit('message',{type:'disconnect'});
 assert.equal(first.closed,1);
 await first.emit('close');
 await clock.advance(2);assert.equal(clock.sockets.length,1);
 await clock.advance(1);assert.equal(clock.sockets.length,2);
 await clock.sockets[1].emit('message',{type:'hello'});
 h.handlers.get('SIGTERM')();await settle();
 await clock.sockets[1].emit('close');
 await clock.advance(300);
 assert.equal(clock.sockets.length,2);
});

// The silence check depends on this: Node's WebSocket shows pings only on this channel.
test('the running Node reports server pings on the channel the service listens to',async t=>{
 const server=createServer(),peers=[];
 server.on('upgrade',(request,peer)=>{
  peers.push(peer);
  const accept=createHash('sha1').update(request.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  peer.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  peer.write(Buffer.from([0x89,0]));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 let onPing;const pinged=new Promise(resolve=>{onPing=resolve;});
 subscribe('undici:websocket:ping',onPing);
 const socket=new WebSocket('ws://127.0.0.1:'+server.address().port);
 t.after(()=>{unsubscribe('undici:websocket:ping',onPing);for(const peer of peers)peer.destroy();server.close();});
 const timeout=new Promise((_,reject)=>setTimeout(()=>reject(new Error('no ping reported')),5000).unref());
 await Promise.race([pinged,timeout]);
 socket.close();
});
