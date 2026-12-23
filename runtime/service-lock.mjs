import {mkdir,rm,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {json,locked} from './slack-common.mjs';

// Every service runs as this user, so a pid that belongs to someone else (EPERM) was reused after a crash or reboot.
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
// One process per service. Taking over a dead one's file is serialized: two launchers must not remove each other's new lock.
export async function serviceLock(path){
 await mkdir(dirname(path),{recursive:true,mode:0o700});
 await locked(path,async()=>{
  // An empty file is left by a process that died while writing it.
  const pid=await json(path,null).catch(e=>{if(e instanceof SyntaxError)return null;throw e;});
  if(pid&&alive(pid))throw new Error('already_running');
  await writeFile(path,String(process.pid),{mode:0o600});
 });
 return ()=>rm(path,{force:true});
}
export const lockOrExit=path=>serviceLock(path).catch(e=>{console.error(e.message);process.exit(1);});
