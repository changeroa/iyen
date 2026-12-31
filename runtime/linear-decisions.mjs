// Owner decision waits in Linear (contract v1, IYENTeam/agent-team#43 "Linear 연동 계약 v1"). An IYEN issue waits on the
// owner only while it carries the `결정 대기` label; comments, files and lane state never override that. The open question
// is the latest [decision-question:v1] comment; an answer is a [decision-result:v1] comment that references it.
// Reads use the lead Mac's read-only key. Writes run on oracle-1 as ROLE=iyen (~/roles/lib/linear-api.mjs workspace key).
// node linear-decisions.mjs list
// node linear-decisions.mjs ask <KEY> --file <question.txt> [--key dec:<what is decided>] [--hold <resource>]
// node linear-decisions.mjs decide <KEY> --question-id <comment id> --decision "<확정 내용>" --at <RFC 3339> --source dm|decision-inbox [--release-hold]
// node linear-decisions.mjs sync
// --key, --hold, --release-hold and sync belong to the work ledger (IYEN-354, work-decisions.mjs), off by default.
import {iyenHome} from './home.mjs';
import {readFile} from 'node:fs/promises';
import {readJson,root} from './inbox.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {run} from './slack-common.mjs';
import {workOn} from './work-call.mjs';
import {claimQuestion,ledgerDir,questionAsked,settle,syncDecisions} from './work-decisions.mjs';

// The `결정 대기` label id is team-specific; dui.config.json overrides the IYEN default.
export const WAIT_LABEL_ID=readJson(process.env.DUI_CONFIG??root+'/dui.config.json')?.linear.waitLabelId??'30caebed-4361-4abc-83d8-b4153eccbc79';
const READ_KEY=process.env.LINEAR_READ_KEY_FILE??iyenHome()+'/secrets/hyeonhwangpan-linear-status.key';
const SOURCES=['decision-inbox','dm'];
const MARKED='comments(first:50,filter:{body:{startsWith:"[decision-"}}){pageInfo{hasNextPage endCursor} nodes{id url body createdAt}}';
const ISSUE=`id identifier title url state{name} assignee{name displayName} labels{nodes{id}} ${MARKED}`;

// A failed or partial lookup throws, so callers never mistake it for "no waits".
export async function readGql(query,variables={}){
 const key=(await readFile(READ_KEY,'utf8')).trim();
 const res=await fetch('https://api.linear.app/graphql',{method:'POST',signal:AbortSignal.timeout(15000),
  headers:{Authorization:key,'Content-Type':'application/json'},body:JSON.stringify({query,variables})});
 const j=await res.json().catch(()=>null);
 if(!res.ok||!j||j.errors?.length)throw new Error('linear_lookup_failed:'+res.status);
 return j.data;
}

const REMOTE='cd ~/roles && node --input-type=module -e \'import {gql} from "./lib/linear-api.mjs";let s="";for await(const c of process.stdin)s+=c;'
 +'const {query,variables}=JSON.parse(s);console.log(JSON.stringify(await gql("iyen",query,variables)));\'';
export async function writeGql(query,variables={}){
 const {code,out,err}=await run(['ssh','-o','ConnectTimeout=15','oracle-1',REMOTE],{},45000,JSON.stringify({query,variables}));
 if(code!==0)throw new Error('linear_write_failed:'+err.trim().slice(-300));
 return JSON.parse(out.trim().split('\n').at(-1));
}

// Every node of a list read page by page. A failed read, a cursor that does not move or a list past 5000 throws,
// so no caller ever judges a part of it.
export async function everyPage(first,next,reason){
 const nodes=[...first.nodes];
 let info=first.pageInfo,after=null;
 for(let page=1;info.hasNextPage;page++){
  if(page>=100||!info.endCursor||info.endCursor===after)throw new Error('linear_lookup_incomplete:'+reason);
  after=info.endCursor;
  const more=await next(after);
  nodes.push(...more.nodes);
  info=more.pageInfo;
 }
 return nodes;
}
// An issue with all of its decision comments.
export async function allComments(issue,read=readGql){
 const nodes=await everyPage(issue.comments,async after=>(await read(
  `query($id:String!,$after:String){issue(id:$id){comments(first:50,after:$after,filter:{body:{startsWith:"[decision-"}}){pageInfo{hasNextPage endCursor} nodes{id url body createdAt}}}}`,
  {id:issue.identifier,after})).issue.comments,issue.identifier);
 return {...issue,comments:{pageInfo:{hasNextPage:false},nodes}};
}

