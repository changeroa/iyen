// DB-backed delivery policy. The original inbox file stays the sole queue and receipt identity.
import {idsOf} from './aspects/personal.mjs';
import {call} from './work/client.mjs';
import {join} from 'node:path';
import {appendFileSync} from 'node:fs';
import {locked,selectedConfigPath} from './slack-common.mjs';
import {hash,messageKey} from './work/events.mjs';
import {isOwn,isPending} from './work/own.mjs';
import {workDir} from './work/client.mjs';
import {readJson,writeJson} from './work-watch/config.mjs';
import {enqueue,list,save,settings} from './inbox.mjs';

export const HOLD_MS=600000, REFRESH_MS=15000, SNAPSHOT_MS=30000;
const SLACK=['slack','slack-dat'];
// What the watch says about work nobody has started. Whether it only waits its turn is for the snapshot to say.
const QUEUE_RULES=['not_started','overdue','overdue_up'];
const urgentText=/(?:막힘|통과|실패|오류|질문|완료|결과 보고|차단|도움|승인|부탁|요청|해 주세요|해주세요|소유자|회장님|원문|오빠|blocker|blocked|failed|finished|done|error|question|please|\?)/i;
// The one bot post that waits: a single line `착수: … / 예상 N분`, with one other role bot called at most. Its words are not judged.
const startNote=/^(?:<@[A-Z0-9]+>\s*)?착수\s*:.*\S.*\/\s*예상\s*\d+\s*분$/,forLead=/이연|리드|소유자|회장님|오빠|[?？]|<!/;
const alertKey=a=>a.id+'-'+Math.floor(Date.parse(a.raised_at)/1000).toString(36);
const leadCall=(e,cfg)=>e.dm||e.channel?.startsWith('D')||e.mention===true||
 [e.selfUserId,cfg.selfUserId,...idsOf('iyen','slack')].filter(Boolean).some(id=>(e.text??'').includes('<@'+id+'>'));
