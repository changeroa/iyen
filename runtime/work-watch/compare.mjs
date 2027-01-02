// Once a day: what the old watches found next to what the new one raised. The lead judges each finding only the old ones
// had; the old watches may go after seven days in a row without a real one.
// node compare.mjs daily | judge <YYYY-MM-DD> <key> real|false --why TEXT | week
import {code} from '../home.mjs';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {ROLES} from '../roles.mjs';
import {loadConfig,readJson,writeJson} from './config.mjs';
import {connect,workDb} from './db.mjs';

const DAY=86400000,NEAR=2*3600000,DAYS=7;
// Days are the owner's (Seoul), whatever the machine's zone.
const dayOf=ms=>new Date(ms+9*3600000).toISOString().slice(0,10);
const startOf=day=>Date.parse(day+'T00:00:00+09:00');
const ROLE=new RegExp(`^[A-Z_]+ (${ROLES.join('|')}) `);

/** Tickets and Slack times a text names. A permalink writes 1700000000.000100 as p1700000000000100. */
export function refs(...texts){
 const text=texts.filter(Boolean).join(' '),found=new Set(text.match(/\b[A-Z]{2,}-\d+\b/g)??[]);
 for(const [,a,b] of text.matchAll(/(?<!\d)p?(\d{10})\.?(\d{6})(?!\d)/g))found.add(a+'.'+b);
 return found;
}

// Bookkeeping about records and sends is not a stop, so it cannot stand for one the old watch found.
const STOP=a=>a.delivered_at&&!/^(record_|key_clash$|effect_)/.test(a.rule);

/** Pairs each old finding with the sent alerts about the same ticket, thread or stuck role that were open around it. */
export function compare(old,alerts){
 const known=alerts.map(a=>({...a,refs:refs(a.subject,a.message,a.ob_id,a.ticket,a.source_ref,a.report_to)})),used=new Set(),both=[],oldOnly=[];
 for(const o of old){
  const at=Date.parse(o.at),mine=refs(o.key,o.text),role=ROLE.exec(o.text)?.[1];
  const pairs=known.filter(a=>STOP(a)&&at>=a.raised_at.getTime()-NEAR&&at<=(a.cleared_at?.getTime()??Infinity)+NEAR&&
   ([...mine].some(r=>a.refs.has(r))||(role&&['not_handed','not_started'].includes(a.rule)&&a.subject.split(':')[0]===role)));
  // The old watch reports one stop once, but a ticket can stop twice in a day; the time keeps the two apart.
  const f={key:o.source+':'+o.key+'@'+new Date(at+9*3600000).toISOString().slice(11,16),at:o.at,text:o.text};
  for(const a of pairs)used.add(a.id);
  if(pairs.length)both.push({...f,alerts:pairs.map(a=>a.id)});else oldOnly.push(f);
 }
 return {both,oldOnly,newOnly:alerts.filter(a=>!used.has(a.id)).map(a=>({id:a.id,rule:a.rule,subject:a.subject,at:a.raised_at.toISOString(),sent:a.delivered_at!==null}))};
}

const fileOf=(cfg,day)=>join(cfg.diffDir,day+'.json');
const oldFindings=cfg=>{
 let text;try{text=readFileSync(cfg.oldFile,'utf8');}catch(e){if(e.code==='ENOENT')return [];throw e;}
 return text.split('\n').filter(Boolean).flatMap(l=>{try{return [JSON.parse(l)];}catch{return [];}});
};

// What the Linear comparison told is not in the DB's alerts; the watch keeps it in its state file.
const ticketAlerts=(log,from,to)=>log.map(a=>({...a,raised_at:new Date(a.raised_at),delivered_at:new Date(a.delivered_at),cleared_at:a.cleared_at&&new Date(a.cleared_at)}))
 .filter(a=>a.raised_at<to&&(a.cleared_at??Infinity)>from);

