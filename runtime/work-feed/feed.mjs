#!/usr/bin/env node
// Shows the board service what the work DB says now. Every 20 seconds it reads the present rows and sends those the
// receiver has not confirmed. It writes nothing to the DB and keeps nothing on disk. No ~/.work/feed.json: it does nothing.
import {readFileSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {connect} from '../work-watch/db.mjs';
import {masker} from './mask.mjs';
import {fail,snapshot} from './rows.mjs';

export const EVERY_MS=20000,MANIFEST_MS=10*60000,REQUEST_MS=10000,ALIVE_MS=60000;
export const MAX_ROWS=200,MAX_BYTES=900000;
/** Requests the receiver may turn down in one round while a row it does not take is looked for. */
const MAX_REFUSED=40;

export const configFile=()=>process.env.WORK_FEED_CONFIG||join(homedir(),'.work/feed.json');
function readPrivate(path,name){
 if(statSync(path).mode&0o077)throw fail(name+'_must_be_0600');
 return JSON.parse(readFileSync(path,'utf8'));
}
/** null without a config file. */
export function loadConfig(file=configFile()){
 let cfg;
 try{cfg=readPrivate(file,'config');}catch(e){if(e.code==='ENOENT')return null;throw e;}
 const url=URL.parse(cfg.url??'');
 if(!url||(url.protocol!=='https:'&&!(url.protocol==='http:'&&url.hostname==='127.0.0.1')))throw fail('url_must_be_https');
 if(cfg.slack!==undefined&&!/^https:\/\/[a-z0-9-]+(\.enterprise)?\.slack\.com$/.test(cfg.slack))throw fail('slack_must_be_a_workspace_address');
 if(!Array.isArray(cfg.hosts??[])||(cfg.hosts??[]).some(h=>typeof h!=='string'||!h))throw fail('hosts_must_be_names');
 if(!cfg.db?.host||!cfg.serviceToken)throw fail('db_and_service_token_required');
 const token=readPrivate(cfg.serviceToken,'service_token');
 if(!token.clientId||!token.clientSecret)throw fail('service_token_incomplete');
 return {...cfg,url:url.href,token};
}

/** Error text may hold addresses, so only codes are logged. */
export const reason=e=>typeof e?.code==='string'?e.code:typeof e?.cause?.code==='string'?e.cause.code:e?.name==='TimeoutError'?'request_timeout':/^[a-z_ ]{1,60}$/i.test(e?.message??'')?e.message.replaceAll(' ','_'):e?.name??'unknown';

export const poster=({url,token},timeout=REQUEST_MS)=>async body=>{
 const res=await fetch(url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(timeout),body,
  headers:{'content-type':'application/json','user-agent':'dori-work-feed/1','CF-Access-Client-Id':token.clientId,'CF-Access-Client-Secret':token.clientSecret}});
 const answer=await res.json().catch(e=>{if(e instanceof SyntaxError)return null;throw e;});
 if(res.status!==200||answer?.ok!==true)throw fail('http_'+res.status,{status:res.status});
 return answer;
};

