// Keeps the Slack receive service alive: registers it again when launchd lost it, restarts it when its 30-second
// heartbeat stops (wedged event loop, dead socket). A service disabled with `launchctl disable` was taken down on
// purpose and is left alone.
import {iyenHome} from './home.mjs';
import {readFile,appendFile,writeFile,rename} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import {telegramAlert} from './slack-stuck.mjs';
const STALE_MS=3*60*1000;
const LABEL='com.iyen.dori.slack';
const state=iyenHome()+'/state';
const plist=homedir()+'/Library/LaunchAgents/'+LABEL+'.plist';
const domain='gui/'+process.getuid();
const log=line=>appendFile(state+'/slack-watchdog.log',new Date().toISOString()+' '+line+'\n');
const launchctl=(...args)=>new Promise(done=>execFile(process.env.DORI_LAUNCHCTL??'/bin/launchctl',args,{timeout:30000},
 (error,stdout)=>done({error,stdout})));
const read=async path=>JSON.parse(await readFile(path,'utf8'));

const saved=state+'/slack-watchdog.json';
const previous=await read(saved).catch(()=>({}));
// triedAt: the last revival that has not been seen to work. failures: revivals in a row that did not.
async function save(next){
 await writeFile(saved+'.tmp',JSON.stringify(next)+'\n');
 await rename(saved+'.tmp',saved);
}

const disabled=(await launchctl('print-disabled',domain)).stdout;
if(new RegExp('"'+LABEL.replaceAll('.','\\.')+'" => (disabled|true)\\b').test(disabled)){
 if(!previous.disabled)await log('disabled -> left alone');
 await save({disabled:true});
 process.exit(0);
}

// 113 is launchctl's "Could not find service".
const registered=(await launchctl('print',domain+'/'+LABEL)).error?.code!==113;
let health;
try{health=await read(state+'/slack-health.json');}catch(e){await log('health_unreadable '+e.code);}
const beat=Date.parse(health?.heartbeatAt??health?.updatedAt??health?.startedAt);
const age=Date.now()-beat;
if(registered){
 if(!health)process.exit(0);
 // A fresh process writes its first heartbeat 30 s after start; give it the same grace.
 if(Number.isFinite(age)&&age<STALE_MS){
  // After a revival only a heartbeat written since then shows that it worked.
  if(!previous.triedAt||beat>previous.triedAt)await save({});
  process.exit(0);
 }
}

const action=registered?'kickstart':'bootstrap';
await log(registered?'stale_heartbeat age_s='+Math.round(age/1000)+' pid='+health.pid+' -> kickstart':'not_registered -> bootstrap');
let failures=(previous.failures??0)+(previous.triedAt?1:0);
const triedAt=Date.now();
const {error}=await launchctl(...(registered?['kickstart','-k',domain+'/'+LABEL]:['bootstrap',domain,plist]));
await log(error?action+'_failed '+error.message.trim():action+'_ok');
if(error)failures++;
let alerted=previous.alerted??false;
if(failures>=2&&!alerted){
 try{
  const token=(await readFile(iyenHome()+'/telegram.token','utf8')).trim();
  await telegramAlert('[수신 알림·자동] Slack 수신 서비스를 다시 살리지 못하고 있어요.\n• '+(registered?'멈춘 서비스를 다시 시작해도':'등록이 풀린 서비스를 다시 등록해도')+' 두 번 이어서 살아나지 않았어요.\n• 그동안 Slack 메시지를 받지 못할 수 있어요. 기록: ~/.dori/state/slack-watchdog.log',{token});
  alerted=true;
  await log('telegram_alert_sent');
 }catch(e){await log('telegram_alert_failed '+e.message);}
}
// A command that failed has already been counted, so it is not counted again on the next run.
await save({failures,alerted,...(error?{}:{triedAt})});
