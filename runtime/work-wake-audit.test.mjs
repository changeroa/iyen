import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {auditWorkWake,kstWindow,readAuditInbox} from './work-wake-audit.mjs';

const day='2026-12-30',at='2026-12-29T15:00:00Z',now=Date.parse('2026-12-31T00:00:00Z');
const config={workWake:{mode:'on',botUserIds:['BOT']}};
const event=(id,extra={})=>({source:'slack',id,user:'BOT',channel:'C123',receivedAt:at,at,text:'진행: 원문',...extra});
const audit=(events,extra={})=>auditWorkWake({events,day,now,config,...extra});

test('KST midnight boundaries and real calendar validation',()=>{
 assert.equal(kstWindow(day).start,Date.parse(at));
 for(const bad of ['2026-02-30','2026-13-01','30-12-2026'])assert.throws(()=>kstWindow(bad));
 const r=audit([event('before',{receivedAt:'2026-12-29T14:59:59.999Z'}),event('start'),event('end',{receivedAt:'2026-12-30T15:00:00Z'})]);
 assert.equal(r.counts.bot.count,1);
 assert.equal(r.completeDay,true);
 assert.equal(audit([],{now:Date.parse(at)}).completeDay,false);
});

test('counts and links retain held history after release without altering originals',()=>{
 const events=[event('123.456',{wakeGate:{verdict:'hold',reason:'routine',at,until:'2026-12-29T15:10:00Z'}}),
  event('124.456',{wakeGate:{verdict:'wake',reason:'max_wait',at,until:'2026-12-29T15:10:00Z',deliveredAt:'2026-12-29T15:10:01Z'}}),
  event('125.456',{wakeGate:{verdict:'wake',reason:'called',at,deliveredAt:at}})];
 const before=JSON.stringify(events),r=audit(events);
 assert.equal(JSON.stringify(events),before);
 assert.equal(r.counts.bot.count,3);
 assert.equal(r.counts.immediate.count,1);
 assert.equal(r.counts.held.count,2);
 assert.equal(r.counts.delivered.count,2);
 assert.equal(r.counts.pending.count,1);
 assert.equal(r.overdueHolds.length,1);
 assert.equal(r.counts.held.items[0].link,'https://slack.com/archives/C123/p123456');
 assert.equal(JSON.stringify(r).includes('진행: 원문'),false);
});

test('absent stamps and overdue holds never manufacture confirmed misses or effect',()=>{
 const r=audit([event('x',{status:'handled',handledAt:at,wakeGate:{verdict:'hold',until:at}})]);
 assert.equal(r.counts.missing.status,'unverified');
 assert.equal(r.counts.missing.count,null);
 assert.equal(r.counts.delivered.count,0);
 assert.equal(r.firstResponse.calledBot.medianMs,null);
 assert.equal(r.wakeRatio.value,null);
});

test('outage and hot rollback are separate release groups, not immediate hold history loss',()=>{
 const r=audit(['db_unavailable','node_silent','disabled'].map((reason,i)=>event(String(i),{wakeGate:{verdict:'wake',reason,until:at}})));
 assert.equal(r.groups.outage.db_unavailable.length,1);
 assert.equal(r.groups.outage.node_silent.length,1);
 assert.equal(r.groups.rollback.disabled.length,1);
 assert.equal(r.counts.immediate.count,0);
});

test('independent complete action evidence is required for missing and response results',()=>{
 const evidence={coverage:{expected:true,deliveries:true,responses:true},expected:[{eventId:'slack-x',dueAt:at},{eventId:'slack-lost',dueAt:at}],
  deliveries:[{eventId:'slack-x',at,actionId:'a'},{eventId:'slack-x',at,actionId:'a'},{eventId:'slack-x',at,actionId:'b'}],
  responses:[{eventId:'slack-x',at:'2026-12-29T15:00:12Z',actionId:'response'}]};
 const r=audit([event('x',{mention:true})],{evidence});
 assert.equal(r.counts.missing.count,1);
 assert.equal(r.counts.missing.items[0].eventId,'slack-lost');
 assert.equal(r.counts.duplicate.items[0].kind,'multiple_delivery_actions');
 assert.equal(r.firstResponse.calledBot.medianMs,12000);
 assert.equal(r.wakeRatio.status,'unverified');
 const partial=audit([event('x')],{evidence:{...evidence,coverage:{}}});
 assert.equal(partial.counts.missing.count,null);
 assert.equal(partial.firstResponse.calledBot.medianMs,null);
});

