#!/usr/bin/env node
// Read-only reconciliation. Inbox delivery stamps are not proof of a human response.
import {readFileSync,readdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';

const KST=9*60*60*1000;
const ms=value=>typeof value==='string'?Date.parse(value):NaN;
export function kstWindow(day){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw new Error('day must be YYYY-MM-DD (KST)');
 const start=Date.parse(day+'T00:00:00+09:00');
 if(!Number.isFinite(start)||new Date(start+KST).toISOString().slice(0,10)!==day)throw new Error('invalid KST day');
 return {start,end:start+86400000};
}
export function eventLink(e){
 if(typeof e.permalink==='string'&&/^https:\/\//.test(e.permalink))return e.permalink;
 if(['slack','slack-dat'].includes(e.source)&&/^[A-Z0-9]+$/.test(e.channel??'')&&/^\d+\.\d+$/.test(e.ts??e.id??''))
  return `https://slack.com/archives/${e.channel}/p${(e.ts??e.id).replace('.','')}`;
 return null;
}
const posted=e=>{
 if(['slack','slack-dat'].includes(e.source)&&/^\d+\.\d+$/.test(e.ts??''))return new Date(Number(e.ts)*1000).toISOString();
 if(e.source==='telegram'&&e.sentAt)return typeof e.sentAt==='number'?new Date(e.sentAt).toISOString():e.sentAt;
 return e.postedAt??e.at;
};
const identity=e=>`${e.source}-${e.id}`;
const ref=e=>({eventId:identity(e),source:e.source,user:e.user??null,link:eventLink(e)});
const result=(items,status='observed')=>({status,count:items.length,items});

/** evidence: independently retained action records, not classifier guesses.
 * expected:[{eventId,dueAt,link}], deliveries:[{eventId,at,actionId,link}],
 * responses:[{eventId,at,actionId,link}]. coverage:{expected:true,deliveries:true,responses:true}
 * Coverage is an explicit operator attestation of complete archives, never inferred.
 */
export function auditWorkWake({events,day,config={},evidence={},now=Date.now()}){
 const {start,end}=kstWindow(day),inside=t=>ms(t)>=start&&ms(t)<end;
 const all=new Map(),invalid=[];
 for(const e of events){
  if(!e||typeof e.source!=='string'||typeof e.id!=='string'){invalid.push({error:'invalid_identity'});continue;}
  const key=identity(e);all.set(key,[...(all.get(key)??[]),e]);
 }
 const rows=[...all.values()].map(es=>es[0]).filter(e=>inside(e.receivedAt??e.at));
 const bots=new Set(config.workWake?.botUserIds??[]);
 const recorded=e=>e.wakeGate?.verdict==='record';
 const held=e=>e.wakeGate?.verdict==='hold'||Number.isFinite(ms(e.wakeGate?.until));
 const delivered=e=>Number.isFinite(ms(e.wakeGate?.deliveredAt));
 const groups={outage:{},rollback:{}};
 for(const e of rows){
  const reason=e.wakeGate?.reason??'';
  const group=reason==='disabled'?'rollback':/^(db_unavailable|node_silent|invalid_snapshot|.*timeout.*|.*stale.*)$/.test(reason)?'outage':null;
  if(group)(groups[group][reason]??=[]).push(ref(e));
 }
 const deliveries=(evidence.deliveries??[]).filter(a=>typeof a.actionId==='string'&&a.actionId&&Number.isFinite(ms(a.at)));
 const responses=(evidence.responses??[]).filter(a=>typeof a.actionId==='string'&&a.actionId&&Number.isFinite(ms(a.at)));
 const expected=(evidence.expected??[]).filter(a=>inside(a.dueAt)&&ms(a.dueAt)<=now);
 const coverage=evidence.coverage??{};
 const missing=expected.filter(a=>!deliveries.some(d=>d.eventId===a.eventId&&ms(d.at)<=now));
 const duplicate=[];
 for(const [key,es] of all){
  if(es.length>1&&es.some(e=>inside(e.receivedAt??e.at)))duplicate.push({...ref(es[0]),kind:'repeated_input_identity',copies:es.length});
  const actions=deliveries.filter(a=>a.eventId===key&&ms(a.at)<=now);
  const ids=new Set(actions.map(a=>a.actionId));
  if(ids.size>1&&rows.some(e=>identity(e)===key))duplicate.push({...ref(es[0]),kind:'multiple_delivery_actions',actionIds:[...ids]});
 }
 const actionTypes=new Set(['response','merge','ticket_transition','lane_instruction','owner_report']);
 const actions=(evidence.actions??[]).filter(a=>actionTypes.has(a.type)&&a.actionId&&Number.isFinite(ms(a.at))&&ms(a.at)<=now);
 const wakes=(evidence.wakes??[]).filter(a=>['db','mention'].includes(a.kind)&&a.actionId&&Number.isFinite(ms(a.at))&&ms(a.at)<=now);
 const missed=[],missUnverified=[];
 for(const e of rows.filter(held)){
  const postedAt=ms(posted(e));
  const related=actions.filter(a=>a.eventId===identity(e)&&ms(a.at)>=postedAt);
  const cutoff=postedAt+600000;
  if(coverage.actions!==true||coverage.wakes!==true||!Number.isFinite(cutoff)||now<cutoff){missUnverified.push(ref(e));continue;}
  if(!related.length)continue;
  const keys=[...(e.workKeys??[]),...(e.channel&&e.threadTs?[`thread:${e.channel}/${e.threadTs}`]:[])];
  const workKeys=[...new Set([...keys,...related.flatMap(a=>a.workKeys??[])])];
  if(!workKeys.length){missUnverified.push(ref(e));continue;}
  const awakened=wakes.some(w=>ms(w.at)>=postedAt&&ms(w.at)<=cutoff&&(w.workKeys??[]).some(k=>workKeys.includes(k)));
  if(!awakened)missed.push({...ref(e),actionIds:related.map(a=>a.actionId),workKeys});
 }
 const responseStats=cohort=>{
  const samples=[],unanswered=[];
  let invalidTime=false;
  for(const e of cohort){
   if(!Number.isFinite(ms(e.at))){invalidTime=true;continue;}
   const first=responses.filter(a=>a.eventId===identity(e)&&ms(a.at)>=ms(e.at)&&ms(a.at)<=now).sort((a,b)=>ms(a.at)-ms(b.at))[0];
   if(first)samples.push({eventId:identity(e),ms:ms(first.at)-ms(e.at),actionId:first.actionId});
   else unanswered.push({...ref(e),waitingMs:Math.max(0,now-ms(e.at))});
  }
  const sorted=samples.map(s=>s.ms).sort((a,b)=>a-b);
  const verified=coverage.responses===true&&!invalidTime&&sorted.length>0;
  return {status:verified?'observed_action_evidence':'unverified',cohortCount:cohort.length,sampleCount:samples.length,
   medianMs:verified?(sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2:null,samples,unanswered};
 };
 const postedRows=[...all.values()].map(es=>({...es[0],at:posted(es[0])})).filter(e=>inside(e.at));
 const firstResponse={
  owner:responseStats(postedRows.filter(e=>['slack','slack-dat'].includes(e.source)?e.principal===true:e.owner===true)), 
  calledBot:responseStats(postedRows.filter(e=>bots.has(e.user)&&e.owner!==true&&e.class!=='owner'&&['slack','slack-dat'].includes(e.source)&&(e.mention===true||e.wakeGate?.reason==='called'))),
 };
 // Empty tool calls must be an explicit observation from the pinned leadwake.py rule.
 const turns=(evidence.turns??[]).filter(t=>inside(t.at));
 const validTurns=turns.filter(t=>t.eventId&&t.turnId&&t.wakeActionId&&Array.isArray(t.executionToolCalls));
 const turnIds=new Set(validTurns.map(t=>t.turnId));
 const turnVerified=coverage.turns===true&&!(evidence.turns??[]).some(t=>!Number.isFinite(ms(t.at)))&&typeof evidence.ruleVersion==='string'&&evidence.ruleVersion.length>0&&validTurns.length===turns.length&&turnIds.size===turns.length&&turns.length>0;
 const noExecution=validTurns.filter(t=>t.executionToolCalls.length===0);
 const byKind={};
 for(const t of validTurns)(byKind[t.messageKind??'unknown']??=[]).push(t);
 const wakeRatio={status:turnVerified?'observed_action_evidence':'unverified',
  value:turnVerified?noExecution.length/validTurns.length:null,numerator:turnVerified?noExecution.length:null,denominator:turnVerified?validTurns.length:null,
  byKind:Object.fromEntries(Object.entries(byKind).map(([kind,ts])=>[kind,{denominator:ts.length,numerator:ts.filter(t=>t.executionToolCalls.length===0).length}])),
  definition:'turns with zero leadwake.py execution-tool calls / all turns corresponding to lead-waking messages',ruleVersion:evidence.ruleVersion??null};
 return {
  day,timezone:'Asia/Seoul',window:{start:new Date(start).toISOString(),end:new Date(end).toISOString()},completeDay:now>=end,
  mode:config.workWake?.mode??'off',cohort:'receivedAt (fallback at); unique source/id; current persisted state, not transition history',
  counts:{
   bot:result(rows.filter(e=>['slack','slack-dat'].includes(e.source)&&bots.has(e.user)).map(ref)),
   immediate:result(rows.filter(e=>e.wakeGate?.verdict==='wake'&&!held(e)).map(ref)),
   held:result(rows.filter(held).map(ref)),
   delivered:result(rows.filter(delivered).map(e=>({...ref(e),at:e.wakeGate.deliveredAt}))),
   recorded:result(rows.filter(recorded).map(ref)),
   pending:result(rows.filter(e=>!delivered(e)&&!e.duplicateOf&&!recorded(e)).map(ref),'unverified_delivery_stamp_absent'),
   missed:{status:coverage.actions===true&&coverage.wakes===true&&!missUnverified.length?'observed_action_evidence':'unverified',count:coverage.actions===true&&coverage.wakes===true&&!missUnverified.length?missed.length:null,items:missed,unverified:missUnverified},
   missing:coverage.expected===true&&coverage.deliveries===true?result(missing,'verified_against_supplied_action_archive'):{status:'unverified',count:null,items:[],reason:'complete expected and delivery action evidence required'},
   duplicate:result(duplicate,coverage.deliveries===true?'observed_with_delivery_coverage':'partial_input_only'),
  },
  overdueHolds:rows.filter(e=>held(e)&&!delivered(e)&&ms(e.wakeGate.until)<=now).map(ref),
  unclassified:rows.filter(e=>!e.wakeGate).map(ref),groups,invalid,
  firstResponse,wakeRatio,
  evidenceRules:{ruleVersion:evidence.ruleVersion??null,coverage,firstResponseCohort:'posted at, owner and calledBot separately'}, 
  limitations:['Snapshot reflects current files, not historical end-of-day state. Missing/expired files require an independent source archive.','Original text is neither classified again nor copied into reports. No action evidence means no claim of zero misses or successful effect.'],
 };
}

export function readAuditInbox(dir){
 return readdirSync(dir).filter(n=>n.endsWith('.json')&&!['active-event.json','dispatcher-health.json'].includes(n)).sort().map(name=>{
  const e=JSON.parse(readFileSync(join(dir,name),'utf8'));
  if(!e?.source||!e?.id)throw new Error(`not an inbox event: ${name}`);
  return e;
 });
}
export function main(args=process.argv.slice(2)){
 const opts={};
 for(let i=0;i<args.length;i+=2){
  if(!['--inbox','--day','--config','--evidence','--now'].includes(args[i])||!args[i+1]||args[i+1].startsWith('--')||opts[args[i]])throw new Error('usage: --inbox DIR --day YYYY-MM-DD --config FILE [--evidence FILE] [--now ISO]');
  opts[args[i]]=args[i+1];
 }
 for(const required of ['--inbox','--day','--config'])if(!opts[required])throw new Error(`required: ${required}`);
 const json=p=>JSON.parse(readFileSync(p,'utf8'));
 const now=opts['--now']?ms(opts['--now']):Date.now();
 if(!Number.isFinite(now))throw new Error('invalid --now');
 const report=auditWorkWake({events:readAuditInbox(opts['--inbox']),day:opts['--day'],config:json(opts['--config']),evidence:opts['--evidence']?json(opts['--evidence']):{},now});
 process.stdout.write(JSON.stringify(report,null,2)+'\n');
 return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{main();}catch(e){process.stderr.write(`work-wake-audit: ${e.message}\n`);process.exitCode=1;}
}
