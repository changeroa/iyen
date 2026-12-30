// Board messages (IYEN-135, docs/board-messages-api.md in agent-dashboard): what the owner writes to 이연 on /v2 becomes one
// "[DUI 메시지]" inbox event. `received` is sent only after the event file is stored, so 받음 on the board means "in the inbox".
//   node dui-messages.mjs                                poll once
//   node dui-messages.mjs reply <messageId> --text TEXT  answer under the original message; repeating it adds nothing
// DUI_URL, DUI_TOKEN_FILE and DUI_SERVICE_TOKEN_FILE point it at a preview server; set all three so no production credential goes there.
import {iyenHome} from './home.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {enqueue,inboxDir as unifiedDir,readEvent} from './inbox.mjs';
import {selectedConfigPath} from './slack-common.mjs';

const BASE=(process.env.DUI_URL??'https://dui.iyen.dev')+'/api/v1/messages';
const SERVICE=process.env.DUI_SERVICE_TOKEN_FILE??iyenHome()+'/secrets/dui-ingest-service-token.json';
const TOKEN=process.env.DUI_TOKEN_FILE??iyenHome()+'/secrets/dui-iyen.token';

// Message ids may contain ':', which an inbox key may not.
export const eventId=m=>'msg-'+m.id.replaceAll(':','_');
export const eventText=m=>`[DUI 메시지] ${m.kind==='question'?'질문':'답장'} · ${m.contextType==='board'?'보드':'결정'} ${m.contextId} · 원문 ID ${m.id}\n${m.text}`;
export const replyIdOf=(id,text)=>createHash('sha256').update(id+'\n'+text).digest('hex').slice(0,32);

async function ok(res,what){
 if(!res.ok)throw new Error(`${what}_failed:${res.status}`);
 return res.json();
}

// A repeated poll finds the stored event and acknowledges with its original time, so a lost ack never makes a second event.
export async function deliver({http,inboxDir,now=Date.now()}){
 const {messages}=await ok(await http('?state=pending',{method:'GET'}),'dui_messages_pending');
 const out=[];
 for(const m of messages){
  const id=eventId(m);
  const fresh=enqueue({id,source:'dui',owner:true,ts:String(now/1000),receivedAt:new Date(now).toISOString(),text:eventText(m),message:m,config:selectedConfigPath()},inboxDir);
  const {receivedAt}=readEvent(inboxDir,'dui-'+id);
  const res=await http(`/${encodeURIComponent(m.id)}/received`,{method:'POST',body:JSON.stringify({receivedAt})});
  out.push({id,fresh,ackStatus:res.status});
 }
 return out;
}

export async function reply({http,id,text}){
 return ok(await http(`/${encodeURIComponent(id)}/replies`,{method:'POST',body:JSON.stringify({replyId:replyIdOf(id,text),text})}),'dui_reply');
}

async function agentHttp(){
 const service=JSON.parse(await readFile(SERVICE,'utf8')),token=(await readFile(TOKEN,'utf8')).trim();
 return (path,init)=>fetch(BASE+path,{...init,redirect:'manual',signal:AbortSignal.timeout(12000),headers:{'content-type':'application/json',
  authorization:`Bearer ${token}`,'CF-Access-Client-Id':service.clientId,'CF-Access-Client-Secret':service.clientSecret}});
}

if(import.meta.main){
 const args=process.argv.slice(2);
 if(args[0]==='reply')assertLeadMay('reply');
 const http=await agentHttp();
 if(args[0]==='reply'){
  const text=args[args.indexOf('--text')+1];
  if(!args[1]||!args.includes('--text')||!text)throw new Error('usage: dui-messages.mjs reply <messageId> --text TEXT');
  console.log('REPLIED '+(await reply({http,id:args[1],text})).replyId);
 }else{
  const results=await deliver({http,inboxDir:unifiedDir()});
  for(const r of results)console.log(`${r.fresh?'DELIVERED':'ALREADY'} ${r.id} ack ${r.ackStatus}`);
  if(results.some(r=>r.ackStatus!==200))process.exitCode=1;
 }
}
