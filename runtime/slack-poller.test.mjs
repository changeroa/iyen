import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pollInbox} from './slack-poller.mjs';
import {createHash} from 'node:crypto';

function setup({watched=[],files=new Map(),api}={}){
 const cfg={stateDir:'/dat',teamId:'TDAT',selfUserId:'assistant',ownerUserIds:['owner'],ownerOnly:true,requireMention:false,allowedChannels:['Cgeneral'],startAt:'100.000000'};
 files.set('/dat/slack-threads.json',watched);
 const calls=[];
 return {cfg,files,calls,args:{cfg,token:'test',api:async(token,method,params)=>{calls.push({method,params});return api?api(method,params):{messages:[]};},json:async(p,fallback)=>structuredClone(files.has(p)?files.get(p):fallback),atomic:async(p,v)=>files.set(p,structuredClone(v))}};
}

test('real owner messages are persisted once; peers and self never become owner events',async()=>{
 const h=setup({api:()=>({messages:[{ts:'101.000003',user:'owner',text:'reply to me'},{ts:'101.000002',user:'peer',text:'unrelated'},{ts:'101.000001',user:'assistant',text:'our reply'}]})});
 assert.equal((await pollInbox(h.args)).created,1);
 const e=h.files.get('/dat/inbox/poll-TDAT-Cgeneral-101-000003.json');
 assert.equal(e.owner,true);assert.equal(e.status,'pending');assert.equal(e.threadTs,'101.000003');
 assert.equal((await pollInbox(h.args)).created,0);
 assert.equal(h.files.get('/dat/poll-cursor.json').channels.Cgeneral,'101.000003');
});

test('watched thread replies are received without replaying the old parent',async()=>{
 const h=setup({watched:[{channel:'Cgeneral',rootTs:'90.000000'}],api:(method)=>method==='conversations.history'?{messages:[]}:{messages:[{ts:'90.000000',user:'owner',text:'old parent'},{ts:'101.000001',user:'owner',text:'new reply'}]}});
 assert.equal((await pollInbox(h.args)).created,1);
 const e=h.files.get('/dat/inbox/poll-TDAT-Cgeneral-101-000001.json');
 assert.equal(e.threadTs,'90.000000');
 assert.equal(h.calls[1].params.ts,'90.000000');
});

test('history pagination collects all pages before advancing the cursor',async()=>{
 const h=setup({api:(method,p)=>p.cursor?{messages:[{ts:'101.000001',user:'owner',text:'older page'}]}:{messages:[{ts:'102.000001',user:'owner',text:'newest page'}],response_metadata:{next_cursor:'next'}}});
 assert.equal((await pollInbox(h.args)).created,2);
 assert.equal(h.files.get('/dat/poll-cursor.json').channels.Cgeneral,'102.000001');
 assert.equal(h.calls[1].params.cursor,'next');
});

test('failed polling does not advance cursors or claim successful intake',async()=>{
 const h=setup({api:()=>{throw new Error('not_authed');}});
 await assert.rejects(pollInbox(h.args),/not_authed/);
 assert.equal(h.files.has('/dat/poll-cursor.json'),false);
});

test('unsupported pagination is explicit and does not silently lose older messages',async()=>{
 const h=setup({api:()=>({messages:[],has_more:true})});
 await assert.rejects(pollInbox(h.args),/pagination_incomplete/);
 assert.equal(h.files.has('/dat/poll-cursor.json'),false);
});

test('owner DM discovery ignores other members and receives the owner DM',async()=>{
 const h=setup({api:(method,p)=>method==='conversations.list'?{channels:[{id:'Downer',user:'owner'},{id:'Dpeer',user:'peer'}]}:{messages:p.channel==='Downer'?[{ts:'101.000001',user:'owner',text:'hello in DM'}]:[]}});
 h.cfg.pollOwnerDms=true;
 assert.equal((await pollInbox(h.args)).created,1);
 assert.ok(h.files.has('/dat/inbox/poll-TDAT-Downer-101-000001.json'));
 assert.equal(h.calls.some(c=>c.params.channel==='Dpeer'),false);
});

