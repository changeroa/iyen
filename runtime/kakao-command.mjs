import {outbound} from './outbound.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {activeContext} from './inbox.mjs';
// ~/.dori/bin/kakao accept|finish --event ID | send --text TEXT | allow --user KEY [--name NAME] | deny --user KEY | users
import {configPath,config,api,atomic,json} from './kakao-common.mjs';
import {EVENT_RE} from './kakao-service.mjs';
const [command,...args]=process.argv.slice(2);
const opt=k=>{const at=args.indexOf('--'+k);return at<0?undefined:args[at+1];};
try{
 assertLeadMay(command);
 const cfg=await config();
 if(command==='accept'||command==='finish'){
  const id=opt('event');if(!EVENT_RE.test(id??''))throw new Error('invalid_event');
  const e=await json(cfg.stateDir+'/inbox/'+id+'.json',null);if(!e)throw new Error('unknown_event');
  if(e.status==='handled'||await json(cfg.stateDir+'/receipts/'+id+'.finish.json',null)){console.log('ALREADY_HANDLED '+id);process.exit(0);}
  const active=await json(cfg.stateDir+'/active-event.json',{});if(active.id!==id)throw new Error('event_lease_mismatch');
  await atomic(cfg.stateDir+'/receipts/'+id+'.'+command+'.json',{id,at:new Date().toISOString()});
  console.log((command==='accept'?'ACCEPTED ':'HANDLED ')+id);
 }else if(command==='send'){
  const text=opt('text');if(!text?.trim())throw new Error('invalid_send_arguments');
  if(cfg.enabled!==true)throw new Error('runtime_not_active');
  const external=cfg.dispatch==='external',active=external?null:await json(cfg.stateDir+'/active-event.json',{});
  const event=external?activeContext('kakao',configPath(),opt('event')):active.id?await json(cfg.stateDir+'/inbox/'+active.id+'.json',null):null;
  if(!event||event.kind!=='message'||event.status==='handled'||(!external&&await json(cfg.stateDir+'/receipts/'+event.id+'.finish.json',null)))throw new Error('event_context_required');
  await outbound({stateDir:cfg.stateDir,service:'kakao',fields:{eventId:event.id},text,item:event,again:args.includes('--again'),send:async()=>{
   const {mode,callback}=await api(cfg,'POST','/dori/reply',{eventId:event.id,text:text.slice(0,1000)});
   return {mode,callback};
  },after:({mode,callback})=>console.log((mode==='callback'?'SENT_CALLBACK ':'QUEUED_NEXT_MESSAGE ')+event.id+(callback&&mode!=='callback'?' callback='+callback.status:''))});
 }else if(command==='allow'||command==='deny'){
  const user=opt('user');if(!user||user.length>80)throw new Error('invalid_user');
  const r=await api(cfg,'POST','/dori/'+command,{userKey:user,name:opt('name')});
  console.log((command==='allow'?'ALLOWED ':'DENIED ')+user.slice(0,8)+'… '+JSON.stringify(r));
 }else if(command==='users'){
  console.log(JSON.stringify(await api(cfg,'GET','/dori/users'),null,1));
 }else throw new Error('unknown_command');
}catch(e){console.error(e.message);process.exitCode=1;}
