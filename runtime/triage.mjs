// Decides whether a Slack message that arrives while the lead rests wakes it now or is gathered for up to ten minutes.
// It never drops, shortens or answers a message, and anything but a clear "gather" wakes the lead.
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {redact} from './dui-redact.mjs';
import {list,readEvent,readJson,save} from './inbox.mjs';
import {NAME_CALL} from './slack-policy.mjs';

export const HOLD_MS=10*60000;
export const TIMEOUT_MS=30000;
/** Neurons per million input tokens. A model that is not listed counts as the dearest. */
export const NEURONS={'clef-flash':3455,'clef-2':21818};
/** The free allowance is 10,000 a day, and other use of the same account cannot be seen from here. */
export const DAILY_NEURONS=3000;
const HOLD_BELOW=0.2;
// Past 24,576 tokens the model cuts the text. A token is at least one byte, so this many bytes always fit.
export const MAX_BYTES=24000;
export const QUESTION='이 글은 여러 역할 봇(개발, 기획, PO, PM)을 감독하는 리드에게 온 Slack 글이다. 리드가 지금 바로 읽어야 하면 참이다. '+
 '참: 요청, 질문, 결정이나 승인이 필요한 말, 막힘, 오류, 실패, 불통과, 지연, 기한 경보, 결과 보고, 완료, 다음 담당에게 넘김, 범위나 기준이 바뀌었다는 말. '+
 '거짓: 일을 시작했다거나 하고 있다고만 알리고 답이나 행동을 바라지 않는 글(예: "착수: … / 예상 20분", "진행: …"). 확실하지 않으면 참이다.';

const failure=code=>Object.assign(new Error(code),{code});
const bytes=text=>Buffer.byteLength(text);

/** Clef on Cloudflare Workers AI: the probability that the answer to QUESTION is yes. Errors carry a code, never the text. */
export const clef=({accountId,token,tokenFile,model='clef-flash',timeoutMs=TIMEOUT_MS,base='https://api.cloudflare.com/client/v4'}={})=>async state=>{
 const key=token??(tokenFile?(await readFile(tokenFile,'utf8').catch(()=>'')).trim():'');
 if(!accountId||!key)throw failure('no_key');
 let r,d;
 try{
  r=await fetch(base+'/accounts/'+encodeURIComponent(accountId)+'/ai/run/@cf/cloudflare/'+model,{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),
   headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
   body:JSON.stringify({model,state,questions:{wake:{type:'noul',instructions:QUESTION}}})});
  d=await r.text();
 }catch(e){throw failure(e.name==='TimeoutError'?'timeout':'network');}
 if(!r.ok)throw failure('http_'+r.status);
 try{d=JSON.parse(d);}catch{throw failure('invalid_response');}
 const answer=d?.success===true?d.result?.answers?.wake:null;
 if(answer?.type!=='noul')throw failure('invalid_response');
 return {probability:answer.noul,inputTokens:d.result.usage?.input_tokens};
};

// Patterns dui-redact leaves alone: other token prefixes, private keys, and any long run that mixes letters and digits.
const TOKENS=[/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*-----|$)/g,/\b(?:xapp|xoxe|lin_api|npm|glpat|AIza)[-_]?[\w.-]{10,}/g,
 /(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}/g];
export const mask=text=>TOKENS.reduce((t,p)=>t.replace(p,'[가림]'),redact(text));

