// The scheduled jobs of this machine and the work ledger's list of them (IYEN-354). launchd and systemd keep running the
// jobs; this reads what they really hold, registers it with `work`, and is the way to switch a job off.
//   node work-jobs.mjs list                          every scheduled job here (JSON)
//   node work-jobs.mjs check --recorded <file|->     compare with the ledger; exit 1 when they differ
//   node work-jobs.mjs register [--to <who>] [--dry-run]
//   node work-jobs.mjs wrap <name> --out <dir>       a plist or drop-in that runs the job through bin/work-job
//   node work-jobs.mjs off <name> --why <text> [--consumers-checked]
// The recorded file holds one schedule ID per line: SELECT schedule_id FROM work.schedule WHERE node_id=... AND
// disabled_at IS NULL. Per-machine exceptions are in ~/.work/jobs.json: {"<name>":{"to","every","usedBy","id","skip"}}.
// "skip" says why a schedule is not ours, "id" is another name in the ledger. Names must differ between machines.
import {execFile} from 'node:child_process';
import {mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import {homedir,platform} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {OWN_LABEL,periodSeconds} from './automation-health.mjs';
import {callWork} from './work-call.mjs';

const exec=promisify(execFile);
const sh=async(cmd,...args)=>(await exec(cmd,args,{maxBuffer:64<<20})).stdout;
const here=dirname(fileURLToPath(import.meta.url));
const AGENTS=join(homedir(),'Library/LaunchAgents');
// These write their own result (work-db/backup/bin/record.py) under these names, so they are neither wrapped nor registered.
const SELF={'work-db-basebackup':'work-db-base-backup','work-db-restore-drill':'work-db-restore-drill'};

export const nameOf=label=>label.replace(/^com\.iyen\.dori\.(cron\.)?/,'');
export const wrappedName=args=>{const i=args.findIndex(a=>/(^|\/)work-job$/.test(a));return i>=0&&args[i+2]==='--'?args[i+1]:null;};
// Longest gap between the coming run times systemd-analyze prints, in seconds.
export function longestGap(text){
 const at=[...text.matchAll(/(?:Next elapse|Iter(?:ation|\.) #\d+): \w+ (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/g)].map(m=>Date.parse(`${m[1]}T${m[2]}Z`)/1000);
 return at.length>1?Math.max(...at.slice(1).map((t,i)=>t-at[i])):null;
}
// The ledger counts from the end of the last good run, and a run does not always take equally long.
export const everyOf=period=>period+Math.min(period,3600);

async function launchdJobs(){
 const loaded=new Set((await sh('launchctl','list')).split('\n').slice(1).map(l=>l.split('\t')[2]).filter(Boolean));
 const jobs=[];
 for(const f of (await readdir(AGENTS)).filter(f=>f.endsWith('.plist'))){
  const path=join(AGENTS,f),plist=JSON.parse(await sh('plutil','-convert','json','-o','-',path));
  const period=periodSeconds(plist),label=plist.Label;
  if(!period)continue;
  jobs.push({name:nameOf(label),unit:label,source:'launchd',path,period,running:loaded.has(label),ours:OWN_LABEL.test(label),wrapped:wrappedName(plist.ProgramArguments??[])});
 }
 return jobs;
}
const props=text=>text.split('\n').reduce((o,l)=>{const i=l.indexOf('=');if(i>0)(o[l.slice(0,i)]??=[]).push(l.slice(i+1));return o;},{});
async function timerPeriod(p){
 let gap=null;
 for(const line of [...p.TimersCalendar??[],...p.TimersMonotonic??[]]){
  const [,kind,value]=/^\{ (\w+)=(.*?) ;/.exec(line)??[];
  let s=null;
  if(kind==='OnCalendar')s=longestGap((await exec('systemd-analyze',['calendar','--iterations=60',value],{env:{...process.env,TZ:'UTC'}})).stdout);
  // The other monotonic timers fire once after boot or activation.
  else if(/^OnUnit(Ina|A)ctiveUSec$/.test(kind))s=Number(/(?:μs|us|usec): (\d+)/.exec(await sh('systemd-analyze','timespan',value))?.[1])/1e6||null;
  if(s)gap=Math.min(gap??Infinity,s);
 }
 return gap;
}
async function systemdJobs(scope){
 const ctl=(...a)=>sh('systemctl',...scope,...a);
 // Every active timer, also one that is not due to run again.
 const units=(await ctl('list-units','--type=timer','--state=active','--plain','--no-legend')).split('\n').map(l=>l.trim().split(/\s+/)[0]).filter(Boolean);
 const jobs=[];
 for(const unit of units){
  const p=props(await ctl('show',unit,'-p','Unit,FragmentPath,TimersCalendar,TimersMonotonic'));
  const service=props(await ctl('show',p.Unit[0],'-p','ExecStart'));
  const argv=/argv\[\]=(.*?) ;/.exec(service.ExecStart?.[0]??'')?.[1].split(' ')??[];
  // What a distribution package installed under /usr/lib or /lib is not ours.
  const path=p.FragmentPath?.[0]??'';
  jobs.push({name:unit.replace(/\.timer$/,''),unit,service:p.Unit[0],source:scope.length?'systemd user':'systemd',path,period:await timerPeriod(p),running:true,ours:!/^(\/usr)?\/lib\//.test(path),wrapped:wrappedName(argv)});
 }
 return jobs;
}
// Crontab lines carry no name and their period is not read: wrap them with a name and set "every" in jobs.json.
export function cronJobs(text){
 return text.split('\n').filter(l=>/^\s*(@\w+|[\d*][^\s=]*\s+\S+\s+\S+\s+\S+\s+\S+)\s+\S/.test(l)).map(l=>{
  const wrapped=/work-job\s+(\S+)\s+--/.exec(l)?.[1]??null;
  return {name:wrapped??'crontab: '+l.trim().slice(0,80),unit:null,source:'crontab',path:null,period:null,running:true,ours:true,wrapped};
 });
}
async function scan(){
 const cron=cronJobs(await sh('crontab','-l').catch(()=>''));
 if(platform()==='darwin')return [...await launchdJobs(),...cron];
 return [...await systemdJobs(['--user']),...await systemdJobs([]),...cron];
}

// What counts as one of our jobs, under its ledger name.
export function inventory(found,config={}){
 const jobs=[],skipped=[];
 for(const j of found){
  const c=config[j.name]??{},self=!!SELF[j.name];
  if(!j.running||c.skip||(!j.ours&&!config[j.name])){skipped.push({name:j.name,source:j.source,why:c.skip??(j.running?'not ours':'not loaded')});continue;}
  jobs.push({...j,id:c.id??SELF[j.name]??j.name,self,every:c.every??(j.period?everyOf(j.period)+'s':null),to:c.to??null,usedBy:c.usedBy??[]});
 }
 const seen=new Map();for(const j of jobs)seen.set(j.id,(seen.get(j.id)??0)+1);
 return {jobs,skipped,duplicates:[...seen].filter(([,n])=>n>1).map(([id])=>id)};
}
// Who uses a job's output, from automation-consumers.json: a producer is a cron job name or a launchd label.
export const consumersOf=(links,job)=>[...new Set(links.filter(l=>[job.name,job.unit].includes(l.producer)||nameOf(l.producer)===job.name).map(l=>l.consumer.name))];

export function compare(jobs,recorded){
 const ids=new Set(recorded.map(r=>r.trim().replace(/^sch:/,'')).filter(Boolean)),real=new Set(jobs.map(j=>j.id));
 return {real:jobs.length,recorded:ids.size,missing:[...real].filter(i=>!ids.has(i)),extra:[...ids].filter(i=>!real.has(i)),
  unwrapped:jobs.filter(j=>!j.self&&j.wrapped!==j.id).map(j=>j.name)};
}

// The switch-off rule: a job whose output is used stays on until someone has checked the users. The local list answers
// even when the ledger cannot; the ledger may know more.
export async function switchOff({job,why,checked,disable,call=callWork}){
 if(!why?.trim())throw new Error('why_required');
 if(job.usedBy.length&&!checked)throw new Error('used_by:'+job.usedBy.join(','));
 const r=await call(['job-off',job.id,'--why',why,...(checked?['--consumers-checked']:[])]);
 if(r.code==='USED_BY')throw new Error('used_by:'+(r.data.used_by??r.data.detail??'see work show sch:'+job.id));
 await disable(job);
 return {off:job.name,recorded:r.ok,...(r.ok?{}:{reason:r.code})};
}
async function disable(job){
 if(job.source==='launchd'){
  const at=`gui/${process.getuid()}/${job.unit}`;
  await sh('launchctl','disable',at);await sh('launchctl','bootout',at);
 }else if(job.source==='crontab')throw new Error('crontab_by_hand: remove the line with crontab -e');
 else await sh('systemctl',...(job.source==='systemd user'?['--user']:[]),'disable','--now',job.unit);
}

export const wrapArgs=(name,args,bin)=>['/bin/bash',bin,name,'--',...args];
async function wrap(job,out){
 if(job.wrapped||job.self)throw new Error('already_reports:'+job.name);
 const bin=join(here,'../bin/work-job');
 await mkdir(out,{recursive:true});
 if(job.source==='launchd'){
  const plist=JSON.parse(await sh('plutil','-convert','json','-o','-',job.path));
  // Program, when set, is the file launchd runs and the first argument is only its name.
  const args=[plist.Program??plist.ProgramArguments[0],...(plist.ProgramArguments??[]).slice(1)];
  const file=join(out,basename(job.path));
  await writeFile(file,await readFile(job.path));
  if(plist.Program)await sh('plutil','-remove','Program',file);
  await sh('plutil','-replace','ProgramArguments','-json',JSON.stringify(wrapArgs(job.id,args,bin)),file);
  return {file,installAs:job.path};
 }
 if(job.source==='crontab')throw new Error('crontab_by_hand: put "/bin/bash '+bin+' <name> -- " before the command');
 // systemd's own quoting and specifiers are kept by reusing the unit file's line.
 const unit=await sh('systemctl',...(job.source==='systemd user'?['--user']:[]),'cat',job.service);
 const file=join(out,job.service+'.d','work-job.conf');
 await mkdir(dirname(file),{recursive:true});
 await writeFile(file,dropIn(unit,job.id,bin));
 return {file,installAs:join(dirname(job.path),job.service+'.d/work-job.conf')};
}
export function dropIn(unit,name,bin){
 const starts=unit.split('\n').filter(l=>/^ExecStart=/.test(l)).map(l=>l.slice(10).trim());
 const [line]=starts;
 // Prefixes such as - or + change how systemd runs the line, and a continued line is more than what is seen here.
 if(starts.length!==1||!/^[/%]/.test(line)||line.endsWith('\\'))throw new Error('exec_start_by_hand');
 return `[Service]\nExecStart=\nExecStart=/bin/bash ${bin} ${name} -- ${line}\n`;
}

async function main(){
 const [cmd,...rest]=process.argv.slice(2);
 const flag=n=>{const i=rest.indexOf(n);return i>=0?rest[i+1]:undefined;},has=n=>rest.includes(n);
 const config=JSON.parse(await readFile(join(homedir(),'.work/jobs.json'),'utf8').catch(e=>{if(e.code==='ENOENT')return '{}';throw e;}));
 const inv=inventory(await scan(),config);
 const {links}=JSON.parse(await readFile(join(here,'automation-consumers.json'),'utf8'));
 // automation-consumers.json is about the lead's Mac; a job elsewhere may only share a name.
 for(const j of inv.jobs)if(j.source==='launchd')j.usedBy=[...new Set([...j.usedBy,...consumersOf(links,j)])];
 const pick=()=>{const j=inv.jobs.find(j=>[j.name,j.id,j.unit].includes(rest[0]));if(!j)throw new Error('job_not_found:'+rest[0]);return j;};
 let out,bad=false;
 if(cmd==='list')out={count:inv.jobs.length,...inv};
 else if(cmd==='check'&&flag('--recorded')){
  const from=flag('--recorded');
  const text=await readFile(from==='-'?'/dev/stdin':from,'utf8');
  out={...compare(inv.jobs,text.split('\n')),duplicates:inv.duplicates,
   unrecorded:await readdir(join(homedir(),'.work/jobs-unrecorded')).catch(()=>[])};
  bad=out.missing.length+out.extra.length+out.duplicates.length>0;
 }else if(cmd==='register'){
  if(inv.duplicates.length)throw new Error('duplicate_names:'+inv.duplicates.join(','));
  out=[];
  for(const j of inv.jobs.filter(j=>!j.self)){
   const args=['job-on',j.id,'--every',j.every,'--to',j.to??flag('--to')??'iyen',...(j.usedBy.length?['--used-by',j.usedBy.join(',')]:[])];
   if(!j.every){out.push({name:j.name,ok:false,code:'every_unknown'});bad=true;continue;}
   if(has('--dry-run')){out.push(args);continue;}
   const r=await callWork(args);out.push({name:j.name,ok:r.ok,...(r.ok?{}:{code:r.code})});bad||=!r.ok;
  }
 }else if(cmd==='wrap'&&rest[0]&&flag('--out'))out=await wrap(pick(),flag('--out'));
 else if(cmd==='off'&&rest[0])out=await switchOff({job:pick(),why:flag('--why'),checked:has('--consumers-checked'),disable});
 else{console.error('usage: see header of work-jobs.mjs');process.exit(2);}
 console.log(JSON.stringify(out,null,1));
 if(bad)process.exitCode=1;
}
if(process.argv[1]&&basename(process.argv[1])==='work-jobs.mjs')await main().catch(e=>{console.error(e.message);process.exitCode=1;});
