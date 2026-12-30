// What the old watches (stall-sweep, bot-overdue) do while the new one is on: they write to a file instead of the inbox.
// With the switch off nothing changes and nothing is written.
import {appendFileSync} from 'node:fs';
import {loadConfig,readJson} from './config.mjs';

/** The old watches ring again when the new one has not seen the DB for this long. */
export const FALLBACK_MS=10*60000;

/** Records findings ({key,text}) for the daily comparison. True: the caller must not deliver them itself. */
export function recordOld(source,findings,{now=Date.now(),load=loadConfig}={}){
 try{
  const cfg=load();
  if(cfg.mode==='off'||!findings.length)return false;
  const state=readJson(cfg.stateFile,{});
  const quiet=cfg.mode==='on'&&now-Date.parse(state.lastOkAt)<FALLBACK_MS;
  appendFileSync(cfg.oldFile,findings.map(f=>JSON.stringify({at:new Date(now).toISOString(),source,key:f.key,text:f.text,rang:!quiet})+'\n').join(''),{mode:0o600});
  return quiet;
 }catch(e){console.error('old watch record failed, ringing as before:',e.code??e.message);return false;}
}
