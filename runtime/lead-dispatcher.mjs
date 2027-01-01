import {code} from './home.mjs';
import {readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {existsSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {atomic,json,locked,api,secret,selectedConfigPath} from './slack-common.mjs';
import {active,byPriority,enqueue,inboxDir,itemPath,list,readEvent,readJson,receipt,root,save,settings} from './inbox.mjs';
import {instructions} from './inbox-prompts.mjs';
import {ingestWatch} from './inbox-watch.mjs';
import {MAX_REDISPATCH,notify,PROCESSING_ALERT_MS,recover,redispatchDue,track} from './slack-stuck.mjs';
import * as pane from './lead-pane.mjs';
import {readLease} from './pi-lead/lease.ts';
import {leadLink} from './pi-lead/link.ts';
import {serviceLock} from './service-lock.mjs';
import {tickWakes} from './pi-lead/wake.ts';
import {haltPath} from './pi-lead/subscription.ts';
import {receiptsOf} from './outbound.mjs';
import {createTriage} from './triage.mjs';
import {noteHanded} from './work/hooks.mjs';
import {createWorkWake} from './work-wake.mjs';
import {createTickWatch,noWatch,TICK_LIMIT_MS} from './tick-watch.mjs';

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

// A batch only lists its items. Each keeps its own instructions, accept and finish, so nothing is merged or shortened.
const kst=ms=>new Date(ms+9*3600000).toISOString().slice(0,19).replace('T',' ')+' KST';
const postedAt=e=>kst(['slack','slack-dat'].includes(e.source)&&Number(e.ts)>0?Number(e.ts)*1000:Date.parse(e.at));
function batchLine(e,i,dir){
 const about=[e.eventId,...(e.class==='owner'?['owner=true']:[]),postedAt(e),...(e.channel?[e.channel+(e.threadTs?' / '+e.threadTs:'')]:[]),
  ...(e.files?.length?['첨부 '+e.files.length+'개']:[]),...(e.recovered||e.late?['늦게 도착']:[]),...(e.restarted||e.redispatchCount||e.owed?['다시 전달']:[])];
 return (i+1)+'. '+about.join(' · ')+'\n   지시: '+itemPath(dir,e.eventId)+'.prompt.txt';
}
const batchText=(id,items,dir)=>'DORI_BATCH_EVENT '+id+'. 기다리던 항목 '+items.length+'개예요. 하나로 합친 일이 아니라 항목마다 따로예요. '+
 '위에서부터 하나씩 지시 파일을 읽고, 그 항목의 ID로 accept하고, 처리하고, 그 항목의 ID로 finish한 뒤 다음으로 넘어가 주세요. '+
 'owner 여부와 답할 곳은 항목마다 그 항목의 JSON만 따르고, 묶음 ID로는 accept나 finish를 하지 않아요.\n'+items.map((e,i)=>batchLine(e,i,dir)).join('\n');
// The same Slack message under two ids, as when it came in live and was read again after an outage. The copy is closed.
function closeRepeats(dir,all,now){
 const first=new Map(),key=e=>[e.source,e.channel,e.ts].join(' ');
 const slack=all.filter(e=>['slack','slack-dat'].includes(e.source)&&e.channel&&e.ts&&!e.duplicateOf);
 // One the lead has had stays. Of two new ones the live one does.
 const waiting=slack.filter(e=>e.status==='pending'&&!(e.restarted||e.redispatchCount||e.owed));
 for(const e of slack)if(!waiting.includes(e))first.set(key(e),e.eventId);
 let closed=false;
 for(const e of waiting.sort((a,b)=>Number(!!a.recovered)-Number(!!b.recovered)||Date.parse(a.receivedAt)-Date.parse(b.receivedAt))){
  if(!first.has(key(e))){first.set(key(e),e.eventId);continue;}
  save(dir,{...e,status:'handled',handledAt:new Date(now).toISOString(),duplicateOf:first.get(key(e))});
  closed=true;
 }
 return closed;
}

export const ownerAlert=(cfg,slack)=>info=>notify(cfg,info,slack?.userSecret&&info.reason!=='blocked'?async text=>api(await secret(slack,slack.userSecret),'chat.postMessage',{channel:cfg.alertChannel??'@owner-dm',text}):null);

export function createDispatcher({dir=inboxDir(),cfg,slack,configFile,clock=Date.now,
 link=cfg.leadTransport==='pi'?leadLink(dir):null,
 deliver=link?(_pane,text)=>push(dir,link,text):pane.deliver,leadState=link?()=>link.state():pane.leadState,
 alert=ownerAlert(cfg,slack),ask,workWakeQuery,workWakeConfig,watch=noWatch}){
 const staged=(stage,fn)=>(...args)=>watch.run(stage,()=>fn(...args));
 const socket=link;
 if(socket)link={deliver:staged('deliver',delivery=>socket.deliver(delivery)),state:staged('lead_state',()=>socket.state())};
 deliver=staged('deliver',deliver);leadState=staged('lead_state',leadState);
 // Work that a message can be delivered without. The tick waits a moment for it, so that it normally ends inside the tick,
 // and goes on when it does not. It is not started again while it runs; one that stays is logged and told to the lead once.
 const sides=new Map(),stalled=stage=>join(dir,'side-stalled-'+stage);
 async function aside(stage,fn,key=stage){
  if(sides.has(key))return;
  const job={stage,since:clock()};
  sides.set(key,job);
  let timer;
  const done=Promise.resolve().then(()=>watch.side(stage,fn)).then(()=>{
   sides.delete(key);
   if(![...sides.values()].some(o=>o.stage===stage&&o.reported))rmSync(stalled(stage),{force:true});
  },e=>{sides.delete(key);console.error('side_failed',stage,e.message);});
  await Promise.race([done,new Promise(next=>{timer=setTimeout(next,cfg.sideGraceMs??1000);})]);
  clearTimeout(timer);
 }
 function overrun(now){
  for(const job of sides.values()){
   const elapsedMs=now-job.since;
   if(job.reported||elapsedMs<(cfg.sideLimitMs??60000))continue;
   job.reported=true;
   const at=new Date(now).toISOString();
   console.error('side_stalled '+JSON.stringify({at,stage:job.stage,elapsedMs}));
   if(existsSync(stalled(job.stage)))continue;
   enqueue({source:'stall',id:'side-'+job.stage+'-'+now,owner:true,config:selectedConfigPath(),at,
    text:'[배달 점검] '+job.stage+' 작업이 '+Math.round(elapsedMs/1000)+'초째 끝나지 않아요. 글 전달은 계속돼요. '+
     'lead-dispatcher.log의 side_stalled를 확인하고, 풀리지 않으면 디스패처를 다시 켜 주세요.'},dir);
   writeFileSync(stalled(job.stage),at,{mode:0o600});
  }
 }
 const workWake=createWorkWake({dir,cfg,clock,query:workWakeQuery,readConfig:workWakeConfig});
 let batching=cfg.batch===true;
 const triage=createTriage({dir,cfg,clock,ask});
 let running=false;
 const trackers=new Map(),paneId=cfg.leadPane;
 const monitor=cfg.leadTransport==='monitor';
 // A blocked (ambiguous) delivery stays leased so the lead can still accept or finish it, but it never holds the queue.
 const publish=async entries=>{
  const live=entries.filter(active),held=live.filter(e=>e.status==='blocked');
  const [primary,steering,...batch]=live.filter(e=>e.status!=='blocked').sort((a,b)=>Number(!!a.steered)-Number(!!b.steered));
  await atomic(join(dir,'active-event.json'),{...primary,steering,held,...(batch.length?{batch}:{})});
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
  await aside('alert',()=>alert({id,reason,minutes:Math.round((now-tracker.since)/60000)}),'alert:'+id+':'+reason);
 }
 // A pi lead answers from its session log. Until the log holds the item it stays 'dispatching' and is asked again.
 async function hand(e,others,now,held=[]){
  const holder=await readLease(dir),path=itemPath(dir,e.eventId),prompt=path+'.prompt.txt',text=instructions(e,path,past(e));
  await writeFile(prompt,text,{mode:0o600});
  // The session holds the item once; every later delivery is a reminder with a number of its own.
  const attempt=(e.redispatchCount??0)+(e.owed?.count??0)*(MAX_REDISPATCH+1);
  const sending={...e,status:'dispatching',steered:e.steered||others.length>0,batchId:undefined,epoch:holder?.epoch,blockedAlertedAt:undefined};
  save(dir,sending);
  const answer=holder?await link.deliver({eventId:e.eventId,epoch:holder.epoch,text,
   ...(e.restarted||attempt?{reminder:{attempt,text:reminder(e,prompt)}}:{})}):'missing';
  // Without an answer, an item the lead may already have stays with it: the next lead then gets it marked as restarted.
  // An item that still has no lead keeps the mark of its alert, or the next process would send it again.
  const next=answer==='persisted'?{...sending,status:'submitted',submittedAt:new Date(now).toISOString(),alertedAt:undefined}:
   answer==='queued'?sending:{...(e.status==='dispatching'?e:{...e,status:'pending'}),alertedAt:e.alertedAt};
  save(dir,next);
  void noteHanded([next],dir);
  await publish([...held,...others,next]);
  if(answer!=='persisted'&&answer!=='queued')await stuck(next,'lead_missing',now);
  else if(next.status==='submitted')trackers.delete(e.eventId);
  return next;
 }
 // While Claude calls fail nothing is handed over and no attempt is used up. One message at a time, later after each
 // failure, asks the lead to go on; the first call that works removes the record.
 let asked=0;
 const haltAlerted=join(dir,'lead-halt-alerted');
 async function halted(now,waiting){
  const halt=readJson(haltPath(dir));
  if(!halt){trackers.delete('lead-halt');rmSync(haltAlerted,{force:true});return false;}
  const since=Date.parse(halt.since),{tracker,alert:due}=track(trackers.get('lead-halt')??{id:'lead-halt',since,alerted:false},'lead-halt','lead_halted',now,HALT_ALERT_MS);
  trackers.set('lead-halt',tracker);
  if(due&&cfg.alertsEnabled!==false&&readJson(haltAlerted)!==halt.since){
   await atomic(haltAlerted,halt.since);
   await aside('alert',()=>alert({id:'lead-halt',reason:'lead_halted',minutes:Math.round((now-since)/60000),detail:halt.reason}),'alert:lead-halt');
  }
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
   settle(dir,e,{status:'pending',restarted:true,redispatchCount:0,nudgeCount:0,nudgedAt:undefined,alertedAt:undefined,epoch:undefined});
  }
  return holder.epoch;
 }
 async function submit(e,others,now,held=[]){
  if(link)return hand(e,others,now,held);
  const path=itemPath(dir,e.eventId),prompt=path+'.prompt.txt';
  await writeFile(prompt,instructions(e,path,past(e)),{mode:0o600});
  const sending={...e,status:'dispatching',steered:others.length>0,batchId:undefined,alertedAt:undefined,blockedAlertedAt:undefined};
  save(dir,sending);
  await publish([...held,...others,sending]);
  let result;
  try{
   if(monitor){console.log('DORI_EVENT_READY '+prompt);result='queued';}
   else result=await deliver(paneId,'Read '+prompt+' and follow its event instructions.',{queueWhileBusy:e.class==='owner'||e.source==='subscription'&&e.kind==='error',submitLeftover:false});
  }catch(error){
   if(!(error instanceof Error))throw error;
   result='failed';
  }
  const next=result==='busy'?e:['queued','delivered'].includes(result)?
   {...sending,status:'submitted',submittedAt:new Date(now).toISOString()}:
   {...sending,status:'blocked',reason:'ambiguous_submission'};
  save(dir,next);
  void noteHanded([next],dir);
  await publish([...held,...others,next]);
  if(result==='busy')await stuck(next,'lead_busy',now);
  else if(next.status==='blocked')await stuck(next,'blocked',now);
  else trackers.delete(e.eventId);
  return next;
 }
 // Several items in one message. With a pi lead the batch id marks it in the session log, and the items stay
 // 'dispatching' until the log holds it; a repeated ask rebuilds the list from the items that are still waiting for that.
 async function handBatch(items,others,now,held){
  const again=items[0].status==='dispatching',batchId=again?items[0].batchId:'batch-'+now+'-'+randomUUID().slice(0,8);
  const holder=link?await readLease(dir):null,text=batchText(batchId,items,dir),at=new Date(now).toISOString();
  for(const e of items)await writeFile(itemPath(dir,e.eventId)+'.prompt.txt',instructions(e,itemPath(dir,e.eventId),past(e)),{mode:0o600});
  const sending=items.map(e=>({...e,status:'dispatching',steered:false,batchId,epoch:holder?.epoch,blockedAlertedAt:undefined,...(link?{}:{alertedAt:undefined})}));
  for(const e of sending)save(dir,e);
  await publish([...held,...others,...sending]);
  let answer='missing';
  if(link){if(holder)answer=await link.deliver({eventId:batchId,epoch:holder.epoch,text});}
  else{
   const prompt=join(dir,batchId+'.prompt.txt');
   await writeFile(prompt,text,{mode:0o600});
   if(monitor){console.log('DORI_EVENT_READY '+prompt);answer='delivered';}
   else answer=await deliver(paneId,'Read '+prompt+' and follow its event instructions.',{queueWhileBusy:false,submitLeftover:false}).catch(()=>'failed');
  }
  const given=link?answer==='persisted':['queued','delivered'].includes(answer);
  const next=sending.map((e,i)=>given?{...e,status:'submitted',submittedAt:at,alertedAt:undefined}:link&&(answer==='queued'||again)?{...e,alertedAt:items[i].alertedAt}:
   link||answer==='busy'?{...items[i],status:'pending'}:{...e,status:'blocked',reason:'ambiguous_submission'});
  for(const e of next)save(dir,e);
  void noteHanded(next,dir);
  await publish([...held,...others,...next]);
  if(given)for(const e of next)trackers.delete(e.eventId);
  else if(!link)for(const e of answer==='busy'?next.slice(0,1):next)await stuck(e,answer==='busy'?'lead_busy':'blocked',now);
  else if(answer!=='queued')await stuck(next[0],'lead_missing',now);
  return next;
 }
 // The waiting items, owner first. Notices still become digests, each one line of the batch. Past batchSize they go in the
 // next batch, except the owner's; a notice that waited too long comes right after those, as it does without batches.
 const tooLong=(e,now)=>e.class==='notice'&&now-Date.parse(e.at)>=(cfg.noticeMaxWaitMs??600000);
 function bundle(pending,now){
  const loose=pending.filter(e=>e.class==='notice'&&e.source!=='digest'&&!e.wakeGate),items=pending.filter(e=>!loose.includes(e)),size=cfg.digestSize??10;
  for(let i=0;i<loose.length;i+=size)items.push(digest(dir,loose.slice(i,i+size),now));
  items.sort(byPriority);
  const rank=e=>e.class==='owner'?0:tooLong(e,now)?1:2,owners=items.filter(e=>e.class==='owner').length;
  return items.toSorted((a,b)=>rank(a)-rank(b)).slice(0,Math.max(cfg.batchSize??20,owners)).sort(byPriority);
 }
 // Items further down a batch wait their turn, so only its first open item can be stuck.
 const batchTurn=(e,current)=>!e.batchId||e.status==='blocked'||current.find(c=>c.batchId===e.batchId&&c.status!=='blocked')===e;
 async function cycle(now){
  const epoch=await requeue();
  if(triage.enabled)triage.collect(now);
  let everything=list(dir);
  workWake.refresh(now);
  batching=cfg.batch===true||workWake.enabled;
  // Owner messages do not wait for even a local DB-notification lock, nor until the session holds them.
  if(!everything.some(e=>e.class==='owner'&&['pending','dispatching'].includes(e.status))){
   await aside('db',()=>workWake.collect(now));everything=list(dir);
  }
  workWake.record(everything,now);
  const logged=triage.enabled&&triage.record(everything),closed=batching&&closeRepeats(dir,everything,now);
  if(logged||closed)everything=list(dir);
  const all=everything.filter(e=>!e.digestId&&e.status!=='handled');
  const reserved=new Set(all.filter(e=>e.source==='digest').flatMap(e=>e.members));
  const entries=all.filter(e=>!reserved.has(e.eventId)).map(e=>active(e)||e.members||e.redispatchCount||e.restarted||e.owed?reconcile(dir,e,epoch):e);
  const current=entries.filter(active);
  let pending=entries.filter(e=>e.status==='pending'&&due(e,now,cfg.owedRetryMs));
  await publish(current);
  if(link&&await halted(now,entries.some(e=>e.status!=='handled')))return;
  for(const e of entries)if(e.status==='handled')trackers.delete(e.eventId);
  for(let i=0;i<current.length;i++)if(link&&current[i].status==='dispatching'&&!current[i].batchId)
   current[i]=await hand(current[i],current.filter((c,n)=>n!==i&&c.status!=='blocked'),now,current.filter(c=>c.status==='blocked'));
  for(const id of new Set(current.filter(e=>link&&e.status==='dispatching'&&e.batchId).map(e=>e.batchId))){
   const items=current.filter(e=>e.batchId===id&&e.status==='dispatching'),others=current.filter(e=>!items.includes(e));
   for(const e of await handBatch(items,others.filter(e=>e.status!=='blocked'),now,others.filter(e=>e.status==='blocked')))
    current[current.findIndex(c=>c.eventId===e.eventId)]=e;
  }
  for(const e of current){
   const patch=await recover(e,cfg,{now,leadState,deliver,command:code+'/bin/inbox'});
   if(patch){
    const updated=settle(dir,e,patch),changed=new Map([[e,updated]]);
    // The rest of its batch was handed over with it and comes back with it, or an owner message would wait a tick for each.
    if(updated.status==='pending'&&e.batchId)for(const c of current)if(c!==e&&c.batchId===e.batchId&&redispatchDue(c,undefined,now)){
     const back=await recover(c,cfg,{now,leadState,deliver,command:code+'/bin/inbox'});
     if(back)changed.set(c,settle(dir,c,back));
    }
    await publish(current.map(c=>changed.get(c)??c));
    if(updated.status==='processing')await stuck(updated,updated.status,now);
    return;
   }
   if(batchTurn(e,current))await stuck(e,e.status,now);
  }
  if(!pending.length)return;
  const flowing=current.filter(e=>e.status!=='blocked'),held=current.filter(e=>e.status==='blocked');
  let state;
  const resting=async()=>(state??=monitor?'idle':await leadState(paneId))==='idle';
  // To a pi lead every owner message goes at once, before triage and batches see it: each on its own, in the order written,
  // also while the lead works for the owner, since it may be the word to stop that work.
  const mine=link?pending.filter(e=>e.class==='owner').sort(byPriority):[];
  if(mine.length){
   // The lead also works on after finishing an item, so its state counts and not only the open items.
   const midwork=flowing.length>0||!await resting();
   for(const e of mine){
    const given=await hand({...e,midwork},flowing,now,held);
    if(!active(given))return;
    flowing.push(given);
   }
   return;
  }
  // Model failures bypass normal notice digests, triage and the resting-lead gate. Inbox receipt is independent of
  // when the lead can read it; delivery uses the same steering channel as an owner's message, without aborting work.
  const errors=pending.filter(e=>e.source==='subscription'&&e.kind==='error');
  if(errors.length){
   for(const error of errors){
    const given=await submit(error,flowing,now,held);
    if(!active(given))return;
    flowing.push(given);
   }
   return;
  }
  if(workWake.enabled){
   await aside('db',()=>workWake.current(now));
   pending=workWake.gate(pending,!flowing.length&&await resting(),now,list(dir));
   if(!pending.length)return;
   // Calls, blockers and DB turns may steer a working lead without being marked as owner authority.
   const urgent=link?pending.filter(e=>workWake.urgent(e)):[];
   if(urgent.length&&(flowing.length||!await resting())){
    if(urgent.length>1)return handBatch(urgent.slice(0,cfg.batchSize??20),flowing,now,held);
    for(const e of urgent){const given=await hand(e,flowing,now,held);if(active(given))flowing.push(given);}
    return;
   }
  }
  if(triage.enabled&&!workWake.enabled){
   pending=triage.gate(pending,!flowing.length&&await resting(),now,everything);
   if(!pending.length)return;
  }
  if(batching&&!flowing.length&&await resting()){
   const items=bundle(pending,now);
   return items.length>1?handBatch(items,[],now,held):submit(items[0],[],now,held);
  }
  // Notices normally wait for an empty queue; one older than noticeMaxWaitMs goes right after owner work so a busy lead cannot starve it.
  const overdue=pending.find(e=>tooLong(e,now));
  const first=pending[0].class!=='owner'&&overdue?overdue:pending[0];
  // On the pane an owner message joins work for others. In a batch that can be more than one item.
  const joins=first.class==='owner'&&(batching||flowing.length===1||flowing.some(e=>e.batchId))&&!flowing.some(e=>e.class==='owner');
  if(flowing.length&&!joins)return;
  if(first.class!=='owner'&&!await resting()){
   // A message gathered on purpose is not stuck while the lead works.
   const waiting=state==='busy'?[first,...pending].find(e=>!triage.gathered(e)&&!workWake.gathered(e)):first;
   return waiting&&stuck(waiting,'lead_'+state,now);
  }
  const next=first.class==='notice'?
   pending.find(e=>e.source==='digest')??digest(dir,pending.filter(e=>e.class==='notice').slice(0,cfg.digestSize??10),now):first;
  await submit(next,flowing,now,held);
 }
 return async function tick(){
  if(running)return;
  running=true;
  watch.begin();
  try{
   const now=clock();
   await watch.run('state_write',()=>atomic(join(dir,'dispatcher-health.json'),{pid:process.pid,heartbeatAt:new Date(now).toISOString(),leadPane:paneId}));
   overrun(now);
   // Delivery comes first: even a call here that blocks the whole process every time lets the waiting messages in
   // before the watch ends it. What these put in the inbox goes out on the next tick.
   try{await cycle(now);}
   finally{
    if(slack?.dispatch==='external')await aside('watch_log',()=>ingestWatch(slack,{readFile,json,atomic,configFile,dir,now}));
    if(link)await aside('wakes',()=>tickWakes(dir,clock));
   }
  }finally{running=false;watch.end();}
 };
}

export const acquire=dir=>serviceLock(join(dir,'dispatcher.lock'));
if(import.meta.main){
 const dir=inboxDir(),configFile=process.env.DORI_SLACK_CONFIG??join(root,'slack-runtime.json');
 const slack=readJson(configFile,{}),cfg={...slack,...settings()};
 if(!cfg.leadPane||[cfg.digestSize,cfg.batchSize].some(n=>n!==undefined&&(!Number.isSafeInteger(n)||n<1)))throw new Error('invalid_dispatcher_config');
 const limitMs=cfg.tickLimitMs??TICK_LIMIT_MS;
 // Longer than the pause between ticks, which counts too.
 if(!Number.isSafeInteger(limitMs)||limitMs<10000)throw new Error('invalid_dispatcher_config');
 const watch=createTickWatch({limitMs});
 const release=await acquire(dir).catch(async e=>{await watch.close();throw e;}),tick=createDispatcher({dir,cfg,slack,configFile,watch});
 let stopped=false,timer;
 // Work left aside may still hold the process open.
 const end=async()=>{await release();await watch.close();process.exit(0);};
 const stop=()=>{stopped=true;if(timer){clearTimeout(timer);void end();}};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 async function loop(){
  timer=null;
  try{await tick();}catch(e){console.error('dispatcher_failed',e.message);}
  if(stopped)await end();else timer=setTimeout(loop,5000);
 }
 await loop();
}
