import {iyenHome} from './home.mjs';
import {execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {stripVTControlCharacters} from 'node:util';
import {locked} from './slack-common.mjs';

const binary=bin=>args=>new Promise(resolve=>{
 execFile(bin,args,{timeout:30000,maxBuffer:1024*1024},(error,out)=>{
  resolve({code:error?1:0,out});
 });
});
const command=binary('/Users/iyen/.local/bin/herdr');
const hcCommand=binary('/Users/iyen/.local/bin/herdr-core');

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
const ownLeftover=input=>/^(?:Read\/Users\/iyen\/\.(?:dori|iyen)\/state\/\S+?\.prompt\.txtandfollowitseventinstructions\.)+$/.test(input.replace(/\s+/g,''))
 ||/^\[REPORT\] [\w.-]+ \| (?:milestone|blocker|question|done) \| /.test(input)
 ||/^\[QUEUE\] [\w.-]+ 접수 후 미완료 /.test(input);

export function createLeadPane({run=command,hc=hcCommand,settle=()=>delay(200)}={}){
 const parsed=r=>r.code===0?screenState(r.out):null;
 // `hc:<terminal>` addresses an hc (herdr-core) terminal; anything else is a herdr pane.
 const hcBackend={
  screen:async t=>parsed(await hc(['read',t])),
  inspect:async t=>{
   const r=await hc(['get',t,'--json']);
   if(r.code!==0)return null;
   const info=JSON.parse(r.out);
   if(info?.state!=='live')return null;
   // OSC 7501 status is optional (null for OmO today); only a reported dialog or error blocks.
   if(['blocked','error'].includes(info.status?.state))return {state:'busy',input:null,working:false};
   return hcBackend.screen(t);
  },
  enter:t=>hc(['keys',t,'enter']),
  // hc has no paste-only input: send pastes and presses Enter in one call.
  send:(t,text)=>hc(['send',t,text])
 };
 const screen=async pane=>{
  const r=await run(['pane','read',pane,'--source','visible','--lines','80','--ansi']);
  return r.code===0?screenState(r.out):null;
 };
 const inspect=async pane=>{
  const info=await run(['agent','get',pane]);
  if(info.code===0){
   const agent=JSON.parse(info.out)?.result?.agent;
   // Herdr can retain pi "working" after OmO has returned to its idle composer.
   const checkWorkingScreen=['pi','claude','omo'].includes(agent?.agent)&&agent.agent_status==='working';
   if(!['idle','done'].includes(agent?.agent_status)&&!checkWorkingScreen)return {state:'busy',input:null,working:false};
   // OmO is sometimes misidentified as idle Claude while visibly working.
   return screen(pane);
  }
  if((await run(['pane','get',pane])).code!==0)return null;
  return screen(pane);
 };
 const herdrBackend={
  screen,inspect,
  enter:pane=>run(['pane','send-keys',pane,'enter']),
  paste:(pane,text)=>run(['pane','send-text',pane,text])
 };
 const backend=address=>address.startsWith('hc:')?[hcBackend,address.slice(3)]:[herdrBackend,address];
 const leadState=async address=>{
  const [b,target]=backend(address);
  return (await b.inspect(target))?.state??'missing';
 };
 const deliver=async (address,text,{queueWhileBusy=false,submitLeftover=true}={})=>{
  const [b,pane]=backend(address);
  try{
   let before=await b.inspect(pane);
   if(!before)return 'failed';
   // Submit our own stuck dispatch line once; any other draft stays untouched.
   if(submitLeftover&&before.input&&ownLeftover(before.input)){
    if((await b.enter(pane)).code!==0)return 'failed';
    await settle();
    before=await b.screen(pane);
    if(!before)return 'failed';
   }
   // OmO accepts steering messages while working, but never overwrite a draft.
   if(before.input!==''||before.state!=='idle'&&!(queueWhileBusy&&before.working))return 'busy';
   const normalized=value=>value.replace(/\s+/g,'').trim();
   // Working was already true for queued messages: only a cleared input proves submission.
   const submitted=async()=>{
    const s=await b.screen(pane);
    if(s?.input==='')return before.working?'queued':'delivered';
    if(!s||s.input===null||normalized(s.input)!==normalized(text))return 'failed';
    return null;
   };
   let enters=2;
   if(b.paste){
    if((await b.paste(pane,text)).code!==0)return 'failed';
    await settle();
    const pasted=await b.screen(pane);
    // Never press Enter on a changed composer, even during queued delivery.
    if(!pasted||pasted.input===null||normalized(pasted.input)!==normalized(text))return 'failed';
   }else{
    // The composer was verified empty above, so the combined paste+Enter cannot submit a draft.
    if((await b.send(pane,text)).code!==0)return 'failed';
    await settle();
    const result=await submitted();
    if(result)return result;
    enters=1;
   }
   for(let attempt=0;attempt<enters;attempt++){
    if((await b.enter(pane)).code!==0)return 'failed';
    await settle();
    const result=await submitted();
    if(result)return result;
   }
   return 'failed';
  }catch{return 'failed';}
 };
 return {leadState,deliver};
}

const lead=createLeadPane();
export const leadState=lead.leadState;
export const deliver=(pane,text,options)=>locked(iyenHome()+'/state/lead-pane-'+pane.replace(/[^a-zA-Z0-9-]/g,'_')+'.lock',()=>lead.deliver(pane,text,options));
