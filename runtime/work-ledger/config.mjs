// The ledger switch. It has its own file, so it is turned on and off without touching the watch.
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {ROLES} from '../roles.mjs';

const ACTORS=['iyen','owner',...ROLES];
/** {mode: off | on, actors: who may be given work}. A file that cannot be read means off: closing a message never stops. */
export function ledgerConfig(file=process.env.WORK_LEDGER_CONFIG||join(homedir(),'.work/ledger.json')){
 try{
  const cfg=JSON.parse(readFileSync(file,'utf8'));
  return {mode:cfg.mode==='on'?'on':'off',actors:cfg.actors??ACTORS};
 }catch(e){
  if(e.code!=='ENOENT')console.error('ledger switch unreadable, off:',e.code??e.name);
  return {mode:'off',actors:ACTORS};
 }
}
