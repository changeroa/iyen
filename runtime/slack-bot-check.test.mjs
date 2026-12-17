import {test} from 'node:test';import assert from 'node:assert/strict';import {botCheck,botAdd,checkNotice} from './slack-bot-check.mjs';
const since='2026-12-16T14:00:00Z';
const inbox=[{id:'Ev1',user:'NB',receivedAt:'2026-12-16T14:01:00Z'},{id:'botcheck-NB-20261216',source:'dori-watch',user:undefined,receivedAt:'2026-12-16T14:01:00Z'}];
test('not loaded by the running adapter is not_trusted, even with inbound records',()=>assert.deepEqual(botCheck({health:{trustedBotUserIds:['RB']},inbox,botUserId:'NB',since}),{ok:false,reason:'not_trusted',botUserId:'NB'}));
test('trusted bot passes only with an inbox record since the check started',()=>{
 const health={trustedBotUserIds:['NB']};
 assert.deepEqual(botCheck({health,inbox,botUserId:'NB',since}),{ok:true,reason:'received',botUserId:'NB',eventId:'Ev1'});
 assert.equal(botCheck({health,inbox,botUserId:'NB',since:'2026-12-16T14:02:00Z'}).reason,'no_inbound_seen');
 assert.equal(botCheck({health,inbox:inbox.slice(1),botUserId:'NB',since}).reason,'no_inbound_seen');
});

function registry(list){
 const original=JSON.stringify({teamId:'T',trustedBotUserIds:list},null,1)+'\n';
 const files=new Map([['/cfg.json',original]]),calls=[];
 const fs={readFile:async p=>files.get(p),copyFile:async(a,b)=>files.set(b,files.get(a)),writeFile:async(p,v)=>files.set(p,v),rename:async(a,b)=>{files.set(b,files.get(a));files.delete(a);}};
 return {original,files,calls,args:{configFile:'/cfg.json',by:'owner',now:new Date('2026-12-16T15:00:00Z'),fs,restart:async()=>calls.push('restart'),spawnCheck:args=>{calls.push(['check',...args]);return 42;}}};
}
test('bot-add backs up, appends the id, restarts, and starts a detached check against the new process',async()=>{
 const r=registry(['RB']);
 const out=await botAdd({...r.args,botUserId:'NB',health:{pid:7,trustedBotUserIds:['RB']}});
 assert.deepEqual(out,{botUserId:'NB',by:'owner',added:true,backup:'/cfg.json.bak-20261216150000-botadd',restarted:true,since:'2026-12-16T15:00:00.000Z',window:120,checkPid:42});
 assert.equal(r.files.get(out.backup),r.original);
 assert.deepEqual(JSON.parse(r.files.get('/cfg.json')).trustedBotUserIds,['RB','NB']);
 assert.deepEqual(r.calls,['restart',['check','--since','2026-12-16T15:00:00.000Z','--report','--by','owner','--after-pid','7','--timeout','120']]);
});
test('bot-add for an approved id the running adapter has not loaded restarts without rewriting the config',async()=>{
 const r=registry(['RB','NB']);
 const out=await botAdd({...r.args,botUserId:'NB',health:{pid:7,trustedBotUserIds:['RB']}});
 assert.equal(out.added,false);assert.equal(out.restarted,true);
 assert.equal(r.files.get('/cfg.json'),r.original);assert.equal(r.files.size,1);
});
test('bot-add for an id already loaded only runs the check, for the requested window',async()=>{
 const r=registry(['NB']);
 const out=await botAdd({...r.args,botUserId:'NB',window:300,health:{pid:7,trustedBotUserIds:['NB']}});
 assert.equal(out.restarted,false);
 assert.deepEqual(r.calls,[['check','--since','2026-12-16T15:00:00.000Z','--report','--by','owner','--timeout','300']]);
});
test('check result becomes one log line and one lead notice that the check itself never counts as inbound',()=>{
 const now=new Date('2026-12-16T15:02:00Z');
 const {line,notice}=checkNotice({botUserId:'NB',reason:'received',eventId:'Ev9',since:'2026-12-16T15:00:00.000Z'},{by:'owner',now});
 assert.equal(line,'BOT_CHECK NB received Ev9 by=owner since=2026-12-16T15:00:00.000Z');
 assert.equal(notice.id,'botadd-NB-'+now.getTime());assert.equal(notice.source,'dori-watch');assert.ok(notice.text.startsWith('[봇 등록 확인] NB received Ev9'));
 assert.equal(botCheck({health:{trustedBotUserIds:['NB']},inbox:[notice],botUserId:'NB',since:'2026-12-16T15:00:00Z'}).reason,'no_inbound_seen');
});
