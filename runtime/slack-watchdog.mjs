// Restarts the Slack receive service when its 30-second heartbeat stops (wedged event loop, dead socket).
import {readFile,appendFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
const STALE_MS=3*60*1000;
const state='/Users/iyen/.dori/state';
const log=line=>appendFile(state+'/slack-watchdog.log',new Date().toISOString()+' '+line+'\n');
let h;
try{h=JSON.parse(await readFile(state+'/slack-health.json','utf8'));}catch(e){await log('health_unreadable '+e.code);process.exit(0);}
const beat=Date.parse(h.heartbeatAt??h.updatedAt??h.startedAt);
const age=Date.now()-beat;
// A fresh process writes its first heartbeat 30 s after start; give it the same grace.
if(Number.isFinite(age)&&age<STALE_MS)process.exit(0);
await log('stale_heartbeat age_s='+Math.round(age/1000)+' pid='+h.pid+' -> kickstart');
execFile('/bin/launchctl',['kickstart','-k','gui/'+process.getuid()+'/com.iyen.dori.slack'],async err=>{await log(err?'kickstart_failed '+err.message:'kickstart_ok');});
