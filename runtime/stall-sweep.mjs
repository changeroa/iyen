import {enqueue} from './inbox.mjs';
// Ticket stall sweep (launchd, every 30 min, no LLM): open Linear IYEN tickets whose Slack thread stopped without a
// next owner become ONE "[STALL] ..." inbox event per sweep, which slack-service hands to the lead like any event.
// A thread where a role bot's turn runs or waits is skipped, and one stop is reported once (IYEN-129): only a post, an
// ended turn or an expired stall-hold-until after the last alert makes a new stop.
// A `검수` ticket waits on observation, so quiet time says nothing there (IYEN-236): it is reported only when a role bot
// mentioned in one of its attached threads has not posted for QUIET_MIN, stall-hold-until or not.
// A ticket carrying the Linear `결정 대기` label waits on the owner and is skipped (contract v1, linear-decisions.mjs).
// An In Progress ticket whose linked pull requests are all merged is reported once a day, open issue or not, whatever its
// thread says, until it moves or a "남은 일:" line is written (IYEN-308, merged-check.mjs).
// Open issues and pull requests that should be closed are reported once a day each until they are (IYEN-443,
// close-check.mjs).
// node stall-sweep.mjs [--dry-run]
import {selectedConfigPath,config,secret,api,atomic,json} from './slack-common.mjs';
import {everyPage,isWaiting,readGql,WAIT_LABEL_ID} from './linear-decisions.mjs';
import {holdDeadline,threadOf,threadsOf} from './ticket-thread.mjs';
import {idOf} from './aspects/personal.mjs';
import {threadStatus,turnStateCommand} from './bridge-turn-state.mjs';
import {readOracle} from './oracle-read.mjs';
import {recordOld} from './work-watch/old-watch.mjs';
import {ghGraphql,hasGithubLink,readyForReview} from './merged-check.mjs';
import {cleanupRepos,closeTargets} from './close-check.mjs';

export const QUIET_MIN=30,DEDUPE_MIN=60;
const MERGED_DEDUPE_MS=24*60*60000;
const ACTIVE_STATES=new Set(['To Do','Ready','In Progress']);
const REVIEW_STATE='검수';
const ROLE_NAMES={po:'PO',pm:'PM',plan:'기획',design:'디자인',dev:'개발'};
const roleBotIds=()=>new Map(Object.entries(ROLE_NAMES).map(([role,name])=>[idOf(`bot-${role}`,'slack'),name]).filter(([id])=>id));

// An ETA ("예상 N분") still runs while its message time plus N minutes is in the future.
export function etaRunning(messages,now){
 return messages.some(m=>{const x=/예상\s*(\d+)\s*분/.exec(m.text??'');return x&&Number(m.ts)*1000+Number(x[1])*60000>now;});
}

// A role bot that ends a turn with "할 일: 없음" has parked the ticket on purpose (e.g. an explicit hold). Quiet time
// does not count until someone other than a bot or the lead writes after that.
function heldByBot(messages,botIds,lead){
 const isBot=m=>botIds.has(m.user)||Boolean(m.bot_id&&!m.user);
 for(let i=messages.length-1;i>=0;i--){
  const m=messages[i];
  if(isBot(m)&&/할 일\s*:\s*없음/.test(m.text??''))return true;
  if(!isBot(m)&&m.user!==lead)return false;
 }
 return false;
}

// owners: user ids that count as a next owner when mentioned (role bots, 이연, the owner for decisions).
export function classify({issue,messages,now,botIds,owners,lead}){
 const last=messages.at(-1);if(!last)return null;
 const fromBot=botIds.has(last.user)||Boolean(last.bot_id&&!last.user);
 const mentions=[...(last.text??'').matchAll(/<@([A-Z0-9]+)>/g)].map(m=>m[1]);
 const handedOff=mentions.some(id=>owners.has(id))||/할 일\s*:\s*없음/.test(last.text??'');
 if(fromBot&&!handedOff)return 'bot ended its turn without a next owner';
 const quiet=Math.floor((now-Number(last.ts)*1000)/60000);
 if(quiet>=QUIET_MIN&&ACTIVE_STATES.has(issue.state?.name)&&!etaRunning(messages,now)&&!heldByBot(messages,botIds,lead))
  return `no message for ${quiet} min while ${issue.state.name}`;
 return null;
}

