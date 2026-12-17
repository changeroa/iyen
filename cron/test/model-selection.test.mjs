import {afterEach, expect, test} from 'bun:test';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {selectModel, recognizeFailure, recordModelFailure, probeArgs} from '../lib/model-selection.mjs';

const preferred='anthropic-subscription/claude-opus-5-5';
const fallback='chatgpt-subscription/gpt-6.1-sol';
const candidates=[preferred,fallback];
const now=Date.parse('2026-10-21T00:00:00Z');
const roots=[];
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'dori-model-'));roots.push(root);return root;
}
afterEach(async()=>{await Promise.all(roots.splice(0).map(p=>rm(p,{recursive:true,force:true})));});

test('selects healthy fallback when preferred subscription is exhausted',async()=>{
 // Given
 const root=await fixture(),calls=[];
 const probe=async model=>{calls.push(model);return model===preferred
  ? {ok:false,text:"You've hit your weekly limit · resets Oct 24 at 3am (Asia/Seoul)"}
  : {ok:true};};
 // When
 const selected=await selectModel({root,candidates,now,probe});
 // Then
 expect(selected).toBe(fallback);
 expect(calls).toEqual(candidates);
 const state=JSON.parse(await readFile(join(root,'model-selection.json'),'utf8'));
 expect(state.blocks['anthropic-subscription']).toEqual({cause:'usage_exhausted',until:Date.parse('2026-10-24T03:00:00+09:00')});
});

test('uses persisted verification and skips exhausted provider across selections',async()=>{
 // Given
 const root=await fixture();
 await selectModel({root,candidates,now,probe:async model=>model===preferred?{ok:false,text:'weekly limit'}:{ok:true}});
 const calls=[];
 // When
 const selected=await selectModel({root,candidates,now:now+1000,probe:async model=>{calls.push(model);return {ok:true};}});
 // Then
 expect(selected).toBe(fallback);expect(calls).toEqual([]);
});

test('skips all sibling models after one provider reports exhaustion',async()=>{
 // Given
 const root=await fixture(),calls=[];
 // When
 const selected=await selectModel({root,candidates:[preferred,'anthropic-subscription/claude-sonnet-5-5',fallback],now,
  probe:async model=>{calls.push(model);return model===fallback?{ok:true}:{ok:false,text:'weekly limit'};}});
 // Then
 expect(selected).toBe(fallback);expect(calls).toEqual(candidates);
});

test('reclaims only a dead selection owner before probing',async()=>{
 // Given
 const root=await fixture();
 await mkdir(join(root,'model-selection.lock'));
 await writeFile(join(root,'model-selection.lock/2147483647.dead-owner'),'');
 // When
 const selected=await selectModel({root,candidates,now,probe:async()=>({ok:true})});
 // Then
 expect(selected).toBe(preferred);
});

test('records runtime timeout and invalidates cached availability',async()=>{
 // Given
 const root=await fixture();
 await selectModel({root,candidates,now,probe:async()=>({ok:true})});
 // When
 const reason=await recordModelFailure({root,model:preferred,text:'',code:142,now});
 // Then
 expect(reason).toStartWith('agent_timeout:');
 const state=JSON.parse(await readFile(join(root,'model-selection.json'),'utf8'));
 expect(state.selected).toBeNull();expect(state.verified[preferred]).toBeUndefined();
});

test('does not treat auth or a failed probe as availability',async()=>{
 // Given
 const root=await fixture(),calls=[];
 // When
 const selected=await selectModel({root,candidates,now,probe:async model=>{calls.push(model);return model===preferred?{ok:false,text:'connection reset'}:{ok:true};}});
 // Then
 expect(selected).toBe(fallback);expect(calls).toEqual(candidates);
});

test('fails without running a job when no model is available',async()=>{
 // Given
 const root=await fixture();
 // When
 const selected=selectModel({root,candidates,now,probe:async()=>({ok:false,text:'weekly limit'})});
 // Then
 await expect(selected).rejects.toThrow('no_available_model');
 expect(JSON.parse(await readFile(join(root,'model-selection.json'),'utf8')).selected).toBeNull();
});

test('honors explicit override without changing automatic selection',async()=>{
 // Given
 const root=await fixture();
 await selectModel({root,candidates,now,probe:async()=>({ok:true})});
 // When
 const selected=await selectModel({root,candidates,override:fallback,now,probe:async()=>({ok:true})});
 // Then
 expect(selected).toBe(fallback);
 expect(JSON.parse(await readFile(join(root,'model-selection.json'),'utf8')).selected).toBe(preferred);
});

test('does not fall back from an exhausted explicit override',async()=>{
 // Given
 const root=await fixture(),calls=[];
 // When
 const selected=selectModel({root,candidates,override:preferred,now,probe:async model=>{calls.push(model);return {ok:false,text:'weekly limit'};}});
 // Then
 await expect(selected).rejects.toThrow('explicit_override_unavailable');
 expect(calls).toEqual([preferred]);
});

test('restores preferred subscription after provider reset',async()=>{
 // Given
 const root=await fixture();
 await selectModel({root,candidates,now,probe:async model=>model===preferred?{ok:false,text:'weekly limit'}:{ok:true}});
 // When
 const selected=await selectModel({root,candidates,now:now+3600001,probe:async()=>({ok:true})});
 // Then
 expect(selected).toBe(preferred);
});

test('serializes simultaneous selection without duplicate probes',async()=>{
 // Given
 const root=await fixture(),calls=[];
 let release,started;
 const entered=new Promise(resolve=>{started=resolve;});
 const gate=new Promise(resolve=>{release=resolve;});
 const probe=async model=>{calls.push(model);started();await gate;return {ok:true};};
 // When
 const first=selectModel({root,candidates,now,probe});
 await entered;
 const second=selectModel({root,candidates,now,probe});
 release();
 const selected=await Promise.all([first,second]);
 // Then
 expect(selected).toEqual([preferred,preferred]);expect(calls).toEqual([preferred]);
});

test('bounds tool-free probes and excludes model fallback',()=>{
 // Given / When
 const args=probeArgs(preferred);
 // Then
 expect(args).toContain('--no-tools');
 expect(args).toContain('--no-model-fallback');
 expect(args).toContain('--no-recommended-models');
 expect(args[args.indexOf('--model')+1]).toBe(preferred);
});

test('recognizes quota and authentication without exposing raw provider text',()=>{
 // Given / When / Then
 expect(recognizeFailure('weekly limit SECRET',now).cause).toBe('usage_exhausted');
 expect(recognizeFailure('401 unauthorized SECRET',now).cause).toBe('authentication_failed');
 expect(recognizeFailure('unknown SECRET',now).cause).toBe('probe_failed');
});
