import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hostname} from 'node:os';
process.env.IYEN_PRIVATE_DIR=new URL('../private.example',import.meta.url).pathname;
const {track,redispatchDue,nudgeDue,nudgeText,alertText,telegramAlert,ALERT_MS,REDISPATCH_MS,MAX_REDISPATCH,NUDGE_MS,MAX_NUDGE,TELEGRAM_ALERT_CHAT}=await import('./slack-stuck.mjs');
const {subscriptionProblem,extraUsageProblem}=await import('./pi-lead/start.ts');

test('alerts once after the threshold for the same event',()=>{
 let r=track(null,'Ev1','lead_busy',0);
 assert.equal(r.alert,false);
 r=track(r.tracker,'Ev1','lead_busy',ALERT_MS-1);
 assert.equal(r.alert,false);
 r=track(r.tracker,'Ev1','lead_busy',ALERT_MS);
 assert.equal(r.alert,true);
 r=track(r.tracker,'Ev1','lead_busy',ALERT_MS*5);
 assert.equal(r.alert,false);
});

test('a different event restarts the stuck timer',()=>{
 const first=track(null,'Ev1','lead_busy',0).tracker;
 const r=track(first,'Ev2','lead_busy',ALERT_MS*3);
 assert.equal(r.alert,false);
 assert.equal(r.tracker.since,ALERT_MS*3);
});

test('redelivers an unaccepted submission only after the wait',()=>{
 const at=Date.parse('2026-10-28T12:00:00Z');
 const e={status:'submitted',submittedAt:new Date(at).toISOString()};
 assert.equal(redispatchDue(e,null,at+REDISPATCH_MS-1),false);
 assert.equal(redispatchDue(e,null,at+REDISPATCH_MS),true);
});

test('never redelivers accepted, processing, or exhausted events',()=>{
 const old={submittedAt:'2026-10-28T00:00:00Z'};const now=Date.parse('2026-10-29T00:00:00Z');
 assert.equal(redispatchDue({...old,status:'submitted'},{at:'x'},now),false);
 assert.equal(redispatchDue({...old,status:'processing'},null,now),false);
 assert.equal(redispatchDue({...old,status:'blocked',redispatchCount:MAX_REDISPATCH},null,now),false);
 assert.equal(redispatchDue({status:'blocked',receivedAt:'2026-10-28T00:00:00Z'},null,now),true);
});

test('nudges an accepted-but-unfinished event after the wait, NUDGE_MS apart, at most MAX_NUDGE times',()=>{
 const at=Date.parse('2026-12-16T00:00:00Z');const e={status:'processing',acceptedAt:new Date(at).toISOString()};
 assert.equal(nudgeDue(e,at+NUDGE_MS-1),false);
 assert.equal(nudgeDue(e,at+NUDGE_MS),true);
 const once={...e,nudgeCount:1,nudgedAt:new Date(at+NUDGE_MS).toISOString()};
 assert.equal(nudgeDue(once,at+NUDGE_MS*2-1),false);
 assert.equal(nudgeDue(once,at+NUDGE_MS*2),true);
 assert.equal(nudgeDue({...once,nudgeCount:MAX_NUDGE},at+NUDGE_MS*10),false);
 assert.equal(nudgeDue({...e,status:'submitted'},at+NUDGE_MS*10),false);
 assert.match(nudgeText('Ev1',10,'slack'),/^\[QUEUE\] Ev1 .*slack finish --event Ev1/);
});

test('alert is system-labelled and names the configured lead pane',()=>{
 const text=alertText('Ev1','processing',20,'w18:p1');
 assert.match(text,/^\[수신 알림·자동\]/);
 assert.match(text,/w18:p1/);
 assert.doesNotMatch(text,/wZ:p1/);
});

test('a failed restart is reported with its reason, not as a stuck message',()=>{
 const text=alertText('lead-restart','lead_restart_failed',undefined,'lead','why');
 assert.match(text,/^\[수신 알림·자동\] 이연이를 다시 시작하지 못했어요\.\n• 이유: why\n/);
 assert.doesNotMatch(text,/undefined|Slack 메시지/);
});

const halted=reason=>alertText('lead-halt','lead_halted',5,'lead',reason);
const haltedWith=(reason,action='')=>'[수신 알림·자동] 이연이가 5분째 멈춰 있어요.\n• 상태: Claude 구독 호출이 실패해 멈춤\n• 이유: '+reason+'\n'+action+
 '• 다른 계정이나 토큰 과금으로 넘어가지 않습니다. 리드가 켜져 있으면 호출이 다시 될 때 멈춘 일을 스스로 이어 갑니다. 시작하다 멈춘 경우에는 원인을 해결한 뒤 `iyen lead restart --reason 재시작`으로 켜 주세요.';
const SIGN_IN='• 할 일: '+hostname()+' 기기에서 `claude`를 실행하고 `/login`으로 다시 로그인해 주세요.\n';
const SUBSCRIBE='• 할 일: '+hostname()+' 기기에서 `claude`를 실행하고 `/login`으로 Claude 구독이 있는 계정에 로그인해 주세요.\n';
const refused=result=>extraUsageProblem(JSON.stringify({type:'result',is_error:true,result}));

test('a halt for a missing login says to sign in on this device',()=>{
 for(const reason of [subscriptionProblem({loggedIn:false}),'Not logged in · Please run /login'])assert.equal(halted(reason),haltedWith(reason,SIGN_IN));
});

test('a halt for an expired login says to sign in on this device, at the start and while the lead runs',()=>{
 const texts=['OAuth token has expired','OAuth access token has expired','Login expired · Please run /login','OAuth token revoked · Please run /login','Please run /login · API Error: 401',
  'Failed to authenticate: OAuth session expired and could not be refreshed','Your login expired. Sign in again to continue.','Claude Code error: authentication_failed'];
 for(const reason of texts.flatMap(text=>[refused(text),text]))assert.equal(halted(reason),haltedWith(reason,SIGN_IN));
});

test('a halt for a login without a subscription asks for the subscription account',()=>{
 for(const status of [{loggedIn:true,authMethod:'api_key',subscriptionType:null},{loggedIn:true,authMethod:'claude.ai',subscriptionType:null}]){
  const reason=subscriptionProblem(status);
  assert.equal(halted(reason),haltedWith(reason,SUBSCRIBE));
 }
});

test('a halt for a limit or anything else that is not the login keeps its text',()=>{
 const limit="You've hit your limit · resets 6pm (Asia/Seoul)";
 for(const reason of [limit,refused(limit),refused(undefined),extraUsageProblem(JSON.stringify({type:'result'})),'spawn claude ENOENT','claude printed nothing',
  'unknown provider error','Claude Code exited unexpectedly\nMCP session expired'])assert.equal(halted(reason),haltedWith(reason));
});

test('telegram alert posts the text to the owner chat and surfaces API failures',async()=>{
 assert.equal(TELEGRAM_ALERT_CHAT,'@owner');
 const calls=[];
 const ok=async(url,init)=>{calls.push({url,body:JSON.parse(init.body)});return {ok:true,status:200,json:async()=>({ok:true})};};
 await telegramAlert('hi',{token:'T',fetch:ok});
 assert.deepEqual(calls,[{url:'https://api.telegram.org/botT/sendMessage',body:{chat_id:'100000000000000002',text:'hi'}}]);
 const bad=async()=>({ok:false,status:403,json:async()=>({ok:false,error_code:403})});
 await assert.rejects(telegramAlert('hi',{token:'T',fetch:bad}),/telegram_403/);
});
