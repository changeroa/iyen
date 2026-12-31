// Lead machine side, one run every 30 seconds from launchd: tells the watch server when both receive services were
// last alive. It sends nothing while either is down, so the time kept on the server stops moving.
import {iyenHome} from '../home.mjs';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {config as slackConfig,json,run} from '../slack-common.mjs';
import {config as telegramConfig} from '../telegram-common.mjs';

export const FRESH_MS=60000;
// Shorter than the 30-second interval, so launchd starts the next run on time.
const WAIT_MS=25000;
const SSH_MS=15000;

// The older of the two "last alive" times in ms, or null while either service is not alive. A service that has just
// started has no lastPollAt or heartbeatAt for up to 30 seconds; until then the time it finished connecting counts.
export function aliveAt(telegram,slack){
 const connected=telegram?.bot&&!telegram.pollError&&!telegram.stoppedAt;
 const polled=telegram?.lastPollAt??(connected?telegram.updatedAt:undefined);
 const beat=slack?.connected===true?slack.heartbeatAt??slack.updatedAt:undefined;
 const at=Math.min(Date.parse(polled),Date.parse(beat));
 return Number.isFinite(at)?at:null;
}

// Waits for a fresh time, so a service that comes back is reported at once and not on the next run.
export async function freshAliveAt(read,{now=Date.now,pause=()=>sleep(1000)}={}){
 const deadline=now()+WAIT_MS;
 for(;;){
  const at=aliveAt(...await read());
  if(at!==null&&now()-at<=FRESH_MS)return at;
  if(now()>=deadline)return null;
  await pause();
 }
}

// No user ssh config: a shared or proxied connection set there could hang or bypass the dedicated key.
export const sshArgs=({target,port=22,identityFile})=>['ssh','-F','/dev/null','-T','-i',identityFile,'-p',String(port),
 '-o','IdentitiesOnly=yes','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=10',
 '-o','ServerAliveInterval=5','-o','ServerAliveCountMax=2','--',target];

async function main(){
 const cfg=JSON.parse(await readFile(process.env.DORI_LEAD_WATCH_CONFIG??iyenHome()+'/lead-watch.json','utf8'));
 if(!cfg.target||!cfg.identityFile)throw new Error('target_and_identityFile_required');
 const telegram=(await telegramConfig()).stateDir+'/telegram-health.json',slack=(await slackConfig()).stateDir+'/slack-health.json';
 const at=await freshAliveAt(()=>Promise.all([json(telegram,null),json(slack,null)]));
 if(at===null)throw new Error('receiver_not_alive');
 const {code,err}=await run(sshArgs(cfg),{},SSH_MS,Math.floor(at/1000)+'\n');
 if(code!==0)throw new Error('ssh_failed '+code+' '+err.trim());
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 // A JSON parse error quotes the file, which holds account IDs, so only its name is logged.
 await main().catch(e=>{console.error(new Date().toISOString()+' '+(e instanceof SyntaxError?'invalid_json':e.message));process.exit(1);});
}
