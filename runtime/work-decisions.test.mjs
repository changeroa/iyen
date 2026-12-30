import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {askOnce,decide,WAIT_LABEL_ID} from './linear-decisions.mjs';
import {choiceOf,syncDecisions} from './work-decisions.mjs';
import {callWork,workOn} from './work-call.mjs';

const body=(q='배포를 승인할까요?')=>`[decision-question:v1]\n- 질문: ${q}\n- 선택지 1: 승인\n- 선택지 2: 보류\n- 추천: 1\n- 이유: 운영 영향이 없습니다.`;
// Linear in memory: several issues behind the module's own read and write calls.
function linear(){
 const issues={};let n=0,failCreate=0;
 const get=key=>issues[key]??={id:key,identifier:key,title:'t',url:'https://linear.example/'+key,state:null,assignee:null,labels:{nodes:[]},comments:{pageInfo:{hasNextPage:false},nodes:[]}};
 return {issues,get,posted:()=>n,failNext:()=>{failCreate=1;},
  read:async(q,v)=>({issue:structuredClone(get(v.id))}),
  write:async(q,v)=>{
   if(q.includes('commentCreate')){
    if(failCreate-->0)throw new Error('linear_write_failed:503');
    const id='c'+ ++n;get(v.i.issueId).comments.nodes.push({id,url:'https://linear.example/#'+id,body:v.i.body,createdAt:new Date(1e12+n*1000).toISOString()});return {commentCreate:{comment:{id}}};
   }
   const l=get(v.id).labels;l.nodes=q.includes('Remove')?[]:[{id:v.l}];return {};
  },
  waits:()=>Object.values(issues).filter(i=>i.labels.nodes.some(l=>l.id===WAIT_LABEL_ID)).map(i=>({key:i.identifier,question:{id:i.comments.nodes.filter(c=>c.body.startsWith('[decision-question')).at(-1).id,question:'q'}}))};
}
// A stand-in for the `work` command, run as a real program. Its decisions are kept in a file.
function setup(t,mode=''){
 const dir=mkdtempSync(join(tmpdir(),'work-dec-')),bin=join(dir,'work'),db=join(dir,'db.json'),l=linear();
 writeFileSync(db,'{"calls":[],"decisions":{}}');
 writeFileSync(bin,`#!${process.execPath}
const fs=require('fs'),db=JSON.parse(fs.readFileSync(${JSON.stringify(db)})),a=process.argv.slice(2),mode=fs.existsSync(${JSON.stringify(join(dir,'mode'))})?fs.readFileSync(${JSON.stringify(join(dir,'mode'))},'utf8'):${JSON.stringify(mode)};
const flag=n=>{const i=a.indexOf(n);return i<0?undefined:a[i+1];};
const end=(o,c=0)=>{fs.writeFileSync(${JSON.stringify(db)},JSON.stringify(db));console.log(JSON.stringify(o));process.exit(c);};
db.calls.push(a);
if(mode==='broken'){console.error('Error: boom');process.exit(1);}
if(mode==='bot')end({error:'ONLY_LEAD_ASKS'},1);
if(a[0]==='ask'){const d=db.decisions[flag('--key')];if(d)end({error:{code:'ALREADY_ASKED',origin_ref:d.ref,answer:d.answer}},1);
 db.decisions[flag('--key')]={ref:flag('--ticket'),revision:0};end({queued:true,result:{decision_id:flag('--key')}});}
if(a[0]==='answer'){const d=db.decisions[a[1]],r=Number(flag('--revision'));if(r<=d.revision)end({error:'STALE_REVISION'},1);
 Object.assign(d,{answer:flag('--choice'),revision:r});end({queued:true,result:{woke:[]}});}
`,{mode:0o755});
 const old=process.env.WORK_BIN;process.env.WORK_BIN=bin;t.after(()=>{if(old===undefined)delete process.env.WORK_BIN;else process.env.WORK_BIN=old;});
 const base={dir:join(dir,'ledger'),on:true,read:l.read,write:l.write};
 const store=()=>JSON.parse(readFileSync(db,'utf8'));
 return {l,store,mode:m=>writeFileSync(join(dir,'mode'),m),
  ask:(key,o={})=>askOnce({...base,key,body:body(o.q),...o}),
  decide:(key,questionId,decision,o={})=>decide({...base,key,questionId,decision,decidedAt:'2026-12-16T07:00:00Z',source:'dm',...o}),
  sync:()=>syncDecisions({waits:l.waits(),read:async k=>structuredClone(l.get(k)),warn:()=>{},dir:base.dir})};
}



