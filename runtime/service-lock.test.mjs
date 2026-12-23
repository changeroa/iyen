import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {serviceLock} from './service-lock.mjs';
import {locked} from './slack-common.mjs';

const file=t=>{const dir=mkdtempSync(join(tmpdir(),'service-lock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return join(dir,'x.lock');};
const deadPid=()=>spawnSync(process.execPath,['-e','']).pid;

test('a second start is refused while the first holds the lock, and allowed after release',async t=>{
 const path=file(t),release=await serviceLock(path);
 await assert.rejects(serviceLock(path),/already_running/);
 assert.equal(Number(readFileSync(path,'utf8')),process.pid);
 await release();
 assert.equal(existsSync(path),false);
 await (await serviceLock(path))();
});
for(const [name,content] of [['a dead process',()=>String(deadPid())],['a process that died while writing',()=>'']])
 test('the lock of '+name+' is taken over by exactly one of two launchers',async t=>{
  const path=file(t);writeFileSync(path,content());
  const results=await Promise.allSettled([serviceLock(path),serviceLock(path)]);
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
 });
test('the first start on a new machine creates the state directory',async t=>{
 const path=join(file(t),'state/inbox/x.lock');
 await (await serviceLock(path))();
});
test('a pid that now belongs to another user does not keep the service down',async t=>{
 const path=file(t);writeFileSync(path,'4242');
 const {kill}=process;
 t.mock.method(process,'kill',(pid,signal)=>{if(pid===4242)throw Object.assign(new Error('not ours'),{code:'EPERM'});return kill.call(process,pid,signal);});
 await (await serviceLock(path))();
});
test('a start that died before it named itself does not block the next one, a running one does',async t=>{
 const path=file(t),guard=path+'.d';mkdirSync(guard);
 const fresh=await Promise.race([locked(path,async()=>'taken'),new Promise(r=>setImmediate(r,'waiting'))]);
 assert.equal(fresh,'waiting');
 const past=new Date(Date.now()-60_000);utimesSync(guard,past,past);
 assert.equal(await locked(path,async()=>'taken'),'taken');
});