export const isWaiting=issue=>(issue.labels?.nodes??[]).some(l=>l.id===WAIT_LABEL_ID);
const field=(body,name)=>new RegExp(`^- ${name}:[ \\t]*(.+)$`,'m').exec(body)?.[1]?.trim()||null;

export function parseQuestion(c){
 if(!c?.body?.startsWith('[decision-question:v1]'))return null;
 const options=[1,2,3,4].map(n=>({key:String(n),label:field(c.body,`선택지 ${n}`)})).filter(o=>o.label);
 return {id:c.id,url:c.url,createdAt:c.createdAt,question:field(c.body,'질문'),options,rec:field(c.body,'추천'),reason:field(c.body,'이유')};
}
export function parseResult(c){
 if(!c?.body?.startsWith('[decision-result:v1]'))return null;
 return {id:c.id,url:c.url,questionId:field(c.body,'question-id'),revision:Number(field(c.body,'revision')),
  decidedAt:field(c.body,'decided-at'),source:field(c.body,'source'),decision:field(c.body,'결정')};
}
export const resultBody=({questionId,revision,decidedAt,source,decision})=>
 `[decision-result:v1]\n- question-id: ${questionId}\n- revision: ${revision}\n- decided-at: ${decidedAt}\n- source: ${source}\n- 결정: ${decision}`;

function marked(issue){
 // Comments not read to the end with allComments.
 if(issue.comments.pageInfo.hasNextPage)throw new Error('linear_lookup_incomplete:'+issue.identifier);
 return issue.comments.nodes;
}
// The open question is the newest question comment; null means the label has no readable question (확인 대상).
export function openQuestion(issue){
 return marked(issue).map(parseQuestion).filter(Boolean).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)).at(-1)??null;
}
export const waitView=i=>({key:i.identifier,title:i.title,url:i.url,state:i.state?.name??null,
 assignee:i.assignee?.displayName??i.assignee?.name??null,question:openQuestion(i)});

// Every IYEN issue that carries the label, once each.
export async function waits(read=readGql){
 const list=async after=>(await read(`{issues(first:100${after?`,after:${JSON.stringify(after)}`:''},filter:{team:{key:{eq:"IYEN"}},labels:{some:{id:{eq:"${WAIT_LABEL_ID}"}}}}){pageInfo{hasNextPage endCursor} nodes{${ISSUE}}}}`)).issues;
 const issues=await everyPage(await list(),list,'waits');
 return (await Promise.all(issues.filter(isWaiting).map(i=>allComments(i,read)))).map(waitView);
}

export async function issue(key,read=readGql){
 const i=(await read(`query($id:String!){issue(id:$id){${ISSUE}}}`,{id:key})).issue;
 if(!i)throw new Error('linear_issue_not_found:'+key);
 return allComments(i,read);
}

// Stores a question comment, confirms it through the read path, then adds the label. An issue that already waits is
// refused so one decision is asked once. claim, if given, may refuse too: it runs before anything is written.
export async function ask({key,body,read=readGql,write=writeGql,claim}){
 const q=parseQuestion({body});
 if(!q?.question||q.options.length<2||!q.options.some(o=>o.key===q.rec)||!q.reason)throw new Error('question_format_invalid');
 const before=await issue(key,read);
 if(isWaiting(before))throw new Error('already_waiting:'+(openQuestion(before)?.url??before.url));
 await claim?.(q);
 const {commentCreate}=await write('mutation($i:CommentCreateInput!){commentCreate(input:$i){comment{id}}}',{i:{issueId:before.id,body}});
 const stored=openQuestion(await issue(key,read));
 if(stored?.id!==commentCreate.comment.id)throw new Error('question_not_confirmed');
 await write('mutation($id:String!,$l:String!){issueAddLabel(id:$id,labelId:$l){success}}',{id:before.id,l:WAIT_LABEL_ID});
 return {key,questionId:stored.id,url:stored.url};
}

