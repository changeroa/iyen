import {afterEach, expect, test} from 'bun:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {selectModel, recordModelFailure} from '../lib/model-selection.mjs';

const model='openai-codex/gpt-6.1-sol';
const other='anthropic-subscription/claude-opus-5-5';
const now=Date.parse('2026-12-31T12:00:00Z');
const roots=[];
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'probe-unknown-'));roots.push(root);return root;
}
async function state(root){return JSON.parse(await readFile(join(root,'model-selection.json'),'utf8'));}
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});

test.each(['unexpected response SECRET','probe timeout SECRET','fetch failed: request timed out SECRET','', 'spawn failed SECRET'])('unknown probe %s admits the explicit subscription without verification',async text=>{
 const root=await fixture(),calls=[];
 expect(await selectModel({root,candidates:[other,model],override:model,now,probe:async candidate=>{
  calls.push(candidate);return {ok:false,text};
 }})).toBe(model);
 expect(calls).toEqual([model]);
 const saved=await state(root);
 expect(saved.blocks).toEqual({});
 expect(saved.verified[model]).toBeUndefined();
 expect(saved.probeUnknown[model]).toEqual({cause:/timeout|timed out/.test(text)?'probe_timeout':'probe_failed',observedAt:now});
 expect(JSON.stringify(saved)).not.toContain('SECRET');
});

test.each(['fetch failed SECRET','connect ECONNREFUSED SECRET','getaddrinfo ENOTFOUND SECRET','EAI_AGAIN SECRET','connection reset SECRET'])('disconnected probe %s leaves all candidates unstarted and retryable',async text=>{
 const root=await fixture(),calls=[];
 await expect(selectModel({root,candidates:[model,other],now,probe:async candidate=>{
  calls.push(candidate);return {ok:false,text};
 }})).rejects.toThrow('no_available_model');
 expect(calls).toEqual([model,other]);
 const saved=await state(root);
 expect(saved.selected).toBeNull();
 expect(saved.blocks).toEqual({});
 expect(saved.verified).toEqual({});
 expect(saved.probeUnknown[model]).toEqual({cause:'connection_unavailable',observedAt:now});
 expect(JSON.stringify(saved)).not.toContain('SECRET');
 expect(await selectModel({root,candidates:[model,other],now:now+1,probe:async()=>({ok:true})})).toBe(model);
});

test('disconnected candidate tries another configured subscription, but explicit override never switches',async()=>{
 const root=await fixture(),calls=[];
 const probe=async candidate=>{calls.push(candidate);return candidate===model?{ok:false,text:'fetch failed'}:{ok:true};};
 expect(await selectModel({root,candidates:[model,other],now,probe})).toBe(other);
 expect(calls).toEqual([model,other]);
 calls.length=0;
 await expect(selectModel({root,candidates:[model,other],override:model,now,probe})).rejects.toThrow('explicit_override_unavailable');
 expect(calls).toEqual([model]);
});

test('thrown DNS failure is classified without persisting its message',async()=>{
 const root=await fixture();
 await expect(selectModel({root,candidates:[model],now,probe:async()=>{
  throw Object.assign(new Error('SECRET'),{cause:{code:'ENOTFOUND'}});
 }})).rejects.toThrow('no_available_model');
 expect((await state(root)).probeUnknown[model].cause).toBe('connection_unavailable');
 expect(JSON.stringify(await state(root))).not.toContain('SECRET');
});

test('unknown automatic candidate is attempted without silently switching provider',async()=>{
 const root=await fixture(),calls=[];
 expect(await selectModel({root,candidates:[model,other],now,probe:async candidate=>{
  calls.push(candidate);throw new Error('SECRET network error');
 }})).toBe(model);
 expect(calls).toEqual([model]);
 expect((await state(root)).selected).toBe(model);
 expect(JSON.stringify(await state(root))).not.toContain('SECRET');
});

test.each(['probe_failed','probe_timeout','agent_failed'])('ignores old unconfirmed %s block and probes again',async cause=>{
 const root=await fixture();
 await writeFile(join(root,'model-selection.json'),JSON.stringify({selected:null,verified:{},blocks:{'openai-codex':{cause,until:now+3600000}}}));
 const calls=[];
 expect(await selectModel({root,candidates:[model],override:model,now,probe:async candidate=>{
  calls.push(candidate);return {ok:false,text:'network error'};
 }})).toBe(model);
 expect(calls).toEqual([model]);
 expect((await state(root)).blocks).toEqual({});
});

test.each(['invalid_grant SECRET','weekly limit SECRET','429 rate limit SECRET'])('confirmed failure %s still blocks explicit execution and subsequent probe',async text=>{
 const root=await fixture();
 await expect(selectModel({root,candidates:[model,other],override:model,now,probe:async()=>({ok:false,text})})).rejects.toThrow('explicit_override_unavailable');
 let calls=0;
 await expect(selectModel({root,candidates:[model],override:model,now:now+1,probe:async()=>{calls++;return {ok:true};}})).rejects.toThrow('explicit_override_unavailable');
 expect(calls).toBe(0);
 expect(JSON.stringify(await state(root))).not.toContain('SECRET');
});

test('unknown is retried, then successful probe clears unknown and populates verification',async()=>{
 const root=await fixture();
 await selectModel({root,candidates:[model],now,probe:async()=>({ok:false,text:'timeout'})});
 expect(await selectModel({root,candidates:[model],now:now+1,probe:async()=>({ok:true})})).toBe(model);
 const saved=await state(root);
 expect(saved.verified[model]).toBe(now+1);
 expect(saved.probeUnknown[model]).toBeUndefined();
});

test('actual failed job still preserves its no-automatic-replay diagnostic',async()=>{
 const root=await fixture();
 const diagnostic=await recordModelFailure({root,model,text:'network SECRET',code:1,now});
 expect(diagnostic).toContain('no automatic replay');
 expect(diagnostic).toStartWith('agent_failed:');
 expect(diagnostic).not.toContain('SECRET');
});
