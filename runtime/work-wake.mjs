// DB-backed delivery policy. The original inbox file stays the sole queue and receipt identity.
import {call} from './work/client.mjs';
import {join} from 'node:path';
import {appendFileSync} from 'node:fs';
import {locked,selectedConfigPath} from './slack-common.mjs';
import {hash,messageKey} from './work/events.mjs';
import {readJson,writeJson} from './work-watch/config.mjs';
import {enqueue,list,save,settings} from './inbox.mjs';

export const HOLD_MS=600000, REFRESH_MS=15000, SNAPSHOT_MS=30000;
const SLACK=['slack','slack-dat'];
// What the watch says about work nobody has started. Whether it only waits its turn is for the snapshot to say.
const QUEUE_RULES=['not_started','overdue','overdue_up'];
const urgentText=/(?:막힘|통과|실패|오류|질문|완료|결과 보고|차단|도움|승인|부탁|요청|해 주세요|해주세요|회장님|원문|오빠|blocker|blocked|failed|finished|done|error|question|please|\?)/i;
// Only what is surely routine waits: a start or progress note, or a post that calls other role bots and nobody else.
// Any name of the lead or the owner, any word of refusal, lack or standstill, and any question sends it at once. Missing one is worse than one too many.
const routine=/^\s*(?:착수|진행)\s*:/,start=/^\s*착수\s*:/,delay=/^\s*지연\s*:/;
const people=/이연|리드|회장|오빠|팀장|<!/;
const trouble=/않|없|못|안\s?[되돼됩된될됐]|거부|거절|(?<!마지)막|차단|중단|중지|정지|멈|멎|불가|실패|오류|에러|장애|문제|권한|인증|한도|초과|만료|끊|보류|필요|대기|기다|어렵|힘들|질문|도움|막힘|\?|block|fail|error|den(?:y|ied)|cannot|can't|unable|stuck|timeout|question|please|help/i;
// A start may name the old failure it goes to fix.
const mending=/(?:실패|오류)(?=[^.\n]{0,20}(?:원인|수정|고치|고칠|재검사))/g;
// Said to nobody, a request may be for the lead.
const request=/부탁|주세요|바랍|요청(?:합|드|해)/;
// Words for trouble never end, so every sentence must also be a known way to report work, or to ask it of the bot that is called.
const act='(?:반영|수정|확인|추가|발행|전환|작성|병합|갱신|기록|정리|구현|시작|등록|연결|배정|교체|삭제|제거|보완|대조|검사|재검사|재리뷰|리뷰|검증|시험|측정|적용|배포|게시|완료|통과|준비|착수|진행|분리|구분|유지|공유|처리|조사|비교|수집|설치)';
const reported=new RegExp(act+'(?:을|를)?\\s?(?:했|하였|됐|되었|합|하겠|중입)(?:습니다|니다|어요)$|'+act+'\\s?완료$|(?:올렸|올립|고쳤|고칩|남겼|남깁|옮겼|옮깁|넣었|넣습|바꿨|바꿉|마쳤|맡깁|넘깁|넘겼|만들었|적었)(?:습니다|니다|어요)$');
const asked=new RegExp(act+'(?:을|를)?\\s?(?:해 ?주세요|부탁드립니다|부탁합니다|바랍니다)$|(?:고쳐|올려|넣어|옮겨|바꿔|남겨|적어) ?주세요$');
const planned=new RegExp('(?:'+act+'|(?:올리|고치|줄이|넣|읽|적|만들|바꾸|나누|옮기|하)기)$');
const estimate=/\s*\/\s*예상\s*\d+\s*분\s*$/;
function reports(text,called){
 const plan=start.test(text)&&estimate.test(text);
 if(start.test(text)&&!plan)return false;
 const said=text.replace(routine,'').replace(estimate,'').replace(/`[^`]*`|<[^>]*>/g,' ').replace(/\([^()]*\)/g,' ')
  .split(/[.!]+(?=\s|$)|\n/).map(s=>s.replace(/[\s*_~:,]+$/,'').trim()).filter(Boolean);
 return said.length>0&&said.every(s=>reported.test(s)||called&&asked.test(s)||plan&&planned.test(s));
}
const alertKey=a=>a.id+'-'+Math.floor(Date.parse(a.raised_at)/1000).toString(36);
const leadCall=(e,cfg)=>e.dm||e.channel?.startsWith('D')||e.mention===true||
 [e.selfUserId,cfg.selfUserId,'U0AUWNHLELD'].filter(Boolean).some(id=>(e.text??'').includes('<@'+id+'>'));
const sameWork=(e,t)=>Boolean(t.ticket&&new RegExp('\\b'+t.ticket.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\b').test(e.text??''))||
 [t.source_ref,t.report_to].some(ref=>typeof ref==='string'&&e.channel&&e.threadTs&&
  (ref===`slack:${e.channel}/${e.threadTs}`||ref===`msg:slack:${e.channel}/${e.ts}#iyen`||ref===`msg:slack:${e.channel}/${e.threadTs}#iyen`||
   ref.includes(`/archives/${e.channel}/p${e.threadTs.replace('.','')}`)));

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

