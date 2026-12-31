import {iyenHome} from './home.mjs';
import {enqueue,list,slackSource} from './inbox.mjs';
// IYEN-91: register a new bot and verify it reaches Iyen through the running adapter.
// Register (the only way to add a bot): ~/.dori/bin/slack bot-add <botUserId> --by <who> [--window <seconds, default 120>]
//  --by is the audit record: who approved (the person who runs the bot) plus the link to that confirmation.
//  backs up the config, appends the id to trustedBotUserIds, restarts the adapter if it has not loaded the id,
//  and returns at once; a detached check then waits for the restart and for the bot's first inbound, appends
//  one BOT_CHECK line to slack-service.log and leaves one "[봇 등록 확인]" inbox notice for the lead.
// Check only (never edits the list): node slack-bot-check.mjs <botUserId> [--since <ISO>] [--timeout <seconds, default 120>]
// reason: not_trusted (the running adapter did not load the id), no_inbound_seen (trusted, but no inbox record
// from the bot since --since within the timeout), adapter_not_running, or received.
import {config,selectedConfigPath,configPath,json,atomic} from './slack-common.mjs';
import {readdir,readFile,writeFile,copyFile,rename,appendFile} from 'node:fs/promises';
import {execFile,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const BOT_ID=/^[UBW][A-Z0-9]+$/;
const SERVICES={[configPath]:'com.iyen.dori.slack',[iyenHome()+'/slack-dat-runtime.json']:'com.iyen.dori.slack-dat'};

export function botCheck({health,inbox,botUserId,since}){
 if(!(health.trustedBotUserIds??[]).includes(botUserId))return {ok:false,reason:'not_trusted',botUserId};
 const hit=inbox.find(e=>e.user===botUserId&&e.source!=='dori-watch'&&Date.parse(e.receivedAt)>=Date.parse(since));
 return hit?{ok:true,reason:'received',botUserId,eventId:hit.id}:{ok:false,reason:'no_inbound_seen',botUserId};
}

// Registration never waits for the check: it returns after the config write and the restart request.
export async function botAdd({configFile,botUserId,by,window=120,health,now=new Date(),fs,restart,spawnCheck}){
 const cfg=JSON.parse(await fs.readFile(configFile,'utf8')),list=cfg.trustedBotUserIds??[];
 const added=!list.includes(botUserId);let backup=null;
 if(added){
  backup=configFile+'.bak-'+now.toISOString().replace(/\D/g,'').slice(0,14)+'-botadd';
  await fs.copyFile(configFile,backup);
  const tmp=configFile+'.botadd.tmp';
  await fs.writeFile(tmp,JSON.stringify({...cfg,trustedBotUserIds:[...list,botUserId]},null,1)+'\n',{mode:0o644});
  await fs.rename(tmp,configFile);
 }
 const restarted=!(health.trustedBotUserIds??[]).includes(botUserId);
 if(restarted)await restart();
 const since=now.toISOString();
 const checkPid=spawnCheck(['--since',since,'--report','--by',by,...(restarted?['--after-pid',String(health.pid??0)]:[]),'--timeout',String(window)]);
 return {botUserId,by,added,backup,restarted,since,window,checkPid};
}

export function checkNotice(result,{by,now=new Date()}){
 const detail=result.eventId?' '+result.eventId:'';
 return {
  line:'BOT_CHECK '+result.botUserId+' '+result.reason+detail+' by='+by+' since='+result.since,
  notice:{id:'botadd-'+result.botUserId+'-'+now.getTime(),source:'dori-watch',owner:true,status:'pending',ts:String(now.getTime()/1000),receivedAt:now.toISOString(),botUserId:result.botUserId,text:'[봇 등록 확인] '+result.botUserId+' '+result.reason+detail+' (등록: '+by+', since '+result.since+')'}
 };
}

export async function runBotAdd(botUserId,by,service,window='120'){
 if(!BOT_ID.test(botUserId??''))throw new Error('usage: slack bot-add <botUserId> --by <who> [--window <seconds>]');
 if(!by)throw new Error('bot_add_requires_by');
 if(!/^[1-9]\d*$/.test(window))throw new Error('bot_add_window_must_be_seconds');
 const configFile=selectedConfigPath(),cfg=await config(),label=service??SERVICES[configFile];
 if(!label)throw new Error('bot_add_requires_service');
 const health=await json(cfg.stateDir+'/slack-health.json',{});
 return botAdd({configFile,botUserId,by,window:Number(window),health,fs:{readFile,writeFile,copyFile,rename},
  restart:()=>new Promise((resolve,reject)=>execFile('launchctl',['kickstart','-k','gui/'+process.getuid()+'/'+label],e=>e?reject(e):resolve())),
  spawnCheck:args=>{const p=spawn(process.execPath,[fileURLToPath(import.meta.url),botUserId,...args],{detached:true,stdio:'ignore'});p.unref();return p.pid;}});
}

if(import.meta.main??process.argv[1]===fileURLToPath(import.meta.url)){
 const [botUserId,...rest]=process.argv.slice(2);
 const opt=name=>{const i=rest.indexOf('--'+name);return i<0?undefined:rest[i+1];};
 if(!BOT_ID.test(botUserId??'')){console.error('usage: node slack-bot-check.mjs <botUserId> [--since ISO] [--timeout seconds]');process.exit(2);}
 const cfg=await config();
 const since=opt('since')??new Date().toISOString(),deadline=Date.now()+Number(opt('timeout')??120)*1000;
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const healthPath=cfg.stateDir+'/slack-health.json',afterPid=Number(opt('after-pid')??0);
 let health=await json(healthPath,{});
 // After bot-add restarts the adapter, judge only the new process and the list it loaded.
 while(afterPid&&health.pid===afterPid&&Date.now()<deadline){await sleep(1000);health=await json(healthPath,{});}
 let alive=false;try{process.kill(health.pid,0);alive=true;}catch{}
 let result=alive?null:{ok:false,reason:'adapter_not_running',botUserId};
 while(!result){
  const inbox=[];
  if(cfg.dispatch==='external')inbox.push(...list().filter(e=>e.source===slackSource(selectedConfigPath())&&e.config===selectedConfigPath()));
  else for(const name of await readdir(cfg.stateDir+'/inbox'))if(name.endsWith('.json'))inbox.push(await json(cfg.stateDir+'/inbox/'+name,{}));
  const r=botCheck({health,inbox,botUserId,since});
  if(r.ok||r.reason==='not_trusted'||Date.now()>=deadline)result=r;
  else await sleep(2000);
 }
 result={...result,adapterPid:health.pid,adapterStartedAt:health.startedAt,since};
 if(rest.includes('--report')){
  const {line,notice}=checkNotice(result,{by:opt('by')??'unknown'});
  await appendFile(cfg.stateDir+'/slack-service.log',line+'\n');
  if(cfg.dispatch==='external')enqueue({...notice,source:'bot-notice',config:selectedConfigPath()});
  else await atomic(cfg.stateDir+'/inbox/'+notice.id+'.json',notice);
 }
 console.log(JSON.stringify(result));
 process.exit(result.ok?0:1);
}
