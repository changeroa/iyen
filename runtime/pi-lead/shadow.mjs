// Copies inbox items to a shadow lead on another machine. It only reads the live inbox and Slack.
//   node shadow.mjs export --since ISO > items.jsonl      on the live machine
//   node shadow.mjs receive < items.jsonl                 on the shadow machine, into DORI_INBOX_DIR
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {enqueue,inboxDir,list} from '../inbox.mjs';
import {SHADOW_COPY} from '../lead-mode.mjs';
import {api,config,secret} from '../slack-common.mjs';

const FIELDS=['source','id','at','receivedAt','owner','guestWork','channel','user','name','text','ts','threadTs','mention','ambient','dm','group','kind','key','type','chat','replyTo','forwarded'];
/** What an item was when it arrived: nothing of what the live lead did with it. */
export const asReceived=item=>Object.fromEntries(FIELDS.filter(key=>item[key]!==undefined).map(key=>[key,item[key]]));

/** Items received from `since` on, oldest first. The dispatcher makes digests itself, so live ones are left out. */
export async function exportItems(dir,since,thread){
 const items=list(dir).filter(e=>e.source!=='digest'&&(e.receivedAt??e.at)>=since)
  .sort((a,b)=>(a.receivedAt??a.at).localeCompare(b.receivedAt??b.at));
 return Promise.all(items.map(async item=>({...asReceived(item),...(item.source==='slack'&&item.threadTs?{thread:await thread(item)}:{})})));
}
export function receive(dir,lines){
 mkdirSync(dir,{recursive:true,mode:0o700});
 writeFileSync(join(dir,SHADOW_COPY),'');
 return lines.split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(item=>enqueue(item,dir)).length;
}

if(import.meta.main){
 const [command,,since]=process.argv.slice(2);
 if(command==='receive')console.log('received '+receive(inboxDir(),readFileSync(0,'utf8')));
 else if(command==='export'&&since){
  const cfg=await config(),token=await secret(cfg,cfg.userSecret);
  // The shadow has no Slack token, so it gets the thread as it stood when the message came in.
  const thread=async({channel,threadTs,ts})=>{
   try{
    const {messages}=await api(token,'conversations.replies',{channel,ts:threadTs,latest:ts,inclusive:true,limit:200});
    return messages.slice(-30).map(m=>({ts:m.ts,user:m.user_role??m.user??m.bot_id,text:m.text}));
   }catch(e){return [{error:e.message}];}
  };
  for(const item of await exportItems(inboxDir(),since,thread))console.log(JSON.stringify(item));
 }else{console.error('usage: shadow.mjs export --since ISO | receive');process.exitCode=2;}
}
