import {readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {rmSync,unlinkSync} from 'node:fs';
import {atomic,json,locked,api,secret} from './slack-common.mjs';
import {active,inboxDir,itemPath,list,readEvent,readJson,receipt,root,save,settings} from './inbox.mjs';
import {instructions} from './inbox-prompts.mjs';
import {ingestWatch} from './inbox-watch.mjs';
import {MAX_REDISPATCH,notify,PROCESSING_ALERT_MS,recover,track} from './slack-stuck.mjs';
import * as pane from './lead-pane.mjs';
import {readLease} from './pi-lead/lease.ts';
import {leadLink} from './pi-lead/link.ts';
import {serviceLock} from './service-lock.mjs';
import {tickWakes} from './pi-lead/wake.ts';
import {haltPath} from './pi-lead/subscription.ts';
import {receiptsOf} from './outbound.mjs';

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
// With a pi lead the item remembers which lead took it (epoch), or requeue would take it for a dead lead's.
function reconcile(dir,e,epoch){
 const link=epoch!==undefined;
 const get=kind=>readJson(receipt(dir,e.eventId,kind));
 const finish=get('finish'),accept=get('accept');
 if(finish)return settle(dir,e,{status:'handled',handledAt:finish.at,settled:finish.settled});
 const owe=get('owe');
 if(owe){
  // Saved before the receipts go, so a crash in between repeats this instead of losing the debt.
  const next=settle(dir,e,{status:'pending',owed:{missing:owe.missing,at:owe.at,count:(e.owed?.count??0)+1},
   redispatchCount:0,nudgeCount:0,nudgedAt:undefined,alertedAt:undefined,steered:false,epoch:undefined});
  for(const kind of ['accept','owe'])rmSync(receipt(dir,e.eventId,kind),{force:true});
  return next;
 }
 if(accept&&e.status!=='processing')return settle(dir,e,{status:'processing',acceptedAt:accept.at,...(epoch?{epoch}:{})});
 if(e.status==='blocked'&&get('resend')){
  unlinkSync(receipt(dir,e.eventId,'resend'));
  return settle(dir,e,{status:'pending',reason:undefined,alertedAt:undefined});
 }
 if(e.status==='dispatching'&&!link)return settle(dir,e,{status:'blocked',reason:'restart_during_ambiguous_submission'});
 return e.members?settle(dir,e):e;
}

// An owed item leaves the queue free and comes back later, each time after a longer wait.
export const OWED_RETRY_MS=30*60000;
const OWED_RETRY_MAX_MS=4*60*60000;
const due=(e,now,first=OWED_RETRY_MS)=>!e.owed||now-Date.parse(e.owed.at)>=Math.min(Math.max(first,OWED_RETRY_MAX_MS),first*2**(e.owed.count-1));
const HALT_ALERT_MS=3*60000,HALT_RETRY_MAX_MS=15*60000;
async function push(dir,link,text){
 const holder=await readLease(dir);
 const answer=holder?await link.deliver({eventId:'nudge-'+randomUUID(),epoch:holder.epoch,text}):'missing';
 return answer==='queued'||answer==='persisted'?'queued':'failed';
}
// A restarted lead may have answered without closing the item. It is told what went out, so it closes instead of answering again.
function sentFor(e){
 const {stateDir}=e.config?readJson(e.config,{}):{};
 const sent=stateDir?receiptsOf(stateDir,e.id):[];
 // Lane replies, file uploads and board answers leave no receipt under the item.
 if(!sent.length)return ' 이 항목으로 보낸 기록은 없어요. 파일, 레인 스레드 답, DUI 답은 여기에 남지 않으니 답하기 전에 대화를 먼저 확인해 주세요.';
 return '\n이 항목으로 이미 보낸 글이에요. 같은 내용을 다시 보내지 말고, 남은 일이 없으면 finish만 해 주세요.\n'+
  sent.map(r=>'- '+(r.status==='delivered'?'보냄':'보냈는지 확실하지 않음, 대화를 먼저 읽고 판단')+' ('+r.at+'): '+(r.text??'').replaceAll('\n',' ')).join('\n');
}
const owedNote=e=>'\n아직 빚진 보고예요('+e.owed.count+'번째). 그때 없던 것: '+e.owed.missing+'. 지금은 있는지 다시 확인해 주세요. 있으면 보고한 뒤 finish --settled "보고한 곳"으로 닫아 주세요. 이미 보고된 것으로 보이면 그 글을 직접 읽은 경우에만 닫고, 앞뒤 기록으로 짐작해서 닫지 마세요. 여전히 없으면 같은 안내를 또 보내지 말고 inbox owe만 다시 실행해 주세요.';
const past=e=>(e.owed?owedNote(e):'')+(e.restarted||e.owed?sentFor(e):'');
const reminder=(e,path)=>'[QUEUE] '+e.eventId+' 아직 끝나지 않은 항목이에요. '+(e.restarted?'리드가 다시 시작됐어요. ':'')+path+' 의 지시를 이어서 처리해 주세요.'+(e.owed?owedNote(e):'')+sentFor(e);

export const ownerAlert=(cfg,slack)=>info=>notify(cfg,info,slack?.userSecret&&info.reason!=='blocked'?async text=>api(await secret(slack,slack.userSecret),'chat.postMessage',{channel:cfg.alertChannel??'@owner-dm',text}):null);

export function createDispatcher({dir=inboxDir(),cfg,slack,configFile,clock=Date.now,
 link=cfg.leadTransport==='pi'?leadLink(dir):null,
 deliver=link?(_pane,text)=>push(dir,link,text):pane.deliver,leadState=link?()=>link.state():pane.leadState,
 alert=ownerAlert(cfg,slack)}){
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
 // A pi lead answers from its session log. Until the log holds the item it stays 'dispatching' and is asked again.
 async function hand(e,others,now,held=[]){
  const holder=await readLease(dir),path=itemPath(dir,e.eventId),prompt=path+'.prompt.txt',text=instructions(e,path)+past(e);
  await writeFile(prompt,text,{mode:0o600});
  // The session holds the item once; every later delivery is a reminder with a number of its own.
  const attempt=(e.redispatchCount??0)+(e.owed?.count??0)*(MAX_REDISPATCH+1);
  const sending={...e,status:'dispatching',steered:e.steered||others.length>0,epoch:holder?.epoch,alertedAt:undefined,blockedAlertedAt:undefined};
  save(dir,sending);
  const answer=holder?await link.deliver({eventId:e.eventId,epoch:holder.epoch,text,
   ...(e.restarted||attempt?{reminder:{attempt,text:reminder(e,prompt)}}:{})}):'missing';
  // Without an answer, an item the lead may already have stays with it: the next lead then gets it marked as restarted.
  const next=answer==='persisted'?{...sending,status:'submitted',submittedAt:new Date(now).toISOString()}:
   answer==='queued'?sending:e.status==='dispatching'?e:{...e,status:'pending'};
  save(dir,next);
  await publish([...held,...others,next]);
  if(answer!=='persisted'&&answer!=='queued')await stuck(next,'lead_missing',now);
  else if(next.status==='submitted')trackers.delete(e.eventId);
  return next;
 }
 // While Claude calls fail nothing is handed over and no attempt is used up. One message at a time, later after each
 // failure, asks the lead to go on; the first call that works removes the record.
 let asked=0;
 async function halted(now,waiting){
  const halt=readJson(haltPath(dir));
  if(!halt){trackers.delete('lead-halt');return false;}
  const since=Date.parse(halt.since),{tracker,alert:due}=track(trackers.get('lead-halt')??{id:'lead-halt',since,alerted:false},'lead-halt','lead_halted',now,HALT_ALERT_MS);
  trackers.set('lead-halt',tracker);
  if(due&&cfg.alertsEnabled!==false)await alert({id:'lead-halt',reason:'lead_halted',minutes:Math.round((now-since)/60000),detail:halt.reason});
  const last=Math.max(Date.parse(halt.at),asked);
  if(waiting&&now-last>=Math.min(HALT_RETRY_MAX_MS,60000*2**(halt.failures-1))){
   asked=now;
   await push(dir,link,'[QUEUE] Claude 호출이 실패해 멈췄어요. 이미 한 일과 보낸 답을 먼저 확인하고, 끝나지 않은 항목을 이어서 처리해 주세요.');
  }
  return true;
 }
 // Items another lead process was holding go out again; their accept no longer counts, a finish still does. Back on the
 // pane transport that is every item a pi lead had taken.
 async function requeue(){
  const holder=link?await readLease(dir):{};
  if(!holder)return null;
  // On the pane, an item a pi lead never accepted may be waiting with that lead's epoch.
  for(const e of list(dir).filter(e=>active(e)||(!link&&e.status==='pending'&&e.epoch))){
   if(e.epoch===holder.epoch||readJson(receipt(dir,e.eventId,'finish')))continue;
   await rm(receipt(dir,e.eventId,'accept'),{force:true});
   settle(dir,e,{status:'pending',restarted:true,redispatchCount:0,nudgeCount:0,nudgedAt:undefined,epoch:undefined});
  }
  return holder.epoch;
 }
 async function submit(e,others,now,held=[]){
  if(link)return hand(e,others,now,held);
  const path=itemPath(dir,e.eventId),prompt=path+'.prompt.txt';
  await writeFile(prompt,instructions(e,path)+past(e),{mode:0o600});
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
  const epoch=await requeue();
  const all=list(dir).filter(e=>!e.digestId&&e.status!=='handled');
  const reserved=new Set(all.filter(e=>e.source==='digest').flatMap(e=>e.members));
  const entries=all.filter(e=>!reserved.has(e.eventId)).map(e=>active(e)||e.members||e.redispatchCount||e.restarted||e.owed?reconcile(dir,e,epoch):e);
  const current=entries.filter(active),pending=entries.filter(e=>e.status==='pending'&&due(e,now,cfg.owedRetryMs));
  await publish(current);
  if(link&&await halted(now,entries.some(e=>e.status!=='handled')))return;
  for(const e of entries)if(e.status==='handled')trackers.delete(e.eventId);
  for(let i=0;i<current.length;i++)if(link&&current[i].status==='dispatching')
   current[i]=await hand(current[i],current.filter((c,n)=>n!==i&&c.status!=='blocked'),now,current.filter(c=>c.status==='blocked'));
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
   if(link)await tickWakes(dir,clock).catch(e=>console.error('wakes_failed',e.message));
   await cycle(now);
  }finally{running=false;}
 };
}

export const acquire=dir=>serviceLock(join(dir,'dispatcher.lock'));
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
