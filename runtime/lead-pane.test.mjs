import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {screenState,createLeadPane} from './lead-pane.mjs';

const fixtures={};
for(const name of ['idle','working','typed']){
 for(const suffix of ['','-ansi']){
  const key=name+suffix;
  fixtures[key]=await readFile(new URL('./fixtures/omo-'+key+'.txt',import.meta.url),'utf8');
  test('observed '+key+' composer',()=>{
   assert.equal(screenState(fixtures[key]).state,name==='idle'?'idle':'busy');
   assert.equal(screenState(fixtures[key]).working,name==='working');
  });
 }
}
const composer=text=>'────────────────\n❯ '+text+'\n────────────────\nfooter\n';
const ok=out=>({code:0,out});
const absent={code:1,out:''};
const agent=(status,kind='claude')=>ok(JSON.stringify({result:{agent:{agent:kind,agent_status:status}}}));
function scripted(steps){
 const calls=[];
 const run=async args=>{
  calls.push(args);const [verb,result]=steps.shift()??[];
  assert.equal(args.slice(0,2).join(' '),verb);
  return result;
 };
 return {calls,...createLeadPane({run,settle:async()=>{calls.push(['settle']);}})};
}
test('agent not found falls back to an existing idle pane',async()=>{
 const h=scripted([['agent get',absent],['pane get',ok('{}')],['pane read',ok(fixtures.idle)]]);
 assert.equal(await h.leadState('wZ:p1'),'idle');
});
test('false idle agent queues through a visibly working empty composer',async()=>{
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(fixtures.working)],
  ['pane send-text',ok('')],['pane read',ok(composer('message').replace('────────────────\n','── Working (esc to interrupt)\n'))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message',{queueWhileBusy:true}),'queued');
 assert.equal(h.calls.filter(c=>c[1]==='send-text').length,1);
});
test('working agent still requires a recognized live composer',async()=>{
 const h=scripted([['agent get',agent('working')],['pane read',ok('Approval required')]]);
 assert.equal(await h.leadState('wZ:p1'),'busy');
});
test('stale pi working status delivers only through a visibly idle composer',async()=>{
 const h=scripted([
  ['agent get',agent('working','pi')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message'),'delivered');
 assert.equal(h.calls.filter(c=>c[1]==='send-text').length,1);
});
for(const [name,view] of Object.entries({
 typed:fixtures.typed,
 unrecognized:'Approval required'
})){
 test('pi working status preserves '+name+' protection',async()=>{
  const h=scripted([['agent get',agent('working','pi')],['pane read',ok(view)]]);
  assert.equal(await h.deliver('wZ:p1','message'),'busy');
  assert.equal(h.calls.filter(c=>c[1]==='send-text').length,0);
 });
}
for(const status of ['blocked','unknown']){
 test('pi '+status+' status never bypasses the agent guard',async()=>{
  const h=scripted([['agent get',agent(status,'pi')]]);
  assert.equal(await h.deliver('wZ:p1','message'),'busy');
  assert.equal(h.calls.length,1);
 });
}
test('missing pane is not delivered',async()=>{
 const h=scripted([['agent get',absent],['pane get',absent]]);
 assert.equal(await h.deliver('wZ:p1','message'),'failed');
});
for(const kind of ['pi','claude']){
 test(kind+' working agent queues without waiting for idle',async()=>{
  const h=scripted([
   ['agent get',agent('working',kind)],['pane read',ok(fixtures.working)],
   ['pane send-text',ok('')],['pane read',ok(composer('message'))],
   ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
  ]);
  assert.equal(await h.deliver('wZ:p1','message',{queueWhileBusy:true}),'queued');
 });
}
test('busy composer with user text is not touched',async()=>{
 const view=composer('owner draft').replace('────────────────\n','── Working (esc to interrupt)\n');
 const h=scripted([['agent get',agent('working','pi')],['pane read',ok(view)]]);
 assert.equal(await h.deliver('wZ:p1','message',{queueWhileBusy:true}),'busy');
 assert.equal(h.calls.filter(c=>c[1]==='send-text'||c[1]==='send-keys').length,0);
});
test('other callers retain idle-only delivery unless they opt in',async()=>{
 const h=scripted([['agent get',agent('idle')],['pane read',ok(fixtures.working)]]);
 assert.equal(await h.deliver('wZ:p1','message'),'busy');
 assert.equal(h.calls.filter(c=>c[1]==='send-text').length,0);
});
test('working indicator alone never confirms queued submission',async()=>{
 const view=composer('message').replace('────────────────\n','── Working (esc to interrupt)\n');
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(fixtures.working)],
  ['pane send-text',ok('')],['pane read',ok(view)],
  ['pane send-keys',ok('')],['pane read',ok(view)],
  ['pane send-keys',ok('')],['pane read',ok(view)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message',{queueWhileBusy:true}),'failed');
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,2);
});
test('own stuck dispatch line is submitted before the next delivery',async()=>{
 const stuck='Read /Users/iyen/.dori/state/inbox/Ev1.json.prompt.txt and follow its event instructions.';
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(composer(stuck))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)],
  ['pane send-text',ok('')],['pane read',ok(composer('message').replace('────────────────\n','── Working (esc to interrupt)\n'))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message',{queueWhileBusy:true}),'queued');
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,2);
});
test('wrapped stuck dispatch line still counts as our own',async()=>{
 const stuck='Read /Users/iyen/.dori/state/inbox/Ev1.json.prompt.txt and\nfollow its event instructions.';
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(composer(stuck))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message'),'delivered');
});
test('stuck lane report line is submitted before the next delivery',async()=>{
 const stuck='[REPORT] some-lane-20261113 | done | /Users/iyen/.dori/state/research/x/report.md';
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(composer(stuck))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message'),'delivered');
});
test('a draft mentioning [REPORT] without the lane format is never submitted',async()=>{
 const h=scripted([['agent get',agent('idle')],['pane read',ok(composer('[REPORT] 이거 왜 안 비워짐'))]]);
 assert.equal(await h.deliver('wZ:p1','message'),'busy');
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,0);
});
test('a draft that only resembles a dispatch line is never submitted',async()=>{
 const h=scripted([['agent get',agent('idle')],['pane read',ok(composer('Read /Users/iyen/.dori/state/inbox/Ev1.json.prompt.txt and also delete'))]]);
 assert.equal(await h.deliver('wZ:p1','message'),'busy');
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,0);
});
test('typed input is not overwritten or submitted',async()=>{
 const h=scripted([['agent get',agent('idle')],['pane read',ok(fixtures.typed)]]);
 assert.equal(await h.deliver('wZ:p1','message'),'busy');
 assert.equal(h.calls.length,2);
});
test('settles paste, submits argv literally, and verifies working',async()=>{
 const text='message "$(touch /tmp/not-run)"\nnext line';
 const h=scripted([
  ['agent get',absent],['pane get',ok('{}')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer(text))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.working)]
 ]);
 assert.equal(await h.deliver('wZ:p1',text),'delivered');
 assert.deepEqual(h.calls[3],['pane','send-text','wZ:p1',text]);
 assert.deepEqual(h.calls[4],['settle']);
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,1);
});
test('retries only Enter once when owned input remains',async()=>{
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(fixtures.idle)]
 ]);
 assert.equal(await h.deliver('wZ:p1','message'),'delivered');
 assert.equal(h.calls.filter(c=>c[1]==='send-text').length,1);
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,2);
});
test('unconfirmed submission fails after at most two Enters',async()=>{
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(composer('message'))],
  ['pane send-keys',ok('')],['pane read',ok(composer('message'))]
 ]);
 assert.equal(await h.deliver('wZ:p1','message'),'failed');
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,2);
});
test('changed composer is never submitted',async()=>{
 const h=scripted([
  ['agent get',agent('idle')],['pane read',ok(fixtures.idle)],
  ['pane send-text',ok('')],['pane read',ok(composer('someone else typed'))]
 ]);
 assert.equal(await h.deliver('wZ:p1','message'),'failed');
 assert.equal(h.calls.filter(c=>c[1]==='send-keys').length,0);
});
test('history markers and transcript prompts are not live state',()=>{
 assert.equal(screenState('Working (3s esc to interrupt)\n❯ quoted\n'+fixtures.idle).state,'idle');
 assert.equal(screenState('❯ not a composer').state,'busy');
 assert.equal(screenState(composer('first\nwrapped input')).state,'busy');
 assert.equal(screenState('── Running eval (8s esc to interrupt)\n❯\n────────────────\nfooter').state,'busy');
 assert.equal(screenState(composer('')+'↗ eval 1: detached').state,'busy');
});

