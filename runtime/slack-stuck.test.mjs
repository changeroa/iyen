import {test} from 'node:test';
import assert from 'node:assert/strict';
process.env.IYEN_PRIVATE_DIR=new URL('../private.example',import.meta.url).pathname;
const {track,redispatchDue,nudgeDue,nudgeText,alertText,telegramAlert,ALERT_MS,REDISPATCH_MS,MAX_REDISPATCH,NUDGE_MS,MAX_NUDGE,TELEGRAM_ALERT_CHAT}=await import('./slack-stuck.mjs');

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

test('telegram alert posts the text to the owner chat and surfaces API failures',async()=>{
 assert.equal(TELEGRAM_ALERT_CHAT,'@owner');
 const calls=[];
 const ok=async(url,init)=>{calls.push({url,body:JSON.parse(init.body)});return {ok:true,status:200,json:async()=>({ok:true})};};
 await telegramAlert('hi',{token:'T',fetch:ok});
 assert.deepEqual(calls,[{url:'https://api.telegram.org/botT/sendMessage',body:{chat_id:'100000000000000002',text:'hi'}}]);
 const bad=async()=>({ok:false,status:403,json:async()=>({ok:false,error_code:403})});
 await assert.rejects(telegramAlert('hi',{token:'T',fetch:bad}),/telegram_403/);
});
