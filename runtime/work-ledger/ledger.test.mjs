import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ledgerConfig} from './config.mjs';
import {outcomeOf,parseBy,promiseIn} from './outcome.mjs';
import {apply,check,openWorklog,workCommand} from './migrate.mjs';

const NOW=Date.parse('2026-12-20T03:00:00Z');                          // 12:00 in Seoul
const on={mode:'on',actors:['iyen','dev']},slack={source:'slack',owner:true};
const close=(args,{item=slack,sent=[],config=on}={})=>outcomeOf(item,args,{sent,now:NOW,config});
const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'work-ledger-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;};

test('off, missing or broken, the switch asks for nothing (8)',t=>{
 const dir=temp(t),file=join(dir,'ledger.json');
 assert.equal(ledgerConfig(file).mode,'off');
 assert.equal(close([],{config:ledgerConfig(file)}),undefined);
 t.mock.method(console,'error',()=>{});
 writeFileSync(file,'{');assert.equal(ledgerConfig(file).mode,'off');
 writeFileSync(file,'{"mode":"on"}');assert.equal(ledgerConfig(file).mode,'on');
});

test('a received message is not closed without an outcome; a monitor note is (6)',()=>{
 for(const source of ['slack','slack-dat','telegram','discord','kakao'])assert.throws(()=>close([],{item:{source}}),{code:'OUTCOME_REQUIRED'});
 assert.throws(()=>close([],{item:{source:'dui',message:{id:'m'}}}),{code:'OUTCOME_REQUIRED'});
 for(const item of [{source:'wake'},{source:'overdue'},{source:'lane'},{source:'digest'},{source:'dui'},{source:'slack',qa:true}])assert.equal(close([],{item}),undefined);
});

test('the three outcomes become the body of message.closed (6)',()=>{
 assert.deepEqual(close(['--event','x','--replied','slack:C1/1.2']),{outcome:'replied',ref:'slack:C1/1.2'});
 assert.deepEqual(close(['--no-reply','인사예요']),{outcome:'no_reply',reason:'인사예요'});
 assert.deepEqual(close(['--carry','대조표 채우기','--by','18:00']),{outcome:'carried',carry:[{kind:'followup',title:'대조표 채우기',holder:'iyen',due_at:'2026-12-20T09:00:00.000Z'}]});
 assert.deepEqual(close(['--replied','https://x.example/1','--carry','가','--by','30m','--to','dev','--carry','나','--by','2h']).carry.map(c=>[c.title,c.holder,c.due_at.slice(11,16)]),[['가','dev','03:30'],['나','iyen','05:00']]);
});

test('an outcome that says too little is refused (6)',()=>{
 for(const args of [['--replied','보냈음'],['--replied'],['--no-reply',' '],['--no-reply','--event'],['--by','18:00'],['--no-reply','까닭','--replied','slack:C/1'],['--no-reply','까닭','--carry','일','--by','1h'],['--carry','x'.repeat(201),'--by','1h'],['--carry','두\n줄','--by','1h']])
  assert.throws(()=>close(args),{code:'OUTCOME_REQUIRED'},args.join(' '));
 for(const args of [['--carry','일'],['--carry','일','--by','나중에'],['--carry','일','--by','2026-12-19T00:00:00Z'],['--carry','일','--by','2026-12-21T09:00']])assert.throws(()=>close(args),{code:'DUE_REQUIRED'},args.join(' '));
 assert.throws(()=>close(['--carry','일','--by','1h','--to','nobody']),{code:'HOLDER_UNKNOWN'});
});

test('a clock time is the next one in Seoul',()=>{
 assert.equal(parseBy('11:59',NOW),'2026-12-21T02:59:00.000Z');assert.equal(parseBy('12:00',NOW),'2026-12-21T03:00:00.000Z');assert.equal(parseBy('00:10',NOW),'2026-12-20T15:10:00.000Z');
 assert.equal(parseBy('2026-12-20T18:00:00+09:00',NOW),'2026-12-20T09:00:00.000Z');
});

