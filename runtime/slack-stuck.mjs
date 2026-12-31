import {iyenHome} from './home.mjs';
import {joinPoint} from './aspects/index.mjs';
import {readFile} from 'node:fs/promises';
import {homedir,hostname} from 'node:os';
import {setDefaultAutoSelectFamily} from 'node:net';
import {setDefaultResultOrder} from 'node:dns';
// The Mac's IPv6 route to api.telegram.org is dead and Node's 250 ms family fallback times out first; use IPv4 as telegram-common does.
setDefaultAutoSelectFamily(false);setDefaultResultOrder('ipv4first');
// Detects Slack events stuck between the inbox and the lead pane, and decides when to alert or redeliver.
export const ALERT_MS=10*60*1000;
export const PROCESSING_ALERT_MS=20*60*1000;
export const REDISPATCH_MS=10*60*1000;
export const MAX_REDISPATCH=2;
export const NUDGE_MS=10*60*1000;
export const MAX_NUDGE=2;
export const TELEGRAM_ALERT_CHAT='@owner';

// An accepted event the lead never finished gets a reminder line in the lead pane, at most MAX_NUDGE times, NUDGE_MS apart.
export function nudgeDue(e,now){
 if(e.status!=='processing'||(e.nudgeCount??0)>=MAX_NUDGE)return false;
 const at=Date.parse(e.nudgedAt??e.acceptedAt??e.submittedAt??e.receivedAt);
 return Number.isFinite(at)&&now-at>=NUDGE_MS;
}
export function nudgeText(id,minutes,command){
 return '[QUEUE] '+id+' 접수 후 미완료 '+minutes+'분: 처리 끝났으면 '+command+' finish --event '+id+', 아니면 지금 마무리하고 finish';
}

// Tracks how long one event has been stuck; alerts once per event after the threshold.
export function track(prev,id,reason,now,threshold=ALERT_MS){
 const t=prev&&prev.id===id?prev:{id,since:now,alerted:false};
 const alert=!t.alerted&&now-t.since>=threshold;
 return {tracker:{...t,reason,alerted:t.alerted||alert},alert};
}

// A submitted or failed delivery that was never accepted may be redelivered once the lead is idle again.
export function redispatchDue(e,accepted,now){
 if(accepted||!['submitted','blocked'].includes(e.status))return false;
 if((e.redispatchCount??0)>=MAX_REDISPATCH)return false;
 const at=Date.parse(e.submittedAt??e.receivedAt);
 return Number.isFinite(at)&&now-at>=REDISPATCH_MS;
}

// A legacy blocked submission was retryable. Unified leases require explicit operator recovery.
export async function recover(e,cfg,{accepted,now,leadState,deliver,command}){
 if(e.eventId&&e.status==='blocked')return null;
 const monitor=cfg.leadTransport==='monitor',id=e.eventId??e.id;
 if(redispatchDue(e,accepted,now)&&(monitor||await leadState(cfg.leadPane)==='idle'))
  return {submittedAt:undefined,reason:undefined,status:'pending',redispatchCount:(e.redispatchCount??0)+1};
 if(!nudgeDue(e,now)||monitor||await leadState(cfg.leadPane)!=='idle')return null;
 const minutes=Math.round((now-Date.parse(e.acceptedAt??e.submittedAt??e.receivedAt))/60000);
 const result=await deliver(cfg.leadPane,nudgeText(id,minutes,command),{submitLeftover:!e.eventId});
 if(['delivered','queued'].includes(result))return {nudgeCount:(e.nudgeCount??0)+1,nudgedAt:new Date(now).toISOString()};
 console.error('nudge_failed '+id+' '+result);
 return null;
}

export async function notify(cfg,{id,reason,minutes,detail},post){
 if(cfg.alertsEnabled===false)return;
 const text=alertText(id,reason,minutes,cfg.leadPane,detail);
 if(post)try{await post(text);console.log('ALERT '+id+' '+reason);}catch(e){console.error('alert_failed '+e.message);}
 if(cfg.telegramAlertDryRun){console.log('TELEGRAM_ALERT_DRYRUN '+id);return;}
 try{
  const token=(await readFile(cfg.telegramTokenFile??iyenHome()+'/telegram.token','utf8')).trim();
  await telegramAlert(text,{token,chatId:cfg.telegramAlertChat??TELEGRAM_ALERT_CHAT});
  console.log('TELEGRAM_ALERT '+id);
 }catch(e){console.error('telegram_alert_failed '+e.message);}
}

const labels={
 lead_busy:'이연이 창이 계속 바쁨 상태',
 lead_missing:'이연이 창을 찾을 수 없음',
 lead_failed:'이연이 창 상태 확인 실패',
 submitted:'전달했지만 접수되지 않음',
 dispatching:'건넸지만 아직 대화에 들어가지 않음',
 blocked:'전달 실패',
 processing:'접수했지만 완료되지 않음',
 lead_halted:'Claude 구독 호출이 실패해 멈춤'
};
// The reasons come from pi-lead/start.ts and, while the lead runs, from Claude Code itself. The dispatcher runs on the lead's device.
const SIGNED_OUT=/not logged in|login expired|please run \/login|failed to authenticate|authentication_failed|oauth (?:access )?token (?:has )?(?:been )?(?:expired|revoked)/i;
function signIn(reason){
 const how='• 할 일: '+hostname()+' 기기에서 `claude`를 실행하고 `/login`으로 ';
 if(/without a subscription/.test(reason))return how+'Claude 구독이 있는 계정에 로그인해 주세요.\n';
 return SIGNED_OUT.test(reason)?how+'다시 로그인해 주세요.\n':'';
}
export function alertText(id,reason,minutes,pane,detail){
 if(reason==='lead_restart_failed')return '[수신 알림·자동] 이연이를 다시 시작하지 못했어요.\n• 이유: '+detail+'\n• 그동안 온 메시지는 수신함에 남고, 이연이가 켜지면 전달돼요.';
 if(reason==='lead_halted')return '[수신 알림·자동] 이연이가 '+minutes+'분째 멈춰 있어요.\n• 상태: '+labels[reason]+'\n• 이유: '+detail+'\n'+signIn(detail)+'• 다른 계정이나 토큰 과금으로 넘어가지 않습니다. 리드가 켜져 있으면 호출이 다시 될 때 멈춘 일을 스스로 이어 갑니다. 시작하다 멈춘 경우에는 원인을 해결한 뒤 `iyen lead restart --reason 재시작`으로 켜 주세요.';
 return '[수신 알림·자동] Slack 메시지 '+id+'가 '+minutes+'분째 처리되지 않고 있어요.\n• 상태: '+(labels[reason]??reason)+'\n• 이연이 창('+pane+') 입력창에 글이 남아 있거나 작업이 멈췄을 수 있어요.';
}

// Mirrors the owner alert to Telegram so it does not depend on the lead or Slack.
export const telegramAlert=(text,options)=>sendTelegram(text,{chatId:TELEGRAM_ALERT_CHAT,...options});
const sendTelegram=joinPoint('telegram.send',async(text,{token,chatId,fetch:f=fetch})=>{
 const r=await f('https://api.telegram.org/bot'+token+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:chatId,text}),signal:AbortSignal.timeout(20000)});
 const body=await r.json().catch(()=>({}));
 if(!r.ok||body.ok!==true)throw new Error('telegram_'+(body.error_code??r.status));
});
