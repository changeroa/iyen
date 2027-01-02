import {iyenHome} from '../runtime/home.mjs';
import * as S from '../runtime/slack-common.mjs';
import {idOf} from '../runtime/aspects/personal.mjs';
import {isPastDue, latestEtas, reportOverdue, reportsPast, withoutSessionLine} from '../runtime/bot-overdue-eta.mjs';
import {recheckHeldHandoff, reportHandoffs, unresolvedHandoff} from '../runtime/bot-overdue-handoff.mjs';
import {canCheckHandoff, parseTurnStates, turnStateCommand} from '../runtime/bridge-turn-state.mjs';
import {readOracle} from '../runtime/oracle-read.mjs';
import {deliverFindings,missingRoles,policySyncFindings,standingFindings} from '../runtime/bot-overdue-event.mjs';
import {recordOld} from '../runtime/work-watch/old-watch.mjs';
import {ROLES} from '../runtime/roles.mjs';
const users=Object.fromEntries(ROLES.map(role=>[role,idOf(`bot-${role}`,"slack")]).filter(([,id])=>id));
const p=await readOracle("cat ~/roles/metrics/running-*.json 2>/dev/null | sed 's/}{/}\\n{/g'; echo");
const rows=p.stdout.split("\n").filter(Boolean).map(l=>JSON.parse(l));
const seenF=iyenHome()+'/state/bot-overdue-seen.json';let seen={};try{seen=JSON.parse(await Bun.file(seenF).text())}catch{}const findings=[];const say=(key,line,list=findings)=>{if(seen[key])return;seen[key]=1;list.push({key,line});console.log(line)};
// 새 감시가 대신하지 않는 알림: 감시 전환과 상관없이 수신함에 넣는다.
const always=[];
const cfg=await S.config();const tok=await S.secret(cfg,cfg.userSecret);
// BOT_OVERDUE_NOW(초)·BOT_OVERDUE_DRYRUN=1: 과거 시점으로 다시 돌려 판정을 확인할 때만 쓴다(seen 파일을 쓰지 않음).
const now=+(process.env.BOT_OVERDUE_NOW||Date.now()/1000);const dry=process.env.BOT_OVERDUE_DRYRUN==='1';
// 이미 답한 뒤 이어진 대기열(running 표시는 첫 요청 기준)은 OVERDUE로 세지 않는다.
// 스레드 하나를 못 읽어도 나머지 확인과 알림은 계속한다.
const orSkip=(key,read)=>read.catch(e=>{console.error('bot-overdue thread lookup failed:',key,e.message);return null;});
for(const r of rows){const d=await orSkip(`${r.channel}/${r.thread}`,S.api(tok,"conversations.replies",{channel:r.channel,ts:r.thread,oldest:String(r.startedAt/1000-5),limit:50}));if(!d)continue;
 const eta=latestEtas(d.messages,r.startedAt/1000-5)[users[r.role]];
 const ran=Math.floor(now-r.startedAt/1000);
 if(eta)reportOverdue({role:r.role,run:r,eta,now,seen,say});
 else if(ran>600)say(`N${r.role}${r.startedAt}`,`NOETA ${r.role} ${r.channel}/${r.thread} ${Math.floor(ran/60)}분째 착수 알림 없음`);}