test('source identity deduplication, not text equality, controls counts',()=>{
 const r=audit([event('x'),event('x'),event('x',{source:'slack-dat'})]);
 assert.equal(r.counts.bot.count,2);
 assert.equal(r.counts.duplicate.items[0].copies,2);
 assert.equal(r.counts.duplicate.status,'partial_input_only');
});

test('missed is an acted-on held message without same-work DB/mention wake within ten minutes',()=>{
 const held=event('x',{wakeGate:{verdict:'hold',until:at},threadTs:'123.456'});
 const evidence={coverage:{actions:true,wakes:true},actions:[{eventId:'slack-x',at,actionId:'merge',type:'merge',workKeys:['ticket:IYEN-400']}],wakes:[]};
 assert.equal(audit([held],{evidence}).counts.missed.count,1);
 assert.equal(audit([held]).counts.missed.count,null);
 const wake={at:'2026-12-29T15:10:00Z',actionId:'wake',kind:'db',workKeys:['ticket:IYEN-400']};
 assert.equal(audit([held],{evidence:{...evidence,wakes:[wake]}}).counts.missed.count,0);
 assert.equal(audit([held],{evidence:{...evidence,wakes:[{...wake,at:'2026-12-29T15:10:00.001Z'}]}}).counts.missed.count,1);
 assert.equal(audit([held],{evidence:{...evidence,wakes:[{...wake,workKeys:['ticket:OTHER']}]}}).counts.missed.count,1);
 const helper={...held,source:'lane'};
 const helperEvidence={...evidence,actions:[{...evidence.actions[0],eventId:'lane-x'}]};
 assert.equal(audit([helper],{evidence:helperEvidence}).counts.missed.count,1);
});

test('turn ratio uses actual execution calls and first responses use posting time per cohort',()=>{
 const events=[event('owner',{owner:true,principal:true,receivedAt:'2026-12-29T15:00:10Z'}),event('bot',{mention:true})];
 const evidence={ruleVersion:'leadwake.py:pinned',coverage:{turns:true,responses:true},turns:[
  {eventId:'slack-owner',at,turnId:'t1',wakeActionId:'w1',messageKind:'owner',executionToolCalls:[]},
  {eventId:'slack-bot',at,turnId:'t2',wakeActionId:'w2',messageKind:'calledBot',executionToolCalls:['actual-action']}],
  responses:[{eventId:'slack-owner',actionId:'r1',at:'2026-12-29T15:00:10Z'},{eventId:'slack-bot',actionId:'r2',at:'2026-12-29T15:00:20Z'}]};
 const r=audit(events,{evidence});
 assert.equal(r.wakeRatio.numerator,1);
 assert.equal(r.wakeRatio.denominator,2);
 assert.equal(r.wakeRatio.value,0.5);
 assert.equal(r.wakeRatio.byKind.owner.numerator,1);
 assert.equal(r.firstResponse.owner.medianMs,10000);
 assert.equal(r.firstResponse.calledBot.medianMs,20000);
 assert.equal(audit(events,{evidence:{...evidence,ruleVersion:null}}).wakeRatio.status,'unverified');
 const waiting=audit(events,{evidence:{...evidence,responses:[]}});
 assert.equal(waiting.firstResponse.owner.status,'unverified');
 assert.equal(waiting.firstResponse.owner.unanswered.length,1);
 assert.ok(waiting.firstResponse.owner.unanswered[0].waitingMs>0);
});

test('temporary inbox/config CLI is read-only and rejects malformed input',()=>{
 const dir=mkdtempSync(join(tmpdir(),'work-wake-audit-'));
 try{
  const file=join(dir,'slack-x.json'),original=JSON.stringify(event('x'));
  writeFileSync(file,original);
  writeFileSync(join(dir,'active-event.json'),'{}');
  assert.equal(readAuditInbox(dir).length,1);
  const cfg=join(dir,'config.txt');writeFileSync(cfg,JSON.stringify(config));
  const run=spawnSync(process.execPath,[new URL('./work-wake-audit.mjs',import.meta.url).pathname,'--inbox',dir,'--config',cfg,'--day',day,'--now','2026-12-31T00:00:00Z'],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).counts.bot.count,1);
  assert.equal(readFileSync(file,'utf8'),original);
  writeFileSync(file,'{');
  assert.throws(()=>readAuditInbox(dir));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