test('the same decision from another ticket is not posted: its first link comes back, then its answer',async t=>{
 const f=setup(t);
 const first=await f.ask('IYEN-1',{decisionKey:'dec:deploy:app',hold:'deploy:app'});
 assert.equal(first.decisionId,'dec:deploy:app');
 await assert.rejects(f.ask('IYEN-2',{decisionKey:'dec:deploy:app',q:'올려도 될까요?'}),e=>e.message==='already_asked:'+first.url);
 await f.decide('IYEN-1',first.questionId,'1 승인');
 await assert.rejects(f.ask('IYEN-2',{decisionKey:'dec:deploy:app'}),e=>e.message===`already_asked:${first.url} answer:1 승인`);
 assert.equal(f.l.get('IYEN-2').comments.nodes.length,0);
 assert.deepEqual(f.store().calls.map(c=>c.join(' ')),['ask --key dec:deploy:app --title 배포를 승인할까요? --ticket IYEN-1 --hold deploy:app',
  `answer dec:deploy:app --choice 1 승인 --ref https://linear.example/#c2 --revision 1`]);
});
test('a decision that only the ledger knows is refused with the link and answer it gives, every time',async t=>{
 const f=setup(t);
 await callWork(['ask','--key','dec:logo','--title','x','--ticket','slack:first']);await callWork(['answer','dec:logo','--choice','2 보류','--ref','r','--revision','1']);
 for(let i=0;i<2;i++)await assert.rejects(f.ask('IYEN-3',{decisionKey:'dec:logo'}),/^Error: already_asked:slack:first answer:2 보류$/);
 assert.equal(f.l.posted(),0);
});
test('without a key, only the same question on the same ticket is one decision',async t=>{
 const f=setup(t),a=await f.ask('IYEN-1');
 await f.decide('IYEN-1',a.questionId,'2');
 await assert.rejects(f.ask('IYEN-1'),/already_asked/);
 assert.ok((await f.ask('IYEN-1',{q:'다음 배포도 할까요?'})).url);
 assert.ok((await f.ask('IYEN-2')).url);
});
test('a machine that may not ask posts nothing',async t=>{
 const f=setup(t,'bot');
 await assert.rejects(f.ask('IYEN-1'),/only_lead_asks/);await assert.rejects(f.ask('IYEN-1'),/only_lead_asks/);
 assert.equal(f.l.posted(),0);
});
test('asking and answering are the same with `work` broken, missing or off; sync brings it up to date',async t=>{
 const f=setup(t,'broken');
 const q=await f.ask('IYEN-1',{decisionKey:'dec:a'});
 const r=await f.decide('IYEN-1',q.questionId,'1 승인'),r2=await f.decide('IYEN-1',q.questionId,'2 보류');
 assert.deepEqual([r.wrote,r.labelRemoved,r2.revision,r2.skipped],[true,true,2,'not_waiting']);
 process.env.WORK_BIN+='-gone';assert.ok((await f.ask('IYEN-2')).url);process.env.WORK_BIN=process.env.WORK_BIN.slice(0,-5);
 const off=await f.ask('IYEN-4',{on:false});assert.deepEqual(Object.keys(off),['key','questionId','url']);
 f.mode('fine');
 const s=await f.sync();
 assert.deepEqual([s.linearOpen,s.recordedOpen.length,s.failed,s.leftOpen],[2,2,0,[]]);
 assert.deepEqual([f.store().decisions['dec:a'].revision,f.store().decisions['dec:a'].answer],[2,'2 보류']);
 const calls=f.store().calls.length;await f.sync();assert.equal(f.store().calls.length,calls);
});
test('a post that failed after the ledger took the decision can be tried again',async t=>{
 const f=setup(t);f.l.failNext();
 await assert.rejects(f.ask('IYEN-1'),/linear_write_failed/);
 assert.ok((await f.ask('IYEN-1')).url);
});
test('a hold is released only when that is asked for, and only with the newest answer',async t=>{
 const f=setup(t),q=await f.ask('IYEN-1',{hold:'deploy:x'});
 await f.decide('IYEN-1',q.questionId,'1 승인');await f.decide('IYEN-1',q.questionId,'2 보류',{releaseHold:true});
 assert.deepEqual(f.store().calls.filter(c=>c[0]==='answer').map(c=>c.includes('--release-hold')),[false,true]);
});
test('a question that left Linear without an answer is named, not closed',async t=>{
 const f=setup(t),q=await f.ask('IYEN-1');f.l.get('IYEN-1').labels.nodes=[];
 assert.deepEqual((await f.sync()).leftOpen.map(x=>x.url),[q.url]);
});
test('only an option goes to the ledger, never the memo or an answer in the owner\'s own words',()=>{
 const o=[{key:'1',label:'승인'},{key:'2',label:'보류'}];
 for(const text of ['승인','1','1번','1 승인','1. 승인','승인 (메모: 사적인 말)','승인 (메모: 줄\n바꿈)'])assert.equal(choiceOf(o,text),'1 승인');
 for(const text of ['직접 적은 답: 사적인 말','2 주 뒤에','1월에','승인하지 마'])assert.equal(choiceOf(o,text),'선택지에 없는 답 (링크 참고)');
});
test('the ledger is off unless its switch is there',()=>{
 assert.deepEqual([workOn('decisions',{WORK_DECISIONS:'1'}),workOn('decisions',{WORK_DECISIONS:'0'})],[true,false]);
});
