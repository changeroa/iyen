import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
export {atomic,json,locked} from './slack-common.mjs';
export const root='/Users/iyen/.dori';
export const configPath=()=>process.env.DORI_KAKAO_CONFIG??root+'/kakao-runtime.json';
export async function config(){return JSON.parse(await readFile(configPath(),'utf8'));}

// Calls the oracle-1 skill server's loopback /dori/* API over ssh; the bearer token stays on oracle-1.
export function api(cfg,method,path,body){
 return new Promise((resolve,reject)=>{
  const p=spawn('/usr/bin/ssh',['-o','BatchMode=yes','-o','ConnectTimeout=10',cfg.sshHost,'node',cfg.remoteClient,method,path],{stdio:['pipe','pipe','pipe']});
  let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);
  const timer=setTimeout(()=>{p.kill('SIGTERM');reject(new Error('kakao_api_timeout'));},40000);
  p.on('error',e=>{clearTimeout(timer);reject(e);});
  p.on('close',code=>{
   clearTimeout(timer);
   let parsed=null;try{parsed=JSON.parse(out);}catch{}
   if(code!==0||!parsed)return reject(new Error('kakao_api_failed '+(parsed?.error??code)));
   resolve(parsed);
  });
  p.stdin.end(body?JSON.stringify(body):'');
 });
}
