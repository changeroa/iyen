import {enqueue} from './inbox.mjs';
export async function ingestWatch(cfg,{readFile,json,atomic,configFile,dir,now=Date.now()}){
  // Feed native lane lifecycle notes back to the lead, without another Herdr socket monitor.
  const log=await readFile(cfg.stateDir+'/watch.log','utf8').catch(e=>{if(cfg.dispatch==='external'&&e.code!=='ENOENT')throw e;return '';}),cursorPath=cfg.stateDir+'/watch-cursor.json';
  const cursor=await json(cursorPath,{offset:0});const start=cursor.offset>log.length?0:cursor.offset;const end=log.lastIndexOf('\n')+1;
  if(end>start){let offset=start;for(const line of log.slice(start,end).split('\n')){if(/^LANE_(DONE_CLAIMED|NOT_DONE|CLOSED) /.test(line)){const id='monitor-'+offset;const path=cfg.stateDir+'/inbox/'+id+'.json';if(cfg.dispatch==='external')enqueue({id,source:'watch',config:configFile,owner:true,ts:String(now/1000),receivedAt:new Date(now).toISOString(),text:line},dir);else if(!await json(path,null))await atomic(path,{id,source:'dori-watch',owner:true,status:'pending',ts:String(Date.now()/1000),receivedAt:new Date().toISOString(),text:line});}offset+=line.length+1;}await atomic(cursorPath,{offset:end});}
}
