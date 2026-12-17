import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {gatewayClosed,stuckEvents,isAudioAttachment} from './discord-service.mjs';

for(const code of [4004,4010,4011,4012,4013,4014]){
 test('fatal Gateway close '+code+' stops and persists failure before exit',async()=>{
  const calls=[];
  const fatal=await gatewayClosed(code,{
   stop:()=>calls.push('stop'),
   status:async patch=>{calls.push(patch);},
   exit:async code=>{calls.push(['exit',code]);}
  });
  assert.equal(fatal,true);
  assert.deepEqual(calls,['stop',{connected:false,closeCode:code,error:code},['exit',1]]);
 });
}
test('fatal Gateway close writes disconnected health and exits nonzero in a real process',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'dori-fatal-'));
 try{
  const path=join(dir,'discord-health.json');
  const script=`import {gatewayClosed} from ${JSON.stringify(new URL('./discord-service.mjs',import.meta.url).href)};
import {atomic} from ${JSON.stringify(new URL('./discord-common.mjs',import.meta.url).href)};
await gatewayClosed(4004,{stop:()=>{},status:patch=>atomic(${JSON.stringify(path)},patch),exit:code=>process.exit(code)});`;
  const result=await new Promise(resolve=>execFile(process.execPath,['--input-type=module','-e',script],{env:{...process.env,IYEN_PRIVATE_DIR:new URL('../private.example',import.meta.url).pathname}},(error,stdout,stderr)=>resolve({code:error?.code??0,stderr})));
  assert.equal(result.code,1);
  assert.equal(result.stderr,'');
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),{connected:false,closeCode:4004,error:4004});
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('recoverable Gateway close disconnects without stopping or exiting',async()=>{
 const patches=[];
 assert.equal(await gatewayClosed(4007,{stop:()=>assert.fail('stop'),status:async patch=>patches.push(patch),exit:()=>assert.fail('exit')}),false);
 assert.deepEqual(patches,[{connected:false,closeCode:4007}]);
});
test('receipt wait surfaces active entries strictly older than ninety seconds',()=>{
 const now=Date.parse('2026-10-14T12:00:00Z'),old='2026-10-14T11:58:29Z',boundary='2026-10-14T11:58:30Z';
 const entries=['dispatching','submitted','processing','blocked'].map(status=>({id:status,status,receivedAt:old}));
 entries.push({id:'boundary',status:'submitted',receivedAt:old,submittedAt:boundary});
 entries.push({id:'recent',status:'blocked',receivedAt:'2026-10-14T11:59:50Z'});
 for(const status of ['pending','handled'])entries.push({id:status,status,receivedAt:old});
 assert.deepEqual(stuckEvents(entries,now),['submitted','blocked']);
 assert.deepEqual(stuckEvents([{...entries[0],status:'handled'}],now),[]);
});
test('processing event older than ninety seconds is not stuck',()=>{
 const now=Date.parse('2026-10-14T12:00:00Z');
 assert.deepEqual(stuckEvents([{id:'processing',status:'processing',receivedAt:'2026-10-14T11:58:29Z'}],now),[]);
});
const fixtures=JSON.parse(await readFile(new URL('./fixtures/discord-audio.json',import.meta.url),'utf8'));
for(const fixture of fixtures)test('audio detection: '+fixture.name,()=>{
 assert.equal(isAudioAttachment(fixture.attachment,fixture.flags),fixture.audio);
});
for(const extension of ['m4a','mp3','ogg','oga','opus','wav','aac','flac']){
 test('audio filename extension '+extension+' works without MIME metadata',()=>assert.equal(isAudioAttachment({filename:'recording.'+extension.toUpperCase()}),true));
}
