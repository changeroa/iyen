import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createLeadPane} from './lead-pane.mjs';

const composer=(text='',working=false)=>
 (working?'── Working (esc to interrupt)':'────────────────')+'\n❯ '+text+'\n────────────────\nfooter\n';
let sequence=0;

// Run the real service dispatch loop with a virtual inbox and pane transport.
// Receipts and composer transitions are driven explicitly, never by wall time.
async function service({working=false,input='',maxVisibleInputChars=Infinity,cfg={},configFile='/Users/iyen/.dori/slack-runtime.json',qa=true,events=true,pollInbox=async()=>({created:0,polledAt:'poll-time'})}={}){
 const files=new Map(),calls=[],timers=[];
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
  api:async(token,method)=>{
   h.apiCalls.push(method);
   if(method==='auth.test')return {user_id:h.cfg.selfUserId,team_id:h.cfg.teamId};
   assert.equal(method,'apps.connections.open');
   return {url:'wss://test.invalid'};
  },
  setInterval:(fn,ms)=>{const timer={fn,ms};timers.push(timer);return timer;},
  clearInterval:timer=>{timer.cleared=true;},
  setTimeout:()=>0,clearTimeout:()=>{},
  process:{pid:1,on:(sig,fn)=>h.handlers.set(sig,fn),exit:code=>h.exits.push(code)},
  WebSocket:class{addEventListener(){} close(){}},
  logs:[],
  console:{log:message=>h.logs.push(message),error:message=>{throw new Error(message);}}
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
   if(path.startsWith(url))return {format:'module',source:'const {setInterval,clearInterval,setTimeout,clearTimeout,process,WebSocket,console}=globalThis.__slackQueueTest;\n'+source+'\nexport {dispatch,poll,receive};',shortCircuit:true};
   return next(path,context);
  }
 });
 let dispatch,poll,receive;
 try{({dispatch,poll,receive}=await import(url+'?queue-test='+sequence));}finally{hooks.deregister();delete globalThis.__slackQueueTest;}
 return {...h,tick:dispatch,poll,receive,event:id=>files.get(stateDir+'/inbox/'+id+'.json')};
}

test('untrusted bot calls are not dispatched and notify the lead once per day; trusted bots dispatch',async()=>{
 const h=await service({events:false,cfg:{leadTransport:'monitor',ownerUserIds:['OWNER'],allowedChannels:['C1'],nameCallChannels:['C1'],requireMention:true,trustedBotUserIds:['RB']}});
 const sha=()=>createHash('sha256').update(JSON.stringify(h.cfg.trustedBotUserIds)).digest('hex');const before=sha();
 const bot={type:'message',user:'NB',bot_id:'B9',bot_profile:{name:'siro'},channel:'C1',ts:'5.000001',text:'이연아 확인해줘'};
 await h.receive({event_id:'EvBot1',event:bot});
 await h.receive({event_id:'EvBot2',event:{...bot,ts:'6.000001',text:'<@self> 다시'}});
 const inbox=[...h.files.keys()].filter(p=>p.startsWith('/virtual/inbox/')&&p.endsWith('.json'));
 assert.equal(inbox.length,1);
 const notice=h.files.get(inbox[0]);
 assert.match(notice.id,/^botcheck-NB-\d{8}$/);
 assert.equal(notice.source,'dori-watch');
 assert.ok(notice.text.startsWith('[새 봇 수신 확인] NB (siro) https://slack.com/archives/C1/p5000001'));
 assert.equal(h.logs.filter(l=>l.startsWith('BOT_NOT_TRUSTED NB C1')).length,2);
 assert.equal(h.logs.filter(l=>l.startsWith('BOT_NOTICE ')).length,1);
 assert.equal(h.logs.some(l=>l.startsWith('INBOUND ')),false);
 await h.receive({event_id:'EvRB',event:{...bot,user:'RB',ts:'7.000001',text:'<@self> 안녕'}});
 assert.equal(h.event('EvRB').user,'RB');
 assert.ok(h.logs.includes('INBOUND EvRB C1'));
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
 assert.equal(JSON.parse(await readFile(join(dir,'slack-Ev3.json'),'utf8')).class,'owner');
 assert.equal(h.event('Ev3'),undefined);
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
 const prefix="DORI_SLACK_CONFIG='"+configFile+"' /Users/iyen/.dori/bin/slack";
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
 assert.ok(text.includes("DORI_SLACK_CONFIG='/Users/iyen/.dori/slack-runtime.json' /Users/iyen/.dori/bin/slack accept"));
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