test('a promise in a sent text needs a next work or a reason (6)',()=>{
 const sent=['확인했어요.\n18:00까지 정리해 드릴게요'],args=['--replied','slack:C/1'];
 assert.throws(()=>close(args,{sent}),e=>e.code==='PROMISE_UNREGISTERED'&&e.message.includes('18:00까지 정리해 드릴게요'));
 assert.throws(()=>close(['--no-reply','까닭'],{sent}),{code:'PROMISE_UNREGISTERED'});
 assert.throws(()=>close([...args,'--no-promise',' '],{sent}),{code:'PROMISE_UNREGISTERED'});
 assert.equal(close([...args,'--no-promise','이미 정리해 보냈어요'],{sent}).outcome,'replied');
 assert.equal(close([...args,'--carry','정리','--by','18:00'],{sent}).carry.length,1);
});

test('which words sound like a promise',()=>{
 for(const yes of ['정리해 드릴게요','오늘 볼게요','보고하겠습니다','내일까지 됩니다','배포되면 알려요','예상 20분','2시간 뒤에 봐요'])assert.ok(promiseIn(yes),yes);
 for(const no of ['다 됐어요','알겠습니다','잘 모르겠어요','30분 걸렸어요','10분 전에 끝났어요','3분기 매출이에요','> 할게요라고 하셨어요','&gt; 할게요','`할게요` 문자열이에요','```\n할게요\n```','그렇게요',''])assert.equal(promiseIn(no),null,no);
});

test('the work command is read by its JSON, and an error by its code (7)',async t=>{
 const dir=temp(t),run=(name,script)=>{const f=join(dir,name);writeFileSync(f,'#!/bin/sh\n'+script,{mode:0o755});return workCommand(f)(['show','ob:x']);};
 assert.deepEqual(await run('ok','echo \'{"ob_id":"ob:x"}\''),{ok:true,value:{ob_id:'ob:x'}});
 assert.deepEqual(await run('a','echo \'{"error":"NOT_FOUND"}\'; exit 1'),{ok:false,code:'NOT_FOUND'});
 assert.deepEqual(await run('b','echo \'{"error":{"code":"ALREADY_OPEN"}}\''),{ok:false,code:'ALREADY_OPEN'});
 assert.deepEqual(await run('c','echo "ALREADY_OPEN: ob:x" >&2; exit 1'),{ok:false,code:'ALREADY_OPEN'});
 await assert.rejects(run('d','exit 1'),/work_failed/);
 await assert.rejects(workCommand(join(dir,'none'))([]),/work_failed ENOENT/);
});

test('a move is refused as a whole, and a comparison without the DB proves nothing (7)',async t=>{
 const calls=[],work=async args=>{calls.push(args);return {ok:true,value:{queued:true,key:'k'}};};
 const row={key:'ob:worklog:0000000a',title:'일',source:'s',holder:'iyen',due:new Date(NOW).toISOString()};
 for(const bad of [{...row,holder:null},{...row,due:null},{...row,holder:'nobody'},{...row,title:' '},{...row,key:'ob:x'}])await assert.rejects(apply([row,bad],{work,actors:on.actors}),/holder_and_due_required/);
 assert.deepEqual(calls,[]);
 assert.deepEqual((await apply([row],{work,actors:on.actors})).waiting,[row.key]);        // saved here, not yet in the DB
 const paths={worklog:join(temp(t),'none'),alarms:join(temp(t),'none')};
 await assert.rejects(check(paths,{work:async()=>({ok:true,value:{items:[],stale_since:'t'}}),actors:['iyen']}),/db_unreachable/);
});

test('worklog titles lose secrets, and a damaged line stops the move',()=>{
 const add=title=>JSON.stringify({op:'add',id:'0000000a',at:'2026-12-20T03:00:00.000Z',title,source:'s'});
 assert.doesNotMatch(openWorklog(add('열쇠 ghp_'+'a'.repeat(30)))[0].title,/ghp_/);
 assert.equal(openWorklog(add('가')+'\n{"op":"cl').length,1);
 assert.throws(()=>openWorklog(add('가')+'\n???'),/worklog_line_unreadable 2/);
});
