// One look at the work DB, started every minute on two machines. The DB decides what stopped and hands each alert to one
// sender (alert_take); this sends it to the lead, and only to the lead. Whom the rule names is written in the line.
import {execFile} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {loadConfig,readJson,writeJson} from './config.mjs';
import {connect,workDb} from './db.mjs';
import {commandSender,idOf,inboxSender,mark} from './send.mjs';
import {mismatches} from './tickets.mjs';

export const OUTAGE_MS=5*60000;
/** The standby sends only what the lead's machine has left unsent for this long. */
export const STANDBY_MS=3*60000;
/** A worker's end and a finished PR check are already told by the completion notices (IYEN-311). These say that nobody went on. */
export const COMPLETION_MS=15*60000;
const COMPLETION=new Set(['run_ended_open','ready_to_merge']);
// alert_take lends for two minutes; the last send starts early enough to end inside them.
const LEND_MS=60000;
export const TICKETS_EVERY_MS=5*60000;
/** A ticket just moved has no work in the DB for a moment, so a difference must last this long. */
export const TICKET_GRACE_MS=10*60000;
const MAX_UNSURE=3,CHUNK=3000,KEEP_MS=14*86400000;

const LABEL={node_silent:'모름',not_handed:'글이 안 들어감',not_started:'시작 안 함',overdue:'기한 지남',overdue_up:'기한 30분 넘김',run_ended_open:'끝났는데 일이 남음',run_handed_open:'넘긴 일이 멈춤',
 run_silent:'신호 끊김',run_no_progress:'진전 없음',service_down:'꺼짐',lease_long:'자리 오래 씀',wait_missing:'없는 것을 기다림',wait_cycle:'서로 기다림',wait_overdue:'오래 기다림',
 ci_stuck:'검사 멈춤',schedule_missed:'예약 안 돎',schedule_failed:'예약 실패',effect_unknown:'보냈는지 모름',effect_failed:'못 보냄',decision_not_sent:'여쭌 글 없음',
 decision_unapplied:'답 적용 안 됨',ticket_without_next:'다음 담당 없음',ready_to_merge:'병합 기다림',record_conflict:'기록 어긋남',record_invalid:'기록 틀림',record_parked:'기록 기다림',record_gap:'기록 빈틈',key_clash:'키 겹침',ticket_db:'티켓과 DB가 다름'};
const HEAD='[감시] 이연이가 볼 것\n작업 상태 표에서 잡았어요. 같은 멈춤은 다시 알리지 않아요.\n';
const TICKET_HEAD='[감시] 이연이가 볼 것\nLinear 티켓과 작업 DB를 대조했어요. 같은 어긋남은 다시 알리지 않아요.\n';
// Titles come from the DB; none may become a mention or a second line.
const clean=text=>String(text).replace(/[\r\n]+/g,' ').replace(/</g,'‹').replace(/>/g,'›');
// After a restore the DB may give an old number to a new alert, so the time belongs to the key.
export const alertKey=a=>a.id+'-'+Math.floor(a.raised_at.getTime()/1000).toString(36);
export const line=a=>`- [${LABEL[a.rule]??a.rule}] ${clean(a.message)}${a.message.includes(a.subject)?'':' · '+clean(a.subject)}${['iyen','owner'].includes(a.notify)?'':' · 담당 '+a.notify} ${mark(alertKey(a))}`;

const readyAt=a=>a.raised_at.getTime()+(COMPLETION.has(a.rule)?COMPLETION_MS:0);
export function ready(a,role){
 return !a.unknown&&!a.leased&&a.now.getTime()>=readyAt(a)+(role==='standby'?STANDBY_MS:0);
}

function chunks(alerts){
 const out=[];let size=Infinity;
 for(const a of alerts){
  const length=line(a).length+1;
  if(size+length>CHUNK){out.push([]);size=0;}
  out.at(-1).push(a);size+=length;
 }
 return out;
}

/** Sends once per id. The state is written before the send, so a run that died half way is known on the next one. */
async function sendOnce({state,save,sender,now},id,text,keys=[],alerts){
 const before=state.sent[id];
 if(before?.ref)return before.ref;
 // A command that posts and then hangs must not post every other minute for good.
 if(before?.tries>=MAX_UNSURE)return 'unconfirmed:'+id;
 state.sent[id]={at:new Date(now).toISOString(),tries:(before?.tries??0)+1,keys};save();
 try{state.sent[id].ref=await sender.send({id,text,alerts});}
 catch(e){if(!e.unsure)delete state.sent[id];save();throw e;}
 save();
 return state.sent[id].ref;
}

