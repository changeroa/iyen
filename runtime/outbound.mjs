import {randomUUID} from 'node:crypto';
import {atomic,locked} from './slack-common.mjs';

// One send at a time per service, with a receipt written before and after. A receipt left at 'intent' means the
// message may have gone out: check the conversation before sending again.
// send(attempt) returns the fields the delivered receipt adds; after(fields) runs before the next send may start.
export function outbound({stateDir,service,fields,send,after=()=>{}}){
 return locked(stateDir+'/'+service+'-send.lock',async()=>{
  const attempt=randomUUID(),path=stateDir+'/outbound/'+attempt+'.json';
  const write=(status,more)=>atomic(path,{attempt,...fields,...more,status,at:new Date().toISOString()});
  await write('intent');
  const sent=await send(attempt);
  await write('delivered',sent);
  await after(sent);
 });
}
