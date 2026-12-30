import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {compare,consumersOf,cronJobs,dropIn,everyOf,inventory,longestGap,nameOf,switchOff,wrapArgs,wrappedName} from './work-jobs.mjs';

const job=(name,o={})=>({name,unit:'com.iyen.dori.cron.'+name,source:'launchd',period:300,running:true,ours:true,wrapped:name,...o});
test('the list holds what really runs here, and the difference with the ledger is named both ways',()=>{
 const inv=inventory([job('a'),job('b',{wrapped:null}),job('stopped',{running:false}),job('vendor',{ours:false}),job('mine',{ours:false}),job('noise'),
  job('work-db-basebackup',{source:'systemd user',wrapped:null})],{noise:{skip:'시험용'},mine:{id:'mine-2',to:'dev'}});
 assert.deepEqual(inv.jobs.map(j=>j.id),['a','b','mine-2','work-db-base-backup']);
 assert.deepEqual(inv.skipped.map(s=>s.why),['not loaded','not ours','시험용']);
 assert.deepEqual(compare(inv.jobs,['sch:a','sch:gone','sch:work-db-base-backup','']),{real:4,recorded:3,missing:['b','mine-2'],extra:['gone'],unwrapped:['b','mine']});
 assert.deepEqual(inventory([job('a'),job('a')]).duplicates,['a']);
});
test('a used job is not switched off until its users are checked, with or without the ledger',async()=>{
 let off=0;const disable=async()=>{off++;};
 const gone=async()=>({ok:false,code:'WORK_UNAVAILABLE',data:{}}),fine=async()=>({ok:true,data:{}}),used=async()=>({ok:false,code:'USED_BY',data:{used_by:['board']}});
 for(const call of [gone,fine])await assert.rejects(switchOff({job:{...job('a'),id:'a',usedBy:['lead-dispatcher']},why:'정리',disable,call}),/used_by:lead-dispatcher/);
 await assert.rejects(switchOff({job:{...job('a'),id:'a',usedBy:[]},why:'정리',disable,call:used}),/used_by:board/);
 await assert.rejects(switchOff({job:{...job('a'),id:'a',usedBy:[]},disable,call:fine}),/why_required/);
 assert.equal(off,0);
 let args;
 assert.deepEqual(await switchOff({job:{...job('a'),id:'a',usedBy:['x']},why:'정리',checked:true,disable,call:async a=>{args=a;return {ok:true,data:{}};}}),{off:'a',recorded:true});
 assert.deepEqual(args,['job-off','a','--why','정리','--consumers-checked']);
 assert.equal((await switchOff({job:{...job('a'),id:'a',usedBy:[]},why:'정리',disable,call:gone})).recorded,false);
 assert.equal(off,2);
});
test('users come from automation-consumers.json by label or cron name',()=>{
 const {links}=JSON.parse(readFileSync(new URL('./automation-consumers.json',import.meta.url),'utf8'));
 assert.deepEqual(consumersOf(links,job('dui-answers')),['com.iyen.dori.lead-dispatcher']);
 assert.deepEqual(consumersOf(links,job('policy-review-daily')),['hyeonhwangpan-daily']);
 assert.deepEqual(consumersOf(links,job('lead-memory-nightly')),[]);
});
test('periods of systemd timers and crontab lines',()=>{
 assert.equal(longestGap('    Next elapse: Wed 2026-12-30 19:20:00 UTC\n       From now: 12h left\n   Iteration #2: Thu 2026-12-31 01:20:00 UTC\n   Iter. #3: Thu 2026-12-31 19:20:00 UTC\n'),18*3600);
 assert.deepEqual([everyOf(300),everyOf(86400)],[600,90000]);
 assert.deepEqual(cronJobs('# c\nMAILTO=x\n*/5 * * * * /bin/bash /x/bin/work-job sweep -- /x/y\n@daily /z\n').map(j=>j.wrapped),['sweep',null]);
});
test('a systemd line is wrapped as it stands, or left to a person',()=>{
 assert.equal(dropIn('[Service]\nExecStart=%h/bin/x.sh "a b"\n','x','/h/bin/work-job'),'[Service]\nExecStart=\nExecStart=/bin/bash /h/bin/work-job x -- %h/bin/x.sh "a b"\n');
 for(const unit of ['ExecStart=-/x','ExecStart=/x \\\n a','ExecStart=/x\nExecStart=/y',''])assert.throws(()=>dropIn(unit,'x','b'),/exec_start_by_hand/);
});
test('every scheduled plist of the repository runs through work-job under its own name; services do not',()=>{
 for(const dir of ['launchd/','lead-watch/'])for(const f of readdirSync(new URL(dir,import.meta.url)).filter(f=>f.endsWith('.plist'))){
  const text=readFileSync(new URL(dir+f,import.meta.url),'utf8'),label=/<key>Label<\/key><string>(.*?)</.exec(text)[1];
  const args=[...text.split('ProgramArguments')[1].split('</array>')[0].matchAll(/<string>(.*?)<\/string>/g)].map(m=>m[1]);
  const scheduled=/Start(Interval|CalendarInterval)/.test(text);
  assert.equal(wrappedName(args),scheduled?nameOf(label):null,f);
  if(scheduled)assert.deepEqual(args,wrapArgs(nameOf(label),args.slice(4),'__HOME__/.dori/bin/work-job'));
 }
});