export function createWorkWake({dir,cfg,clock=Date.now,readConfig=()=>settings().workWake??cfg.workWake,
 query=()=>call({op:'wake-snapshot'},{timeout:1000})}={}){
 let snapshot=null,updated=-Infinity,asked=-Infinity,flight=null;
 let options=readConfig()??{},wasOn=list(dir).some(e=>e.wakeGate&&e.status==='pending'),failed='db_unavailable';
 let health;
 const log=(file,value)=>appendFileSync(join(dir,file+'.jsonl'),JSON.stringify(value)+'\n',{mode:0o600});
 const healthLog=reason=>{if(health!==reason){health=reason;log('work-wake-health',{at:new Date(clock()).toISOString(),reason});}};
 const mode=()=>options.mode==='on';
 // {signal: work}. Without it the turns that are open now are the baseline: written down, not told. No .json name, which the inbox would read.
 const seenFile=join(dir,'work-wake-seen');
 const readSeen=()=>{try{return readJson(seenFile,null);}catch(e){console.error('work_wake_seen_unreadable',e.message);return null;}};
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
  flight=Promise.resolve().then(query).then(result=>{
   snapshot=result;updated=clock();failed=result?.reason??'node_silent';healthLog(result?.healthy?'healthy':failed);
  },()=>{snapshot=null;updated=clock();failed='db_unavailable';healthLog(failed);}).finally(()=>{flight=null;});
 }
 function eligible(e){return SLACK.includes(e.source)&&(options.botUserIds??[]).includes(e.user)&&e.class!=='owner'&&!e.principal&&!e.qa;}
 // Every line of a watch alert must be a normal wait. The alert's own facts and the snapshot say so, never its text.
 const queued=e=>Array.isArray(e.alerts)&&e.alerts.length>0&&e.alerts.every(a=>QUEUE_RULES.includes(a.rule)&&snapshot.waiting?.includes(a.subject));
 function reason(e,now){
  if(!mode())return 'disabled';
  if(!fresh(now)){const why=snapshot?.healthy?'snapshot_stale':failed;healthLog(why);return why;}
  if(e.source==='overdue')return queued(e)&&!e.restarted&&!e.owed&&!e.redispatchCount?null:'not_waiting';
  if(leadCall(e,cfg))return 'called';
  if(e.restarted||e.owed||e.redispatchCount||e.files?.length)return 'uncertain';
  if(eligible(e)){
   const text=e.text??'',to=[...text.matchAll(/<@([A-Z0-9]+)/g)].map(m=>m[1]);
   const known=to.length?to.every(id=>options.botUserIds.includes(id)):routine.test(text)&&!request.test(text);
   if(known&&!delay.test(text)&&!people.test(text)&&!trouble.test(start.test(text)?text.replace(mending,''):text)&&reports(text,to.length>0))return null;
   return urgentText.test(text)?'action_or_uncertain':'uncertain';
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
   const before=readSeen(),seen=Object.fromEntries(Object.entries(before??{}).filter(([,ob])=>open.has(ob)));
   for(const signal of signals){
    const known=!before||Object.hasOwn(seen,signal.key);
    // Late work is the same turn again once the watch has told of it.
    seen[signal.key]=seen[signal.turnKey]=signal.ob_id;
    if(known||all.some(e=>e.wakeSignals?.includes(signal.key)))continue;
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
   });
  },
  gate(pending,resting,now,all){
   const targets=e=>eligible(e)||e.wakeGate||e.source==='overdue'||e.source==='lane'&&e.helperParent;
   return pending.map(e=>{
    if(!targets(e))return e;
    if(e.wakeSignals?.length&&e.wakeGate?.reason?.startsWith('db_')&&mode()&&fresh(now))return e;
    const why=reason(e,now);
    // A watch alert that was never held keeps the path it had before.
    if(why&&e.source==='overdue'&&!e.wakeGate)return e;
    return update(e,why?'wake':'hold',why??(e.source==='overdue'?'queued':'routine'),now);
   }).filter(e=>{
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
