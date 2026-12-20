import {enqueue} from './inbox.mjs';
// Ticket stall sweep (launchd, every 30 min, no LLM): open Linear IYEN tickets whose Slack thread stopped without a
// next owner become ONE "[STALL] ..." inbox event per sweep, which slack-service hands to the lead like any event.
// A ticket carrying the Linear `결정 대기` label waits on the owner and is skipped (contract v1, linear-decisions.mjs).
// node stall-sweep.mjs [--dry-run]
import {selectedConfigPath,config,secret,api,atomic,json} from './slack-common.mjs';
import {isWaiting,readGql,WAIT_LABEL_ID} from './linear-decisions.mjs';

import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execFileP=promisify(execFile);

export const QUIET_MIN=30,DEDUPE_MIN=60;
const ACTIVE_STATES=new Set(['To Do','In Progress','In Review']);

export function holdDeadline(description){
 const key='stall-hold-until:';
 const fields=(description??'').split(/\r?\n/).map(line=>line.trim()).filter(line=>line.startsWith(key));
 if(fields.length!==1)return null;
 const value=fields[0].slice(key.length).trim();
 const match=/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
 if(!match)return null;
 // Date.parse can roll impossible calendar dates into the following month.
 const calendarDay=new Date(`${match[1]}T00:00:00Z`);
 if(!Number.isFinite(calendarDay.getTime())||calendarDay.toISOString().slice(0,10)!==match[1])return null;
 const deadline=Date.parse(value);
 return Number.isFinite(deadline)?deadline:null;
}

export function threadOf(issue){
 const urls=[...(issue.attachments?.nodes??[]).map(a=>a.url),issue.description??''];
 for(const u of urls){const m=/slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(u??'');if(m)return {channel:m[1],ts:m[2]+'.'+m[3],url:`https://iyen.slack.com/archives/${m[1]}/p${m[2]}${m[3]}`};}
 return null;
}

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
 if(quiet>=QUIET_MIN&&ACTIVE_STATES.has(issue.state?.name)&&issue.assignee&&!etaRunning(messages,now)&&!heldByBot(messages,botIds,lead))
  return `no message for ${quiet} min while ${issue.state.name}`;
 return null;
}

// A role bridge that could not start a turn logs {to:'iyen',kind:'turn_failed',key:'CH/TS',mention,reason} to
// oracle-1 ~/roles/metrics/alerts.jsonl (IYEN-103). It counts while no bot has replied in the thread since that mention.
function turnFailure(records,thread,messages,botIds){
 const key=thread.channel+'/'+thread.ts;
 const hit=records.filter(r=>r.to==='iyen'&&r.kind==='turn_failed'&&r.key===key&&messages.some(m=>m.ts===r.mention))
  .filter(r=>!messages.some(m=>Number(m.ts)>Number(r.mention)&&(botIds.has(m.user)||(m.bot_id&&!m.user))));
 return hit.at(-1)?.reason??null;
}

async function turnFailedRecords(){
 let out;
 try{({stdout:out}=await execFileP('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=8','oracle-1','tail -n 500 ~/roles/metrics/alerts.jsonl 2>/dev/null'],{timeout:20000}));}
 catch(e){console.error('turn_failed lookup failed:',(e.stderr||e.message||'').trim());return [];}
 return out.split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(r=>r?.kind==='turn_failed');
}

export function stallLine(flags){
 return '[STALL] '+flags.map(f=>`${f.id} ${f.url} ${f.reason}`).join(' | ');
}

// A failed or partial page throws, so the sweep delivers nothing instead of judging an incomplete list.
async function linearIssues(){
 const d=await readGql('{issues(first:100,filter:{team:{key:{eq:"IYEN"}},state:{type:{nin:["completed","canceled"]}}}){pageInfo{hasNextPage} nodes{identifier state{name} assignee{name} labels{nodes{id}} attachments{nodes{url}} description}}}');
 if(d.issues.pageInfo.hasNextPage)throw new Error('linear_lookup_incomplete:stall');
 return d.issues.nodes;
}

export async function sweep({dryRun=false,now=Date.now(),loadIssues=linearIssues,loadFailures=turnFailedRecords}={}){
 const cfg=await config();const token=await secret(cfg,'CHANNELS_SLACK_USER_TOKEN_464A71ABD30087B4');
 const botIds=new Set(cfg.trustedBotUserIds??[]);const owners=new Set([...botIds,cfg.selfUserId,...(cfg.ownerUserIds??[])]);
 const statePath=cfg.stateDir+'/stall-sweep.json';const seen=await json(statePath,{});
 const flags=[];
 const failures=await loadFailures();
 for(const issue of await loadIssues()){
  if(isWaiting(issue)){console.log(`skip owner-wait ${issue.identifier} (label ${WAIT_LABEL_ID.slice(0,8)})`);continue;}
  const deadline=holdDeadline(issue.description);
  if(deadline!==null&&now<deadline){
   console.log(`skip stall-hold ${issue.identifier} at ${new Date(now).toISOString()} until ${new Date(deadline).toISOString()}`);
   continue;
  }
  const thread=threadOf(issue);if(!thread)continue;
  const r=await api(token,'conversations.replies',{channel:thread.channel,ts:thread.ts,limit:'200'});
  const messages=r.messages??[];
  const reason=turnFailure(failures,thread,messages,botIds)??classify({issue,messages,now,botIds,owners,lead:cfg.selfUserId});
  if(!reason)continue;
  const flag={id:issue.identifier,url:thread.url,reason,deduped:now-(seen[issue.identifier]??0)<DEDUPE_MIN*60000};
  flags.push(flag);
 }
 const fresh=flags.filter(f=>!f.deduped);
 if(dryRun||!fresh.length)return {flags,delivered:null};
 const id='stall-'+now;const text=stallLine(fresh);
 const entry={id,source:'dori-watch',owner:true,status:'pending',ts:String(now/1000),receivedAt:new Date(now).toISOString(),text};
 if(cfg.dispatch==='external')enqueue({...entry,source:'stall',config:selectedConfigPath()});else await atomic(cfg.stateDir+'/inbox/'+id+'.json',entry);
 for(const f of fresh)seen[f.id]=now;await atomic(statePath,seen);
 return {flags,delivered:{id,text}};
}

if(import.meta.main??process.argv[1]?.endsWith('stall-sweep.mjs')){
 const r=await sweep({dryRun:process.argv.includes('--dry-run')});
 for(const f of r.flags)console.log(`FLAG ${f.id} ${f.url} ${f.reason}${f.deduped?' (deduped)':''}`);
 console.log(r.delivered?'DELIVERED '+r.delivered.id:'NO_DELIVERY');
}
