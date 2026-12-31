import {mayReply} from './telegram-policy.mjs';
import {sendRetrying} from './telegram-send.mjs';
import {outbound} from './outbound.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {activeContext} from './inbox.mjs';
import {config,token,api,atomic,json,run,configPath} from './telegram-common.mjs';
import {EVENT_RE} from './telegram-policy.mjs';
import {randomBytes} from 'node:crypto';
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
  const to=opt('to'),text=opt('text');
  if(!/^-?\d+$/.test(to??'')||!text)throw new Error('invalid_send_arguments');
  if(cfg.enabled!==true)throw new Error('runtime_not_active');
  const external=cfg.dispatch==='external',active=external?null:await json(cfg.stateDir+'/active-event.json',{});
  const event=external?activeContext('telegram',configPath(),opt('event')):active.id?await json(cfg.stateDir+'/inbox/'+active.id+'.json',null):null;
  if(!event||event.status==='handled'||(!external&&await json(cfg.stateDir+'/receipts/'+event.id+'.finish.json',null)))throw new Error('event_context_required');
  if(!mayReply(cfg,event,to))throw new Error('recipient_not_allowed');
  await outbound({stateDir:cfg.stateDir,service:'telegram',fields:{eventId:event.id,chat:to},text,item:event,again:args.includes('--again'),send:async()=>{
   const once=async()=>run(['/Users/iyen/.bun/bin/dori','send','telegram','--to',to,'--text',text],{DORI_TELEGRAM_TOKEN:await token(cfg)});
   const r=await sendRetrying(once);
   return {result:r.out.trim()};
  },after:({result})=>console.log(result)});
 }else if(command==='pair'){
  const code=randomBytes(12).toString('base64url');
  await atomic(configPath(),{...cfg,pairingCode:code});
  const me=await api(await token(cfg),'getMe');
  console.log('https://t.me/'+me.username+'?start='+code);
 }else throw new Error('unknown_command');
}catch(e){console.error(e.message);process.exitCode=1;}