// Role bots whose last mention (by someone else) is QUIET_MIN old with no post of theirs since. roleBots: id -> name.
export function unanswered(messages,roleBots,now){
 const asked=new Map();
 for(const m of messages){
  asked.delete(m.user);
  for(const [,id] of (m.text??'').matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g))
   if(roleBots.has(id)&&id!==m.user)asked.set(id,Number(m.ts)*1000);
 }
 return [...asked].filter(([,at])=>now-at>=QUIET_MIN*60000)
  .map(([id,at])=>({name:roleBots.get(id),due:at+QUIET_MIN*60000,minutes:Math.floor((now-at)/60000)}));
}

// A role bridge that could not start a turn logs {to:'iyen',kind:'turn_failed',key:'CH/TS',mention,reason} to
// oracle-1 ~/roles/metrics/alerts.jsonl (IYEN-103). It counts while no bot has replied in the thread since that mention.
export function turnFailure(records,thread,messages,botIds){
 const key=thread.channel+'/'+thread.ts;
 const hit=records.filter(r=>r.to==='iyen'&&r.kind==='turn_failed'&&r.key===key&&messages.some(m=>m.ts===r.mention))
  .filter(r=>!messages.some(m=>Number(m.ts)>Number(r.mention)&&(botIds.has(m.user)||(m.bot_id&&!m.user))));
 return hit.at(-1)?.reason??null;
}

// One ssh call for the run signal, the ended turns and the turn_failed records. A failed read leaves every thread unknown.
export const signalCommand=`${turnStateCommand}; tail -n 400 ~/roles/metrics/turns.jsonl 2>/dev/null; tail -n 500 ~/roles/metrics/alerts.jsonl 2>/dev/null; true`;
async function botSignals(){return (await readOracle(signalCommand)).stdout;}
function parseRecords(stdout){
 const records=stdout.split('\n').filter(l=>l.startsWith('{')).map(l=>{try{return JSON.parse(l);}catch{return null;}});
 return {failures:records.filter(r=>r?.kind==='turn_failed'),turns:records.filter(r=>r?.key&&Number.isFinite(r.endedAt))};
}

// Every page: with "once per stop", taking an old post for the newest one would silence a long thread for good.
async function threadMessages(token,thread){
 const messages=[];let cursor;
 do{
  const r=await api(token,'conversations.replies',{channel:thread.channel,ts:thread.ts,limit:'200',cursor});
  messages.push(...r.messages??[]);cursor=r.response_metadata?.next_cursor;
 }while(cursor);
 // Slack hands out the newest page first and repeats the root on every page.
 return [...new Map(messages.map(m=>[m.ts,m])).values()].sort((x,y)=>Number(x.ts)-Number(y.ts));
}

// Ticket id (검수: ticket id and thread) -> time of its last alert. A lost or broken file means every current stop is reported once more, in one event.
async function lastAlerts(path,now){
 let seen;try{seen=await json(path,{});}catch(e){console.error('stall-sweep state unreadable, starting over:',e.message);}
 return Object.fromEntries(Object.entries(seen??{}).filter(([,at])=>Number.isFinite(at)&&at<=now));
}

export function stallLine(flags){
 return '[STALL] '+flags.map(f=>`${f.id} ${f.url} ${f.reason}`).join(' | ');
}

// One dead link among a ticket's attachments must not stop every alert; any other failed read still throws.
async function attachedMessages(token,thread){
 try{return await threadMessages(token,thread);}
 catch(e){
  if(!['thread_not_found','channel_not_found'].includes(e.slackError))throw e;
  console.error(`skip unreadable thread ${thread.url}: ${e.slackError}`);return [];
 }
}