/** Writes every finished day of the last week that has no file yet, so a day the DB was away is made up for. */
export async function daily({cfg,db,sender,now=Date.now()}){
 const {onSince,ticketLog=[]}=readJson(cfg.stateFile,{}),written=[];
 if(cfg.mode!=='on'||!onSince)return written;
 const old=oldFindings(cfg);
 for(let i=DAYS;i>=1;i--){
  const day=dayOf(now-i*DAY),from=startOf(day),to=from+DAY;
  if(to<=Date.parse(onSince)||readJson(fileOf(cfg,day),null))continue;
  const span=[new Date(from-NEAR),new Date(to+NEAR)];
  const result=compare(old.filter(o=>Date.parse(o.at)>=from&&Date.parse(o.at)<to),[...await db.history(...span),...ticketAlerts(ticketLog,...span)]);
  // A day counts only when the new watch was on for all of it.
  writeJson(fileOf(cfg,day),{day,full:Date.parse(onSince)<=from,...result});
  written.push(day);
  if(result.oldOnly.length)await sender.send({id:'watch-diff-'+day,text:`[감시 대조 ${day}] 옛 감시만 잡은 것 ${result.oldOnly.length}건이에요. 하나씩 진짜 멈춤인지 봐 주세요 (둘 다 ${result.both.length}, 새 감시만 ${result.newOnly.length}).\n`+
   result.oldOnly.map(f=>`- ${f.key} · ${f.text}`).join('\n').slice(0,6000)+`\n판정: node ${code}/runtime/work-watch/compare.mjs judge ${day} '<키>' real|false --why "까닭"`});
 }
 return written;
}

export function judge({cfg,day,key,verdict,why,now=Date.now()}){
 if(!/^\d{4}-\d\d-\d\d$/.test(day??'')||!['real','false'].includes(verdict)||!why?.trim())throw new Error('usage: judge <YYYY-MM-DD> <key> real|false --why TEXT');
 const file=fileOf(cfg,day),report=readJson(file,null),finding=report?.oldOnly.find(f=>f.key===key);
 if(!finding)throw new Error('no_such_finding');
 Object.assign(finding,{verdict,why,judgedAt:new Date(now).toISOString()});
 writeJson(file,report);
}

/** clean: whole days in a row, up to yesterday, on which every old-only finding was judged and none was real. */
export function week(cfg,now=Date.now()){
 let names;try{names=readdirSync(cfg.diffDir);}catch(e){if(e.code!=='ENOENT')throw e;names=[];}
 const {onSince}=readJson(cfg.stateFile,{}),reports=new Map(names.filter(n=>/^\d{4}-\d\d-\d\d\.json$/.test(n)).map(n=>[n.slice(0,10),readJson(join(cfg.diffDir,n))]));
 const days=[];
 for(let i=1;;i++){
  const day=dayOf(now-i*DAY),r=reports.get(day);
  if(!r?.full||!(startOf(day)>=Date.parse(onSince)))break;
  const real=r.oldOnly.filter(f=>f.verdict==='real').length,unjudged=r.oldOnly.filter(f=>!f.verdict).length;
  days.push({day,oldOnly:r.oldOnly.length,real,unjudged});
 }
 const stop=days.findIndex(d=>d.real||d.unjudged),clean=stop<0?days.length:stop;
 return {clean,passed:clean>=DAYS,days};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [command,...args]=process.argv.slice(2);let conn;
 try{
  const cfg=loadConfig();
  if(command==='daily'){
   if(cfg.mode==='on'){
    const {senderOf}=await import('./watch.mjs');
    conn=await connect(cfg.db);console.log('WROTE '+((await daily({cfg,db:workDb(conn.query),sender:await senderOf(cfg)})).join(' ')||'nothing'));
   }
  }else if(command==='judge'){
   const [day,key,verdict]=args,i=args.indexOf('--why');
   judge({cfg,day,key,verdict,why:i<0?'':args[i+1]});console.log('JUDGED '+key);
  }else if(command==='week')console.log(JSON.stringify(week(cfg),null,1));
  else throw new Error('usage: compare.mjs daily | judge <YYYY-MM-DD> <key> real|false --why TEXT | week');
 }catch(e){console.error(e.message);process.exitCode=1;}finally{await conn?.end();}
}
