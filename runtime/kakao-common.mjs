import {iyenHome} from './home.mjs';
import {readFile} from 'node:fs/promises';
import {run} from './slack-common.mjs';
export {atomic,json,locked} from './slack-common.mjs';
export const root=iyenHome();
export const configPath=()=>process.env.DORI_KAKAO_CONFIG??root+'/kakao-runtime.json';
export async function config(){return JSON.parse(await readFile(configPath(),'utf8'));}

// Calls the oracle-1 skill server's loopback /dori/* API over ssh; the bearer token stays on oracle-1.
export async function api(cfg,method,path,body){
 const argv=['/usr/bin/ssh','-o','BatchMode=yes','-o','ConnectTimeout=10',cfg.sshHost,'node',cfg.remoteClient,method,path];
 const {code,out}=await run(argv,{},40000,body?JSON.stringify(body):'');
 let parsed=null;try{parsed=JSON.parse(out);}catch{}
 if(code!==0||!parsed)throw new Error('kakao_api_failed '+(parsed?.error??code));
 return parsed;
}