/** False when a send failed. */
async function deliver(ctx,db){
 const {cfg,state,save,sender,log}=ctx,me='watch:'+cfg.node;
 const open=await db.pending(),byId=new Map(open.map(a=>[a.id,a]));
 if(!open.some(a=>ready(a,cfg.role)))return true;
 const takenAt=Date.now(),taken=(await db.take(me)).map(id=>byId.get(id)).filter(a=>a&&ready(a,cfg.role));
 const settle=async(a,ref)=>{
  state.told[alertKey(a)]={at:new Date(ctx.now).toISOString(),ref};
  if(a.rule==='overdue')state.told[a.subject+' '+a.episode]=state.told[alertKey(a)];
  save();
  const result=await db.sent(a.id,me,ref);
  if(result!=='ok')log(`alert ${a.id} ${result}`);
 };
 // Taken before and never confirmed: the text may be with the lead already. Of its own takes this machine knows which it tried to send.
 const tried=new Set(Object.values(state.sent).flatMap(s=>s.keys??[])),isUnsure=a=>a.send_by&&(a.send_by!==me||tried.has(alertKey(a)));
 const found=taken.length?await sender.find(taken.map(alertKey)):new Map();
 const fresh=[];
 for(const a of taken){
  const ref=state.told[alertKey(a)]?.ref??found.get(alertKey(a))??(a.rule==='overdue'?state.told[a.subject+' '+a.episode]?.ref:undefined)??a.told_ref;
  if(ref)await settle(a,ref);else fresh.push(a);
 }
 let ok=true;
 for(const group of chunks(fresh)){
  if(Date.now()-takenAt>LEND_MS){log('lease_nearly_over, rest next time');break;}
  const again=group.some(isUnsure)?'앞서 보내다 끊긴 알림이 섞여 있어 두 번 보일 수 있어요.\n':'';
  let refs;
  const send=async()=>{
   // Inbox DB wakes and the watch share a short local lock. Recheck after acquiring it, before publishing.
   const known=await sender.find(group.map(alertKey)),unsent=group.filter(a=>!known.has(alertKey(a)));
   if(unsent.length){
    const keys=unsent.map(alertKey),ref=await sendOnce(ctx,idOf(keys),HEAD+again+unsent.map(line).join('\n'),keys,unsent.map(({rule,subject})=>({rule,subject})));
    for(const key of keys)known.set(key,ref);
   }
   return known;
  };
  try{refs=await (sender.exclusive?sender.exclusive(send):send());}
  catch(e){log(e.message);ok=false;continue;}
  for(const a of group)await settle(a,refs.get(alertKey(a)));
 }
 return ok;
}

/** False when a send failed. A Linear that cannot be read changes nothing: no ticket is new and none is over. */
async function checkTickets(ctx,db,load){
 const {cfg,state,save,now,log}=ctx;
 if(now-Date.parse(state.ticketsAt)<TICKETS_EVERY_MS)return true;
 state.ticketsAt=new Date(now).toISOString();
 let issues;
 try{issues=await load();}catch(e){log('linear_unreadable '+e.message);return true;}
 const found=new Map(mismatches(issues,await db.ticketWork(),now).map(m=>[m.ticket,m]));
 const at=new Date(now).toISOString(),book=state.tickets??={},history=state.ticketLog??=[];
 for(const [ticket,entry] of Object.entries(book))if(found.get(ticket)?.episode!==entry.episode){
  for(const h of history)if(h.subject===ticket)h.cleared_at??=at;
  delete book[ticket];
 }
 state.ticketLog=history.filter(h=>!h.cleared_at||now-Date.parse(h.cleared_at)<=KEEP_MS);
 const due=[];
 for(const {ticket,episode,message} of found.values()){
  const entry=book[ticket]??={episode,since:at};
  if(entry.told||now-Date.parse(entry.since)<TICKET_GRACE_MS)continue;
  due.push({id:'T-'+ticket,rule:'ticket_db',subject:ticket,ticket,notify:'iyen',message,raised_at:new Date(entry.since)});
 }
 save();
 if(cfg.mode!=='on'){for(const a of due)log('shadow '+a.message);return true;}
 let ok=true;
 for(const group of chunks(due)){
  const keys=group.map(alertKey);
  let ref;
  try{ref=await sendOnce(ctx,idOf(keys),TICKET_HEAD+group.map(line).join('\n'),keys);}
  catch(e){log(e.message);ok=false;continue;}
  for(const a of group){
   book[a.subject].told={at,ref};
   state.ticketLog.push({id:alertKey(a),rule:a.rule,subject:a.subject,ticket:a.ticket,message:a.message,raised_at:a.raised_at.toISOString(),delivered_at:at,cleared_at:null});
  }
  save();
 }
 return ok;
}

