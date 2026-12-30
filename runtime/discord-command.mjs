import {outbound} from './outbound.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {activeContext} from './inbox.mjs';
import {configPath,config,token,atomic,json,run} from './discord-common.mjs';
import {guestRoomTarget} from './discord-policy.mjs';
const [command,...args]=process.argv.slice(2);
const opt=k=>{const at=args.indexOf('--'+k);return at<0?undefined:args[at+1];};
try{
 assertLeadMay(command);
 const cfg=await config();
 if(command==='accept'||command==='finish'){
  const id=opt('event');if(!/^discord-\d+$/.test(id??''))throw new Error('invalid_event');
  const path=cfg.stateDir+'/inbox/'+id+'.json',e=await json(path,null);if(!e)throw new Error('unknown_event');
  const finished=await json(cfg.stateDir+'/receipts/'+id+'.finish.json',null);
  if(e.status==='handled'||finished){console.log('ALREADY_HANDLED '+id);process.exit(0);}
  const active=await json(cfg.stateDir+'/active-event.json',{});if(active.id!==id)throw new Error('event_lease_mismatch');
  await atomic(cfg.stateDir+'/receipts/'+id+'.'+command+'.json',{id,at:new Date().toISOString()});
  console.log((command==='accept'?'ACCEPTED ':'HANDLED ')+id);
 }else if(command==='send'){
  const to=opt('to'),text=opt('text'),thread=opt('thread');
  if(!/^\d+$/.test(to??'')||!text||thread&&!/^\d+$/.test(thread))throw new Error('invalid_send_arguments');
  if(cfg.enabled!==true)throw new Error('runtime_not_active');
  const external=cfg.dispatch==='external',active=external?null:await json(cfg.stateDir+'/active-event.json',{});
  const event=external?activeContext('discord',configPath(),opt('event')):active.id?await json(cfg.stateDir+'/inbox/'+active.id+'.json',null):null;
  if(!event||event.status==='handled'||(!external&&await json(cfg.stateDir+'/receipts/'+event.id+'.finish.json',null)))throw new Error('event_context_required');
  if(!event.owner&&(to!==event.channel||thread&&thread!==event.channel))throw new Error('event_context_mismatch');
  if(guestRoomTarget({to,thread}))throw new Error('guest_room_denied');
  await outbound({stateDir:cfg.stateDir,service:'discord',fields:{eventId:event.id,channel:thread??to},text,item:event,again:args.includes('--again'),send:async()=>{
   const argv=['/Users/iyen/.bun/bin/dori','send','discord','--to',to,'--text',text];if(thread)argv.push('--thread',thread);
   const r=await run(argv,{DORI_DISCORD_TOKEN:await token()});
   if(r.code!==0)throw new Error('discord_send_unconfirmed');
   return {result:r.out.trim()};
  },after:({result})=>console.log(result)});
 }else throw new Error('unknown_command');
}catch(e){console.error(e.message);process.exitCode=1;}
