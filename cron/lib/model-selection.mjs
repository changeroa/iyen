// Only the subscription selectors already configured on this host are candidates.
import {mkdir, readFile, realpath, readdir, rename, rmdir, stat, unlink, writeFile} from 'node:fs/promises';
import {watch} from 'node:fs';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const provider=model=>model.split('/')[0];
const freshFor=10*60*1000;
async function json(file,fallback){
 try{return JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}
}
async function atomic(file,value){
 const tmp=file+'.'+randomUUID()+'.tmp';
 await writeFile(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});
 await rename(tmp,file);
}

// Subscribe before attempting acquisition, so unlock cannot race with the waiter.
async function locked(root,fn){
 await mkdir(root,{recursive:true,mode:0o700});
 const lock=join(root,'model-selection.lock');
 const owner=`${process.pid}.${randomUUID()}`;
 const events=watch(root);
 let wake=()=>{},changed=false;
 events.on('change',()=>{changed=true;wake();});
 const deadline=setTimeout(()=>{expired=true;wake();},120000);
 let expired=false,owned=false;
 try{
  while(!owned){
   changed=false;
   try{await mkdir(lock);owned=true;}
   catch(e){
    if(e.code!=='EEXIST')throw e;
    let owners;
    try{owners=await readdir(lock);}catch(e){if(e.code==='ENOENT')continue;throw e;}
    const previous=owners[0];
    if(previous){
     let alive=true;
     try{process.kill(Number(previous.split('.')[0]),0);}catch(e){if(e.code==='ESRCH')alive=false;else throw e;}
     if(!alive){
      // Remove only the observed dead owner's unique file, never a successor's.
      try{await unlink(join(lock,previous));}catch(e){if(e.code!=='ENOENT')throw e;}
      try{await rmdir(lock);}catch(e){if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code))throw e;}
      continue;
     }
    }else{
     try{if(Date.now()-(await stat(lock)).mtimeMs>120000)await rmdir(lock);}
     catch(e){if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code))throw e;}
    }
    if(expired)throw new Error('model_selection_busy: no agent started');
    if(!changed)await new Promise(resolve=>{
     // Filesystem watchers may coalesce the final unlock with an earlier change. Recheck the atomic mkdir as a
     // bounded fallback; a missed notification must not stall all subscription candidates until the 2-minute deadline.
     const timer=setTimeout(resolve,100);
     wake=()=>{clearTimeout(timer);resolve();};
    });
   }
  }
  await writeFile(join(lock,owner),'',{flag:'wx',mode:0o600});
  return await fn();
 }finally{
  clearTimeout(deadline);events.close();
  if(owned){
   try{await unlink(join(lock,owner));}catch(e){if(e.code!=='ENOENT')throw e;}
   try{await rmdir(lock);}catch(e){if(e.code!=='ENOENT')throw e;}
  }
 }
}

export function recognizeFailure(text,now=Date.now()){
 let cause='probe_failed',until=now+5*60*1000;
 if(/weekly limit|usage limit|usage_limit|usage.*exhaust|quota.*exhaust|insufficient_quota|hit your.*limit/i.test(text)){
  cause='usage_exhausted';until=now+60*60*1000;
  const reset=/resets?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(Asia\/Seoul\)/i.exec(text);
  if(reset){
   const month=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(reset[1].toLowerCase());
   const hour=Number(reset[3])%12+(reset[5].toLowerCase()==='pm'?12:0);
   let year=new Date(now+9*3600000).getUTCFullYear();
   let at=Date.UTC(year,month,Number(reset[2]),hour-9,Number(reset[4]||0));
   if(at<now-180*86400000)at=Date.UTC(++year,month,Number(reset[2]),hour-9,Number(reset[4]||0));
   if(at>now)until=at;
  }
 }else if(/unauthorized|authentication|invalid.*token|invalid_grant|OAuth login unavailable|refresh_failed|401\b|403\b/i.test(text))cause='authentication_failed';
 else if(/timeout|timed out/i.test(text))cause='probe_timeout';
 else if(/rate_limit|rate limit|429\b/i.test(text))cause='rate_limited';
 else if(/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|connection (?:refused|reset)|could not (?:resolve|connect)|failed to (?:connect|resolve)|name (?:resolution|lookup) failed/i.test(text))cause='connection_unavailable';
 return {cause,until};
}

export function probeArgs(model){
 return ['-p','--no-session','--no-extensions','--no-tools','--no-context-files','--no-skills',
  '--no-prompt-templates','--no-themes','--offline','--no-model-fallback',
  '--no-recommended-models','--no-ask-user','--thinking','low','--model',model,
  '--system-prompt','Tool-free subscription availability check. Reply exactly DORI_MODEL_OK.',
  'Reply exactly DORI_MODEL_OK'];
}

