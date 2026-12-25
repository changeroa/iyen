import {enqueue,slackSource} from './inbox.mjs';
import {selectedConfigPath} from './slack-common.mjs';
import {lateness,route,untrustedBotNotice} from './slack-policy.mjs';

// A message the cursor reaches long after it was posted came in through a gap, so it counts as recovered.
const backlog=ts=>lateness(ts).late?lateness(ts,true):{};
const stamp=value=>{
 const [seconds,fraction='']=String(value??'0').split('.');
 if(!/^\d+$/.test(seconds)||!/^\d*$/.test(fraction))throw new Error('invalid_slack_timestamp');
 return BigInt(seconds)*1000000n+BigInt(fraction.padEnd(6,'0').slice(0,6));
};
const newer=(a,b)=>stamp(a)>stamp(b);
const newest=(values,fallback)=>values.reduce((a,b)=>newer(b,a)?b:a,fallback);

// Polling is an intake transport only. The shared dispatcher owns leases and replies.
export async function pollInbox({cfg,token,api,json,atomic}){
 const state=cfg.stateDir;
 const cursorPath=state+'/poll-cursor.json';
 const fallback=cfg.startAt??String(Date.now()/1000);
 const cursors=await json(cursorPath,{channels:{},threads:{},startedAt:fallback});
 const watched=await json(state+'/slack-threads.json',[]);
 let created=0;
 const channels=[...new Set(cfg.allowedChannels??[])];
 if(cfg.pollOwnerDms){
  let cursor;
  for(let page=0;page<10;page++){
   const d=await api(token,'conversations.list',{types:'im',limit:100,exclude_archived:true,...(cursor?{cursor}:{})});
   for(const c of d.channels??[])if(cfg.ownerUserIds.includes(c.user)&&!c.is_user_deleted)channels.push(c.id);
   cursor=d.response_metadata?.next_cursor;
   if(!cursor){if(d.has_more)throw new Error('slack_dm_pagination_incomplete');break;}
   if(page===9)throw new Error('slack_dm_page_limit');
  }
 }
 const intake=async(channel,message)=>{
  const raw={...message,type:'message',channel,channel_type:channel.startsWith('D')?'im':'channel'};
  const event=route(raw,cfg,watched);
  const file=selectedConfigPath();
  if(!event&&cfg.dispatch==='external'){const n=untrustedBotNotice(raw,cfg);if(n&&enqueue({...n,source:'bot-notice',config:file}))created++;return;}
  if(!event){const n=untrustedBotNotice(raw,cfg);if(n&&!await json(state+'/inbox/'+n.id+'.json',null)){await atomic(state+'/inbox/'+n.id+'.json',n);created++;}return;}
  if((cfg.ownerOnly&&!event.owner))return;
  const id='poll-'+cfg.teamId+'-'+channel+'-'+event.ts.replace('.','-');
  if(cfg.dispatch==='external'){
   if(enqueue({id,...event,...backlog(event.ts),source:slackSource(file),teamId:cfg.teamId,selfUserId:cfg.selfUserId,config:file}))created++;
   return;
  }
  const path=state+'/inbox/'+id+'.json';
  if(await json(path,null))return;
  await atomic(path,{id,...event,...backlog(event.ts),source:'slack-poll',teamId:cfg.teamId,status:'pending',receivedAt:new Date().toISOString()});
  created++;
 };
 const readAll=async(method,params)=>{
  let cursor;const messages=[],cursorsSeen=new Set();
  for(;;){
   const d=await api(token,method,{...params,limit:100,...(cursor?{cursor}:{})});
   messages.push(...(d.messages??[]));
   cursor=d.response_metadata?.next_cursor;
   if(!cursor){if(d.has_more)throw new Error('slack_poll_pagination_incomplete');return messages;}
   if(cursorsSeen.has(cursor))throw new Error('slack_poll_cursor_repeated');
   cursorsSeen.add(cursor);
  }
 };
 const threadRoots=new Map(),rootMetadata=new Map();
 for(const key of Object.keys(cursors.threads)){
  const [channel,rootTs]=key.split(':');
  if(channels.includes(channel))threadRoots.set(key,{channel,rootTs});
 }
 for(const channel of [...new Set(channels)]){
  const oldest=cursors.channels[channel]??cursors.startedAt;
  // An old parent can receive a new owner reply. A message cutoff would hide it.
  const messages=await readAll('conversations.history',{channel});
  messages.sort((a,b)=>stamp(a.ts)<stamp(b.ts)?-1:1);
  for(const m of messages){
   if(newer(m.ts,oldest))await intake(channel,m);
   const key=channel+':'+m.ts;
   rootMetadata.set(key,m);
   if(m.reply_count>0&&newer(m.latest_reply??m.ts,cursors.threads[key]??cursors.startedAt))threadRoots.set(key,{channel,rootTs:m.ts});
  }
  cursors.channels[channel]=newest(messages.map(m=>m.ts),oldest);
 }
 for(const thread of watched){
  if(channels.includes(thread.channel)&&thread.rootTs)threadRoots.set(thread.channel+':'+thread.rootTs,thread);
 }
 for(const [key,thread] of threadRoots){
  const oldest=cursors.threads[key]??cursors.startedAt;
  const parent=rootMetadata.get(key);
  if(parent&&parent.latest_reply&&!newer(parent.latest_reply,oldest))continue;
  const messages=await readAll('conversations.replies',{channel:thread.channel,ts:thread.rootTs,oldest,inclusive:false});
  messages.sort((a,b)=>stamp(a.ts)<stamp(b.ts)?-1:1);
  for(const m of messages)if(newer(m.ts,oldest))await intake(thread.channel,{...m,thread_ts:thread.rootTs});
  cursors.threads[key]=newest(messages.map(m=>m.ts).filter(ts=>newer(ts,oldest)),oldest);
 }
 await atomic(cursorPath,cursors);
 return {created,polledAt:new Date().toISOString()};
}