// A failed or partial page throws, so the sweep delivers nothing instead of judging an incomplete list.
export async function linearIssues(read=readGql){
 const list=async after=>(await read(`{issues(first:100${after?`,after:${JSON.stringify(after)}`:''},filter:{team:{key:{eq:"IYEN"}},state:{type:{nin:["completed","canceled"]}}}){pageInfo{hasNextPage endCursor} nodes{identifier url state{name} assignee{name} labels{nodes{id}} attachments{nodes{url}} description}}}`)).issues;
 return everyPage(await list(),list,'stall');
}

async function deliver(cfg,now,flags){
 const id='stall-'+now;const text=stallLine(flags);
 const entry={id,source:'dori-watch',owner:true,status:'pending',ts:String(now/1000),receivedAt:new Date(now).toISOString(),text};
 if(cfg.dispatch==='external')enqueue({...entry,source:'stall',config:selectedConfigPath()});else await atomic(cfg.stateDir+'/inbox/'+id+'.json',entry);
 return {id,text};
}

// Once a day per ticket: one that should have moved to 검수, or one that could not be checked.
async function mergedFlags(issues,seen,now,readers){
 const flags=[];
 for(const issue of issues){
  if(issue.state?.name!=='In Progress'||!hasGithubLink(issue))continue;
  let stop='merged '+issue.identifier,reason='병합됨, 검수 전환 확인';
  try{if(!await readyForReview(issue,readers))continue;}
  catch(e){stop='merged-unread '+issue.identifier;reason=`병합 확인 못 함 (${e.message})`;console.error(`stall-sweep: ${issue.identifier} ${reason}`);}
  flags.push({stop,id:issue.identifier,url:issue.url,reason,at:now,merged:true,deduped:now-(seen[stop]??0)<MERGED_DEDUPE_MS});
 }
 return flags;
}

// Once a day per target, and per read that failed. The sweep only tells; the lead closes.
async function closeFlags(repos,seen,now,readers){
 if(!repos.length)return [];
 const {targets,failures}=await closeTargets({repos,...readers});
 return [...targets.map(t=>({stop:'close '+t.url,url:t.url,reason:`닫을 대상: ${t.reason}. 근거 ${t.evidence.join(' ')}`})),
  ...failures.map(f=>({stop:'close-unread '+f.what,url:f.what,reason:`닫을 대상 확인 못 함 (${f.error})`}))]
  .map(f=>({...f,id:'CLOSE',at:now,merged:true,deduped:now-(seen[f.stop]??0)<MERGED_DEDUPE_MS}));
}

