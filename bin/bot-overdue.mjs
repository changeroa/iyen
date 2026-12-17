import * as S from '/Users/iyen/.dori/runtime/slack-common.mjs';
const users={po:"@bot-po",pm:"@bot-pm",plan:"@bot-plan",design:"@bot-design",dev:"@bot-dev"};
const p=Bun.spawn(["ssh","-o","BatchMode=yes","oracle-1","cat ~/roles/metrics/running-*.json 2>/dev/null | sed 's/}{/}\\n{/g'; echo"],{stdout:"pipe"});
const rows=(await new Response(p.stdout).text()).split("\n").filter(Boolean).map(l=>JSON.parse(l));
const seenF='/Users/iyen/.dori/state/bot-overdue-seen.json';let seen={};try{seen=JSON.parse(await Bun.file(seenF).text())}catch{}const say=(k,l)=>{if(seen[k])return;seen[k]=1;console.log(l)};
const cfg=await S.config();const tok=await S.secret(cfg,cfg.userSecret);const now=Date.now()/1000;
for(const r of rows){const d=await S.api(tok,"conversations.replies",{channel:r.channel,ts:r.thread,oldest:String(r.startedAt/1000-5),limit:50});
 let eta=null;for(const m of d.messages||[]){if(m.user_role!==users[r.role]||+m.ts<r.startedAt/1000-5)continue;const x=(m.text||"").match(/예상\s*(\d+)\s*분/);if(x)eta={ts:+m.ts,min:+x[1]};}
 const ran=Math.floor(now-r.startedAt/1000);
 if(eta&&now>eta.ts+eta.min*60)say(`O${r.role}${r.startedAt}`,`OVERDUE ${r.role} ${r.channel}/${r.thread} 예상 ${eta.min}분, 실제 ${Math.floor(ran/60)}분째`);
 else if(!eta&&ran>600)say(`N${r.role}${r.startedAt}`,`NOETA ${r.role} ${r.channel}/${r.thread} ${Math.floor(ran/60)}분째 착수 알림 없음`);}

const q=Bun.spawn(["ssh","-o","BatchMode=yes","oracle-1","tail -n 200 ~/roles/metrics/turns.jsonl 2>/dev/null"],{stdout:"pipe"});for(const l of (await new Response(q.stdout).text()).split("\n").filter(Boolean)){let t;try{t=JSON.parse(l)}catch{continue}if(t.outcome==="failed"&&Date.now()-t.endedAt<3600e3)say("F"+t.role+t.receivedAt,`FAILED ${t.role} ${t.key} ${(t.error||"").slice(0,120)}`);}
// 브리지 스레드 턴 상한(capped) 알림: bridge.mjs가 metrics/alerts.jsonl에 남긴다(2026-12-13 policy-runtime). 이연이가 원인을 고치고 봇을 다시 부른다.
const aq=Bun.spawn(["ssh","-o","BatchMode=yes","oracle-1","tail -n 100 ~/roles/metrics/alerts.jsonl 2>/dev/null"],{stdout:"pipe"});for(const l of (await new Response(aq.stdout).text()).split("\n").filter(Boolean)){let a;try{a=JSON.parse(l)}catch{continue}if(a.to==="iyen"&&a.kind==="capped"&&Date.now()-a.ts<6*3600e3)say("C"+a.role+a.key,`CAPPED ${a.role} ${a.key} 스레드 턴 상한에 걸려 그 봇이 더 답하지 않음`);}
// 착수(예상 N분) 뒤 그 스레드에 같은 봇의 다음 글이 없으면 NORESULT (회장님 2026-12-08: "예상 시간 지나면 ㅇㅇ" 이연이가 확인)
const keys=new Set(rows.map(r=>`${r.channel}/${r.thread}`));
const tq=Bun.spawn(["ssh","-o","BatchMode=yes","oracle-1","tail -n 400 ~/roles/metrics/turns.jsonl 2>/dev/null"],{stdout:"pipe"});
for(const l of (await new Response(tq.stdout).text()).split("\n").filter(Boolean)){let t;try{t=JSON.parse(l)}catch{continue}if(t.key&&Date.now()-(t.endedAt||t.receivedAt)<6*3600e3)keys.add(t.key);}
const roleOf=Object.fromEntries(Object.entries(users).map(([k,v])=>[v,k]));
for(const key of keys){const [ch,th]=key.split("/");const d=await S.api(tok,"conversations.replies",{channel:ch,ts:th,limit:200});const last={};
 for(const m of d.messages||[]){if(!roleOf[m.user_role])continue;const x=(m.text||"").match(/착수[\s\S]*예상\s*(\d+)\s*분/);if(x)last[m.user_role]={ts:+m.ts,min:+x[1],done:false};else if(last[m.user_role])last[m.user_role].done=true;}
 for(const [u,e] of Object.entries(last))if(!e.done&&now>e.ts+e.min*60+120)say(`R${u}${e.ts}`,`NORESULT ${roleOf[u]} ${key} 예상 ${e.min}분 지남, 착수 뒤 그 스레드에 결과 없음`);}
await Bun.write(seenF,JSON.stringify(seen));
