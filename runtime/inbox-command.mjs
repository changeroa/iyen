import {atomic} from './slack-common.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {inboxDir,lease,list,readEvent,readJson,receipt} from './inbox.mjs';
import {receiptsOf} from './outbound.mjs';
import {noteClosed} from './work/hooks.mjs';
import {when} from './work/when.mjs';

export async function command(action,id,dir=inboxDir(),{missing,settled,result}={}){
 if(action==='list')return list(dir).filter(e=>id?e.eventId===id:e.status!=='handled')
  .map(({eventId,status,class:priority,at,steered,digestId,owed})=>({eventId,status,priority,at,steered,digestId,owed}));
 assertLeadMay(action,dir);
 if(!['accept','finish','ack','resend','owe'].includes(action)||!id||action==='owe'&&!missing?.trim())
  throw new Error('usage: inbox accept|finish|ack|resend --event ID [--settled WHERE] | owe --event ID --missing WHAT | list');
 const e=readEvent(dir,id);
 if(!e||e.eventId!==id)throw new Error('unknown_event');
 if(e.status==='handled'||readJson(receipt(dir,id,'finish')))return 'ALREADY_HANDLED '+id;
 // A lease can run out just before the lead reports: work it already did still counts, or it would be handed out again.
 const late=e.status==='pending'&&(e.redispatchCount>0||e.restarted===true||e.owed!==undefined);
 if(!late&&!lease(dir,id).length)throw new Error('event_lease_mismatch');
 if(action==='resend'&&e.status!=='blocked')throw new Error('resend_requires_blocked_event');
 if(action==='owe'&&!e.owed&&!readJson(receipt(dir,id,'accept')))throw new Error('owe_requires_accept');
 const kind=action==='ack'?'finish':action;
 // The dispatcher may not have moved the debt from its receipt to the item yet.
 if(kind==='finish'&&(e.owed||readJson(receipt(dir,id,'owe')))&&!settled?.trim())
  throw new Error('still_owed: finish --event '+id+' --settled "where the report was given, or why it is no longer owed"');
 const done={id,at:new Date().toISOString(),action,missing,settled,result};
 await atomic(receipt(dir,id,kind),done);
 if(kind==='finish')await noteClosed(e,done,()=>{const {stateDir}=e.config?readJson(e.config,{}):{};return stateDir?receiptsOf(stateDir,e.id):[];},dir);
 return ({accept:'ACCEPTED ',finish:'HANDLED ',resend:'RESEND_REQUESTED ',owe:'OWED '})[kind]+id;
}
// What the finish was: optional, and kept in its receipt. Nothing here refuses a finish.
function outcome(opt){
 const by=opt('--by'),given={replied:opt('--replied'),noReply:opt('--no-reply'),carry:opt('--carry'),to:opt('--to'),due:by?when(by)??undefined:undefined,noPromise:opt('--no-promise')};
 return Object.values(given).some(v=>v!==undefined)?given:undefined;
}
if(import.meta.main){
 const [action,...args]=process.argv.slice(2),opt=k=>{const i=args.indexOf(k);return i<0?undefined:args[i+1];};
 try{
  const out=await command(action,opt('--event'),undefined,{missing:opt('--missing'),settled:opt('--settled'),result:outcome(opt)});
  console.log(typeof out==='string'?out:JSON.stringify(out,null,2));
 }catch(e){console.error(e.message);process.exitCode=1;}
}