export async function sweep({closeRepos=[],dryRun=false,now=Date.now(),loadIssues=linearIssues,loadSignals=botSignals,roleBots=roleBotIds(),readGithub=ghGraphql,readLinear=readGql}={}){
 const cfg=await config();const token=await secret(cfg,cfg.userSecret);
 const botIds=new Set(cfg.trustedBotUserIds??[]);const owners=new Set([...botIds,cfg.selfUserId,...(cfg.ownerUserIds??[])]);
 const statePath=cfg.stateDir+'/stall-sweep.json';const seen=await lastAlerts(statePath,now);
 const flags=[],threads=[];
 let issues;
 try{issues=await loadIssues();}
 catch(e){
  const stop='merged-unread list';
  if(!dryRun&&now-(seen[stop]??0)>=MERGED_DEDUPE_MS){
   await deliver(cfg,now,[{id:'IYEN',url:'https://linear.app/iyen-team',reason:`병합 확인 못 함, 티켓 목록을 읽지 못함 (${e.message})`}]);
   seen[stop]=now;await atomic(statePath,seen);
  }
  throw e;
 }
 for(const issue of issues){
  if(isWaiting(issue)){console.log(`skip owner-wait ${issue.identifier} (label ${WAIT_LABEL_ID.slice(0,8)})`);continue;}
  const deadline=holdDeadline(issue.description),held=deadline!==null&&now<deadline;
  const review=issue.state?.name===REVIEW_STATE;
  if(held){
   console.log(`${review?'mentions-only':'skip'} stall-hold ${issue.identifier} at ${new Date(now).toISOString()} until ${new Date(deadline).toISOString()}`);
   if(!review)continue;
  }
  if(!review){
   const thread=threadOf(issue);
   if(thread)threads.push({issue,thread,deadline,held,review,messages:await threadMessages(token,thread)});
   continue;
  }
  if(!roleBots.size)console.error(`stall-sweep: no bot-* role ids in people.json, cannot check ${issue.identifier}`);
  const attached=threadsOf(issue);
  if(!attached.length)console.log(`skip no-slack-attachment ${issue.identifier}`);
  for(const thread of attached){
   const messages=await attachedMessages(token,thread);
   if(messages.length)threads.push({issue,thread,deadline,held,review,messages});
  }
 }
 // Read after Slack: a turn that started meanwhile is running here, one that finished meanwhile has endedAt>now.
 const stdout=threads.length?await loadSignals():'',signalAt=Date.now();
 const {failures,turns}=parseRecords(stdout);
 for(const {issue,thread,deadline,held,review,messages} of threads){
  const waiting=review?unanswered(messages,roleBots,now):[];
  let reason=waiting.length?'접수 안 됨: '+waiting.map(w=>`${w.name} ${w.minutes}분째 답 없음`).join(', '):
   held?null:turnFailure(failures,thread,messages,botIds)??(review?null:classify({issue,messages,now,botIds,owners,lead:cfg.selfUserId}));
  if(!reason)continue;
  const key=thread.channel+'/'+thread.ts,posted=Number(messages.at(-1).ts)*1000;
  const ended=Math.max(0,...turns.filter(t=>t.key===key).map(t=>t.endedAt));
  const status=threadStatus(stdout,key,signalAt);
  if(status==='busy'||ended>now){console.log(`skip running ${issue.identifier}`);continue;}
  if(status==='unknown'){
   // Neither idle nor busy: wait until the thread has been quiet for QUIET_MIN, then report and say so.
   // An unanswered mention is already QUIET_MIN old; later posts by others do not put it off.
   if(!waiting.length&&now-posted<QUIET_MIN*60000){console.log(`skip run-signal-unknown ${issue.identifier}`);continue;}
   reason+=' (run signal unavailable)';
  }
  // A 검수 ticket counts each thread on its own, and a mention that falls due after the last alert is a new stop.
  // A hold that has not run out yet is not. A newly due mention does not wait out DEDUPE_MIN either.
  const stop=review?`${issue.identifier} ${key}`:issue.identifier;
  const alerted=seen[stop]??0;
  const sameStop=Math.max(posted,ended,held?0:deadline??0,...waiting.map(w=>w.due))<=alerted;
  const newlyDue=waiting.some(w=>w.due>alerted);
  flags.push({stop,id:issue.identifier,url:thread.url,reason,at:Math.max(now,posted),deduped:sameStop||(!newlyDue&&now-alerted<DEDUPE_MIN*60000)});
 }
 flags.push(...await mergedFlags(issues,seen,now,{github:readGithub,linear:readLinear}));
 flags.push(...await closeFlags(closeRepos,seen,now,{github:readGithub,linear:readLinear}));
 const fresh=flags.filter(f=>!f.deduped);
 if(dryRun||!fresh.length)return {flags,delivered:null};
 // The DB watch has no merged check, so those lines ring even while it takes over the stalls.
 const stalls=fresh.filter(f=>!f.merged);
 const recorded=recordOld('stall-sweep',stalls.map(f=>({key:f.stop,text:`${f.id} ${f.url} ${f.reason}`})),{now});
 const ringing=recorded?fresh.filter(f=>f.merged):fresh;
 const delivered=ringing.length?await deliver(cfg,now,ringing):null;
 for(const f of fresh)seen[f.stop]=f.at;await atomic(statePath,seen);
 return {flags,delivered};
}

if(import.meta.main??process.argv[1]?.endsWith('stall-sweep.mjs')){
 const r=await sweep({dryRun:process.argv.includes('--dry-run'),closeRepos:cleanupRepos()});
 for(const f of r.flags)console.log(`FLAG ${f.id} ${f.url} ${f.reason}${f.deduped?' (deduped)':''}`);
 console.log(r.delivered?'DELIVERED '+r.delivered.id:'NO_DELIVERY');
}
