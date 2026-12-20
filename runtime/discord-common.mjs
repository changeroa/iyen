import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
export {atomic,json,locked} from './slack-common.mjs';
export const root='/Users/iyen/.dori';
export const configPath=()=>process.env.DORI_DISCORD_CONFIG??root+'/discord-runtime.json';
export async function config(){return JSON.parse(await readFile(configPath(),'utf8'));}
export async function token(){return (await readFile(root+'/discord.token','utf8')).trim();}
export function run(argv,env={},timeout=30000){
 return new Promise((resolve,reject)=>{
  const p=spawn(argv[0],argv.slice(1),{env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);
  const timer=setTimeout(()=>{p.kill('SIGTERM');reject(new Error('command_timeout'));},timeout);
  p.on('error',e=>{clearTimeout(timer);reject(e);});
  p.on('close',code=>{clearTimeout(timer);resolve({code,out,err});});
 });
}
