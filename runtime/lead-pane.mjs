import {execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {stripVTControlCharacters} from 'node:util';
import {locked} from './slack-common.mjs';

const herdr='/Users/iyen/.local/bin/herdr';
const command=args=>new Promise(resolve=>{
 execFile(herdr,args,{timeout:30000,maxBuffer:1024*1024},(error,out)=>{
  resolve({code:error?1:0,out});
 });
});

export function screenState(screen){
 const lines=stripVTControlCharacters(screen).replace(/\r/g,'').split('\n');
 // Only the final bordered composer is live; transcript prompts are history.
 let at=-1;
 for(let i=0;i<lines.length;i++)if(/^❯(?:\s|$)/.test(lines[i])&&/^─{2}/.test(lines[i-1]??''))at=i;
 if(at<0)return {state:'busy',input:null,working:false};
 const end=lines.findIndex((line,i)=>i>at&&/^─{3}/.test(line));
 if(end<0)return {state:'busy',input:null,working:false};
 const input=[lines[at].replace(/^❯\s?/,''),...lines.slice(at+1,end)].join('\n').trim();
 const working=/esc to interrupt/i.test(lines[at-1])||lines.slice(end+1).some(line=>/↗ eval\b|queued .*eval/i.test(line));
 return {state:working||input?'busy':'idle',input,working};
}

// A dispatch line we pasted earlier, or a lane [REPORT] line, whose Enter never landed; safe to submit.
const ownLeftover=input=>/^(?:Read\/Users\/iyen\/\.dori\/state\/\S+?\.prompt\.txtandfollowitseventinstructions\.)+$/.test(input.replace(/\s+/g,''))
 ||/^\[REPORT\] [\w.-]+ \| (?:milestone|blocker|question|done) \| /.test(input)
 ||/^\[QUEUE\] [\w.-]+ 접수 후 미완료 /.test(input);

export function createLeadPane({run=command,settle=()=>delay(200)}={}){
 const screen=async pane=>{
  const r=await run(['pane','read',pane,'--source','visible','--lines','80','--ansi']);
  return r.code===0?screenState(r.out):null;
 };
 const inspect=async pane=>{
  const info=await run(['agent','get',pane]);
  if(info.code===0){
   const agent=JSON.parse(info.out)?.result?.agent;
   // Herdr can retain pi "working" after OmO has returned to its idle composer.
   const checkWorkingScreen=['pi','claude'].includes(agent?.agent)&&agent.agent_status==='working';
   if(!['idle','done'].includes(agent?.agent_status)&&!checkWorkingScreen)return {state:'busy',input:null,working:false};
   // OmO is sometimes misidentified as idle Claude while visibly working.
   return screen(pane);
  }
  if((await run(['pane','get',pane])).code!==0)return null;
  return screen(pane);
 };
 const leadState=async pane=>(await inspect(pane))?.state??'missing';
 const deliver=async (pane,text,{queueWhileBusy=false,submitLeftover=true}={})=>{
  try{
   let before=await inspect(pane);
   if(!before)return 'failed';
   // Submit our own stuck dispatch line once; any other draft stays untouched.
   if(submitLeftover&&before.input&&ownLeftover(before.input)){
    if((await run(['pane','send-keys',pane,'enter'])).code!==0)return 'failed';
    await settle();
    before=await screen(pane);
    if(!before)return 'failed';
   }
   // OmO accepts steering messages while working, but never overwrite a draft.
   if(before.input!==''||before.state!=='idle'&&!(queueWhileBusy&&before.working))return 'busy';
   if((await run(['pane','send-text',pane,text])).code!==0)return 'failed';
   await settle();
   const pasted=await screen(pane);
   const normalized=value=>value.replace(/\s+/g,'').trim();
   // Never press Enter on a changed composer, even during queued delivery.
   if(!pasted||pasted.input===null||normalized(pasted.input)!==normalized(text))return 'failed';
   for(let attempt=0;attempt<2;attempt++){
    if((await run(['pane','send-keys',pane,'enter'])).code!==0)return 'failed';
    await settle();
    const s=await screen(pane);
    // Working was already true for queued messages: only a cleared input proves submission.
    if(s?.input==='')return before.working?'queued':'delivered';
    if(!s||s.input===null||normalized(s.input)!==normalized(text))return 'failed';
   }
   return 'failed';
  }catch{return 'failed';}
 };
 return {leadState,deliver};
}

const lead=createLeadPane();
export const leadState=lead.leadState;
export const deliver=(pane,text,options)=>locked('/Users/iyen/.dori/state/lead-pane-'+pane.replace(/[^a-zA-Z0-9-]/g,'_')+'.lock',()=>lead.deliver(pane,text,options));