// Records a confirmed answer once per question-id + revision, then removes only the label while that question is still
// the open one. A rerun finds the stored comment and retries only the label removal; an unconfirmed write keeps the label.
export async function recordDecision({key,questionId,decision,decidedAt,source,read=readGql,write=writeGql}){
 if(!SOURCES.includes(source))throw new Error('source_invalid');
 if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(decidedAt??''))throw new Error('decided_at_invalid');
 if(!decision?.trim())throw new Error('decision_empty');
 const text=decision.trim().replace(/\s+/g,' ');
 let current=await issue(key,read);
 const prior=()=>marked(current).map(parseResult).filter(r=>r?.questionId===questionId);
 let result=prior().find(r=>r.decision===text),wrote=false;
 if(!result){
  const revision=Math.max(0,...prior().map(r=>r.revision))+1;
  await write('mutation($i:CommentCreateInput!){commentCreate(input:$i){success}}',
   {i:{issueId:current.id,body:resultBody({questionId,revision,decidedAt,source,decision:text})}});
  current=await issue(key,read);
  result=prior().find(r=>r.revision===revision&&r.decision===text);
  if(!result)throw new Error('result_not_confirmed:'+key);
  wrote=true;
 }
 const base={key,resultId:result.id,resultUrl:result.url,revision:result.revision,wrote};
 if(!isWaiting(current))return {...base,labelRemoved:false,skipped:'not_waiting'};
 if(openQuestion(current)?.id!==questionId)return {...base,labelRemoved:false,skipped:'newer_question_open'};
 await write('mutation($id:String!,$l:String!){issueRemoveLabel(id:$id,labelId:$l){success}}',{id:current.id,l:WAIT_LABEL_ID});
 return {...base,labelRemoved:true};
}

// The same two with the work ledger behind them. Off, they are ask and recordDecision. On, a decision that was asked
// before is refused with its first link; nothing else the ledger does or fails to do changes what Linear gets.
const warn=text=>console.error('work ledger: '+text);
export async function askOnce({decisionKey,hold,dir=ledgerDir(),on=workOn('decisions'),...args}){
 if(!on){if(decisionKey||hold)warn('off, --key and --hold are not used');return ask(args);}
 let decisionId;
 const out=await ask({...args,claim:async question=>{decisionId=await claimQuestion({dir,ticket:args.key,question,decisionKey,hold,warn});}});
 if(!decisionId)return out;
 await questionAsked({dir,decisionId,url:out.url,questionId:out.questionId}).catch(e=>warn(e.message));
 return {...out,decisionId};
}
export async function decide({releaseHold=false,dir=ledgerDir(),on=workOn('decisions'),...args}){
 const out=await recordDecision(args);
 if(on)await issue(args.key,args.read).then(i=>settle({dir,issue:i,questionId:args.questionId,releaseHold,warn})).catch(e=>warn(e.message));
 else if(releaseHold)warn('off, --release-hold is not used');
 return out;
}

if(import.meta.main??process.argv[1]?.endsWith('linear-decisions.mjs')){
 const [cmd,key,...rest]=process.argv.slice(2);
 assertLeadMay(cmd);
 const flag=n=>{const i=rest.indexOf(n);return i>=0?rest[i+1]:undefined;};
 let out;
 if(cmd==='list')out=await waits();
 else if(cmd==='ask'&&key&&flag('--file'))out=await askOnce({key,body:(await readFile(flag('--file'),'utf8')).trim(),decisionKey:flag('--key'),hold:flag('--hold')});
 else if(cmd==='decide'&&key)out=await decide({key,questionId:flag('--question-id'),decision:flag('--decision'),decidedAt:flag('--at'),source:flag('--source'),releaseHold:rest.includes('--release-hold')});
 else if(cmd==='sync')out=await syncDecisions({waits:await waits(),read:k=>issue(k),warn});
 else {console.error('usage: see header of linear-decisions.mjs');process.exit(2);}
 console.log(JSON.stringify(out,null,1));
}