const bare=text=>(text??'').normalize('NFC').replace(/<?https?:\/\/[^\s>|]+/g,'').replace(/[^\p{L}\p{N}]/gu,'').toLowerCase();
const RUN=10,SHORT=6,QUOTED=4;
// Everything between two marks of a kind, so an apostrophe before a quotation cannot hide it.
const quoted=text=>[/["“”]/,/['‘’]/,/[「」]/].flatMap(marks=>text.split(marks).slice(1,-1)).map(bare).filter(t=>t.length>=QUOTED);
/** Whether the text repeats something the owner wrote: a run of 10 letters or digits, all of a shorter message, or 4 in quote marks. */
export function repeats(text,ownerTexts){
 const own=bare(text),runs=new Set(),quotes=quoted(text);
 for(let i=0;i+RUN<=own.length;i++)runs.add(own.slice(i,i+RUN));
 return ownerTexts.some(t=>{
  const said=bare(t);
  if(quotes.some(q=>said.includes(q)))return true;
  if(said.length<RUN)return said.length>=SHORT&&own.includes(said);
  for(let i=0;i+RUN<=said.length;i++)if(runs.has(said.slice(i,i+RUN)))return true;
  return false;
 });
}
/** Everything in the inbox that the owner wrote. Other sources set owner=true on machine notes. */
export const ownerTextsOf=items=>items.filter(e=>e.class==='owner'||e.source==='dui').flatMap(e=>[e.text,e.transcript]).filter(t=>typeof t==='string');

/**
 * Why an item wakes the lead without asking the model, or null when the model decides. Only senders in userIds are asked
 * about: a bot that passes on what the owner said elsewhere, as on a call, cannot be told from its text.
 */
export function skipReason(e,{ownerTexts=[],ownerIds=[],userIds}={}){
 const text=e.text??'';
 if(e.owner===true&&e.class==='owner')return 'owner';
 if(e.source!=='slack')return 'other_source';
 if(e.owner===true)return 'owner';
 if(e.mention||e.dm||e.channel?.startsWith('D')||(e.selfUserId&&text.includes('<@'+e.selfUserId+'>'))||NAME_CALL.test(text))return 'called';
 if(e.recovered===true||e.late===true)return 'recovered';
 if(e.restarted||e.owed||e.redispatchCount)return 'returned';
 if(!Array.isArray(userIds)||!userIds.length)return 'no_sender_list';
 if(!e.user||!userIds.includes(e.user))return 'sender_not_listed';
 if(e.files?.length)return 'has_files';
 if(!text.trim())return 'no_text';
 if(/^\s*(?:>|&gt;)/m.test(text)||/소유자|회장님|오빠|원문/.test(text)||ownerIds.some(id=>text.includes('<@'+id))||repeats(text,ownerTexts))return 'may_quote_owner';
 return null;
}

/** Input tokens per UTC day and model. A call is booked before it goes out, at more than it can use, and corrected after. */
export function dailyUsage({path,model,limit=DAILY_NEURONS,clock=Date.now}){
 const price=name=>(NEURONS[name]??Math.max(...Object.values(NEURONS)))/1e6;
 // What was used today is unknown then, so nothing is asked until someone repairs or removes the file.
 const read=()=>{
  let used;
  try{used=readJson(path,{});}catch{}
  if(!used||typeof used!=='object'||Array.isArray(used))throw failure('usage_unreadable');
  return used;
 };
 const add=(day,tokens)=>{
  const used=read(),today={...used[day],[model]:(used[day]?.[model]??0)+tokens};
  writeFileSync(path+'.tmp',JSON.stringify({...used,[day]:today})+'\n',{mode:0o600});
  renameSync(path+'.tmp',path);
 };
 return {
  book(tokens){
   const day=new Date(clock()).toISOString().slice(0,10);
   const spent=Object.entries(read()[day]??{}).reduce((sum,[name,n])=>sum+n*price(name),0);
   if(!(spent+tokens*price(model)<=limit))return null;
   add(day,tokens);
   return actual=>{if(Number.isFinite(actual)&&actual>=0)add(day,actual-tokens);};
  }
 };
}

/** Asks the model about one text. Every way this can go wrong is a wake with its reason. */
export async function judge(text,{ask,usage,holdBelow=HOLD_BELOW}){
 const wake=reason=>({verdict:'wake',reason});
 try{
  const state=mask(text),size=bytes(JSON.stringify(state))+bytes(QUESTION)+200;
  if(size>MAX_BYTES)return wake('too_long');
  const settle=usage.book(size);
  if(!settle)return wake('daily_limit');
  const {probability,inputTokens}=await ask(state)??{};
  settle(inputTokens);
  if(typeof probability!=='number'||!(probability>=0&&probability<=1))return {...wake('invalid_response'),inputTokens};
  const hold=probability<holdBelow;
  return {verdict:hold?'hold':'wake',reason:hold||probability>=0.5?'model':'unsure',probability,inputTokens};
 }catch(e){return wake(typeof e?.code==='string'&&/^[\w]+$/.test(e.code)?e.code:'error');}
}

/**
 * The dispatcher's side. A verdict is kept on the item as `triage`, next to the untouched message, and one line goes to
 * triage.jsonl once the item was also delivered. Answers wait in memory until collect(), so only the tick writes items.
 */
export function createTriage({dir,cfg,clock=Date.now,ask}){
 const known=['shadow','on'].includes(cfg.triage);
 if(!known&&![undefined,'off'].includes(cfg.triage))console.error('triage_unknown_mode: treated as off');
 // Without batches, gathered messages would follow one at a time, some long after their ten minutes.
 const alone=cfg.triage==='on'&&cfg.batch!==true;
 if(alone)console.error('triage_on_needs_batch: treated as shadow');
 const mode=alone?'shadow':known?cfg.triage:'off',options=cfg.triageModel??{},model=options.model??'clef-flash',timeoutMs=options.timeoutMs??TIMEOUT_MS;
 const ownerIds=[...(cfg.ownerUserIds??[]),...Object.values(cfg.channelOwnerUserIds??{}).flat()];
 // Not a .json name: the inbox reads every one of those as an item, and a broken one would stop all delivery.
 const usage=dailyUsage({path:join(dir,'triage-usage.txt'),model,limit:options.dailyNeurons,clock});
 ask??=clef({...options,model,timeoutMs});
 const asking=new Map(),answers=new Map();
 let last=-Infinity;
 function put(e,{verdict,reason,...more},at){
  const until=verdict==='hold'?new Date(Math.min(Date.parse(e.receivedAt),at)+HOLD_MS).toISOString():undefined;
  const next={...e,triage:{mode,verdict,reason,...more,at:new Date(at).toISOString(),until}};
  save(dir,next);
  console.log('TRIAGE '+e.eventId+' '+mode+' '+verdict+' '+reason+' '+(more.probability??'-'));
  return next;
 }
 function start(e,now){
  const call={since:now};
  asking.set(e.eventId,call);
  void judge(e.text,{ask,usage,holdBelow:options.holdBelow}).then(v=>{
   if(asking.get(e.eventId)===call)answers.set(e.eventId,{...v,model,at:clock()});
  });
 }
 return {
  enabled:mode!=='off',
  gathered:e=>mode==='on'&&e.triage?.verdict==='hold',
  /** First in a tick: writes down the answers that came in, and a line for each judged item that has been delivered. */
  collect(now){
   // Once the clock went back, how long a message has waited is unknown: what is held goes out.
   if(mode==='on'&&now<last)for(const e of list(dir))
    if(e.status==='pending'&&e.triage?.verdict==='hold'&&!e.triage.released)save(dir,{...e,triage:{...e.triage,released:'clock_back'}});
   last=now;
   for(const [id,{since}] of asking)if(!answers.has(id)&&(now-since>=timeoutMs||now<since))answers.set(id,{verdict:'wake',reason:'timeout',model,at:now});
   for(const [id,{at,...verdict}] of answers){
    const e=readEvent(dir,id);
    if(e&&!e.triage)put(e,verdict,Math.min(at,now));
    asking.delete(id);answers.delete(id);
   }
  },
  record(all){
   const digests=new Map(all.filter(e=>e.source==='digest').map(e=>[e.eventId,e]));
   // A quick lead accepts, or even finishes, before the tick that would have noted the delivery.
   const given=e=>e&&!e.duplicateOf?e.submittedAt??e.acceptedAt??e.handledAt:undefined;
   let logged=false;
   for(const e of all){
    const deliveredAt=given(digests.get(e.digestId)??e);
    if(!e.triage||e.triage.deliveredAt||!deliveredAt)continue;
    logged=true;
    const {until:_,...triage}=e.triage;
    appendFileSync(join(dir,'triage.jsonl'),JSON.stringify({id:e.eventId,...triage,deliveredAt})+'\n',{mode:0o600});
    save(dir,{...e,triage:{...e.triage,deliveredAt}});
   }
   return logged;
  },
  /** The items that may go to the lead now: all of them once anything wakes it, none while everything is gathered. */
  gate(pending,resting,now,all){
   const ownerTexts=resting?ownerTextsOf(all):[];
   const items=pending.map(e=>{
    if(e.triage||asking.has(e.eventId))return e;
    const reason=skipReason(e,{ownerTexts,ownerIds,userIds:options.userIds})??(resting?null:'lead_not_idle');
    if(reason)return put(e,{verdict:'wake',reason},now);
    start(e,now);
    return e;
   });
   if(mode!=='on')return items;
   const waits=({triage})=>resting&&(!triage||triage.verdict==='hold'&&!triage.released&&now>=Date.parse(triage.at)&&now<Date.parse(triage.until));
   if(items.every(waits))return [];
   const why=resting?'woken_together':'lead_not_idle';
   return items.map(e=>{
    if(!e.triage)return put(e,{verdict:'wake',reason:why},now);
    if(e.triage.verdict!=='hold'||e.triage.released)return e;
    const next={...e,triage:{...e.triage,released:now>=Date.parse(e.triage.until)?'ten_minutes':now<Date.parse(e.triage.at)?'clock_back':why}};
    save(dir,next);
    return next;
   });
  }
 };
}
