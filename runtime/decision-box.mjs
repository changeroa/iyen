import {iyenHome} from './home.mjs';
import {assertLeadMay} from './lead-mode.mjs';
import {json,atomic,api,config,secret} from './slack-common.mjs';
import {readFile} from 'node:fs/promises';
// Owner's decision checklist pinned in the DM: one section per item (clickable thread link) with its own checkbox; checked state is mirrored to statePath.
export const statePath=iyenHome()+'/state/decision-box.json';
export const ACTION_ID='decision_box';
export function blocks(items,checked){
 const done=new Set(checked);
 const rows=items.map(i=>{
  const title=done.has(i.value)?'~'+i.title+'~':'*'+i.title+'*';
  const option={text:{type:'plain_text',text:'완료'},value:i.value};
  const box={type:'checkboxes',action_id:ACTION_ID,options:[option]};if(done.has(i.value))box.initial_options=[option];
  return {type:'section',block_id:i.value,text:{type:'mrkdwn',text:'<'+i.url+'|'+title+'>'+(i.rec?'\n추천: '+i.rec:'')},accessory:box};
 });
 return [{type:'section',text:{type:'mrkdwn',text:'*오빠 결정함* ('+done.size+'/'+items.length+' 완료) - 제목을 누르면 원 스레드로 가요. 다 됐다 싶으면 체크해 주세요.'}},...rows];
}
export function fallbackText(items,checked){return '오빠 결정함 ('+checked.length+'/'+items.length+' 완료)';}
// Daily board (#현황판 cron job): post a new message for items and repoint state at it; older boards stay as history.
// Items without a value get a fresh one; carried items keep theirs so their checked state survives only if still listed.
export const BOARD_CHANNEL='@board-channel';
export const EMPTY_TEXT='오늘은 오빠 결정을 기다리는 일이 없어요.';
function numbered(prev,items){
 let n=Math.max(0,...[...(prev?.items??[]),...items].map(i=>Number(/^d(\d+)$/.exec(i.value??'')?.[1]??0)));
 return items.map(i=>({value:i.value||'d'+(++n),title:i.title,rec:i.rec??'',url:i.url}));
}
async function archive(prev){if(prev)await atomic(statePath.replace(/\.json$/,'')+'/'+(prev.createdAt??new Date().toISOString()).slice(0,10)+'-'+(prev.ts??'refresh-'+Date.parse(prev.updatedAt??prev.createdAt))+'.json',prev);}
// DUI board (dui-decisions-daily job): replace the item list without any Slack post; channel/ts stay null so Slack checkbox events no longer match.
export async function refreshBoard(items){
 const prev=await json(statePath,null);
 const list=numbered(prev,items);
 await archive(prev);
 const now=new Date().toISOString();
 await atomic(statePath,{channel:null,ts:null,items:list,checked:[],createdAt:now,updatedAt:now,source:'dui-refresh'});
 return {count:list.length,values:list.map(i=>i.value)};
}
export async function postBoard(items,{channel=BOARD_CHANNEL,dryRun=false}={}){
 const prev=await json(statePath,null);
 const list=numbered(prev,items);
 const message=list.length?{channel,text:fallbackText(list,[]),blocks:blocks(list,[])}:{channel,text:EMPTY_TEXT};
 if(dryRun)return {dryRun:true,message};
 const cfg=await config();const token=await secret(cfg,cfg.userSecret);
 const posted=await api(token,'chat.postMessage',message);
 await archive(prev);
 const now=new Date().toISOString();
 // Slack answers with the channel ID; checkbox events are matched against that ID.
 await atomic(statePath,{channel:posted.channel??channel,ts:posted.ts,items:list,checked:[],createdAt:now,updatedAt:now});
 return {channel:posted.channel??channel,ts:posted.ts,count:list.length};
}
// Called from slack-service for Socket Mode `interactive` envelopes; ignores anything but the current board's checkboxes.
export async function handleInteractive(payload,token){
 if(payload?.type!=='block_actions')return false;
 const action=(payload.actions??[]).find(a=>a.action_id===ACTION_ID);if(!action)return false;
 const state=await json(statePath,null);
 if(!state||payload.channel?.id!==state.channel||payload.message?.ts!==state.ts)return false;
 const valid=new Set(state.items.map(i=>i.value));
 const value=action.block_id;if(!valid.has(value))return false;
 const on=(action.selected_options??[]).some(o=>o.value===value);
 const checked=[...new Set([...(state.checked??[]).filter(v=>v!==value),...(on?[value]:[])])].filter(v=>valid.has(v));
 const next={...state,checked,updatedAt:new Date().toISOString(),updatedBy:payload.user?.id};
 await atomic(statePath,next);
 await api(token,'chat.update',{channel:state.channel,ts:state.ts,text:fallbackText(state.items,checked),blocks:blocks(state.items,checked)});
 return true;
}
// CLI: `state` prints the current board; `post <items.json> [--dry-run]` posts a new board.
if(import.meta.url==='file://'+process.argv[1]){
 const [cmd,file]=process.argv.slice(2);
 assertLeadMay(cmd);
 if(cmd==='state')console.log(JSON.stringify(await json(statePath,null),null,2));
 else if(cmd==='refresh'&&file)console.log(JSON.stringify(await refreshBoard(JSON.parse(await readFile(file,'utf8')))));
 else if(cmd==='post'&&file)console.log(JSON.stringify(await postBoard(JSON.parse(await readFile(file,'utf8')),{dryRun:process.argv.includes('--dry-run')})));
 else{console.error('usage: decision-box.mjs state | refresh <items.json> | post <items.json> [--dry-run]');process.exit(64);}
}
