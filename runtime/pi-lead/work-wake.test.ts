import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {enqueue,list,readEvent} from '../inbox.mjs';
import {idsOf} from '../aspects/personal.mjs';
import {createDispatcher} from '../lead-dispatcher.mjs';
import {command} from '../inbox-command.mjs';
import {claimLease} from './lease.ts';

process.env.IYEN_PRIVATE_DIR=new URL('../../private.example',import.meta.url).pathname;
const T=Date.parse('2026-12-31T00:00:00Z'),MIN=60000;
async function setup(t:any,first:any={}){
 const dir=await mkdtemp(join(tmpdir(),'work-wake-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let now=T,busy=false,mode='on',down=false,hang=false,healthy=true,turns:any[]=[],waiting:string[]=[],slow=0,fault:any=null;
 const out:any[]=[];
 await claimLease(dir,{pid:process.pid,sessionId:'test'},{started:async()=>null});
 const query=async()=>{now+=slow;if(fault)return fault();if(hang)return new Promise(()=>{});if(down)throw Error('db down');return {healthy,at:new Date(now).toISOString(),turns,waiting};};
 const config=()=>({mode,botUserIds:['BOT','UDEV','UPLAN']});
 let tick:any;
 const restart=()=>tick=createDispatcher({dir,cfg:{leadPane:'lead',leadTransport:'pi',batch:true},clock:()=>now,
  leadState:async()=>busy?'busy':'idle',alert:async()=>{},link:{deliver:async(e:any)=>{out.push(e);return 'persisted';}} as any,
  workWakeConfig:config,workWakeQuery:query});
 restart();turns=first.turns??[];
 const at=async(ms:number)=>{now=T+ms;await tick();await new Promise(r=>setImmediate(r));};
 const add=(id:string,more:any={})=>enqueue({source:'slack',id,user:'BOT',text:'착수: 결과 전달 준비 / 예상 10분',
  channel:'C1',threadTs:'1.1',ts:String(now/1000)+'.'+id,at:new Date(now).toISOString(),...more},dir);
 const finish=async(id:string)=>{await command('accept',id,dir);await command('finish',id,dir);};
 await at(0);await at(0); // the first snapshot, and the turns in it as the baseline, before incoming test posts
 return {dir,out,at,add,finish,restart,get:(id:string)=>readEvent(dir,id),
  mode:(v:string)=>mode=v,busy:(v:boolean)=>busy=v,down:()=>down=true,silent:()=>healthy=false,hang:()=>hang=true,turns:(v:any[])=>turns=v,waiting:(v:string[])=>waiting=v,slow:(v:number)=>slow=v,fault:(v:any)=>fault=v};
}

test('routine bot posts are held, exact mentions and DM bypass',async t=>{
 const h=await setup(t);h.add('1');await h.at(1000);assert.equal(h.out.length,0);
 assert.equal(h.get('slack-1').wakeGate.verdict,'hold');
 h.add('2',{text:'<@U0TEST00037> 확인 부탁합니다'});await h.at(2000);
 assert.equal(h.out.length,1);assert.ok(h.out[0].eventId==='slack-2');await h.finish('slack-2');
 await h.at(3000);assert.equal(h.out.length,2);assert.equal(h.get('slack-1').text,'착수: 결과 전달 준비 / 예상 10분');
});

test('the lead\'s own ID comes from the settings; without one the message waits like any other and the setting is named',async t=>{
 const before=process.env.IYEN_PRIVATE_DIR,said:string[]=[];
 process.env.IYEN_PRIVATE_DIR=join(tmpdir(),'no-such-private-folder');t.after(()=>{process.env.IYEN_PRIVATE_DIR=before;});
 t.mock.method(process.stderr,'write',(text:string)=>said.push(text)>0);
 const h=await setup(t);h.add('1',{text:'착수: <@U0TEST00037> 요청 반영 / 예상 5분'});await h.at(1000);
 assert.notEqual(h.get('slack-1').wakeGate.reason,'called');
 assert.match(said.join(''),/setting missing: identity\/people\.json roles\.iyen\.slack/);
 process.env.IYEN_PRIVATE_DIR=before;assert.deepEqual(idsOf('iyen','slack'),['U0TEST00037']);
 h.add('2',{text:'착수: <@U0TEST00037> 요청 반영 / 예상 5분'});await h.at(2000);assert.equal(h.get('slack-2').wakeGate.reason,'called');
});

test('subscription errors steer a busy lead while routine bot posts remain held',async t=>{
 const h=await setup(t);h.add('1');await h.at(1000);h.busy(true);
 h.add('quota',{source:'subscription',kind:'error',text:'quota exhausted'});await h.at(2000);
 assert.equal(h.out.length,1);assert.equal(h.out[0].eventId,'subscription-quota');
 assert.equal(h.get('subscription-quota').class,'needed');assert.equal(h.get('subscription-quota').status,'submitted');
 assert.equal(h.get('slack-1').status,'pending');assert.equal(h.get('slack-1').wakeGate.verdict,'hold');
 assert.doesNotMatch(h.out[0].text,/slack-1/);
 await h.finish('subscription-quota');await h.at(3000);assert.equal(h.out.length,1);
});

test('a subscription error does not wait for a hung DB, and the held post still comes after it',async t=>{
 const h=await setup(t);h.add('1');await h.at(1000);h.busy(true);h.hang();
 h.add('quota',{source:'subscription',kind:'error',text:'quota exhausted'});
 const before=performance.now();await h.at(40000);assert.ok(performance.now()-before<900,'waited for the DB');
 assert.deepEqual(h.out.map((e:any)=>e.eventId),['subscription-quota']);assert.equal(h.get('slack-1').status,'pending');
 await h.finish('subscription-quota');h.busy(false);await h.at(41000);
 assert.equal(h.out.length,2);assert.equal(h.out[1].eventId,'slack-1');
});

test('owner delivery is alone and does not wait for a hung DB, even during lead work',async t=>{
 const h=await setup(t);h.add('1');await h.at(1000);h.busy(true);h.hang();
 h.add('2',{owner:true,principal:true,user:'OWNER',text:'이것부터'});
 await h.at(16000);assert.equal(h.out.length,1);assert.equal(h.out[0].eventId,'slack-2');
 assert.equal(h.get('slack-1').status,'pending');assert.doesNotMatch(h.out[0].text,/slack-1/);
});

test('ten-minute fake clock, dispatcher restart, independent receipts and retained source IDs',async t=>{
 const h=await setup(t);h.add('1');h.add('2');await h.at(1000);h.restart();await h.at(2000);await h.at(3000);
 assert.equal(h.out.length,0);await h.at(10*MIN);assert.equal(h.out.length,1);
 assert.match(h.out[0].text,/slack-1/);assert.match(h.out[0].text,/slack-2/);
 await h.finish('slack-1');await h.finish('slack-2');await h.at(10*MIN+1000);await h.at(11*MIN);
 assert.equal(h.out.length,1);assert.equal(h.get('slack-1').wakeGate.deliveredAt,new Date(T+10*MIN).toISOString());
});

test('hot disable drains held originals once, not in a lossy digest',async t=>{
 const h=await setup(t);h.add('1');h.add('2');await h.at(1000);h.mode('off');h.restart();await h.at(2000);
 assert.equal(h.out.length,1);assert.match(h.out[0].text,/slack-1/);assert.match(h.out[0].text,/slack-2/);
 for(const id of ['1','2']){assert.equal(h.get('slack-'+id).wakeGate.reason,'disabled');await h.finish('slack-'+id);}
 await h.at(3000);assert.equal(h.out.length,1);
});

test('DB error, timeout or silent-node result fail open and drain held work',async t=>{
 for(const variant of ['error','timeout','silent'])await t.test(variant,async st=>{
  const h=await setup(st);h.add('1');await h.at(1000);
  if(variant==='error')h.down();else if(variant==='timeout')h.hang();
  else h.silent();
  await h.at(16000);await h.at(variant==='timeout'?31000:17000);
  assert.equal(h.out.length,1);assert.equal(h.get('slack-1').wakeGate.verdict,'wake');
 });
});

test('DB turn including acceptance and failed waited run wakes once across restarts and links raw result',async t=>{
 const h=await setup(t);h.turns([{ob_id:'ob:test',title:'검사 결과',ticket:'IYEN-400',state:'claimed_done',rev:3,submission:1,
  reason:'accept',waits_for:null,alerts:[],ended:[]}]);
 h.add('1',{text:'진행: IYEN-400 결과 준비'});await h.at(16000);await h.at(17000);
 assert.equal(h.out.length,1);assert.equal(h.out[0].eventId,'slack-1');assert.equal(h.get('slack-1').wakeGate.reason,'db_accept');
 await h.finish('slack-1');h.restart();await h.at(18000);await h.at(19000);assert.equal(h.out.length,1);
 h.turns([{ob_id:'ob:waiting',title:'레인 기다림',state:'open',rev:1,waits_for:'ob:lane',alerts:[],ended:[{key:'run:lane/end',outcome:'failed'}]}]);
 await h.at(34000);await h.at(35000);assert.equal(h.out.length,2);assert.equal(list(h.dir).filter(e=>e.source==='work-wake').length,1);
});

test('unknown or blocked bot text wakes and may steer an active lead without owner authority',async t=>{
 const h=await setup(t);h.busy(true);h.add('1',{text:'막힘: DB 권한 오류입니다'});await h.at(1000);
 assert.equal(h.out.length,1);assert.equal(h.get('slack-1').class,'needed');assert.equal(h.get('slack-1').owner,undefined);
});

test('parent and unlabelled lanes retain routing, verified helper status waits, stop does not wait',async t=>{
 const h=await setup(t);
 for(const [id,more] of [['parent',{}],['unknown',{helperParent:'t1'}],['helper1',{helperParent:'t1',helperVerified:true}],['helper2',{helperParent:'t1',helperVerified:true}]] as any[])
  h.add(id,{source:'lane',terminal:id,kind:'status',status:'working',text:'상태 바뀜',...more});
 await h.at(1000);
 assert.equal(h.get('lane-helper1').status,'pending');assert.equal(h.get('lane-helper2').status,'pending');
 // Unknown ordinary lane notices still use the original digest. Helper notices must not be folded into that digest.
 assert.equal(h.get('lane-helper1').digestId,undefined);
 h.add('stopped',{source:'lane',terminal:'helper1',helperParent:'t1',helperVerified:true,kind:'halted',text:'멈춤'});
 await h.at(2000);assert.ok(list(h.dir).some(e=>e.id==='stopped'&&e.wakeGate?.verdict==='wake'));
});

test('recording reply obligations do not override routine batching',async t=>{
 const h=await setup(t);h.add('1');const ref=`msg:slack:C1/${h.get('slack-1').ts}#iyen`;
 h.turns([{ob_id:'ob:reply:'+ref,kind:'reply',title:'부른 글에 답하기',source_ref:ref,state:'open',rev:1,waits_for:null,alerts:[]}]);
 await h.at(16000);await h.at(17000);assert.equal(h.out.length,0);assert.equal(h.get('slack-1').wakeGate.verdict,'hold');
});

test('the ten-minute maximum still submits a bounded batch while the lead is busy',async t=>{
 const h=await setup(t);h.add('1');h.add('2');await h.at(1000);h.busy(true);
 // Maintain fresh snapshots while a different task keeps the lead busy.
 for(let seconds=15;seconds<=600;seconds+=15){await h.at(seconds*1000);await h.at(seconds*1000+1);}
 assert.equal(h.out.length,1);assert.match(h.out[0].text,/slack-1/);assert.match(h.out[0].text,/slack-2/);
});

const queueAlert=(...subjects:string[])=>({source:'overdue',owner:true,user:undefined,channel:undefined,threadTs:undefined,ts:undefined,
 text:'[감시] 이연이가 볼 것\n'+subjects.map(s=>`- [시작 안 함] ${s} 줄에 시작 못 한 일 9건. 가장 오래된 것: 완료 확인 요청`).join('\n'),
 alerts:subjects.map(subject=>({rule:'not_started',subject}))});

test('a watch alert about a normal queue waits ten minutes across a restart, then comes once under its own ID',async t=>{
 const h=await setup(t);h.waiting(['dev']);await h.at(16000);
 h.add('q',queueAlert('dev'));const text=h.get('overdue-q').text;await h.at(17000);h.restart();await h.at(18000);await h.at(19000);
 assert.equal(h.out.length,0);assert.equal(h.get('overdue-q').wakeGate.verdict,'hold');
 for(let s=30;s<=600;s+=15){await h.at(s*1000);if(s<600)assert.equal(h.out.length,0);}
 await h.at(616000);assert.equal(h.out.length,1);assert.equal(h.out[0].eventId,'overdue-q');assert.equal(h.get('overdue-q').text,text);
 await h.finish('overdue-q');await h.at(617000);await h.at(631000);assert.equal(h.out.length,1);
});

test('a held queue alert is let go once when the bot goes idle, the DB fails or the switch is off',async t=>{
 for(const [variant,change] of [['idle',(h:any)=>h.waiting([])],['db',(h:any)=>h.down()],['silent',(h:any)=>h.silent()],['off',(h:any)=>h.mode('off')]] as any[])await t.test(variant,async st=>{
  const h=await setup(st);h.waiting(['dev']);await h.at(16000);h.add('q',queueAlert('dev'));await h.at(17000);assert.equal(h.out.length,0);
  change(h);await h.at(32000);await h.at(33000);
  assert.equal(h.out.length,1);assert.equal(h.out[0].eventId,'overdue-q');
  await h.finish('overdue-q');await h.at(34000);assert.equal(h.out.length,1);
 });
});

test('a watch alert with any other line, or without its facts, comes at once',async t=>{
 for(const [variant,more] of [['idle bot in it',queueAlert('dev','pm')],['deadline in it',{...queueAlert('dev'),alerts:[{rule:'not_started',subject:'dev'},{rule:'overdue',subject:'ob:x'}]}],
  // The old watch: dev called the lead and the lead has not answered. It is the lead's turn, not dev's queue.
  ['old watch',{...queueAlert('dev'),alerts:undefined,text:'[OVERDUE] 봇 확인 필요\nMENTION_UNACKED dev C1/1.0 2.0 이연이 멘션 11분째 답 없음'}]] as any[])await t.test(variant,async st=>{
  const h=await setup(st);h.waiting(['dev']);await h.at(16000);h.add('q',more);await h.at(17000);
  assert.equal(h.out.length,1);assert.equal(h.get('overdue-q').wakeGate,undefined);
 });
});

const turn=(id:string,more:any={})=>({ob_id:'ob:'+id,kind:'handoff',title:id,state:'open',rev:1,submission:0,reason:'turn',waits_for:null,started_at:null,alerts:[],ended:[],...more});
const late=(id:string,more:any={})=>turn(id,{alerts:[{id:'7',rule:'overdue',subject:'ob:'+id,episode:'e1',raised_at:new Date(T).toISOString(),delivered_at:null}],...more});
const dbEvents=(h:any)=>list(h.dir).filter((e:any)=>e.source==='work-wake');

test('turns that were open when the switch went on are only written down; a new or changed one wakes, also after a restart or an off spell',async t=>{
 const h=await setup(t,{turns:[turn('old'),turn('changes'),late('late')]});
 await h.at(1000);await h.at(16000);await h.at(17000);assert.equal(dbEvents(h).length,0);
 // The watch delivers the late one itself. That it then is a plain turn again is nothing new.
 h.turns([turn('old'),turn('changes',{rev:2}),turn('late')]);await h.at(32000);await h.at(33000);
 assert.deepEqual(dbEvents(h).map((e:any)=>e.workSubject),['ob:changes']);
 h.restart();await h.at(34000);await h.at(35000);await h.at(50000);assert.equal(dbEvents(h).length,1);
 h.mode('off');await h.at(51000);h.turns([turn('old'),turn('changes',{rev:2}),turn('late'),turn('new')]);await h.at(70000);
 assert.equal(dbEvents(h).length,1);
 h.mode('on');h.restart();await h.at(90000);await h.at(91000);
 assert.deepEqual(dbEvents(h).map((e:any)=>e.workSubject).sort(),['ob:changes','ob:new']);
});

test('the duty to answer a message in the inbox does not wake again; once late it does, one time',async t=>{
 const cases=[['telegram',{source:'telegram',user:'OWNER',owner:true,channel:undefined,threadTs:undefined,ts:undefined,text:'이거 봐 줘'},'telegram-62-1000940','msg:telegram:62/1000940#iyen'],
  ['slack',{text:'<@U0TEST00037> 확인 부탁합니다',mention:true,ts:'5.5'},'5.5','msg:slack:C1/5.5#iyen']] as any[];
 for(const [name,item,id,ref] of cases)await t.test(name,async st=>{
  const h=await setup(st);h.add(id,item);await h.at(1000);assert.equal(h.out.length,1);
  const ob='reply:'+ref,more={kind:'reply',source_ref:ref};
  h.turns([turn(ob,more)]);await h.at(16000);await h.at(17000);
  await h.finish(h.out[0].eventId);await h.at(32000);await h.at(33000);assert.equal(dbEvents(h).length,0);
  h.turns([late(ob,more)]);await h.at(48000);await h.at(49000);assert.equal(dbEvents(h).length,1);assert.equal(dbEvents(h)[0].wakeGate.reason,'db_overdue');
  // The same lateness raised again under another number, then delivered by the watch.
  h.turns([late(ob,{...more,alerts:[{...late(ob).alerts[0],id:'8'}]})]);await h.at(64000);await h.at(65000);
  h.turns([turn(ob,more)]);await h.at(80000);await h.at(81000);assert.equal(dbEvents(h).length,1);
 });
});

test('a duty to answer wakes when its message is nowhere, not when the message was handed over before',async t=>{
 const h=await setup(t),ob=(n:string,more={})=>turn(`reply:msg:slack:C1/${n}#iyen`,{kind:'reply',...more});
 h.turns([ob('8.8'),ob('9.9',{started_at:new Date(T).toISOString()})]);await h.at(16000);await h.at(17000);
 assert.deepEqual(dbEvents(h).map((e:any)=>e.workSubject),['ob:reply:msg:slack:C1/8.8#iyen']);
});

test('a healthy answer that comes during the tick, or after a long one, still holds',async t=>{
 const h=await setup(t);h.slow(200);
 h.add('1');await h.at(16000);assert.equal(h.out.length,0);assert.equal(h.get('slack-1').wakeGate.verdict,'hold');
 h.add('2');await h.at(120000);assert.equal(h.out.length,0);assert.equal(h.get('slack-2').wakeGate.verdict,'hold');
 h.add('3');h.restart();await h.at(121000);assert.equal(h.out.length,0);
});

test('an answer too old to use is named so, in the item and in the health log',async t=>{
 const h=await setup(t);h.hang();h.add('1');await h.at(60000);
 assert.equal(h.out.length,1);assert.equal(h.get('slack-1').wakeGate.reason,'snapshot_stale');
 assert.match(await readFile(join(h.dir,'work-wake-health.jsonl'),'utf8'),/snapshot_stale/);
});

test('a one-line start note with an estimate is the only bot post that is held',async t=>{
 for(const text of ['착수: PR 불통과 두 항목 수정과 실패 원인 확인 / 예상 15분','  착수 : CI 실패 원인과 인증·한도 차단 시험 확인 /예상 8 분\n','착수: <@UDEV> 요청 반영 / 예상 5분','<@UPLAN> 착수: 본문 대조 / 예상 5분',
  '착수: 저장소가 읽기 전용이라 수정 대신 현황 확인 / 예상 10분'])
  await t.test(text,async st=>{const h=await setup(st);h.add('1',{text});await h.at(1000);assert.equal(h.out.length,0);assert.equal(h.get('slack-1').wakeGate.verdict,'hold');});
});
test('a bot post that differs from it in any way comes at once',async t=>{
 for(const text of ['착수: 본문 대조','착수: / 예상 5분','착수: 본문 대조 / 예상 5분 뒤 보고','확인했습니다. 착수: 본문 대조 / 예상 5분','착수: 본문 대조 / 예상 5분\n막혔습니다','착수: 본문 대조\n/ 예상 5분','<@UPLAN>\n착수: 본문 대조 / 예상 5분',
  '착수: 이연이가 승인한 범위 확인 / 예상 5분','착수: 리드 의견 반영 / 예상 5분','착수: 회장님 시안 반영 / 예상 5분','착수: 오빠 의견 반영 / 예상 5분','착수: 이 순서가 맞나요? / 예상 5분','<!channel> 착수: 본문 대조 / 예상 5분','착수: <!here> 본문 대조 / 예상 5분',
  '착수: <@UDEV> <@UPLAN> 요청 반영 / 예상 5분','착수: <@UHUMAN> 요청 반영 / 예상 5분','착수: <@U0TEST00037> 요청 반영 / 예상 5분',
  '진행: 본문 대조 / 예상 5분','지연: 검사는 통과했고 게시만 남음 / 예상 8분','<@UDEV> 두 항목을 수정해 주세요.','시험을 완료했습니다.',
  // What the reviews found.
  '지연: 인증 오류로 작업이 차단됐습니다 / 예상 20분','진행: <@UDEV> 수정 완료. 이연이 님, 병합해 주세요.','진행: 인증이 거부되어 작업을 진행할 수 없는 상태입니다','진행: <@UDEV> 수정 완료. 이연이 님, 병합 바랍니다.',
  '진행: <@UDEV> 수정 완료. 리드 확인이 필요합니다.','진행: 저장소가 읽기 전용이라 작업을 접고 현황을 정리했습니다','진행: 서버가 다운되어 작업을 접고 현황을 정리했습니다'])
  await t.test(text,async st=>{const h=await setup(st);h.add('1',{text});await h.at(1000);assert.equal(h.out.length,1);});
});

test('verified helper windows that open and end well are recorded only, across restart and disable',async t=>{
 const h=await setup(t);
 const helper=(id:string,kind:string,more:any={})=>h.add(id,{source:'lane',terminal:'h'+id,helperParent:'t1',helperVerified:true,
  kind,text:'[도우미 창] '+id,...more});
 const ended=(reason:string,exitCode:number|null)=>({laneEvent:{kind:'finished',reason,exitCode}});
 for(let i=0;i<20;i++){helper('c'+i,'created');helper('e'+i,'halted',ended('exited',0));}
 await h.at(1000);h.restart();await h.at(2000);await h.at(11*MIN);
 assert.equal(h.out.length,0);
 const recorded=list(h.dir).filter(e=>e.wakeGate?.verdict==='record');
 assert.equal(recorded.length,40);assert.ok(recorded.every(e=>e.status==='handled'&&e.terminal));
 h.mode('off');h.restart();await h.at(12*MIN);assert.equal(h.out.length,0);
 assert.equal(list(h.dir).filter(e=>e.source==='lane').length,40);
 h.mode('on');await h.at(13*MIN);await h.at(13*MIN+100);
 const woken=async(id:string,kind:string,more:any)=>{
  const before=h.out.length;helper(id,kind,more);await h.at(14*MIN+h.out.length*1000);await h.at(14*MIN+h.out.length*1000+100);
  assert.ok(h.out.length>before,id);assert.equal(h.get('lane-'+id).wakeGate.verdict,'wake',id);await h.finish('lane-'+id);
 };
 await woken('failed','halted',ended('exited',3));
 await woken('killed','halted',ended('killed',null));
 await woken('orphan','halted',{laneEvent:{kind:'orphaned'}});
 await woken('unverified','created',{helperVerified:false});
});

test('a failed query leaves its kind and duration, one line per kind, and nothing of its text',async t=>{
 const h=await setup(t);h.add('1');
 const secret='/Users/owner/.work/workd.sock postgres://user:pw@10.0.0.1/db';
 const fail=(message:string,code?:string)=>()=>{h.slow(0);throw Object.assign(new Error(message),code?{code}:{});};
 const steps:[()=>any,string,string][]=[
  [fail('workd_timeout'),'db_unavailable','timeout'],[fail('workd_timeout'),'db_unavailable','timeout'],
  [fail('connect ECONNREFUSED '+secret,'ECONNREFUSED'),'db_unavailable','ECONNREFUSED'],
  [fail(secret),'db_unavailable','unknown'],
  [()=>({healthy:false,reason:'db_unavailable',cause:'not_connected'}),'db_unavailable','not_connected'],
  [()=>({healthy:false,reason:'db_unavailable',cause:'pending_records'}),'db_unavailable','pending_records'],
  [()=>({error:'OFFLINE',detail:secret}),'node_silent','OFFLINE'],
  [()=>({error:'OFFLINE',detail:secret}),'node_silent','OFFLINE'],
 ];
 let at=20000;
 for(const [fault] of steps){h.fault(fault);await h.at(at);await h.at(at+1);at+=20000;}
 const text=await readFile(join(h.dir,'work-wake-health.jsonl'),'utf8');
 const lines=text.trim().split('\n').map(line=>JSON.parse(line)).filter(line=>line.error);
 assert.deepEqual(lines.map(line=>[line.reason,line.error]),
  steps.map(([,reason,error])=>[reason,error]).filter((step,i,all)=>i===0||step[1]!==all[i-1][1]));
 assert.ok(lines.every(line=>Number.isFinite(line.ms)&&line.ms>=0));
 assert.doesNotMatch(text,/Users|postgres|10\.0\.0\.1|detail/);
});

test('the duration of a failed query is the time it took',async t=>{
 const h=await setup(t);h.slow(1000);h.fault(()=>{throw new Error('workd_timeout');});await h.at(20000);await h.at(20001);
 const last=JSON.parse((await readFile(join(h.dir,'work-wake-health.jsonl'),'utf8')).trim().split('\n').at(-1)!);
 assert.deepEqual([last.reason,last.error,last.ms],['db_unavailable','timeout',1000]);
});
