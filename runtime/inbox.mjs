import {iyenHome} from './home.mjs';
import {linkSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {noteReceived} from './work/hooks.mjs';

export const root=iyenHome();
export function readJson(path,fallback=null){
 try{return JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}
}
export const settings=()=>readJson(process.env.DORI_CONFIG??join(root,'config.json'),{});
export function inboxDir(){
 const path=process.env.DORI_INBOX_DIR||settings().inboxDir||join(root,'state/unified-inbox');
 return resolve(path.startsWith('~/')?join(homedir(),path.slice(2)):path);
}
const messengers=['slack','slack-dat','telegram','discord','kakao'];
export const priorities={owner:0,needed:1,notice:2};
export const classRules=[
 ['owner',e=>messengers.includes(e.source)&&e.owner===true],
 ['needed',e=>e.source==='bot-notice'&&e.text?.startsWith('[봇 등록 확인]')],
 ['notice',e=>['health','automation-health','bot-notice'].includes(e.source)],
 ['needed',e=>messengers.includes(e.source)||['recovery','stall','overdue','dui','wake','work-wake','policy-review'].includes(e.source)],
 ['needed',e=>e.source==='subscription'&&e.kind==='error'],
 ['needed',e=>e.source==='lane'&&['blocker','question','done','halted'].includes(e.kind)],
 ['notice',e=>e.source==='lane'],
 ['needed',e=>/^(?:LANE_DONE_CLAIMED|LANE_DONE_UNSIGNALED|LANE_NOT_DONE|\[STALL\]|\[DUI 결정\])(?: |$)/.test(e.text??'')],
 ['notice',()=>true]
];
export const classify=e=>classRules.find(([,matches])=>matches(e))[0];
export const byPriority=(a,b)=>priorities[a.class]-priorities[b.class]||Date.parse(a.at)-Date.parse(b.at)||a.eventId.localeCompare(b.eventId);
export const active=e=>!e.digestId&&['dispatching','submitted','processing','blocked'].includes(e.status);
export const eventKey=({source,id})=>{
 if(!/^[a-z][a-z-]*$/.test(source)||typeof id!=='string'||!/^[\w.-]+$/.test(id))throw new TypeError('invalid_event');
 return source==='digest'?id:source+'-'+id;
};
export function itemPath(dir,key){
 if(!/^[a-z][\w.-]*-[\w.-]+$/.test(key)||['active-event','dispatcher-health'].includes(key))throw new TypeError('invalid_event');
 return join(dir,key+'.json');
}
export function save(dir,item,create=false){
 const path=itemPath(dir,eventKey(item)),tmp=path+'.'+randomUUID()+'.tmp';
 mkdirSync(dir,{recursive:true,mode:0o700});
 // Publish a fully written file. link, unlike rename, never replaces an existing lease.
 writeFileSync(tmp,JSON.stringify(item,null,2)+'\n',{flag:'wx',mode:0o600});
 if(!create){renameSync(tmp,path);return true;}
 try{linkSync(tmp,path);return true;}catch(e){if(e.code==='EEXIST')return false;throw e;}finally{unlinkSync(tmp);}
}
// Config `dutyInbox` names the inbox of the duty session. Monitor notices and posts of the bots in `dutyBots` go there.
// Everything a person wrote, bots that pass on the owner's words, the lead's own wakes, lane reports and the owner's
// board answers stay with the lead.
export function forDuty(item,{dutyBots=[]}=settings()){
 if(classify(item)==='owner'||item.principal||item.qa)return false;
 if(['slack','slack-dat'].includes(item.source))return dutyBots.includes(item.user);
 return ['stall','overdue','health','automation-health'].includes(item.source)||/^\[STALL\] /.test(item.text??'');
}
function target(item){
 const {dutyInbox}=settings();
 return dutyInbox&&forDuty(item)?resolve(dutyInbox.replace(/^~(?=\/)/,homedir())):inboxDir();
}
export function enqueue(item,dir=target(item)){
 const at=item.at??item.receivedAt??new Date().toISOString();
 const config=item.config?resolve(item.config):null;
 const entry={...item,config,eventId:eventKey(item),at,receivedAt:item.receivedAt??at,class:classify(item),status:'pending'};
 if(!save(dir,entry,true))return false;
 void noteReceived(entry,dir);
 return true;
}
export const readEvent=(dir,key)=>readJson(itemPath(dir,key));
export function list(dir=inboxDir()){
 mkdirSync(dir,{recursive:true,mode:0o700});
 return readdirSync(dir).filter(n=>n.endsWith('.json')&&!['active-event.json','dispatcher-health.json'].includes(n))
  .map(n=>readJson(join(dir,n))).filter(e=>e?.source&&e.id).map(e=>({...e,eventId:eventKey(e)})).sort(byPriority);
}
export const receipt=(dir,key,kind)=>join(dir,'receipts',key+'.'+kind+'.json');
export function lease(dir,eventId){
 const primary=readJson(join(dir,'active-event.json'),{});
 const matches=[primary,primary.steering,...(primary.held??[]),...(primary.batch??[])].filter(e=>e?.eventId&&(!eventId||e.eventId===eventId)&&!readJson(receipt(dir,e.eventId,'finish')));
 return matches.map(e=>readEvent(dir,e.eventId)).filter(e=>e&&active(e));
}
export const slackSource=file=>file.endsWith('/slack-dat-runtime.json')?'slack-dat':'slack';
export function activeContext(source,file,eventId){
 const matches=lease(inboxDir(),eventId).filter(e=>e.config===resolve(file)&&(e.source===source||
  (e.source==='bot-notice'&&['slack','slack-dat'].includes(source))||
  (source==='slack'&&['watch','recovery','stall','dui','dori-watch','automation-health','overdue','wake','work-wake','policy-review'].includes(e.source))));
 if(matches.length!==1)throw new Error('event_context_required');
 return matches[0];
}
