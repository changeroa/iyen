import {atomic} from './slack-common.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {inboxDir,lease,list,readEvent,readJson,receipt} from './inbox.mjs';

export async function command(action,id,dir=inboxDir()){
 if(action==='list')return list(dir).filter(e=>id?e.eventId===id:e.status!=='handled')
  .map(({eventId,status,class:priority,at,steered,digestId})=>({eventId,status,priority,at,steered,digestId}));
 assertLeadMay(action,dir);
 if(!['accept','finish','ack','resend'].includes(action)||!id)throw new Error('usage: inbox accept|finish|ack|resend --event ID | list');
 const e=readEvent(dir,id);
 if(!e||e.eventId!==id)throw new Error('unknown_event');
 if(e.status==='handled'||readJson(receipt(dir,id,'finish')))return 'ALREADY_HANDLED '+id;
 // A lease can run out just before the lead reports: work it already did still counts, or it would be handed out again.
 const late=e.status==='pending'&&(e.redispatchCount>0||e.restarted===true);
 if(!late&&!lease(dir,id).length)throw new Error('event_lease_mismatch');
 if(action==='resend'&&e.status!=='blocked')throw new Error('resend_requires_blocked_event');
 const kind=action==='ack'?'finish':action;
 await atomic(receipt(dir,id,kind),{id,at:new Date().toISOString(),action});
 return ({accept:'ACCEPTED ',finish:'HANDLED ',resend:'RESEND_REQUESTED '})[kind]+id;
}
if(import.meta.main){
 const [action,...args]=process.argv.slice(2),i=args.indexOf('--event');
 try{
  const out=await command(action,i<0?undefined:args[i+1]);
  console.log(typeof out==='string'?out:JSON.stringify(out,null,2));
 }catch(e){console.error(e.message);process.exitCode=1;}
}