const keyOf=r=>r.table+'\n'+r.id;
// A machine's row is its sign of life and its two times keep moving. This is the rest of it.
const still=({data:{last_sync_at,hc_ok_at,...rest}})=>JSON.stringify([rest,!!last_sync_at,!!hc_ok_at]);
/** read() -> {asOf,rows}; post(text) -> the receiver's answer, or throws. round() is one look and what it takes to send it. */
export function createFeed({read,post,log=console.log,now=()=>performance.now()}){
 const confirmed=new Map(),refused=new Map();   // key -> hash
 const alive=new Map();                         // key of a machine -> {row,at} last confirmed
 let lastAsOf='',manifestAt=-Infinity;

 async function round(){
  const seen=await read(),{asOf}=seen;
  // The receiver ignores rows older than what it has, and would still say ok.
  if(asOf<=lastAsOf)throw fail('db_clock_went_back');
  // A machine's row of which only the times moved goes once a minute. Until then the one already there stands for it,
  // in the manifest too.
  const rows=seen.rows.map(r=>{
   const last=r.table==='node'&&alive.get(keyOf(r));
   return last&&confirmed.get(keyOf(r))===last.row.hash&&still(r)===still(last.row)&&now()-last.at<ALIVE_MS-1000?last.row:r;
  });
  const present=new Set(rows.map(keyOf));
  for(const known of [confirmed,refused,alive])for(const key of known.keys())if(!present.has(key))known.delete(key);

  let turnedDown=0,envelopeOk=false;
  const deliver=async(batch,manifest)=>{
   // Until the answer is here nobody knows what the receiver holds.
   for(const r of batch)confirmed.delete(keyOf(r));
   const answer=await post(JSON.stringify({v:1,asOf,rows:batch,...(manifest&&{manifest})}));
   lastAsOf=asOf;
   for(const r of batch){
    confirmed.set(keyOf(r),r.hash);refused.delete(keyOf(r));
    if(r.table==='node'&&alive.get(keyOf(r))?.row!==r)alive.set(keyOf(r),{row:r,at:now()});
   }
   return answer;
  };
  // One row the receiver does not take must not hold back the others: halve until it is alone, and leave it out.
  const deliverRows=async batch=>{
   try{await deliver(batch);}
   catch(e){
    if(e.status!==413&&e.status!==422)throw e;
    if(++turnedDown>MAX_REFUSED)throw e;
    if(!envelopeOk){await deliver([]);envelopeOk=true;}
    if(batch.length===1){refused.set(keyOf(batch[0]),batch[0].hash);log(`row_refused table=${batch[0].table} code=${reason(e)}`);return;}
    const half=batch.length>>1;
    await deliverRows(batch.slice(0,half));await deliverRows(batch.slice(half));
   }
  };

  const changed=rows.filter(r=>confirmed.get(keyOf(r))!==r.hash&&refused.get(keyOf(r))!==r.hash);
  for(const batch of batches(changed))await deliverRows(batch);

  if(now()-manifestAt>=MANIFEST_MS){
   const manifest=rows.map(({table,id,hash})=>({table,id,hash}));
   // An empty list would tell the receiver to remove everything; a list cut short would remove the rest.
   if(!manifest.length)log('manifest_skipped empty');
   else if(Buffer.byteLength(JSON.stringify(manifest))>MAX_BYTES)log(`manifest_skipped too_big rows=${manifest.length}`);
   else{
    const {mismatch,missing=[],removed}=await deliver([],manifest);
    for(const m of missing){confirmed.delete(keyOf(m));refused.delete(keyOf(m));}
    log(`manifest rows=${manifest.length} mismatch=${Number(mismatch)} missing=${missing.length} removed=${Number(removed)}`);
    manifestAt=now();
    return;
   }
   manifestAt=now();
  }
  if(!changed.length)await deliver([]);
 }
 return {round};
}

function* batches(rows){
 let batch=[],bytes=0;
 for(const row of rows){
  const size=Buffer.byteLength(JSON.stringify(row))+1;
  if(batch.length&&(batch.length===MAX_ROWS||bytes+size>MAX_BYTES)){yield batch;batch=[];bytes=0;}
  batch.push(row);bytes+=size;
 }
 if(batch.length)yield batch;
}

/** Rounds one after another, for good. A failure is logged when it starts, when it changes and when it is over.
 * @param {{round:()=>Promise<void>,log:(line:string)=>void,every?:number,signal?:AbortSignal}} options */
export async function run({round,log,every=EVERY_MS,signal}){
 let trouble=null;
 while(!signal?.aborted){
  const started=performance.now();
  const now=await round().then(()=>null,reason);
  if(now!==trouble)log(now?'feed_failed '+now:'feed_ok_again');
  trouble=now;
  await sleep(Math.max(0,every-(performance.now()-started)),undefined,{signal}).catch(()=>{});
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const log=line=>console.log(new Date().toISOString()+' '+line);
 try{
  const cfg=loadConfig();
  if(cfg){
   const mask=masker(cfg.hosts);
   log('feed_started');
   await run({log,...createFeed({log,post:poster(cfg),read:()=>snapshot(()=>connect(cfg.db),{slack:cfg.slack,mask})})});
  }
 }catch(e){log('feed_stopped '+(e instanceof SyntaxError?'invalid_json':reason(e)));process.exitCode=1;}
}
