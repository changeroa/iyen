// The watch switch and its files. Everything lives beside the config file (default ~/.work), away from the ledger's
// switch, so that either can be turned off alone.
import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';

export const configFile=()=>process.env.WORK_WATCH_CONFIG||join(homedir(),'.work/watch.json');
export const readJson=(path,fallback)=>{try{return JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}};
export function writeJson(path,value){
 mkdirSync(dirname(path),{recursive:true,mode:0o700});
 const tmp=path+'.'+process.pid+'.tmp';
 writeFileSync(tmp,JSON.stringify(value,null,1)+'\n',{mode:0o600});renameSync(tmp,path);
}
/** mode: off (default) | shadow (judges, sends nothing) | on. role: lead (first to send) | standby (sends what nobody sent). */
export function loadConfig(file=configFile()){
 const cfg={mode:'off',role:'lead',...readJson(file,{})};
 if(!['off','shadow','on'].includes(cfg.mode))throw new Error('watch_mode_must_be_off_shadow_or_on');
 if(!['lead','standby'].includes(cfg.role))throw new Error('watch_role_must_be_lead_or_standby');
 const dir=dirname(file);
 return {...cfg,stateFile:join(dir,'watch-state.json'),oldFile:join(dir,'old-watch.jsonl'),diffDir:join(dir,'watch-diff')};
}
