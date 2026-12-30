import {iyenHome} from './home.mjs';
import {readFile} from 'node:fs/promises';
import {setDefaultAutoSelectFamily} from 'node:net';
import {setDefaultResultOrder} from 'node:dns';
export {atomic,json,locked,run} from './slack-common.mjs';
// IPv6 to api.telegram.org is unreachable from this host; node's dual-stack attempt then times out.
setDefaultAutoSelectFamily(false);setDefaultResultOrder('ipv4first');
export const root=iyenHome();
export const configPath=()=>process.env.DORI_TELEGRAM_CONFIG??root+'/telegram-runtime.json';
export async function config(){return JSON.parse(await readFile(configPath(),'utf8'));}
export async function token(cfg){return (await readFile(cfg.tokenFile,'utf8')).trim();}
export async function api(credential,method,params={},timeout=40000){
 const r=await fetch('https://api.telegram.org/bot'+credential+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(params),signal:AbortSignal.timeout(timeout)});
 const d=await r.json().catch(()=>null);
 if(!d?.ok)throw new Error('telegram_'+method+'_failed '+(d?.error_code??r.status));
 return d.result;
}