const hcTerminal=(state='live',status=null)=>ok(JSON.stringify({address:'t9',state,status}));
function hcScripted(steps){
 const calls=[];
 const next=bin=>async args=>{
  calls.push([bin,...args]);const [verb,result]=steps.shift()??[];
  assert.equal([bin,args[0]].join(' '),verb);
  return result;
 };
 return {calls,...createLeadPane({run:next('herdr'),hc:next('hc'),settle:async()=>{calls.push(['settle']);}})};
}
test('hc address reads state from herdr-core, never herdr',async()=>{
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.idle)]]);
 assert.equal(await h.leadState('hc:t9'),'idle');
 assert.deepEqual(h.calls[0],['hc','get','t9','--json']);
 assert.deepEqual(h.calls[1],['hc','read','t9']);
});
for(const [name,result] of Object.entries({unknown:absent,finished:hcTerminal('finished')})){
 test('hc '+name+' terminal is missing and never typed into',async()=>{
  assert.equal(await hcScripted([['hc get',result]]).leadState('hc:t9'),'missing');
  const h=hcScripted([['hc get',result]]);
  assert.equal(await h.deliver('hc:t9','message'),'failed');
  assert.equal(h.calls.length,1);
 });
}
test('hc blocked status is busy without reading the screen',async()=>{
 const h=hcScripted([['hc get',hcTerminal('live',{state:'blocked'})]]);
 assert.equal(await h.deliver('hc:t9','message'),'busy');
 assert.equal(h.calls.length,1);
});
test('hc idle composer gets one send and a cleared composer proves delivery',async()=>{
 const text='message "$(touch /tmp/not-run)"';
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.idle)],['hc send',ok('{}')],['hc read',ok(fixtures.working)]]);
 assert.equal(await h.deliver('hc:t9',text),'delivered');
 assert.deepEqual(h.calls[2],['hc','send','t9',text]);
 assert.equal(h.calls.filter(c=>c[1]==='keys').length,0);
});
test('hc typed draft is never sent over',async()=>{
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.typed)]]);
 assert.equal(await h.deliver('hc:t9','message'),'busy');
 assert.equal(h.calls.filter(c=>c[1]==='send').length,0);
});
test('hc working composer queues only when the caller opts in',async()=>{
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.working)],['hc send',ok('{}')],['hc read',ok(fixtures.working)]]);
 assert.equal(await h.deliver('hc:t9','message',{queueWhileBusy:true}),'queued');
 const idleOnly=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.working)]]);
 assert.equal(await idleOnly.deliver('hc:t9','message'),'busy');
});
test('hc retries Enter once when the sent text stays in the composer',async()=>{
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.idle)],['hc send',ok('{}')],['hc read',ok(composer('message'))],['hc keys',ok('{}')],['hc read',ok(fixtures.idle)]]);
 assert.equal(await h.deliver('hc:t9','message'),'delivered');
 assert.deepEqual(h.calls[5],['hc','keys','t9','enter']);
});
test('hc unconfirmed or changed composer fails without more keys',async()=>{
 const stuck=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.idle)],['hc send',ok('{}')],['hc read',ok(composer('message'))],['hc keys',ok('{}')],['hc read',ok(composer('message'))]]);
 assert.equal(await stuck.deliver('hc:t9','message'),'failed');
 assert.equal(stuck.calls.filter(c=>c[1]==='keys').length,1);
 const changed=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.idle)],['hc send',ok('{}')],['hc read',ok(composer('someone else typed'))]]);
 assert.equal(await changed.deliver('hc:t9','message'),'failed');
 assert.equal(changed.calls.filter(c=>c[1]==='keys').length,0);
});
test('hc own stuck dispatch line is submitted with keys before sending',async()=>{
 const stuck='Read /Users/iyen/.dori/state/inbox/Ev1.json.prompt.txt and follow its event instructions.';
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(composer(stuck))],['hc keys',ok('{}')],['hc read',ok(fixtures.idle)],['hc send',ok('{}')],['hc read',ok(fixtures.working)]]);
 assert.equal(await h.deliver('hc:t9','message'),'delivered');
});
test('hc send failure is reported',async()=>{
 const h=hcScripted([['hc get',hcTerminal()],['hc read',ok(fixtures.idle)],['hc send',absent]]);
 assert.equal(await h.deliver('hc:t9','message'),'failed');
});
