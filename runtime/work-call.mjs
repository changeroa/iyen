// Calls the `work` command (work ledger, IYEN-354) for programs that must go on without it: every failure is a returned
// value, never a throw. A feature is on when ~/.work/<name>-on exists or WORK_<NAME>=1; WORK_<NAME>=0 is off.
import {code} from './home.mjs';
import {accessSync,constants,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {run} from './slack-common.mjs';

export function workOn(name,env=process.env){
 const set=env['WORK_'+name.toUpperCase()];
 return set?set==='1':existsSync(join(homedir(),'.work',name+'-on'));
}
// launchd gives programs a short PATH without `work` or the node it needs.
const path=()=>[process.env.PATH,join(code,'bin'),...['.local/bin','.bun/bin'].map(d=>join(homedir(),d)),
 '/opt/homebrew/opt/node@24/bin','/opt/homebrew/bin','/usr/local/bin'].filter(Boolean).join(':');
function find(){
 if(process.env.WORK_BIN)return process.env.WORK_BIN;
 return path().split(':').map(d=>join(d,'work')).find(f=>{try{accessSync(f,constants.X_OK);return true;}catch{return false;}});
}
const parse=text=>{for(const t of [text,text.trim().split('\n').at(-1)])try{const j=JSON.parse(t);if(j&&typeof j==='object')return j;}catch{}return null;};

// {ok:true,data} or {ok:false,code,data}. code is the ledger's own error code, or WORK_UNAVAILABLE when the command is
// missing, hangs, or answers something else.
export async function callWork(args,timeout=10000){
 const none=detail=>({ok:false,code:'WORK_UNAVAILABLE',detail,data:{}});
 const bin=find();
 if(!bin)return none('work_not_found');
 let r;
 try{r=await run([bin,...args],{PATH:path()},timeout);}catch(e){return none(e.message);}
 const j=parse(r.out)??parse(r.err);
 // An error may be a plain code, an object, or arrive inside the result of a queued event.
 const error=j?.error??j?.result?.error;
 const text=typeof error==='string'?error:error?.code??(r.code===0?null:j?.code??r.err);
 const code=/\b[A-Z][A-Z]+(?:_[A-Z]+)*\b/.exec(text??'')?.[0];
 if(error||r.code!==0)return code&&j?{ok:false,code,data:{...j,...j.result,...(typeof error==='object'?error:{})}}:none(`exit ${r.code}`);
 return j?{ok:true,data:{...j,...j.result}}:none('no_json');
}