export function probeModel(model,omo=process.env.DORI_OMO_BIN||'/Users/iyen/.local/bin/omo'){
 return new Promise(resolve=>{
  const child=spawn(omo,probeArgs(model),{stdio:['ignore','pipe','pipe'],detached:true});
  let out='',err='',timedOut=false;
  const timer=setTimeout(()=>{
   timedOut=true;
   try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}
  // The pi runner checks the login and extra usage first, which takes two more calls.
  },process.env.DORI_OMO_BIN?90000:30000);
  child.stdout.on('data',d=>{out=(out+d).slice(-1048576);});
  child.stderr.on('data',d=>{err=(err+d).slice(-1048576);});
  child.on('error',()=>{clearTimeout(timer);resolve({ok:false,text:'probe spawn failed'});});
  child.on('close',code=>{
   clearTimeout(timer);
   resolve({ok:code===0&&out.split(/\r?\n/).some(line=>line.trim()==='DORI_MODEL_OK'),
    text:timedOut?'probe timeout':err});
  });
 });
}

const confirmedBlock=cause=>['authentication_failed','usage_exhausted','rate_limited'].includes(cause);

export async function selectModel({root,candidates,override='',now=Date.now(),probe=probeModel}){
 return locked(root,async()=>{
  const file=join(root,'model-selection.json');
  const state=await json(file,{selected:null,verified:{},blocks:{}});
  const reasons=[];
  // Provider-wide failures skip every sibling, including explicit overrides.
  for(const model of override?[override]:candidates){
   const key=provider(model),block=state.blocks[key];
   if(block?.until>now&&confirmedBlock(block.cause)){reasons.push(`${key}: ${block.cause} until ${new Date(block.until).toISOString()}`);continue;}
   // A failed availability check is not evidence that the subscription is unavailable.
   if(block&&!confirmedBlock(block.cause))delete state.blocks[key];
   if(!(state.verified[model]>now-freshFor)){
    let result;
    try{result=await probe(model);}catch(error){result={ok:false,text:`${error?.code??''} ${error?.cause?.code??''} ${error?.message??'probe failed'}`};}
    if(!result.ok){
     const failure=recognizeFailure(result.text,now);
     delete state.verified[model];
     if(confirmedBlock(failure.cause)){
      state.blocks[key]=failure;
      if(state.selected&&provider(state.selected)===key)state.selected=null;
      reasons.push(`${key}: ${failure.cause} until ${new Date(failure.until).toISOString()}`);
      continue;
     }
     delete state.blocks[key];
     state.probeUnknown??={};
     state.probeUnknown[model]={cause:failure.cause,observedAt:now};
     // No agent has run: disconnected candidates may safely leave this round missed.
     // Do not cache a provider block; try other candidates and recheck on replay.
     if(failure.cause==='connection_unavailable'){
      reasons.push(`${key}: connection_unavailable`);
      continue;
     }
    }else{
     delete state.blocks[key];
     if(state.probeUnknown)delete state.probeUnknown[model];
     state.verified[model]=now;
    }
   }
   if(!override)state.selected=model;
   await atomic(file,state);
   return model;
  }
  if(!override)state.selected=null;
  await atomic(file,state);
  throw new Error(`${override?'explicit_override_unavailable':'no_available_model'}: ${reasons.join('; ')}; agent not started, scheduled output unavailable`);
 });
}

export async function recordModelFailure({root,model,text,code,now=Date.now()}){
 const failure=recognizeFailure(Number(code)===142?'agent timeout':text,now);
 await locked(root,async()=>{
  const file=join(root,'model-selection.json');
  const state=await json(file,{selected:null,verified:{},blocks:{}});
  state.blocks[provider(model)]=failure;
  delete state.verified[model];
  if(state.selected&&provider(state.selected)===provider(model))state.selected=null;
  await atomic(file,state);
 });
 const cause=failure.cause==='probe_failed'?'agent_failed':failure.cause==='probe_timeout'?'agent_timeout':failure.cause;
 return `${cause}: ${model}, exit ${code}; scheduled output not delivered; partial work may exist, output/log retained; no automatic replay`;
}

if(process.argv[1]&&await realpath(process.argv[1]).catch(()=>null)===fileURLToPath(import.meta.url)){
 const [action,root,...args]=process.argv.slice(2);
 try{
  if(action==='select'){
   const configured=await json(new URL('./model-candidates.json',import.meta.url),[]);
   const pi=args[1]==='pi';
   const selector=model=>pi?model.replace(/^chatgpt-subscription\//,'openai-codex/'):model;
   const candidates=configured.map(selector).filter(model=>!pi||/^(anthropic-subscription|openai-codex)\//.test(model));
   console.log(await selectModel({root,candidates,override:selector(args[0]||'')}));
  }else if(action==='failure'){
   const [model,code,file]=args;
   console.log(await recordModelFailure({root,model,code,text:await readFile(file,'utf8')}));
  }else throw new Error('usage: model-selection.mjs select|failure STATE ...');
 }catch(e){console.error(e.message);process.exitCode=1;}
}
