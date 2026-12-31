// Moves what is open in the old books (worklog.jsonl and the lead's alarms) into the work DB, through the work command.
// node migrate.mjs plan > draft.json    then the lead fills in holder and due
// node migrate.mjs apply draft.json [--fill]
// node migrate.mjs check
import {iyenHome} from '../home.mjs';
import {execFile} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {redact} from '../dui-redact.mjs';
import {ledgerConfig} from './config.mjs';

/** A due time nobody knows becomes "decide again within three days". */
const UNKNOWN_DUE_MS=3*86400000;
const title=text=>redact(String(text)).replace(/\s+/g,' ').trim().slice(0,120);

/** Open worklog items. A line cut off by a crash is skipped, as the worklog itself does; any other bad line stops the move. */
export function openWorklog(text){
 const items=new Map();
 for(const [i,l] of text.split('\n').entries()){
  if(!l.trim())continue;
  let e;try{e=JSON.parse(l);}catch{if(l.startsWith('{"op":"'))continue;throw new Error('worklog_line_unreadable '+(i+1));}
  if(e.op==='add')items.set(e.id,{key:'ob:worklog:'+e.id,title:title(e.title),source:e.source.slice(0,300)});
  else if(e.op==='close')items.delete(e.id);
 }
 return [...items.values()];
}
export function openAlarms(dir){
 let names;try{names=readdirSync(dir).filter(n=>n.endsWith('.json'));}catch(e){if(e.code==='ENOENT')return [];throw e;}
 return names.map(n=>JSON.parse(readFileSync(join(dir,n),'utf8'))).filter(a=>a.state==='armed')
  .map(a=>({key:'ob:wake:'+a.id,title:title(a.note.split('\n').find(l=>l.trim())),source:'wake:'+a.id,due:a.due})).sort((a,b)=>a.due.localeCompare(b.due));
}

export function oldOpen({worklog,alarms}){
 let text;try{text=readFileSync(worklog,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;text='';}
 return [...openWorklog(text),...openAlarms(alarms)];
}

export const plan=paths=>oldOpen(paths).map(r=>({...r,holder:null,due:r.due??null}));

/** Runs the work command. {ok,value} or {ok:false,code}. */
export const workCommand=(bin=process.env.WORK_BIN||'work')=>args=>new Promise((resolve,reject)=>execFile(bin,args,{timeout:20000},(error,stdout,stderr)=>{
 let value;try{value=JSON.parse(stdout);}catch{}
 const e=value?.error,code=(typeof e==='string'?e:e?.code)??/\b[A-Z]{3,}(?:_[A-Z]+)+\b/.exec(stderr)?.[0];
 if(!error&&!code&&value!==undefined)return resolve({ok:true,value});
 if(code)return resolve({ok:false,code:/^[A-Z_]+/.exec(code)?.[0]??code});
 reject(new Error('work_failed '+(error?.code??'no_json')));
}));

/** Opens one obligation per row. The key comes from the old item, so running it again opens nothing twice. */
export async function apply(rows,{work,actors,fill=false,now=Date.now()}){
 const filled=rows.map(r=>({...r,holder:r.holder??(fill?'iyen':null),due:r.due??(fill?new Date(now+UNKNOWN_DUE_MS).toISOString():null)}));
 const bad=filled.filter(r=>!/^ob:(worklog|wake):[\w-]+$/.test(r.key)||!r.title?.trim()||r.title.length>200||!actors.includes(r.holder)||!Number.isFinite(Date.parse(r.due)));
 // Nothing is opened until every row is complete, so the counts can be compared.
 if(bad.length)throw new Error('holder_and_due_required: '+bad.map(r=>r.key).join(' '));
 const result={opened:[],waiting:[],already:[],failed:[]};
 for(const r of filled){
  const a=await work(['open','--kind','followup','--title',r.title,'--to',r.holder,'--by',new Date(r.due).toISOString(),'--source',r.source,'--key',r.key]);
  if(!a.ok)(a.code==='ALREADY_OPEN'?result.already:result.failed).push(a.code==='ALREADY_OPEN'?r.key:r.key+' '+a.code);
  // queued without a result: saved on this machine, not yet accepted by the DB. check tells.
  else (a.value.queued&&!a.value.result&&!a.value.due_at?result.waiting:result.opened).push(r.key);
 }
 return result;
}

/** Compares the open items of the old books with the DB. onlyOld must stay empty for seven days before the old writes go. */
export async function check(paths,{work,actors}){
 const mine=new Map();
 for(const who of actors){
  const a=await work(['mine','--who',who]);
  if(!a.ok)throw new Error('mine_failed '+a.code);
  const rows=Array.isArray(a.value)?a.value:a.value.items;
  if(!Array.isArray(rows))throw new Error('mine_unreadable');
  if(a.value.stale_since||rows.some(r=>r.stale_since))throw new Error('db_unreachable: the last copy cannot prove anything');
  for(const r of rows)mine.set(r.ob_id,{who,due:r.due_at});
 }
 const old=oldOpen(paths),report={old:old.length,moved:0,onlyOld:[],closedInNew:[],incomplete:[]};
 for(const {key} of old){
  const ob=mine.get(key);
  if(ob){report.moved++;if(!Number.isFinite(Date.parse(ob.due)))report.incomplete.push(key);continue;}
  const a=await work(['show',key]);
  if(a.ok)report.closedInNew.push(key);else if(a.code==='NOT_FOUND')report.onlyOld.push(key);else throw new Error('show_failed '+a.code);
 }
 return {...report,equal:report.moved===report.old&&!report.incomplete.length};
}

export function defaultPaths(){
 const root=iyenHome();
 let cfg={};try{cfg=JSON.parse(readFileSync(process.env.DORI_CONFIG??join(root,'config.json'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 const at=p=>p.replace(/^~(?=\/)/,homedir());
 return {worklog:process.env.WORK_OLD_WORKLOG??join(at(cfg.stateDir??join(root,'state')),'worklog.jsonl'),
  alarms:process.env.WORK_OLD_ALARMS??join(at(process.env.DORI_INBOX_DIR||cfg.inboxDir||join(root,'state/unified-inbox')),'alarms')};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [command,...args]=process.argv.slice(2),{actors}=ledgerConfig();
 try{
  let out;
  if(command==='plan')out=plan(defaultPaths());
  else if(command==='apply'&&args[0])out=await apply(JSON.parse(readFileSync(args[0],'utf8')),{work:workCommand(),actors,fill:args.includes('--fill')});
  else if(command==='check')out=await check(defaultPaths(),{work:workCommand(),actors});
  else throw new Error('usage: migrate.mjs plan | apply <draft.json> [--fill] | check');
  console.log(JSON.stringify(out,null,1));
  if(out.failed?.length||out.onlyOld?.length||out.incomplete?.length)process.exitCode=1;
 }catch(e){console.error(e.message);process.exitCode=1;}
}
