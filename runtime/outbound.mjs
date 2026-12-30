import {createHash,randomUUID} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {readJson} from './inbox.mjs';
import {atomic,locked} from './slack-common.mjs';
import {noteSend} from './work/hooks.mjs';

const prefix=eventId=>(eventId??'none')+'.';
/** What was sent, or may have been sent, for one event, oldest first. */
export function receiptsOf(stateDir,eventId){
 let names;
 try{names=readdirSync(join(stateDir,'outbound'));}catch(e){if(e.code==='ENOENT')return [];throw e;}
 return names.filter(n=>n.startsWith(prefix(eventId))&&n.endsWith('.json')).map(n=>readJson(join(stateDir,'outbound',n)))
  .filter(Boolean).sort((a,b)=>a.at.localeCompare(b.at));
}

// One send at a time per service, with a receipt written before and after. A receipt left at 'intent' means the
// message may have gone out: check the conversation before sending again.
// The same text for the same event and place is not sent twice: a lead that was restarted may try to answer again.
// again=true sends it anyway. Edits are never held back: repeating one changes nothing, and going back to an earlier text is a real edit. send(attempt) returns the fields the delivered receipt adds; after(fields) runs before
// the next send may start. `item` (the inbox item), `ask` and `fyi` only go to the work record.
export function outbound({stateDir,service,fields,text,again=false,send,after=()=>{},item,ask,fyi}){
 return locked(stateDir+'/'+service+'-send.lock',async()=>{
  const digest=createHash('sha256').update(JSON.stringify([fields,text])).digest('hex');
  if(!again&&fields.eventId&&!fields.edit){
   const same=receiptsOf(stateDir,fields.eventId).filter(r=>r.digest===digest);
   if(same.some(r=>r.status==='delivered')){console.log('ALREADY_SENT '+fields.eventId);return;}
   if(same.length)throw new Error('send_unconfirmed: the same message may have gone out. Read the conversation; if it is not there, send with --again');
  }
  const attempt=randomUUID(),path=join(stateDir,'outbound',prefix(fields.eventId)+attempt+'.json');
  const write=(status,more)=>atomic(path,{attempt,...fields,digest,text:text.slice(0,300),...more,status,at:new Date().toISOString()});
  await write('intent');
  const work=noteSend({service,fields,digest,item,text,ask,fyi},attempt);
  await work.intended();
  let sent;
  try{sent=await send(attempt);}catch(e){await work.failed(e);throw e;}
  await write('delivered',sent);
  const noted=work.sent(sent);
  try{await after(sent);}finally{await noted;}
 });
}
