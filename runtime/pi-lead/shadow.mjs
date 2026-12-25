// Copies inbox items to a shadow lead on another machine. It only reads the live inbox and Slack.
//   node shadow.mjs export --since ISO [--until ISO] > items.jsonl   on the live machine
//   node shadow.mjs receive < items.jsonl                 on the shadow machine, into DORI_INBOX_DIR
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {enqueue,inboxDir,list} from '../inbox.mjs';
import {SHADOW_COPY} from '../lead-mode.mjs';
import {api,config,secret} from '../slack-common.mjs';

const HANDLING=new Set(['config','eventId','class','status','steered','epoch','restarted','reason','submittedAt','acceptedAt','handledAt','digestId',
 'redispatchCount','nudgeCount','nudgedAt','alertedAt','blockedAlertedAt','owed','settled','batchId','triage','duplicateOf']);
/** What an item was when it arrived: nothing of what the live lead did with it. */
export const asReceived=item=>Object.fromEntries(Object.entries(item).filter(([key])=>!HANDLING.has(key)));

const GONE=['thread_not_found','message_not_found','channel_not_found','not_in_channel'];
/**
 * The last 30 messages of a thread as it stood when an item came in. The live lead shares this Slack allowance, so each
 * thread is read once and one request goes out at a time. A thread that cannot be read stops the export.
 */
export function threadReader(call,wait){
 const threads=new Map();
 async function page(params){
  for(let tries=1;;tries++){
   try{return await call('conversations.replies',params);}
   catch(e){if(e.slackError!=='ratelimited'&&e.httpStatus!==429||tries===10)throw e;await wait(30_000);}
  }
 }
 async function whole(channel,ts){
  const all=[];
  for(let cursor;;){
   const d=await page({channel,ts,limit:200,cursor});
   all.push(...d.messages);
   cursor=d.response_metadata?.next_cursor;
   if(!cursor)return all;
   await wait(1200);
  }
 }
 return async ({channel,threadTs,ts})=>{
  const key=channel+'/'+threadTs;
  if(!threads.has(key)){
   if(threads.size)await wait(1200);
   threads.set(key,await whole(channel,threadTs).catch(e=>{if(GONE.includes(e.slackError))return e.slackError;throw e;}));
  }
  const thread=threads.get(key);
  if(typeof thread==='string')return [{error:thread}];
  return thread.filter(m=>Number(m.ts)<=Number(ts??Infinity)).slice(-30).map(m=>({ts:m.ts,user:m.user??m.bot_id,text:m.text}));
 };
}

/** Items received from `since` until `until`, oldest first. The dispatcher makes digests itself, and a reserved item has not arrived. */
export async function exportItems(dir,since,thread,until='9999-01-01'){
 const [from,to]=[since,until].map(Date.parse),out=[],when=e=>Date.parse(e.receivedAt??e.at);
 if(Number.isNaN(from)||Number.isNaN(to))throw new Error('invalid_time');
 for(const item of list(dir).filter(e=>e.source!=='digest'&&e.status!=='reserved'&&when(e)>=from&&when(e)<to).sort((a,b)=>when(a)-when(b)))
  out.push({...asReceived(item),...(item.source==='slack'&&item.threadTs?{thread:await thread(item)}:{})});
 return out;
}
export function receive(dir,lines){
 mkdirSync(dir,{recursive:true,mode:0o700});
 writeFileSync(join(dir,SHADOW_COPY),'');
 return lines.split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(item=>enqueue(item,dir)).length;
}

if(import.meta.main){
 const [command,,since,,until]=process.argv.slice(2);
 if(command==='receive')console.log('received '+receive(inboxDir(),readFileSync(0,'utf8')));
 else if(command==='export'&&since){
  const cfg=await config(),token=await secret(cfg,cfg.userSecret);
  // The shadow has no Slack token, so the threads go along.
  const thread=threadReader((method,params)=>api(token,method,params),setTimeout);
  for(const item of await exportItems(inboxDir(),since,thread,until))console.log(JSON.stringify(item));
 }else{console.error('usage: shadow.mjs export --since ISO [--until ISO] | receive');process.exitCode=2;}
}
