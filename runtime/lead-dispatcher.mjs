import {readFile,writeFile,mkdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {unlinkSync} from 'node:fs';
import {atomic,json,locked,api,secret} from './slack-common.mjs';
import {active,inboxDir,itemPath,list,readEvent,readJson,receipt,root,save,settings} from './inbox.mjs';
import {instructions} from './inbox-prompts.mjs';
import {ingestWatch} from './inbox-watch.mjs';
import {notify,PROCESSING_ALERT_MS,recover,track} from './slack-stuck.mjs';
import * as pane from './lead-pane.mjs';

// The digest manifest is published first. Replay membership before selecting pending work,
// and settle children before the parent so a crash cannot orphan a notice.
function settle(dir,e,patch){
 const next={...e,...patch};
 for(const key of e.members??[]){
  const member=readEvent(dir,key);
  const status=['handled','processing'].includes(next.status)?next.status:'bundled';
  if(member.status!==status)save(dir,{...member,digestId:e.eventId,status,acceptedAt:next.acceptedAt,handledAt:next.handledAt});
 }
 if(patch)save(dir,next);
 return next;
}
function digest(dir,notices,now){
 let stamp=now;
 for(;;){
  const id='digest-'+stamp++;
  const entry={id,eventId:id,source:'digest',config:null,class:'notice',status:'pending',at:notices[0].at,
   receivedAt:new Date(now).toISOString(),members:notices.map(e=>e.eventId),notices};
  if(save(dir,entry,true))return settle(dir,entry);
 }
}
function reconcile(dir,e){
 const get=kind=>readJson(receipt(dir,e.eventId,kind));
 const finish=get('finish'),accept=get('accept');
 if(finish)return settle(dir,e,{status:'handled',handledAt:finish.at});
 if(accept&&e.status!=='processing')return settle(dir,e,{status:'processing',acceptedAt:accept.at});
 if(e.status==='blocked'&&get('resend')){
  unlinkSync(receipt(dir,e.eventId,'resend'));
  return settle(dir,e,{status:'pending',reason:undefined,alertedAt:undefined});
 }
 if(e.status==='dispatching')return settle(dir,e,{status:'blocked',reason:'restart_during_ambiguous_submission'});
 return e.members?settle(dir,e):e;
}

export function createDispatcher({dir=inboxDir(),cfg,slack,configFile,clock=Date.now,deliver=pane.deliver,leadState=pane.leadState,
 alert=info=>notify(cfg,info,slack?.userSecret&&info.reason!=='blocked'?async text=>api(await secret(slack,slack.userSecret),'chat.postMessage',{channel:cfg.alertChannel??'@owner-dm',text}):null)}){
 let running=false;
 const trackers=new Map(),paneId=cfg.leadPane;
 const monitor=cfg.leadTransport==='monitor';
 // A blocked (ambiguous) delivery stays leased so the lead can still accept or finish it, but it never holds the queue.
 const publish=async entries=>{
  const live=entries.filter(active),held=live.filter(e=>e.status==='blocked');
  const [primary,steering]=live.filter(e=>e.status!=='blocked').sort((a,b)=>Number(!!a.steered)-Number(!!b.steered));
  await atomic(join(dir,'active-event.json'),{...primary,steering,held});
 };
 async function stuck(e,reason,now){
  const id=e.eventId;
  const field=reason==='blocked'?'blockedAlertedAt':'alertedAt';
  if(e[field]||cfg.alertsEnabled===false)return;
  const threshold=reason==='blocked'?0:reason==='processing'?PROCESSING_ALERT_MS:undefined;
  const {tracker,alert:due}=track(reason==='blocked'?null:trackers.get(id),id,reason,now,threshold);
  trackers.set(id,tracker);
  if(!due)return;
  save(dir,{...e,[field]:new Date(now).toISOString()});
  await alert({id,reason,minutes:Math.round((now-tracker.since)/60000)});
 }
 async function submit(e,others,now,held=[]){
  const path=itemPath(dir,e.eventId),prompt=path+'.prompt.txt';
  await writeFile(prompt,instructions(e,path),{mode:0o600});
  const sending={...e,status:'dispatching',steered:others.length>0,alertedAt:undefined,blockedAlertedAt:undefined};
  save(dir,sending);
  await publish([...held,...others,sending]);
  let result;
  try{
   if(monitor){console.log('DORI_EVENT_READY '+prompt);result='queued';}
   else result=await deliver(paneId,'Read '+prompt+' and follow its event instructions.',{queueWhileBusy:e.class==='owner',submitLeftover:false});
  }catch(error){
   if(!(error instanceof Error))throw error;
   result='failed';
  }
  const next=result==='busy'?e:['queued','delivered'].includes(result)?
   {...sending,status:'submitted',submittedAt:new Date(now).toISOString()}:
   {...sending,status:'blocked',reason:'ambiguous_submission'};
  save(dir,next);
  await publish([...held,...others,next]);
  if(result==='busy')await stuck(next,'lead_busy',now);
  else if(next.status==='blocked')await stuck(next,'blocked',now);
  else trackers.delete(e.eventId);
 }
 async function cycle(now){
  const all=list(dir).filter(e=>!e.digestId&&e.status!=='handled');
  const reserved=new Set(all.filter(e=>e.source==='digest').flatMap(e=>e.members));
  const entries=all.filter(e=>!reserved.has(e.eventId)).map(e=>active(e)||e.members||e.redispatchCount?reconcile(dir,e):e);
  const current=entries.filter(active),pending=entries.filter(e=>e.status==='pending');
  await publish(current);
  for(const e of entries)if(e.status==='handled')trackers.delete(e.eventId);
  for(const e of current){
   const patch=await recover(e,cfg,{now,leadState,deliver,command:'~/.dori/bin/inbox'});
   if(patch){
    const updated=settle(dir,e,patch);
    await publish(current.map(c=>c===e?updated:c));
    if(updated.status==='processing')await stuck(updated,updated.status,now);
    return;
   }
   await stuck(e,e.status,now);
  }
  if(!pending.length)return;
  // Notices normally wait for an empty queue; one older than noticeMaxWaitMs goes right after owner work so a busy lead cannot starve it.
  const overdue=pending.find(e=>e.class==='notice'&&now-Date.parse(e.at)>=(cfg.noticeMaxWaitMs??600000));
  const first=pending[0].class!=='owner'&&overdue?overdue:pending[0],flowing=current.filter(e=>e.status!=='blocked');
  if(flowing.length&&(flowing.length!==1||flowing[0].class==='owner'||first.class!=='owner'))return;
  if(first.class!=='owner'&&!monitor){
   const state=await leadState(paneId);
   if(state!=='idle')return stuck(first,'lead_'+state,now);
  }
  const next=first.class==='notice'?
   pending.find(e=>e.source==='digest')??digest(dir,pending.filter(e=>e.class==='notice').slice(0,cfg.digestSize??10),now):first;
  await submit(next,flowing,now,current.filter(e=>e.status==='blocked'));
 }
 return async function tick(){
  if(running)return;
  running=true;
  try{
   const now=clock();
   await atomic(join(dir,'dispatcher-health.json'),{pid:process.pid,heartbeatAt:new Date(now).toISOString(),leadPane:paneId});
   if(slack?.dispatch==='external')await ingestWatch(slack,{readFile,json,atomic,configFile,dir,now});
   await cycle(now);
  }finally{running=false;}
 };
}

// Serialize stale PID reclamation too: two launchers must not unlink each other's new lock.
export async function acquire(dir){
 await mkdir(dir,{recursive:true,mode:0o700});
 const path=join(dir,'dispatcher.lock');
 await locked(path,async()=>{
  const pid=await json(path,null);
  if(pid){
   try{process.kill(pid,0);throw new Error('dispatcher_already_running');}
   catch(e){if(e.code!=='ESRCH')throw e;}
   await unlink(path);
  }
  await writeFile(path,String(process.pid),{flag:'wx',mode:0o600});
 });
 return ()=>unlink(path);
}
if(import.meta.main){
 const dir=inboxDir(),configFile=process.env.DORI_SLACK_CONFIG??join(root,'slack-runtime.json');
 const slack=readJson(configFile,{}),cfg={...slack,...settings()};
 if(!cfg.leadPane||cfg.digestSize!==undefined&&(!Number.isSafeInteger(cfg.digestSize)||cfg.digestSize<1))throw new Error('invalid_dispatcher_config');
 const release=await acquire(dir),tick=createDispatcher({dir,cfg,slack,configFile});
 let stopped=false,timer;
 const stop=()=>{stopped=true;if(timer){clearTimeout(timer);void release();}};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 async function loop(){
  timer=null;
  try{await tick();}catch(e){console.error('dispatcher_failed',e.message);}
  if(stopped)await release();else timer=setTimeout(loop,5000);
 }
 await loop();
}
