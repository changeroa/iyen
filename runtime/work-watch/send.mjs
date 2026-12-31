// The two ways an alert reaches the lead. Both are the sends that exist already: the unified inbox on the lead's machine,
// and a configured command (the role bots' Slack post) elsewhere. Nothing here can send to the owner.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {locked} from '../slack-common.mjs';

export const SEND_MS=45000;
export const idOf=keys=>'alert-'+createHash('sha256').update([...keys].sort().join('\n')).digest('hex').slice(0,16);
export const mark=key=>'(알림 '+key+')';

/** The inbox refuses an id it already holds, so a repeated send adds nothing. find() also sees what another machine posted to Slack. */
export async function inboxSender(){
 const {enqueue,inboxDir,list,settings}=await import('../inbox.mjs');
 const {selectedConfigPath}=await import('../slack-common.mjs');
 const {homedir}=await import('node:os');
 return {
  exclusive:fn=>locked(join(inboxDir(),'work-wake-delivery'),fn),
  async find(keys){
   const {dutyInbox}=settings(),dirs=new Set([inboxDir(),...(dutyInbox?[dutyInbox.replace(/^~(?=\/)/,homedir())]:[])]),found=new Map();
   for(const dir of dirs)for(const e of list(dir))for(const key of keys)if(e.text?.includes(mark(key))||e.wakeAlertKeys?.includes(key))found.set(key,'inbox:'+e.eventId);
   return found;
  },
  async send({id,text,alerts}){
   enqueue({source:'overdue',id,owner:true,config:selectedConfigPath(),text,...(alerts?{alerts}:{})});
   return 'inbox:overdue-'+id;
  },
 };
}

/** argv: the command, with {text} and {id} filled in. A non-zero exit or a timeout is a failure. */
export function commandSender(argv){
 if(!Array.isArray(argv)||!argv.some(a=>a.includes('{text}')))throw new Error('send_command_needs_{text}');
 return {
  async find(){return new Map();},
  send:({id,text})=>new Promise((resolve,reject)=>{
   const [file,...args]=argv.map(a=>a.replace(/\{(text|id)\}/g,(_,name)=>name==='text'?text:id));
   execFile(file,args,{timeout:SEND_MS,killSignal:'SIGKILL'},(error,stdout)=>{
    if(!error)return resolve(stdout.trim().split('\n').at(-1).slice(0,200)||'command:'+id);
    // The command line holds the text and the channel, so the original error is not passed on.
    reject(Object.assign(new Error('send_failed '+(error.killed?'timeout':error.code)),{unsure:error.killed===true}));
   });
  }),
 };
}
