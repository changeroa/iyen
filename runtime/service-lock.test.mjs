import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {serviceLock} from './service-lock.mjs';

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
