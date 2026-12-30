import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// WORK_JOB_BASH runs the wrapper with another bash: macOS has 3.2.
const bash=process.env.WORK_JOB_BASH??'/bin/bash',bin=fileURLToPath(new URL('../bin/work-job',import.meta.url));
const OK='shift 3; "$@"';
function setup(work=OK){
 const home=mkdtempSync(join(tmpdir(),'work-job-')),fake=join(home,'work');
 writeFileSync(fake,`#!/bin/sh\necho "$*" >>"${home}/calls"\necho noise; echo noise >&2\n${work}\n`,{mode:0o755});
 const env={PATH:'/usr/bin:/bin',HOME:home,WORK_BIN:fake,WORK_JOBS:'1'};
 return {home,env,args:cmd=>[bin,'nightly','--',...cmd],calls:()=>existsSync(join(home,'calls'))?readFileSync(join(home,'calls'),'utf8').trim().split('\n'):[],
  unrecorded:()=>existsSync(join(home,'.work/jobs-unrecorded/nightly'))};
}
const same=(r,plain)=>assert.deepEqual([r.status,r.signal,r.stdout,r.stderr],[plain.status,plain.signal,plain.stdout,plain.stderr]);
const commands={
 ok:['/bin/sh','-c','cat; echo "$1"; echo err >&2','x','a  "b" $c'],
 failed:['/bin/sh','-c','echo out; exit 7'],
 'shell-style 128+n':['/bin/sh','-c','exit 200'],
 killed:['/bin/sh','-c','echo out; kill -KILL $$'],
 terminated:['/bin/sh','-c','kill -TERM $$'],
 missing:['/bin/sh','-c','/no/such/command 2>/dev/null; exit 127'],
};
for(const [name,cmd] of Object.entries(commands))for(const [how,work,env] of [
 ['recorded',OK,{}],['off',OK,{WORK_JOBS:'0'}],['work missing',OK,{WORK_BIN:'/no/such/work'}],['work failing','exit 9',{}],['work hanging','exec sleep 30',{WORK_JOB_TIMEOUT:'1'}],
])test(`${name}: output and exit are those of the command, ${how}`,()=>{
 const f=setup(work),options={env:{...f.env,...env},input:'stdin\n',encoding:'utf8'};
 same(spawnSync(bash,f.args(cmd),options),spawnSync(cmd[0],cmd.slice(1),options));
 if(how==='off')assert.deepEqual([f.calls(),f.unrecorded()],[[],false]);
 else assert.equal(f.unrecorded(),how!=='recorded');
});

test('the exit code reaches `work job <name> --`, and a recorded run clears the mark of a lost one',()=>{
 const f=setup();
 mkdirSync(join(f.home,'.work/jobs-unrecorded'),{recursive:true});writeFileSync(join(f.home,'.work/jobs-unrecorded/nightly'),'old');
 spawnSync(bash,f.args(['/bin/sh','-c','exit 0']),{env:f.env});
 spawnSync(bash,f.args(['/bin/sh','-c','exit 3']),{env:f.env});
 assert.deepEqual(f.calls(),['0','3'].map(c=>`job nightly -- /bin/sh -c rm -f "$1"; exit "$2" work-job ${f.home}/.work/jobs-unrecorded/nightly ${c}`));
 assert.equal(f.unrecorded(),false);
});
test('off unless switched on by the file; without `work` on PATH the job still runs',()=>{
 const f=setup();delete f.env.WORK_JOBS;
 spawnSync(bash,f.args(['true']),{env:f.env});assert.deepEqual(f.calls(),[]);
 mkdirSync(join(f.home,'.work'));writeFileSync(join(f.home,'.work/jobs-on'),'');
 spawnSync(bash,f.args(['true']),{env:f.env});assert.equal(f.calls().length,1);
 delete f.env.WORK_BIN;
 assert.equal(spawnSync(bash,f.args(['echo','hi']),{env:f.env,encoding:'utf8'}).stdout,'hi\n');
});
test('a stop signal reaches the command, which may finish in its own way',async()=>{
 const f=setup();
 const run=async cmd=>{
  const p=spawn(bash,f.args(cmd),{env:f.env});let out='',sent=false;p.stdout.on('data',d=>{out+=d;if(!sent&&out.includes('ready')){sent=true;p.kill('SIGTERM');}});
  const [code,signal]=await new Promise(r=>p.on('close',(...a)=>r(a)));return {out,code,signal};
 };
 assert.deepEqual(await run(['/bin/sh','-c','trap "echo bye; exit 5" TERM; echo ready; while :; do sleep 0.1; done']),{out:'ready\nbye\n',code:5,signal:null});
 assert.deepEqual(await run(['/bin/sh','-c','echo ready; exec sleep 30']),{out:'ready\n',code:null,signal:'SIGTERM'});
 assert.deepEqual(f.calls().map(c=>c.split(' ').at(-1)),['5','143']);
});
test('a call without a name or command is refused',()=>{
 for(const args of [[],['x'],['x','--'],['x','true','y']])assert.equal(spawnSync(bash,[bin,...args]).status,64);
});