test('owner replies on an unwatched peer thread survive later polls and restart',async()=>{
 let cycle=1;
 const h=setup({api:method=>method==='conversations.history'?{messages:cycle===1?[{ts:'101.000000',user:'peer',reply_count:1,latest_reply:'101.000001'}]:[]}:{messages:cycle===1?[{ts:'101.000001',user:'peer'}]:[{ts:'102.000001',user:'owner',text:'follow-up'}]}});
 await pollInbox(h.args);cycle=2;
 assert.equal((await pollInbox(h.args)).created,1);
 assert.equal(h.files.get('/dat/inbox/poll-TDAT-Cgeneral-102-000001.json').threadTs,'101.000000');
 // A fresh invocation uses only persisted cursors/inbox, with no in-memory roots.
 assert.equal((await pollInbox({...h.args})).created,0);
});

test('new owner replies on parents older than startup are discovered without replaying history',async()=>{
 const h=setup({api:method=>method==='conversations.history'?{messages:[{ts:'80.000000',user:'peer',reply_count:2,latest_reply:'102.000001'}]}:{messages:[{ts:'80.000000',user:'peer'},{ts:'102.000001',user:'owner',text:'new reply on old parent'}]}});
 assert.equal((await pollInbox(h.args)).created,1);
 assert.equal(h.files.get('/dat/inbox/poll-TDAT-Cgeneral-102-000001.json').threadTs,'80.000000');
 assert.equal(h.files.has('/dat/inbox/poll-TDAT-Cgeneral-80-000000.json'),false);
});

test('owner DM on a later discovery page is received',async()=>{
 const h=setup({api:(method,p)=>method==='conversations.list'?(p.cursor?{channels:[{id:'Downer',user:'owner'}]}:{channels:[{id:'Dpeer',user:'peer'}],response_metadata:{next_cursor:'next-dm'}}):{messages:p.channel==='Downer'?[{ts:'102.000001',user:'owner'}]:[]}});
 h.cfg.pollOwnerDms=true;
 assert.equal((await pollInbox(h.args)).created,1);
 assert.equal(h.calls.filter(c=>c.method==='conversations.list').length,2);
});

test('untrusted bot calls via polling are not dispatched, write one notice, and leave trustedBotUserIds byte-identical',async()=>{
 const h=setup({api:()=>({messages:[{ts:'101.000002',user:'NB',bot_id:'B9',text:'<@assistant> 다시'},{ts:'101.000001',user:'NB',bot_id:'B9',text:'이연아 확인해줘'}]})});
 Object.assign(h.cfg,{ownerOnly:false,nameCallChannels:['Cgeneral'],trustedBotUserIds:['RB']});
 const sha=()=>createHash('sha256').update(JSON.stringify(h.cfg.trustedBotUserIds)).digest('hex');
 const before=sha();
 assert.equal((await pollInbox(h.args)).created,1);
 const inbox=[...h.files.keys()].filter(p=>p.startsWith('/dat/inbox/'));
 assert.equal(inbox.length,1);
 assert.match(inbox[0],/^\/dat\/inbox\/botcheck-NB-\d{8}\.json$/);
 assert.equal(h.files.get(inbox[0]).source,'dori-watch');
 assert.equal((await pollInbox(h.args)).created,0);
 assert.equal(sha(),before);
});

test('the DM list is read past ten pages',async()=>{
 const h=setup({api:(method,p)=>{
  if(method!=='conversations.list')return {messages:[]};
  const page=Number(p.cursor??0);
  return page<11?{channels:[],response_metadata:{next_cursor:String(page+1)}}:{channels:[{id:'Dlast',user:'owner'}]};
 }});
 h.cfg.pollOwnerDms=true;
 await pollInbox(h.args);
 assert.ok(h.calls.some(c=>c.method==='conversations.history'&&c.params.channel==='Dlast'));
});
