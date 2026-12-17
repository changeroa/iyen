import {afterEach,expect,test} from 'bun:test';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
const cron=fileURLToPath(new URL('../',import.meta.url));
const roots=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});
async function fixture(override=''){
 const root=await mkdtemp(join(tmpdir(),'dori-runner-'));roots.push(root);
 for(const dir of ['bin','state','jobs/check','work'])await mkdir(join(root,dir),{recursive:true});
 await symlink(join(cron,'bin/node'),join(root,'bin/node'));
 await symlink(join(cron,'lib'),join(root,'lib'));
 await writeFile(join(root,'jobs/check/job.env'),`TARGET=\nWORKDIR=${root}/work\nMODEL=${override}\n`);
 await writeFile(join(root,'jobs/check/prompt.md'),'Return NO_REPLY.');
 // Failure tests must not send real alerts. No clock-based waiting is involved.
 await writeFile(join(root,'state/check.alert'),'9999999999\n');
 return root;
}
async function run(root,failure=false,{job='check',privateDir=join(root,'no-private')}={}){
 const child=Bun.spawn(['/bin/bash',join(cron,'bin/run-job'),job],{
  env:{...process.env,DORI_CRON_ROOT:root,DORI_OMO_BIN:join(cron,'test/fake-omo.mjs'),
   DORI_TEST_CALLS:join(root,'calls.jsonl'),DORI_TEST_FAILURE:failure?'1':'',IYEN_PRIVATE_DIR:privateDir},
  stdout:'pipe',stderr:'pipe'
 });
 const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
 let last;
 try{last=JSON.parse(await readFile(join(root,`state/${job}.last.json`),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 return {code,out,err,last};
}
// bin/node and bin/run-job resolve node and the job PATH from this Mac's Homebrew and nvm paths, so the real runner only runs on darwin.
const darwinTest=test.skipIf(process.platform!=='darwin');
const prompts=async root=>(await readFile(join(root,'calls.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line).at(-1));
darwinTest('runs a job that exists only in the private dir and renders its names from people.json',async()=>{
 // Given
 const root=await fixture('chatgpt-subscription/gpt-6.1-sol');
 const priv=join(root,'private');
 await mkdir(join(priv,'jobs/personal'),{recursive:true});
 await mkdir(join(priv,'identity'),{recursive:true});
 await writeFile(join(priv,'identity/people.json'),JSON.stringify({roles:{'memo-channel':{slack:'C0TESTMEMO'}}}));
 await writeFile(join(priv,'jobs/personal/job.env'),`TARGET=\nWORKDIR=${root}/work\nMODEL=chatgpt-subscription/gpt-6.1-sol\n`);
 await writeFile(join(priv,'jobs/personal/prompt.md'),'Read slack:{{@memo-channel:slack}} then return NO_REPLY.');
 // When
 const result=await run(root,false,{job:'personal',privateDir:priv});
 // Then
 expect(result).toMatchObject({code:0});
 expect(result.last.status).toBe('ok');
 expect((await prompts(root))[0]).toStartWith('Read slack:C0TESTMEMO then return NO_REPLY.');
});
darwinTest('a missing private dir leaves tokens in place and the public job still runs',async()=>{
 // Given
 const root=await fixture('chatgpt-subscription/gpt-6.1-sol');
 await writeFile(join(root,'jobs/check/prompt.md'),'Board {{@board-channel:slack}}. Return NO_REPLY.');
 // When
 const result=await run(root);
 // Then
 expect(result).toMatchObject({code:0});
 expect((await prompts(root))[0]).toStartWith('Board {{@board-channel:slack}}. Return NO_REPLY.');
 expect((await run(root,false,{job:'personal'})).code).toBe(64);
});
darwinTest('runs the actual runner with persisted verified model and no fallback',async()=>{
 // Given
 const root=await fixture('chatgpt-subscription/gpt-6.1-sol');
 // When
 const result=await run(root);
 // Then
 expect(result).toMatchObject({code:0});
 const calls=(await readFile(join(root,'calls.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 expect(calls).toHaveLength(1);
 expect(calls[0][calls[0].indexOf('--model')+1]).toBe('chatgpt-subscription/gpt-6.1-sol');
 expect(calls[0]).toContain('--no-model-fallback');
 expect(JSON.parse(await readFile(join(root,'state/check.last.json'),'utf8')).status).toBe('ok');
});
darwinTest('keeps partial output and never replays a failed side-effectful job',async()=>{
 // Given
 const root=await fixture();
 // When
 const result=await run(root,true);
 // Then
 expect(result.code).toBe(1);
 expect((await readFile(join(root,'calls.jsonl'),'utf8')).trim().split('\n')).toHaveLength(1);
 const last=JSON.parse(await readFile(join(root,'state/check.last.json'),'utf8'));
 expect(last.status).toBe('fail');
 expect(last.detail).toContain('usage_exhausted');
 expect(last.ts).toEqual([]);
 expect(await readFile(last.log.replace(/\.log$/,'.out'),'utf8')).toBe('PARTIAL_WORK_MARKER\n');
 const state=JSON.parse(await readFile(join(root,'state/model-selection.json'),'utf8'));
 expect(state.blocks['anthropic-subscription'].cause).toBe('usage_exhausted');
});
