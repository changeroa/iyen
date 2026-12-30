// Watch server side: tells the owner on Telegram, once, that the lead machine stopped, and once that it came back.
// It only ever calls sendMessage; reading updates here would take them away from the lead's own receive service.
import {readFile} from 'node:fs/promises';
import {setDefaultResultOrder} from 'node:dns';
import {setDefaultAutoSelectFamily} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {lastSeenFile,save,stateDir} from './store.mjs';
// Node gives each address 250 ms to connect, which a far server can miss; use IPv4 as telegram-common does.
setDefaultAutoSelectFamily(false);setDefaultResultOrder('ipv4first');

export const STALE_SECONDS=210;
export const DOWN_TEXT='이연이가 멈췄어요';
export const UP_TEXT='이연이가 돌아왔어요';
const TICK_MS=30000;
// After this server was off, the last time is old although the lead is fine. Its next signal comes within this.
const START_WAIT_MS=45000;

const readOr=async(path,fallback)=>{try{return await readFile(path,'utf8');}catch(e){if(e.code==='ENOENT')return fallback;throw e;}};

// down: the owner was told that the lead stopped and has not yet been told that it came back.
export async function createWatch({dir,send,now=()=>Date.now()/1000}){
 const file=dir+'/alert-state.json';
 let {down}=JSON.parse(await readOr(file,'{"down":false}')),saved=down;
 async function persist(){
  if(saved===down)return;
  await save(file,JSON.stringify({down})+'\n');
  saved=down;
 }
 return async function tick(){
  // A state that could not be written is written again first; the one in memory keeps the text from being repeated.
  await persist();
  const text=await readOr(lastSeenFile(dir),null);
  if(text===null)return;
  if(!/^\d+\n$/.test(text))throw new Error('last_seen_invalid');
  const stale=now()-Number(text)>STALE_SECONDS;
  if(stale===down)return;
  await send(stale?DOWN_TEXT:UP_TEXT);
  down=stale;
  await persist();
  console.log(stale?'sent down':'sent up');
 };
}

// The request URL holds the token and the body holds the chat ID, so no original error is passed on.
export async function sendTelegram(text,{etc=process.env.LEADWATCH_ETC??'/etc/leadwatch',fetch:f=fetch}={}){
 let token,chatId;
 try{
  token=(await readFile(etc+'/telegram.token','utf8')).trim();
  ({chatId}=JSON.parse(await readFile(etc+'/config.json','utf8')));
 }catch(e){throw new Error('telegram_config_unreadable '+(e.code??e.name));}
 if(!token||!chatId)throw new Error('telegram_config_incomplete');
 let r,body;
 try{
  r=await f('https://api.telegram.org/bot'+token+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},
   body:JSON.stringify({chat_id:chatId,text}),redirect:'error',signal:AbortSignal.timeout(10000)});
  body=await r.json();
 }catch(e){throw new Error('telegram_request_failed '+(r?.status??e.cause?.code??e.name));}
 if(body?.ok!==true)throw new Error('telegram_rejected '+r.status);
}

async function main(){
 const tick=await createWatch({dir:stateDir,send:sendTelegram});
 console.log('started');
 await sleep(START_WAIT_MS);
 for(;;){
  await tick().catch(e=>console.error('tick_failed '+e.message));
  await sleep(TICK_MS);
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