const q=await readOracle("tail -n 200 ~/roles/metrics/turns.jsonl 2>/dev/null");for(const l of q.stdout.split("\n").filter(Boolean)){let t;try{t=JSON.parse(l)}catch{continue}if(t.outcome==="failed"&&Date.now()-t.endedAt<3600e3)say("F"+t.role+t.receivedAt,`FAILED ${t.role} ${t.key} ${(t.error||"").slice(0,120)}`);}
// 브리지 스레드 턴 상한(capped) 알림: bridge.mjs가 metrics/alerts.jsonl에 남긴다(2026-12-13 policy-runtime). 이연이가 원인을 고치고 봇을 다시 부른다.
const aq=await readOracle("tail -n 100 ~/roles/metrics/alerts.jsonl 2>/dev/null");for(const l of aq.stdout.split("\n").filter(Boolean)){let a;try{a=JSON.parse(l)}catch{continue}if(a.to==="iyen"&&a.kind==="capped"&&Date.now()-a.ts<6*3600e3)say("C"+a.role+a.key,`CAPPED ${a.role} ${a.key} 스레드 턴 상한에 걸려 그 봇이 더 답하지 않음`);}
for(const {key,line} of policySyncFindings(aq.stdout))say(key,line);
for(const {key,line} of standingFindings(aq.stdout,seen.standingSince??=Date.now()))say(key,line,always);
// 착수(예상 N분) 뒤 그 스레드에 같은 봇의 결과 글이 없으면 NORESULT (회장님 2026-12-08: "예상 시간 지나면 ㅇㅇ" 이연이가 확인)
const keys=new Set(rows.map(r=>`${r.channel}/${r.thread}`));
const turnsByKey=new Map();
const tq=await readOracle("tail -n 400 ~/roles/metrics/turns.jsonl 2>/dev/null");
for(const l of tq.stdout.split("\n").filter(Boolean)){
 let t;try{t=JSON.parse(l)}catch{continue}
 if(!t.key||!(Date.now()-(t.endedAt||t.receivedAt)<6*3600e3))continue;
 keys.add(t.key);
 const turns=turnsByKey.get(t.key)??[];turns.push(t);turnsByKey.set(t.key,turns);
}
const roleOf=Object.fromEntries(Object.entries(users).map(([k,v])=>[v,k]));
const IYEN=idOf('iyen','slack'),OWNER=idOf('owner','slack');
// 결과를 알린 답(IYEN-64): 링크·파일이 있거나, 사과 머리말을 뺀 본문에 과거형 보고가 있으면 결과. 약속(할게요)·진행 중만이면 길이와 상관없이 접수.
// 링크는 요청과 같은 키(IYEN-번호·PR 번호·커밋 SHA)가 답에 있을 때만, 과거형은 접수·사과 표현을 뺀 뒤에만 결과로 본다(PO 2026-12-21).
const refKeys=t=>new Set((withoutSessionLine(t).match(/IYEN-\d+|#\d+|pull\/\d+|\b[0-9a-f]{7,40}\b/gi)||[]).map(s=>s.toLowerCase().replace('pull/','#')));
const related=(m,x)=>{const k=refKeys(m.text||'');if(!k.size)return true;for(const u of (x.text||'').match(/https?:\/\/[^\s>|]+/g)||[])for(const s of refKeys(u))if(k.has(s))return true;return false;}; // 키는 링크 주소 안에 있어야 한다(본문에만 있으면 무관 링크로 본다)
const done=(x,m)=>(x.files||[]).length>0||(/https?:\/\//.test(x.text||'')&&related(m,x))||reportsPast(x.text||'');
// 리드가 봇을 다시 부르며 80자 넘게 쓴 답은 결정이나 일을 돌려준 것이라 결과로 본다. 짧은 접수 답은 결과가 아니다.
const handsBack=x=>(x.text||'').length>80&&Object.keys(roleOf).some(id=>(x.text||'').includes(`<@${id}>`));
const candidates=new Map();
const held=seen.heldHandoffs??{};
const heldKeys=new Set(Object.values(held).map(x=>x.key));
const heldReplies=new Map();
const readReplies=key=>{const [channel,ts]=key.split('/');return S.api(tok,'conversations.replies',{channel,ts,limit:200});};
const owners=new Set([...Object.values(users),...(cfg.trustedBotUserIds??[]),IYEN,OWNER,cfg.selfUserId,...(cfg.ownerUserIds??[])]);
for(const key of keys){const d=await orSkip(key,readReplies(key));if(!d)continue;
 if(heldKeys.has(key))heldReplies.set(key,d);
 if(!d.has_more&&!d.response_metadata?.next_cursor){
  const hit=unresolvedHandoff({key,messages:d.messages??[],turns:turnsByKey.get(key)??[],nowMs:now*1000,users,owners});
  if(hit&&!seen[`H${key}/${hit.ts}`])candidates.set(key,hit);
 }
 for(const [u,e] of Object.entries(latestEtas(d.messages)))if(roleOf[u]&&isPastDue(e,now,120))say(`R${u}${e.ts}`,`NORESULT ${roleOf[u]} ${key} 예상 ${e.min}분 지남, 착수 뒤 그 스레드에 결과 없음`);
 // 이연이에게 조치를 요청한 멘션(IYEN-64, 2026-12-21 PO 기준): 10분 넘게 이연이 답이 없으면 미접수, 30분 넘게 접수 답만 있고 결과·링크가 없으면 미완료.
 for(const m of d.messages||[]){const ts=+m.ts;if(!IYEN||ts>now||!(roleOf[m.user]||m.user===OWNER)||!(m.text||'').includes(`<@${IYEN}>`)||now-ts>86400)continue;
  const after=(d.messages||[]).filter(x=>x.user===IYEN&&+x.ts>ts&&+x.ts<=now);
  if(!after.length){if(now-ts>600)say(`MU${key}${m.ts}`,`MENTION_UNACKED ${roleOf[m.user]||'owner'} ${key} ${m.ts} 이연이 멘션 ${Math.floor((now-ts)/60)}분째 답 없음`);continue;}
  if(now-ts>1800&&!after.some(x=>done(x,m)||handsBack(x)))say(`MR${key}${m.ts}`,`MENTION_NORESULT ${roleOf[m.user]||'owner'} ${key} ${m.ts} 접수 답만 있고 결과·링크 없음`);}}
// The optional Linear lookup must not interrupt existing alerts or their dedupe state.
if(tq.ok&&(candidates.size||heldKeys.size)){
 const sq=await readOracle(turnStateCommand);
 const states=sq.ok?parseTurnStates(sq.stdout,Date.now()):new Map();
 for(const key of candidates.keys())if(!canCheckHandoff(states,key))candidates.delete(key);
 const recheck=async(key,pending)=>{
  if(!canCheckHandoff(states,key))return 'retry';
  try{return await recheckHeldHandoff({key,pending,turns:turnsByKey.get(key)??[],
   readReplies:key=>heldReplies.get(key)??readReplies(key),nowMs:now*1000,users,owners});}
  catch(e){console.error('bot-overdue held thread lookup failed:',e.message);return 'retry';}
 };
 try{
  const nextHeld=await reportHandoffs({candidates,held,nowMs:now*1000,say,recheck});
  if(Object.keys(nextHeld).length)seen.heldHandoffs=nextHeld;
  else delete seen.heldHandoffs;
 }
 catch(e){console.error('bot-overdue handoff lookup failed:',e.message);}
}
// oracle-1의 역할 등록부에만 있는 역할은 이 저장소의 감시가 모른다(IYEN-461). 못 읽으면 판정하지 않는다.
const missing=missingRoles(await readOracle("cat ~/roles/roles.json"));
if(!missing)console.error('bot-overdue: roles.json unreadable, missing roles not checked');
else for(const role of missing)say(`ROLE_MISSING:${role}`,`ROLE_MISSING ${role} oracle-1 roles.json에 있는 역할이 runtime/roles.mjs에 없음`,always);
// --enqueue: 서비스로 돌 때 결과를 통합 수신함에 넣는다. 없으면 출력만 한다.
if(!dry&&process.argv.includes('--enqueue'))deliverFindings({always,findings},{config:S.selectedConfigPath(),record:list=>recordOld('bot-overdue',list)});
if(!dry)await Bun.write(seenF,JSON.stringify(seen));
