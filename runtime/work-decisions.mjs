// Owner decisions in the work ledger (IYEN-354). Linear stays the original: its comments and label decide what is open.
// This keeps, on the lead's machine, which question belongs to which decision (dec:<what is decided>) and how much of it
// `work` has taken, one file per decision. No question body, memo or message text goes to `work`: only a title, the
// chosen option and links.
import {createHash} from 'node:crypto';
import {readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {root} from './inbox.mjs';
import {parseQuestion,parseResult,openQuestion} from './linear-decisions.mjs';
import {atomic,json} from './slack-common.mjs';
import {callWork} from './work-call.mjs';

export const ledgerDir=()=>process.env.DORI_DECISIONS_DIR??join(root,'state/work-decisions');
const hash=text=>createHash('sha256').update(text).digest('hex').slice(0,16);
const fileOf=(dir,id)=>join(dir,hash(id)+'.json');
const read=(dir,id)=>json(fileOf(dir,id),null);
const save=(dir,entry)=>atomic(fileOf(dir,entry.decisionId),entry);
async function entries(dir){
 const names=await readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
 return (await Promise.all(names.filter(n=>n.endsWith('.json')).map(n=>json(join(dir,n),null)))).filter(Boolean);
}
const titleOf=question=>[...(question??'').replace(/\s+/g,' ').trim()].slice(0,200).join('');

// Without a key of its own a question is one decision per ticket and wording. The same decision reached from two
// tickets, or asked in other words, is only seen as one when both give the same --key.
export const defaultKey=(ticket,q)=>`dec:${ticket}:${hash([q.question,...q.options.map(o=>o.label)].join('\n').replace(/\s+/g,' '))}`;

// The option the owner chose, or a pointer: an answer in the owner's own words stays in Linear.
export function choiceOf(options,decision){
 const text=decision.replace(/\s*\(메모: [\s\S]*$/,'').trim();
 const hit=options.find(({key,label})=>[label,key,key+'번',...[' ','. ',') ','번 '].map(s=>key+s+label)].includes(text));
 return hit?titleOf(`${hit.key} ${hit.label}`):'선택지에 없는 답 (링크 참고)';
}

const register=(entry,call)=>call(['ask','--key',entry.decisionId,'--title',entry.title,'--ticket',entry.ticket,...(entry.hold?['--hold',entry.hold]:[])]);
const already=(url,answer)=>new Error(`already_asked:${url??'링크 없음'}${answer?` answer:${answer}`:''}`);

// Before the question is posted. Returns its decision id, or null when this machine cannot keep the entry; throws only
// to refuse. A first try that failed after this point left an entry without a link, and may ask again.
export async function claimQuestion({dir,ticket,question,decisionKey,hold,warn,call=callWork}){
 if(decisionKey&&!/^dec:\S{1,190}$/.test(decisionKey))throw new Error('decision_key_invalid');
 const decisionId=decisionKey??defaultKey(ticket,question);
 let entry,mine;
 try{
  entry=await read(dir,decisionId);mine=!!entry;
  if(!entry)await save(dir,entry={decisionId,ticket,title:titleOf(question.question),hold:hold??null,url:null,questionId:null,registered:false,revision:0,choice:null});
 }catch(e){warn(e.message);return null;}
 if(entry.url)throw already(entry.url,entry.choice);
 entry={...entry,ticket};
 const r=await register(entry,call);
 if(r.code==='ONLY_LEAD_ASKS'||(r.code==='ALREADY_ASKED'&&!mine)){
  await rm(fileOf(dir,decisionId),{force:true});
  throw r.code==='ONLY_LEAD_ASKS'?new Error('only_lead_asks'):already(r.data.origin_ref,r.data.answer);
 }
 if(r.ok||r.code==='ALREADY_ASKED')await save(dir,{...entry,registered:true}).catch(e=>warn(e.message));
 else warn(`${decisionId} not recorded (${r.code}); run sync later${hold?`. No hold is set on ${hold}`:''}`);
 return decisionId;
}
export async function questionAsked({dir,decisionId,url,questionId}){
 await save(dir,{...await read(dir,decisionId),url,questionId});
}

// Brings `work` up to what Linear holds for one question: the question itself if it was never taken, then every
// answer it lacks, in order. Safe to run again. A hold is released only when the caller says so.
export async function settle({dir,issue,questionId,releaseHold=false,warn,call=callWork}){
 let entry=(await entries(dir)).find(e=>e.questionId===questionId);
 if(!entry){
  const q=issue.comments.nodes.map(parseQuestion).find(q=>q?.id===questionId);
  if(!q?.question)return null;
  const decisionId=defaultKey(issue.identifier,q),prior=await read(dir,decisionId);
  // The same question asked twice before the ledger was on: the later comment is the same decision.
  entry=prior?{...prior,url:prior.url??q.url,questionId}:{decisionId,ticket:issue.identifier,title:titleOf(q.question),hold:null,url:q.url,questionId,registered:false,revision:0,choice:null};
  await save(dir,entry);
 }
 const failed=(what,r)=>{warn(`${entry.decisionId} ${what} not recorded (${r.code}); run sync later`);return entry;};
 if(!entry.registered){
  const r=await register(entry,call);
  if(!r.ok&&r.code!=='ALREADY_ASKED')return failed('question',r);
  await save(dir,entry={...entry,registered:true});
 }
 const options=issue.comments.nodes.map(parseQuestion).find(q=>q?.id===questionId)?.options??[];
 const results=issue.comments.nodes.map(parseResult).filter(r=>r?.questionId===questionId&&r.revision>entry.revision).sort((a,b)=>a.revision-b.revision);
 if(releaseHold&&!results.length)warn(`${entry.decisionId} was already answered; release the hold with: work release <hold> --ref <link>`);
 for(const r of results){
  const choice=choiceOf(options,r.decision??'');
  const sent=await call(['answer',entry.decisionId,'--choice',choice,'--ref',r.url,'--revision',String(r.revision),...(releaseHold&&r===results.at(-1)?['--release-hold']:[])]);
  if(!sent.ok&&sent.code!=='STALE_REVISION')return failed('answer '+r.revision,sent);
  if(!sent.ok&&releaseHold)warn(`${entry.decisionId} was already answered; release the hold with: work release <hold> --ref <link>`);
  await save(dir,entry={...entry,revision:r.revision,choice});
 }
 return entry;
}

// Every question open in Linear, and every one asked here and not answered yet. `leftOpen` are decisions that `work`
// still holds open although Linear no longer waits for them: withdraw them with `work withdraw`.
export async function syncDecisions({waits,read:issueOf,warn,dir=ledgerDir(),call=callWork}){
 const open=waits.filter(w=>w.question?.question).map(w=>({ticket:w.key,questionId:w.question.id}));
 const known=(await entries(dir)).filter(e=>e.questionId&&!open.some(o=>o.questionId===e.questionId));
 const done=[],leftOpen=[];let failed=0;
 for(const {ticket,questionId} of [...open,...known]){
  try{
   const i=await issueOf(ticket),e=await settle({dir,issue:i,questionId,warn,call});
   const results=i.comments.nodes.map(parseResult).filter(r=>r?.questionId===questionId);
   if(!e?.registered||e.revision<Math.max(0,...results.map(r=>r.revision))){failed++;continue;}
   if(open.some(o=>o.questionId===questionId))done.push(e.decisionId);
   else if(!e.revision)leftOpen.push({decisionId:e.decisionId,url:e.url,newer:openQuestion(i)?.id!==questionId});
  }catch(e){failed++;warn(`${ticket}: ${e.message}`);}
 }
 return {linearOpen:waits.length,recordedOpen:done,leftOpen,unreadable:waits.filter(w=>!w.question?.question).map(w=>w.key),failed};
}
