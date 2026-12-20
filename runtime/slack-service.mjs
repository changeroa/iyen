import {enqueue,slackSource} from './inbox.mjs';
import {slackPrompt} from './inbox-prompts.mjs';
import {ingestWatch} from './inbox-watch.mjs';
import {config,selectedConfigPath,secret,api,atomic,json} from './slack-common.mjs';
import {leadState,deliver} from './lead-pane.mjs';
import {route,untrustedBotNotice} from './slack-policy.mjs';
import {track,PROCESSING_ALERT_MS,recover,notify} from './slack-stuck.mjs';
import {handleInteractive} from './decision-box.mjs';
import {readdir,readFile,writeFile,unlink} from 'node:fs/promises';
const cfg=await config();
const configFile=selectedConfigPath();
const shellQuote=value=>"'"+value.replaceAll("'","'\\''")+"'";
const slackCommand='DORI_SLACK_CONFIG='+shellQuote(configFile)+' /Users/iyen/.dori/bin/slack';
if(!cfg.enabled){console.error('runtime_disabled');process.exit(1);}
const lockPath=cfg.stateDir+'/slack-service.lock';
try{await writeFile(lockPath,String(process.pid),{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;const priorPid=Number(await readFile(lockPath,'utf8'));let alive=!priorPid;try{if(priorPid){process.kill(priorPid,0);alive=true;}}catch{}if(alive){console.error('already_running');process.exit(1);}await unlink(lockPath);await writeFile(lockPath,String(process.pid),{flag:'wx',mode:0o600});}
const userToken=await secret(cfg,cfg.userSecret),appToken=cfg.transport==='poll'?null:await secret(cfg,cfg.appSecret);
const identity=await api(userToken,'auth.test');
if(identity.user_id!==cfg.selfUserId||identity.team_id!==cfg.teamId)throw new Error('identity_mismatch');
const statusPath=cfg.stateDir+'/slack-health.json';let sock=null,stopped=false,connecting=false,dispatching=false;
let receiveQueue=Promise.resolve();
// The trusted bot list this process actually loaded; slack-bot-check.mjs reads it to verify a new bot.
let health={pid:process.pid,startedAt:new Date().toISOString(),userId:identity.user_id,teamId:identity.team_id,trustedBotUserIds:cfg.trustedBotUserIds??[],connected:false};
async function status(patch){health={...health,...patch,updatedAt:new Date().toISOString()};await atomic(statusPath,health);}
const seenPath=cfg.stateDir+'/slack-seen.json';let seen=await json(seenPath,[]);
let stuck=null;
async function noteStuck(id,reason,threshold){
 const now=Date.now(),r=track(stuck,id,reason,now,threshold);stuck=r.tracker;
 if(r.alert)await notify(cfg,{id,reason,minutes:Math.round((now-stuck.since)/60000)},text=>api(userToken,'chat.postMessage',{channel:cfg.alertChannel??'@owner-dm',text}));
}
async function receive(payload){
 if(payload.team_id&&payload.team_id!==cfg.teamId)return;
 const ledger=await json(cfg.stateDir+'/slack-threads.json',[]);
 const e=route(payload.event??{},cfg,Array.isArray(ledger)?ledger:Object.values(ledger));
 if(!e){const n=untrustedBotNotice(payload.event??{},cfg);if(!n)return;console.log('BOT_NOT_TRUSTED '+n.botUserId+' '+payload.event.channel+' '+payload.event.ts);if(cfg.dispatch==='external'){enqueue({...n,source:'bot-notice',config:configFile});return;}const path=cfg.stateDir+'/inbox/'+n.id+'.json';if(await json(path,null))return;await atomic(path,n);console.log('BOT_NOTICE '+n.id);void dispatch();return;}
 const id=payload.event_id??(e.channel+'.'+e.ts);
 if(!/^[\w.-]+$/.test(id)||seen.includes(id))return;
 const entry={id,...e,teamId:cfg.teamId,selfUserId:cfg.selfUserId,status:'pending',receivedAt:new Date().toISOString()};
 if(cfg.dispatch==='external'){if(!enqueue({...entry,source:slackSource(configFile),config:configFile}))return;}
 else{const path=cfg.stateDir+'/inbox/'+id+'.json';if(await json(path,null))return;await atomic(path,entry);}
 seen=[...seen.slice(-4999),id];await atomic(seenPath,seen);
 await status({lastInbound:{eventId:id,channel:e.channel,ts:e.ts,user:e.user}});
 console.log('INBOUND '+id+' '+e.channel);void dispatch();
}
async function dispatch(){
 if(cfg.dispatch==='external')return;
 if(dispatching||stopped)return;dispatching=true;
 let selectedPath=null;
 try{
  await ingestWatch(cfg,{readFile,json,atomic});
  for(const name of await readdir(cfg.stateDir+'/inbox')){
   if(!name.endsWith('.json'))continue;const path=cfg.stateDir+'/inbox/'+name;const e=await json(path,null);if(!e||e.status==='handled')continue;
   const finish=await json(cfg.stateDir+'/receipts/'+e.id+'.finish.json',null);const accept=await json(cfg.stateDir+'/receipts/'+e.id+'.accept.json',null);
   if(finish){const active=await json(cfg.stateDir+'/active-event.json',{});if(active.id===e.id)await atomic(cfg.stateDir+'/active-event.json',{});await atomic(path,{...e,status:'handled',handledAt:finish.at});await status({lastHandled:e.id,blockedEvent:null,dispatchError:null});}
   else if(accept&&e.status!=='processing')await atomic(path,{...e,status:'processing',acceptedAt:accept.at});
  }
  const entries=[];let active=null;
  for(const name of await readdir(cfg.stateDir+'/inbox')){if(!name.endsWith('.json'))continue;const e=await json(cfg.stateDir+'/inbox/'+name,null);if(e&&e.status==='pending')entries.push(e);else if(e&&['dispatching','submitted','processing','blocked'].includes(e.status))active=e;}
  if(active){
   const accepted=await json(cfg.stateDir+'/receipts/'+active.id+'.accept.json',null);
   const patch=await recover(active,cfg,{accepted,now:Date.now(),leadState,deliver,command:slackCommand});
   if(patch){
    const path=cfg.stateDir+'/inbox/'+active.id+'.json';await atomic(path,{...await json(path,active),...patch});
    if(patch.status==='pending'){const a=await json(cfg.stateDir+'/active-event.json',{});if(a.id===active.id)await atomic(cfg.stateDir+'/active-event.json',{});console.log('REDISPATCH '+active.id);return;}
    console.log('NUDGE '+active.id+' '+cfg.leadPane);
   }
   if(active.status==='blocked'||Date.now()-Date.parse(active.submittedAt??active.receivedAt)>90000)await status({blockedEvent:active.id,dispatchError:'awaiting_event_receipt'});
   await noteStuck(active.id,active.status,active.status==='processing'?PROCESSING_ALERT_MS:undefined);
   return;
  }
  entries.sort((a,b)=>Number(a.ts)-Number(b.ts));const e=entries[0];if(!e){stuck=null;return;}
  const path=cfg.stateDir+'/inbox/'+e.id+'.json';selectedPath=path;
  await atomic(cfg.stateDir+'/active-event.json',{id:e.id,channel:e.channel,threadTs:e.threadTs,owner:e.owner,user:e.user,source:e.source,teamId:cfg.teamId,selfUserId:cfg.selfUserId});
  await atomic(path,{...e,status:'dispatching'});
  const instructions=slackPrompt(e,path,slackCommand);
  // Keep the composer small enough to read back before pressing Enter.
  const instructionPath=path+'.prompt.txt';
  await writeFile(instructionPath,instructions,{mode:0o600});
  if(cfg.leadTransport==='monitor')console.log('DORI_EVENT_READY '+instructionPath);
  const r=cfg.leadTransport==='monitor'?'queued':await deliver(cfg.leadPane,'Read '+instructionPath+' and follow its event instructions.',{queueWhileBusy:true});
  if(r==='busy'){await atomic(path,e);const active=await json(cfg.stateDir+'/active-event.json',{});if(active.id===e.id)await atomic(cfg.stateDir+'/active-event.json',{});console.log('RETRY '+e.id+' '+cfg.leadPane+' busy');await status({dispatchError:'lead_busy'});await noteStuck(e.id,'lead_busy');return;}
  if(!['delivered','queued'].includes(r)){await atomic(path,{...e,status:'blocked',reason:'ambiguous_nonzero_submission'});await status({dispatchError:'pane_submission_unconfirmed',blockedEvent:e.id});return;}
  const current=await json(path,e);if(!['handled','processing'].includes(current.status))await atomic(path,{...current,status:'submitted',submittedAt:new Date().toISOString()});
  await status({lastDispatch:{eventId:e.id,pane:cfg.leadPane,at:new Date().toISOString(),queued:r==='queued'},dispatchError:null});if(r==='queued')console.log('QUEUED '+e.id+' '+cfg.leadPane);console.log('DISPATCHED '+e.id+' '+cfg.leadPane);stuck=null;
 }catch(e){if(selectedPath){const entry=await json(selectedPath,null);if(entry&&!['handled','processing'].includes(entry.status))await atomic(selectedPath,{...entry,status:'blocked',reason:'ambiguous_agent_submission'});}console.error('dispatch_failed');await status({dispatchError:'dispatch_failed'});}finally{dispatching=false;}
}
async function connect(){
 if(connecting||stopped)return;connecting=true;
 try{
  const d=await api(appToken,'apps.connections.open');const ws=new WebSocket(d.url);sock=ws;let hello=false;
  const helloTimer=setTimeout(()=>{if(!hello)ws.close();},25000);
  const refreshTimer=setTimeout(()=>ws.close(),30*60*1000);
  ws.addEventListener('message',async raw=>{try{const m=JSON.parse(String(raw.data));if(m.type==='hello'){hello=true;clearTimeout(helloTimer);await status({connected:true,lastConnect:new Date().toISOString(),error:null});console.log('SOCKET_READY');}else if(m.type==='events_api'){receiveQueue=receiveQueue.then(async()=>{await receive(m.payload??{});if(m.envelope_id&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({envelope_id:m.envelope_id}));}).catch(()=>console.error('event_failed'));}else if(m.type==='interactive'){if(m.envelope_id)ws.send(JSON.stringify({envelope_id:m.envelope_id}));handleInteractive(m.payload,userToken).then(h=>{if(h)console.log('DECISION_BOX_UPDATED');}).catch(e=>console.error('interactive_failed '+e.message));}else{if(m.envelope_id)ws.send(JSON.stringify({envelope_id:m.envelope_id}));if(m.type==='disconnect')ws.close();}}catch{console.error('event_failed');}});
  ws.addEventListener('close',()=>{clearTimeout(helloTimer);clearTimeout(refreshTimer);connecting=false;void status({connected:false});if(!stopped)setTimeout(()=>void connect(),3000);});
  ws.addEventListener('error',()=>{void status({connected:false,error:'socket_error'});ws.close();});
 }catch{connecting=false;await status({connected:false,error:'connect_failed'});if(!stopped)setTimeout(()=>void connect(),10000);}
}
if(cfg.dispatch!=='external')for(const name of await readdir(cfg.stateDir+'/inbox')){if(!name.endsWith('.json'))continue;const path=cfg.stateDir+'/inbox/'+name;const e=await json(path,null);if(e?.status==='dispatching')await atomic(path,{...e,status:'blocked',reason:'restart_during_ambiguous_submission'});}
let polling=false,pollTimer=null,pollInbox=null;
async function poll(){
 if(polling||stopped)return;polling=true;
 try{
  pollInbox??=(await import('./slack-poller.mjs')).pollInbox;
  const {created,polledAt}=await pollInbox({cfg,token:userToken,api,json,atomic});
  if(stopped)return;
  await status({connected:true,error:null,polledAt,created});await dispatch();
 }catch{if(!stopped)await status({connected:false,error:'poll_failed'});}finally{polling=false;}
}
await status({connected:false});
if(cfg.transport==='poll'){await poll();pollTimer=setInterval(()=>void poll(),cfg.pollIntervalMs??15000);}else await connect();
setInterval(()=>void dispatch(),5000);
setInterval(()=>void status({heartbeatAt:new Date().toISOString()}),30000);
for(const sig of ['SIGTERM','SIGINT'])process.on(sig,()=>{stopped=true;if(pollTimer!==null)clearInterval(pollTimer);sock?.close();void status({connected:false,stoppedAt:new Date().toISOString()}).finally(async()=>{await unlink(lockPath).catch(()=>{});process.exit(0);});});