const sameWork=(e,t)=>Boolean(t.ticket&&new RegExp('\\b'+t.ticket.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\b').test(e.text??''))||
 [t.source_ref,t.report_to].some(ref=>typeof ref==='string'&&e.channel&&e.threadTs&&
  (ref===`slack:${e.channel}/${e.threadTs}`||ref===`msg:slack:${e.channel}/${e.ts}#iyen`||ref===`msg:slack:${e.channel}/${e.threadTs}#iyen`||
   ref.includes(`/archives/${e.channel}/p${e.threadTs.replace('.','')}`)));

// One change that moved the deadline and nothing else is not a new turn, whoever made it (IYEN-400). A new holder or a
// return raises the epoch.
const dueOnly=(was,t)=>Boolean(was)&&t.epoch!==undefined&&t.rev===was.rev+1&&t.due_at!==was.due_at&&
 ['state','submission','epoch','waits_for'].every(k=>t[k]===was[k]);
const turnOf=t=>Object.fromEntries(['rev','state','submission','epoch','due_at','waits_for'].map(k=>[k,t[k]]));

// Only a code or a fixed word is kept. An error's message and an answer's `detail` can carry paths or addresses.
const word=value=>typeof value==='string'&&/^[A-Za-z][A-Za-z_]{0,39}$/.test(value)?value:null;
const thrownKind=error=>error?.message==='workd_timeout'?'timeout':error?.message==='workd_closed'?'closed':
 error instanceof SyntaxError?'bad_response':word(error?.code)??'unknown';
const answerKind=result=>word(result?.error)??word(result?.cause)??word(result?.reason)??'node_silent';

export function signalsOf(snapshot,now){
 return (snapshot.turns??[]).flatMap(t=>{
  const turnKey=`turn:${t.ob_id}:${t.rev}:${t.state}:${t.submission}`,common={...t,turnKey,alertKeys:(t.alerts??[]).map(alertKey)};
  // The watch owns deadline episodes. The same one raised again has another number, so the episode is the key.
  const overdue=(t.alerts??[]).filter(a=>a.rule==='overdue'&&!a.delivered_at);
  if(overdue.length)return overdue.map(a=>({...common,key:`overdue:${t.ob_id}:${a.episode}`,reason:'overdue',alertKeys:[alertKey(a)]}));
  if(!t.waits_for)return [{...common,key:turnKey,reason:t.reason??'turn'}];
  return (t.ended??[]).map(r=>({...common,key:`ended:${t.ob_id}:${r.key}`,reason:'wait_ended',outcome:r.outcome}));
 });
}

export function createWorkWake({dir,cfg,clock=Date.now,ownDir=workDir(),readConfig=()=>settings().workWake??cfg.workWake,
 query=()=>call({op:'wake-snapshot'},{timeout:1000})}={}){
 let snapshot=null,updated=-Infinity,asked=-Infinity,flight=null;
 let options=readConfig()??{},wasOn=list(dir).some(e=>e.wakeGate&&e.status==='pending'),failed='db_unavailable';
 let health,failure=null;
 const log=(file,value)=>appendFileSync(join(dir,file+'.jsonl'),JSON.stringify(value)+'\n',{mode:0o600});
 // A failure also says what kind it was and how long the query took. A change of kind is a new line (IYEN-474).
 const healthLog=(reason,why)=>{const key=why?reason+' '+why.error:reason;
  if(health!==key){health=key;log('work-wake-health',{at:new Date(clock()).toISOString(),reason,...why});}};
 const mode=()=>options.mode==='on';
 // {signal: work}. Without it the turns that are open now are the baseline: written down, not told. No .json name, which the inbox would read.
 const seenFile=join(dir,'work-wake-seen');
 const read=file=>{try{return readJson(file,null);}catch(e){console.error('work_wake_seen_unreadable',e.message);return null;}};
 // {ob_id: the facts of its turn at the last look}
 const turnsFile=join(dir,'work-wake-turns');
 const update=(e,verdict,reason,now,more={})=>{
  const old=e.wakeGate;
  if(old?.verdict===verdict&&old.reason===reason&&!Object.keys(more).length)return e;
  const next={...e,wakeGate:{...old,verdict,reason,at:old?.at??new Date(now).toISOString(),
   ...(verdict==='hold'?{until:old?.until??new Date(Math.min(Date.parse(e.receivedAt),now)+HOLD_MS).toISOString()}:{} )},...more};
  save(dir,next);
  log('work-wake-decisions',{eventId:e.eventId,at:new Date(now).toISOString(),verdict,reason,until:next.wakeGate.until});
  return next;
 };
 // An answer may come during the tick, so after its `now`.
 const fresh=now=>snapshot?.healthy===true&&Math.abs(now-updated)<=SNAPSHOT_MS&&
  Number.isFinite(Date.parse(snapshot.at))&&Math.abs(now-Date.parse(snapshot.at))<=SNAPSHOT_MS;
 function refresh(now){
  if(!mode()||flight||now>=asked&&now-asked<REFRESH_MS)return;
  asked=now;
  // No network await on the owner's delivery path. A missing/old answer is fail-open, never a hold.
  let began;
  flight=Promise.resolve().then(()=>{began=clock();return query();}).then(result=>{
   snapshot=result;updated=clock();failed=result?.reason??'node_silent';
   failure=result?.healthy?null:{error:answerKind(result),ms:updated-began};
   healthLog(result?.healthy?'healthy':failed,failure);
  },error=>{snapshot=null;updated=clock();failed='db_unavailable';
   failure={error:thrownKind(error),ms:updated-began};healthLog(failed,failure);}).finally(()=>{flight=null;});
 }
 // A verified helper window opening or ending well is nothing the lead has to do: kept, never told (IYEN-400).
 function record(e){
  if(!mode()||e.source!=='lane'||e.helperVerified!==true||!e.helperParent||e.helperParent===e.terminal)return false;
  const end=e.laneEvent;
  return e.kind==='created'||end?.kind==='finished'&&end.reason==='exited'&&end.exitCode===0;
 }
 function eligible(e){return SLACK.includes(e.source)&&(options.botUserIds??[]).includes(e.user)&&e.class!=='owner'&&!e.principal&&!e.qa;}
 // Every line of a watch alert must be a normal wait. The alert's own facts and the snapshot say so, never its text.
 const queued=e=>Array.isArray(e.alerts)&&e.alerts.length>0&&e.alerts.every(a=>QUEUE_RULES.includes(a.rule)&&snapshot.waiting?.includes(a.subject));
 function reason(e,now){
  if(!mode())return 'disabled';
  if(!fresh(now)){const why=snapshot?.healthy?'snapshot_stale':failed;healthLog(why,snapshot?.healthy?undefined:failure);return why;}
  if(e.source==='overdue')return queued(e)&&!e.restarted&&!e.owed&&!e.redispatchCount?null:'not_waiting';
  if(leadCall(e,cfg))return 'called';
  if(e.restarted||e.owed||e.redispatchCount||e.files?.length)return 'uncertain';
  if(eligible(e)){
   const text=(e.text??'').trim(),to=[...text.matchAll(/<@([A-Z0-9]+)/g)].map(m=>m[1]);
   return startNote.test(text)&&!/[\r\n]/.test(text)&&!forLead.test(text)&&to.length<=1&&to.every(id=>options.botUserIds.includes(id))?null:'uncertain';
  }
  if(urgentText.test(e.text??''))return 'action_or_uncertain';
  if(e.source==='lane'&&e.helperParent&&e.helperVerified===true&&e.helperParent!==e.terminal&&
   ['created','status','restarted'].includes(e.kind)&&!['blocked','error','done','halted'].includes(e.status))return null;
  return 'other_source';
 }
 return {
  get enabled(){return mode()||wasOn;},
  get ready(){return flight??Promise.resolve();},
  refresh(now=clock()) {options=readConfig()??{};wasOn||=mode();if(!mode()&&wasOn)healthLog('disabled');refresh(now);},
  /** Before the gate: a tick that took long or a restart leaves no usable answer, and the next one is on its way. */
  async current(now){
   if(!mode()||fresh(now)||!flight)return;
   let timer;
   await Promise.race([flight,new Promise(done=>{timer=setTimeout(done,1000);})]);clearTimeout(timer);
  },
  /** Called only by the dispatcher while it owns the inbox. Mark the original or create one stable DB event. */
  async collect(now=clock()){
   if(!mode()||!fresh(now))return;
   return locked(join(dir,'work-wake-delivery'),()=>{
   if(!mode()||!fresh(now))return;
   const all=list(dir),signals=signalsOf(snapshot,now),open=new Set((snapshot.turns??[]).map(t=>t.ob_id));
   const before=read(seenFile),seen=Object.fromEntries(Object.entries(before??{}).filter(([,ob])=>open.has(ob)));
   const was=read(turnsFile)??{},turns=Object.fromEntries((snapshot.turns??[]).map(t=>[t.ob_id,turnOf(t)]));
   const moved=new Set((snapshot.turns??[]).filter(t=>dueOnly(was[t.ob_id],t)).map(t=>t.ob_id));
   for(const signal of signals){
    // A turn that is only there, not late and not the end of a wait, may be the lead's own doing.
    const plain=signal.key===signal.turnKey;
    if(plain&&!Object.hasOwn(seen,signal.key)&&isPending(signal.ob_id,ownDir)){
     if(was[signal.ob_id])turns[signal.ob_id]=was[signal.ob_id];else delete turns[signal.ob_id];
     continue;
    }
    const quiet=plain&&(moved.has(signal.ob_id)||isOwn(signal.ob_id,signal.rev,ownDir));
    const known=!before||Object.hasOwn(seen,signal.key);
    // Late work is the same turn again once the watch has told of it.
    seen[signal.key]=seen[signal.turnKey]=signal.ob_id;
    if(known||quiet||all.some(e=>e.wakeSignals?.includes(signal.key)))continue;
    // The message itself wakes the lead, or did. Only a late answer is news.
    if(signal.reason==='turn'&&signal.ob_id.startsWith('ob:reply:msg:')&&
     (signal.started_at||all.some(e=>'ob:reply:'+messageKey(e,'iyen')===signal.ob_id)))continue;
    // A watch has already delivered this episode. Do not replay it after DB recovery.
    const alerted=signal.alertKeys.length&&all.find(e=>signal.alertKeys.some(k=>e.text?.includes('(알림 '+k+')')));
    if(alerted){
     const more={wakeSignals:[...(alerted.wakeSignals??[]),signal.key],wakeAlertKeys:signal.alertKeys};
     const next=alerted.status==='pending'?update(alerted,'wake','db_'+signal.reason,now,more):{...alerted,...more};
     if(alerted.status!=='pending')save(dir,next);
     Object.assign(alerted,next);continue;
    }
    const found=all.find(e=>e.status==='pending'&&!e.digestId&&sameWork(e,signal));
    const extra={wakeSignals:[...(found?.wakeSignals??[]),signal.key],wakeAlertKeys:signal.alertKeys};
    if(found){const next=update(found,'wake','db_'+signal.reason,now,extra);Object.assign(found,next);continue;}
    const id='db-'+hash(signal.key,32);
    const text=`[작업 DB] ${signal.reason}: ${signal.title}\n${signal.ob_id}${signal.ticket?' · '+signal.ticket:''}\n`+
     [signal.source_ref,signal.report_to,...signal.alertKeys.map(k=>'(알림 '+k+')')].filter(Boolean).join('\n');
    enqueue({source:'work-wake',id,text,config:selectedConfigPath(),workSubject:signal.ob_id,at:new Date(now).toISOString(),...extra,
     wakeGate:{verdict:'wake',reason:'db_'+signal.reason,at:new Date(now).toISOString()}},dir);
   }
   if(!before||JSON.stringify(seen)!==JSON.stringify(before))writeJson(seenFile,seen);
   if(JSON.stringify(turns)!==JSON.stringify(was))writeJson(turnsFile,turns);
   });
  },
  gate(pending,resting,now,all){
   const targets=e=>eligible(e)||e.wakeGate||e.source==='overdue'||e.source==='lane'&&e.helperParent;
   return pending.map(e=>{
    if(record(e))return update(e,'record','helper_lifecycle',now,{status:'handled',handledAt:new Date(now).toISOString()});
    if(!targets(e))return e;
    if(e.wakeSignals?.length&&e.wakeGate?.reason?.startsWith('db_')&&mode()&&fresh(now))return e;
    const why=reason(e,now);
    // A watch alert that was never held keeps the path it had before.
    if(why&&e.source==='overdue'&&!e.wakeGate)return e;
    return update(e,why?'wake':'hold',why??(e.source==='overdue'?'queued':'routine'),now);
   }).filter(e=>{
    if(e.wakeGate?.verdict==='record')return false;
    if(e.wakeGate?.verdict!=='hold')return true;
    const until=Date.parse(e.wakeGate.until),heldAt=Date.parse(e.wakeGate.at);
    const finishedOther=resting&&all.some(other=>other.eventId!==e.eventId&&Date.parse(other.handledAt)>heldAt);
    if(!Number.isFinite(until)||now>=until||now<heldAt||finishedOther){
     Object.assign(e,update(e,'wake',finishedOther?'after_work':'max_wait',now));return true;
    }
    return false;
   });
  },
  gathered:e=>e.wakeGate?.verdict==='hold',
  urgent:e=>e.wakeGate?.verdict==='wake'&&e.wakeGate.reason!=='after_work',
  record(all,now){for(const e of all){
   const deliveredAt=e.submittedAt??e.acceptedAt??e.handledAt;
   if(e.wakeGate&&!e.wakeGate.deliveredAt&&deliveredAt&&!e.duplicateOf)
    save(dir,{...e,wakeGate:{...e.wakeGate,deliveredAt}});
  }},
 };
}