/** workd knows what was finished here while the DB was away. Without its answer, or with an empty one, the last copy from the DB is used. */
export function mineFrom(bin=process.env.WORK_BIN||'work'){
 return who=>new Promise(resolve=>execFile(bin,['mine','--who',who],{timeout:5000,killSignal:'SIGKILL'},(error,stdout)=>{
  try{const r=JSON.parse(stdout),rows=Array.isArray(r)?r:Array.isArray(r.items)?r.items:null;resolve(!error&&rows?.length&&rows.every(x=>typeof x?.ob_id==='string')?new Set(rows.map(x=>x.ob_id)):null);}catch{resolve(null);}
 }));
}

async function outage(ctx,error){
 const {cfg,state,save,now,log,mine}=ctx;
 state.downSince??=new Date(now).toISOString();
 log('db_unreachable '+(error.code??error.message));
 // The lead's machine speaks for an outage. If only the standby is cut off, the DB reports that node as silent.
 if(cfg.mode!=='on'||cfg.role!=='lead')return;
 const failed=e=>log(e.message);
 if(!state.downTold&&now-Date.parse(state.downSince)>=OUTAGE_MS){
  await sendOnce(ctx,'db-down-'+Date.parse(state.downSince),'[감시] 5분 넘게 작업 DB에 닿지 않아요 ('+clean(error.code??error.message)+').\n병합·배포와 새 일 잡기는 멈춰 있어요. 글 수신과 답, 이미 잡은 일은 그대로예요. 다른 기기의 일은 지금 모르고, 이 기기에 받아 둔 기한은 계속 알려요.')
   .then(()=>{state.downTold=true;save();},failed);
 }
 const due=state.deadlines.filter(d=>Date.parse(d.due_at)<now&&!d.told&&!state.told[d.ob_id+' '+d.episode]);
 const open=new Map();for(const who of new Set(due.map(d=>d.who)))open.set(who,await mine(who));
 for(const d of due){
  if(open.get(d.who)&&!open.get(d.who).has(d.ob_id))continue;
  const key=d.ob_id+' '+d.episode;
  await sendOnce(ctx,idOf([key]),HEAD+`- [기한 지남] ${clean(d.who)} 기한 지남: ${clean(d.title)} · ${clean(d.ob_id)}\nDB가 끊겨 이 기기에 받아 둔 기한으로 알려요.`)
   .then(ref=>{state.told[key]={at:new Date(now).toISOString(),ref};save();},failed);
 }
}

/**
 * open() gives {query,end}. Only a DB that cannot be asked counts as an outage; a failed send does not.
 * tickets() gives the Linear tickets that are not over. Only the lead's machine, which can read Linear, compares them.
 */
export async function tick({cfg,open,sender,tickets,now=Date.now(),dbNow,mine=mineFrom(),log=text=>console.log(new Date(now).toISOString()+' '+text)}){
 if(cfg.mode==='off'){
  // Days in a row are counted from here, so turning it off ends the row.
  const {onSince,...rest}=readJson(cfg.stateFile,{});if(onSince)writeJson(cfg.stateFile,rest);
  return;
 }
 if(!cfg.node)throw new Error('watch_node_required');
 const state={sent:{},told:{},deadlines:[],...readJson(cfg.stateFile,{})},save=()=>writeJson(cfg.stateFile,state);
 for(const book of [state.sent,state.told])for(const [key,{at}] of Object.entries(book))if(now-Date.parse(at)>KEEP_MS)delete book[key];
 if(cfg.mode==='on')state.onSince??=new Date(now).toISOString();else delete state.onSince;
 const ctx={cfg,state,save,sender,now,mine,log};
 let conn;
 try{
  let db;
  try{
   conn=await open();db=workDb(conn.query,{now:dbNow});
   await db.watch();state.deadlines=await db.deadlines(cfg.node);
  }catch(e){await outage(ctx,e);return;}
  delete state.downSince;delete state.downTold;save();
  // The old watches stay quiet on this time, so it stops as well while nothing can be sent.
  let ok=cfg.mode!=='on'||await deliver(ctx,db);
  if(tickets&&cfg.role==='lead')ok=await checkTickets(ctx,db,tickets)&&ok;
  if(ok)state.lastOkAt=new Date(now).toISOString();
 }finally{save();await conn?.end();}
}

export const senderOf=cfg=>cfg.send?commandSender(cfg.send):inboxSender();

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const cfg=loadConfig();
  // The same list the ticket sweep reads. Loaded only when asked for, so a machine without Linear needs none of it.
  const tickets=async()=>(await import('../stall-sweep.mjs')).linearIssues();
  await tick({cfg,tickets,open:()=>connect(cfg.db),sender:cfg.mode==='on'?await senderOf(cfg):null});
 }catch(e){console.error(new Date().toISOString()+' '+(e instanceof SyntaxError?'invalid_json':e.message));process.exitCode=1;}
}
