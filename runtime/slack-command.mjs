import {assertLeadMay} from './lead-mode.mjs';
import {config,secret,api,atomic,json,locked,selectedConfigPath} from './slack-common.mjs';
import {activeContext,slackSource} from './inbox.mjs';
import {isOwner} from './slack-policy.mjs';
import {randomUUID} from 'node:crypto';
import {readdir} from 'node:fs/promises';
const [command,...args]=process.argv.slice(2);
const opt=k=>{const at=args.indexOf('--'+k);return at<0?undefined:args[at+1];};
try{
 assertLeadMay(command);
 const cfg=await config();
 function checkedContext(e){
  if((e.teamId&&e.teamId!==cfg.teamId)||(e.selfUserId&&e.selfUserId!==cfg.selfUserId))throw new Error('event_identity_mismatch');
  const owner=e.user?isOwner(cfg,e.user,e.channel):e.owner===true;
  if(cfg.ownerOnly&&(!owner||e.owner!==true))throw new Error('owner_required');
  return {...e,owner};
 }
 async function identity(){const token=await secret(cfg,cfg.userSecret),me=await api(token,'auth.test');if(me.user_id!==cfg.selfUserId||me.team_id!==cfg.teamId)throw new Error('identity_mismatch');return {token,me};}
 async function context(to,thread){
  // Unified lease first; without one, fall through to the events leased before the cutover and to lane threads (reply-ref).
  if(cfg.dispatch==='external'){
   const file=selectedConfigPath();
   try{return checkedContext(activeContext(slackSource(file),file,opt('event')));}catch(e){if(e.message!=='event_context_required')throw e;}
  }
  const active=await json(cfg.stateDir+'/active-event.json',{});if(active.id&&!(await json(cfg.stateDir+'/receipts/'+active.id+'.finish.json',null)))return checkedContext(active);
  const eventId=opt('event');if(eventId&&/^[\w.-]+$/.test(eventId)){const e=await json(cfg.stateDir+'/inbox/'+eventId+'.json',null);if(e?.owner===true)return checkedContext(e);}
  if(command==='reply-ref'){for(const name of await readdir(cfg.stateDir+'/lanes').catch(()=>[])){if(!name.endsWith('.json'))continue;const lane=await json(cfg.stateDir+'/lanes/'+name,null);if(lane?.thread===opt('ref'))return {owner:true,lane:lane.key};}}
  throw new Error('event_context_required');
 }
 if(command==='finish'||command==='accept'){
  const id=opt('event');if(!id||!/^[\w.-]+$/.test(id))throw new Error('invalid_event');
  const path=cfg.stateDir+'/inbox/'+id+'.json';const e=await json(path,null);if(!e)throw new Error('unknown_event');
  checkedContext(e);await identity();
  const finished=await json(cfg.stateDir+'/receipts/'+id+'.finish.json',null);
  if(e.status==='handled'||finished){console.log('ALREADY_HANDLED '+id);process.exit(0);}
  const active=await json(cfg.stateDir+'/active-event.json',{});if(active.id!==id)throw new Error('event_lease_mismatch');checkedContext(active);
  await atomic(cfg.stateDir+'/receipts/'+id+'.'+(command==='accept'?'accept':'finish')+'.json',{id,at:new Date().toISOString()});
  console.log((command==='accept'?'ACCEPTED ':'HANDLED ')+id);
 }else if(command==='identity'){
  const {me:d}=await identity();console.log(JSON.stringify({ok:true,user_id:d.user_id,team_id:d.team_id}));
 }else if(command==='send'||command==='edit'||command==='reply-ref'){
  const ref=command==='reply-ref'?/^slack:([CD][A-Z0-9]+)\/(\d+\.\d+)$/.exec(opt('ref')??''):null;
  if(command==='reply-ref'&&!ref){if(opt('ref')==='none'){console.log('NO_THREAD');process.exit(0);}throw new Error('invalid_thread_ref');}
  const to=ref?.[1]??opt('to'),text=opt('text'),thread=ref?.[2]??opt('thread'),edit=opt('edit');
  if(!to||!text)throw new Error('to_and_text_required');
  if(command==='edit'&&!edit)throw new Error('edit_ts_required');
  if(!cfg.enabled)throw new Error('runtime_not_active');
  if(!cfg.allowedChannels.includes(to)&&!to.startsWith('D'))throw new Error('channel_not_allowed');
  const active=await context(to,thread);if(!active.owner&&(to!==active.channel||thread!==active.threadTs))throw new Error('event_context_mismatch');
  const {token:userToken}=await identity();
  if(edit&&!active.owner){const replies=await api(userToken,'conversations.replies',{channel:to,ts:thread,limit:100});if(!replies.messages?.some(m=>m.ts===edit&&m.user===cfg.selfUserId))throw new Error('edit_outside_event_thread');}
  await locked(cfg.stateDir+'/slack-send.lock',async()=>{
   const attempt=randomUUID(),receipt=cfg.stateDir+'/outbound/'+attempt+'.json';
   await atomic(receipt,{attempt,eventId:active.id,channel:to,threadTs:thread,status:'intent',at:new Date().toISOString()});
   const d=await api(userToken,edit?'chat.update':'chat.postMessage',{channel:to,text,...(edit?{ts:edit}:{client_msg_id:attempt,...(thread?{thread_ts:thread}:{})})});
   await atomic(receipt,{attempt,eventId:active.id,channel:d.channel??to,ts:d.ts,status:'delivered',at:new Date().toISOString()});
   if(!edit){
    try{const path=cfg.stateDir+'/slack-threads.json',rows=await json(path,[]),rootTs=thread??d.ts;const prev=rows.find(t=>t.channel===to&&t.rootTs===rootTs);if(prev)prev.seenTs=d.ts;else rows.push({channel:to,rootTs,seenTs:d.ts});await atomic(path,rows);}
    catch{console.error('MESSAGE_DELIVERED_LEDGER_REPAIR_NEEDED');}
   }
   console.log('SENT '+d.ts);
  });
 }else if(command==='read'){
  const to=opt('to'),thread=opt('thread');if(!to)throw new Error('to_required');
  if(!cfg.allowedChannels.includes(to)&&!to.startsWith('D'))throw new Error('channel_not_allowed');
  const active=await context(to,thread);if(!active.owner&&(to!==active.channel||thread!==active.threadTs))throw new Error('event_context_mismatch');
  const {token}=await identity();
  const d=await api(token,thread?'conversations.replies':'conversations.history',{channel:to,limit:20,...(thread?{ts:thread}:{})});
  console.log(JSON.stringify({ok:true,messages:d.messages?.map(m=>({user:m.user,ts:m.ts,text:m.text,thread_ts:m.thread_ts}))}));
 }else if(command==='bot-add'){
  console.log(JSON.stringify(await (await import('./slack-bot-check.mjs')).runBotAdd(args[0],opt('by'),opt('service'),opt('window'))));
 }else throw new Error('unknown_command');
 process.exit(0);
}catch(e){console.error(e.message);process.exit(1);}
