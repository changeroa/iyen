import {iyenHome} from './home.mjs';
import {enqueue,inboxDir as unifiedDir} from './inbox.mjs';
// DUI answer poller (launchd com.iyen.dori.cron.dui-answers, every 60 s, no LLM): every answer the owner submitted on
// dui.iyen.dev that is not yet delivered becomes ONE "[DUI 결정] ..." inbox event, then is acked so it is not re-sent.
// An answer to a Linear question card (decisionId <KEY>:q-<question comment id>) is first recorded in Linear (result
// comment, then `결정 대기` label removal, linear-decisions.mjs). Until that succeeds the answer stays un-acked, so the
// next run retries; the stored result comment is found again and only the label removal is retried.
// The lead records what it did with: node dui-answers-poll.mjs processed <decisionId> --note "..." [--link https://...]
// node dui-answers-poll.mjs [--dry-run]
import {assertLeadMay} from './lead-mode.mjs';
import {readFile} from 'node:fs/promises';
import {selectedConfigPath,atomic,config,json} from './slack-common.mjs';
import {decide} from './linear-decisions.mjs';

const BASE='https://dui.iyen.dev/api/answers';
const TOKEN=iyenHome()+'/secrets/dui-ingest-service-token.json';
const kst=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});

export const eventId=a=>`dui-answer-${a.decisionId.replace(/[^\w-]/g,'_')}-${Date.parse(a.answeredAt)}`;
export function eventText(a){
 return `[DUI 결정] ${a.decisionId} · ${a.ticket??'티켓 없음'} · 선택: ${a.label} · 메모: ${a.memo??'없음'} · 답한 시각: ${kst.format(new Date(a.answeredAt))} KST (${a.answeredAt}) · 질문: ${a.question}`;
}

export const linearTarget=id=>{const m=/^([A-Z]+-\d+):q-([0-9a-f-]{36})$/.exec(id??'');return m&&{key:m[1],questionId:m[2]};};
export const decisionText=a=>a.label?`${a.label}${a.memo?` (메모: ${a.memo})`:''}`:`직접 적은 답: ${a.memo??''}`;

// http(path, init) returns a fetch Response for BASE+path. An inbox file that already exists is not rewritten, so a
// failed ack or Linear write only causes a repeat on the next run, never a second event.
export async function deliver({http,inboxDir,external=false,dryRun=false,now=Date.now(),record=decide}){
 const res=await http('/pending',{method:'GET'});
 if(res.status!==200)throw new Error('dui_answers_pending_failed:'+res.status);
 const {answers}=await res.json();const out=[];
 for(const a of answers){
  const id=eventId(a),path=`${inboxDir}/${external?'dui-':''}${id}.json`,fresh=!(await json(path,null));
  if(dryRun){out.push({id,fresh,acked:false});continue;}
  const entry={id,source:'dori-watch',owner:true,status:'pending',ts:String(now/1000),receivedAt:new Date(now).toISOString(),text:eventText(a)};
  // agentQuestion (IYEN-240): the asking agent collects this answer itself, so only Linear is written before the ack.
  if(fresh&&!a.agentQuestion){if(external)enqueue({...entry,source:'dui',config:selectedConfigPath()},inboxDir);else await atomic(path,entry);}
  const target=linearTarget(a.decisionId);let linear=null;
  if(target)linear=await record({...target,decision:decisionText(a),decidedAt:a.answeredAt,source:'decision-inbox'}).catch(e=>({error:e.message}));
  if(linear?.error){out.push({id,fresh,acked:false,linear});continue;}
  const ack=await http(`/${encodeURIComponent(a.decisionId)}/ack`,{method:'POST',body:JSON.stringify({answeredAt:a.answeredAt})});
  out.push({id,fresh,acked:ack.status===200,ackStatus:ack.status,linear});
 }
 return out;
}

async function serviceHttp(){
 const tok=JSON.parse(await readFile(TOKEN,'utf8'));
 return (path,init)=>fetch(BASE+path,{...init,redirect:'manual',signal:AbortSignal.timeout(15000),
  headers:{'content-type':'application/json','CF-Access-Client-Id':tok.clientId,'CF-Access-Client-Secret':tok.clientSecret}});
}

if(import.meta.main??process.argv[1]?.endsWith('dui-answers-poll.mjs')){
 const args=process.argv.slice(2);
 if(args[0]==='processed')assertLeadMay('processed');
 const http=await serviceHttp();
 if(args[0]==='processed'){
  const flag=n=>{const i=args.indexOf(n);return i>0?args[i+1]:undefined;};
  const res=await http(`/${encodeURIComponent(args[1]??'')}/processed`,{method:'POST',body:JSON.stringify({note:flag('--note'),link:flag('--link')??null})});
  console.log(`PROCESSED ${args[1]} ${res.status}`);if(res.status!==200)process.exit(1);
 } else {
  const cfg=await config();
  const external=cfg.dispatch==='external';
  const r=await deliver({http,external,inboxDir:external?unifiedDir():cfg.stateDir+'/inbox',dryRun:args.includes('--dry-run')});
  for(const x of r)console.log(`${x.fresh?'DELIVERED':'ALREADY'} ${x.id}${x.ackStatus?` ack ${x.ackStatus}`:''}${x.linear?' linear '+JSON.stringify(x.linear):''}`);
  if(!r.length)console.log('NO_ANSWERS');
  if(r.some(x=>(x.ackStatus&&!x.acked)||x.linear?.error))process.exit(1);
 }
}
