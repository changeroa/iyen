import {iyenHome} from './home.mjs';
import {readFile,mkdir,writeFile,rename,unlink,rm,stat} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {joinPoint} from './aspects/index.mjs';
import {warn} from './aspects/personal.mjs';
export const configPath=iyenHome()+'/slack-runtime.json';
export function selectedConfigPath(){return process.env.DORI_SLACK_CONFIG?resolve(process.env.DORI_SLACK_CONFIG):configPath;}
export async function config(){
 const path=selectedConfigPath(),cfg=JSON.parse(await readFile(path,'utf8'));
 if(!cfg.ownerUserIds?.length)warn('setting missing: ownerUserIds in '+path+'; no one is taken for the owner');
 return cfg;
}
export async function secret(cfg,name){const file=cfg.tokenFiles?.[name];if(file){try{const v=(await readFile(file,'utf8')).trim();if(v)return v;}catch(e){if(e.code!=='ENOENT')throw e;}}if(!cfg.secretModule)throw new Error('secret_unavailable');const mod=await import(cfg.secretModule);const r=await mod.a({name});if(!r.ok||!r.value)throw new Error('secret_unavailable');return r.value;}
export async function atomic(path,value){await mkdir(path.slice(0,path.lastIndexOf('/')),{recursive:true,mode:0o700});const tmp=path+'.'+randomUUID()+'.tmp';await writeFile(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});await rename(tmp,path);}
export async function json(path,fallback){try{return JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}}
// Its owner died, or died before it could write its name, which takes far less than five seconds.
async function abandoned(dir){
 const owner=await json(dir+'/owner.json',null);
 if(!owner?.pid)return stat(dir).then(s=>Date.now()-s.mtimeMs>5000,()=>false);
 try{process.kill(owner.pid,0);return false;}catch{return true;}
}
export async function locked(path,fn){
 const dir=path+'.d',token=randomUUID();let acquired=false;
 await mkdir(path.slice(0,path.lastIndexOf('/')),{recursive:true,mode:0o700});
 for(let i=0;i<50&&!acquired;i++){try{await mkdir(dir,{mode:0o700});await atomic(dir+'/owner.json',{pid:process.pid,token});acquired=true;}catch(e){if(e.code!=='EEXIST')throw e;if(await abandoned(dir)){const stale=dir+'.stale.'+randomUUID();try{await rename(dir,stale);await rm(stale,{recursive:true});}catch{}continue;}await new Promise(r=>setTimeout(r,100));}}
 if(!acquired)throw new Error('sender_busy');try{return await fn();}finally{const owner=await json(dir+'/owner.json',null);if(owner?.token===token)await rm(dir,{recursive:true});}
}
export const api=joinPoint('slack.api',(token,method,params={})=>slackApi(token,method,params));
async function slackApi(token,method,params={}){
 if(!/^(?:[A-Za-z][A-Za-z0-9]*\.)+[A-Za-z][A-Za-z0-9]*$/.test(method))throw new Error('invalid_api_method');
 const url=new URL('https://slack.com/api/'+method);
 const read=['conversations.history','conversations.replies','conversations.info','conversations.list','users.info','users.list','users.lookupByEmail'].includes(method);
 if(read)url.search=new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)]));
 // Slack's file methods take form fields, not JSON.
 const form=method.startsWith('files.');
 const headers={Authorization:'Bearer '+token,...(read||form?{}:{'Content-Type':'application/json; charset=utf-8'})};
 // Session cookies belong only to the explicitly selected workspace and xoxc auth.
 if(token.startsWith('xoxc-')){
  const cfg=await config();
  if(cfg.cookieFile){
   let cookie;try{cookie=(await readFile(cfg.cookieFile,'utf8')).trim();}catch{throw new Error('cookie_unavailable');}
   if(!cookie||/[\s;\x00-\x1f\x7f]/.test(cookie))throw new Error('invalid_cookie');
   headers.Cookie='d='+cookie;
  }
 }
 const r=await fetch(url,{method:read?'GET':'POST',headers,...(read?{}:{body:form?new URLSearchParams(params):JSON.stringify(params)}),redirect:'error',signal:AbortSignal.timeout(20000)});
 let d;
 try{d=await r.json();}catch(cause){throw Object.assign(new Error(method+':invalid_response',{cause}),{httpStatus:r.status,retryAfter:r.headers?.get('retry-after')});}
 if(!r.ok||!d?.ok)throw Object.assign(new Error(method+':'+(d?.error??r.status)),{
  httpStatus:r.status,retryAfter:r.headers?.get('retry-after'),slackRejected:r.ok&&d?.ok===false,slackError:d?.error,
 });
 return d;
}
export function run(argv,env={},timeout=30000,input=null){
 return new Promise((resolve,reject)=>{
  const p=spawn(argv[0],argv.slice(1),{env:{...process.env,...env},stdio:[input===null?'ignore':'pipe','pipe','pipe']});
  let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);
  const timer=setTimeout(()=>{p.kill('SIGTERM');reject(new Error('command_timeout'));},timeout);
  p.on('error',e=>{clearTimeout(timer);reject(e);});
  p.on('close',code=>{clearTimeout(timer);resolve({code,out,err});});
  // A command that exits without reading its input is judged by its exit code.
  p.stdin?.on('error',()=>{}).end(input);
 });
}
