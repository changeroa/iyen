import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handoffLine,promptFor} from './telegram-service.mjs';
import {createLeadPane} from './lead-pane.mjs';

const line=handoffLine('/Users/iyen/.dori/state/telegram/inbox/telegram-111-7.prompt.txt');
const composer=input=>'──────\n❯ '+input+'\n──────\n';

test('a handoff line left in the lead composer is resubmitted, then the next event is delivered',async()=>{
 let input=line;const calls=[];
 const run=async args=>{
  calls.push(args.slice(0,2).join(' '));
  if(args[0]==='agent')return {code:0,out:JSON.stringify({result:{agent:{agent:'claude',agent_status:'idle'}}})};
  if(args[1]==='read')return {code:0,out:composer(input)};
  if(args[1]==='send-keys'){input='';return {code:0,out:''};}
  if(args[1]==='send-text'){input=args[3];return {code:0,out:''};}
  return {code:0,out:''};
 };
 const lead=createLeadPane({run,settle:async()=>{}});
 const next=handoffLine('/Users/iyen/.dori/state/telegram/inbox/telegram-111-8.prompt.txt');
 assert.equal(await lead.deliver('wZ:p1',next),'delivered');
 assert.equal(calls.filter(c=>c==='pane send-keys').length,2);
 assert.equal(input,'');
});

test('prompt names the event, reply target and finish step',()=>{
 const p=promptFor({id:'telegram-111-7',chat:'111',owner:true},'/x.json');
 assert.match(p,/accept --event telegram-111-7/);
 assert.match(p,/send --to 111 /);
 assert.match(p,/finish --event telegram-111-7/);
});
