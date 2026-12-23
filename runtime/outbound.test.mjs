import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {outbound} from './outbound.mjs';

function setup(t){
 const stateDir=mkdtempSync(join(tmpdir(),'outbound-'));
 t.after(()=>rmSync(stateDir,{recursive:true,force:true}));
 const receipts=()=>readdirSync(join(stateDir,'outbound')).map(f=>JSON.parse(readFileSync(join(stateDir,'outbound',f),'utf8')));
 return {receipts,put:more=>outbound({stateDir,service:'x',fields:{eventId:'e1',channel:'C1'},text:'hi',...more})};
}

test('the receipt says intent while sending and delivered afterwards',async t=>{
 const h=setup(t);let during;
 await h.put({send:async()=>{during=h.receipts();return {ts:'1.2'};}});
 const [{at,attempt,digest,...receipt}]=h.receipts();
 assert.deepEqual(receipt,{eventId:'e1',channel:'C1',text:'hi',ts:'1.2',status:'delivered'});
 assert.deepEqual(during.map(r=>[r.attempt,r.status]),[[attempt,'intent']]);
});
test('a failed send keeps its intent receipt and reports the error',async t=>{
 const h=setup(t);
 await assert.rejects(h.put({send:async()=>{throw new Error('unconfirmed');},after:()=>assert.fail('not delivered')}),/unconfirmed/);
 assert.deepEqual(h.receipts().map(r=>r.status),['intent']);
});
test('a second send starts only after the first one and its follow-up are done',async t=>{
 const h=setup(t),steps=[];
 const one=name=>h.put({text:name,send:async()=>{steps.push(name+' send');return {};},after:async()=>{steps.push(name+' after');}});
 await Promise.all([one('a'),one('b')]);
 assert.equal(steps[0][0],steps[1][0]);
 assert.equal(steps[2][0],steps[3][0]);
});
test('a repeated message is held back, an edit back to an earlier text is not',async t=>{
 const h=setup(t);let sent=0;
 const send=async()=>{sent++;return {};},edit={fields:{eventId:'e1',channel:'C1',edit:'1.2'},send};
 for(const text of ['A','B','A'])await h.put({...edit,text});
 assert.equal(sent,3);
 for(let i=0;i<2;i++)await h.put({send});
 assert.equal(sent,4);
});
