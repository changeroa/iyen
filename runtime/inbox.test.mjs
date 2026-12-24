import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {classify,enqueue,list,readEvent,readJson,save} from './inbox.mjs';
import {acquire,createDispatcher,OWED_RETRY_MS} from './lead-dispatcher.mjs';
import {command} from './inbox-command.mjs';
import {REDISPATCH_MS,NUDGE_MS} from './slack-stuck.mjs';
import {pollInbox} from './slack-poller.mjs';
import {atomic,json} from './slack-common.mjs';

function fixture(t,options={}){
 const dir=mkdtempSync(join(tmpdir(),'dori-inbox-')),sent=[],alerts=[];
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const h={dir,sent,alerts,now:1700000000000,state:'idle',result:'delivered',
  put:item=>enqueue({at:new Date(h.now).toISOString(),...item},dir),
  get:key=>readEvent(dir,key),lease:()=>readJson(join(dir,'active-event.json')),
  run:(action,id)=>command(action,id,dir)};
 h.restart=()=>createDispatcher({dir,cfg:{leadPane:'test'},clock:()=>h.now,leadState:async()=>h.state,
  deliver:async(pane,line,opts)=>{sent.push({pane,line,opts});return h.result;},alert:info=>alerts.push(info),...options});
 h.tick=h.restart();
 return h;
}
test('owner authority comes only from messenger sources; operational classes follow kind and text',()=>{
 for(const source of ['telegram','slack','slack-dat','discord','kakao'])assert.equal(classify({source,owner:true}),'owner');
 for(const [source,text,expected] of [
  ['watch','LANE_DONE_CLAIMED key','needed'],['watch','LANE_NOT_DONE key','needed'],['watch','LANE_CLOSED key','notice'],
  ['dori-watch','[STALL] ticket','needed'],['dori-watch','[DUI 결정] reply','needed'],
  ['automation-health','health','notice'],['bot-notice','[새 봇 수신 확인]','notice']
 ])assert.equal(classify({source,text,owner:true}),expected,text);
 for(const kind of ['done','halted','question','blocker'])assert.equal(classify({source:'lane',kind}),'needed');
 assert.equal(classify({source:'lane',kind:'milestone'}),'notice');
 assert.equal(classify({source:'slack',mention:true}),'needed');
 assert.equal(classify({source:'bot-notice',text:'[봇 등록 확인] received'}),'needed');
});

test('exclusive publication preserves the first payload and priority is FIFO within class',t=>{
 const h=fixture(t);
 h.put({source:'health',id:'a'});
 h.put({source:'stall',id:'b'});
 h.put({source:'slack',id:'z',owner:true,text:'original',files:[{name:'payload'}]});
 h.now++;
 assert.equal(h.put({source:'slack',id:'z',text:'duplicate'}),false);
 h.put({source:'telegram',id:'a',owner:true});
 assert.deepEqual(list(h.dir).map(e=>e.eventId),['slack-z','telegram-a','stall-b','health-a']);
 assert.deepEqual(h.get('slack-z').files,[{name:'payload'}]);
 assert.throws(()=>h.put({source:'slack',id:'../escape'}),/invalid_event/);
});

test('Slack and DAT owner deliveries cannot overlap, including during concurrent ticks and restart',async t=>{
 const h=fixture(t);
 h.put({source:'slack',id:'same',owner:true});
 h.now++;
 const config=join(h.dir,'slack-dat-runtime.json');
 h.put({source:'slack-dat',id:'same',owner:true,config});
 await Promise.all([h.tick(),h.tick()]);
 await h.run('accept','slack-same');
 await h.restart()();
 assert.equal(h.sent.length,1);
 assert.equal(h.get('slack-dat-same').status,'pending');
 await assert.rejects(h.run('finish','slack-dat-same'),/lease_mismatch/);
 await h.run('finish','slack-same');
 await h.tick();
 assert.equal(h.lease().eventId,'slack-dat-same');
 const prompt=readFileSync(join(h.dir,'slack-dat-same.json.prompt.txt'),'utf8');
 assert.ok(prompt.includes(`DORI_SLACK_CONFIG='${config}'`));
 assert.match(prompt,/inbox accept --event slack-dat-same/);
 assert.match(prompt,/inbox finish --event slack-dat-same/);
});
test('one owner can steer a busy non-owner lease and survives its finish',async t=>{
 const h=fixture(t);
 h.put({source:'discord',id:'first'});
 await h.tick();
 h.state='busy';h.result='queued';
 h.put({source:'telegram',id:'one',owner:true});
 h.now++;
 h.put({source:'slack',id:'two',owner:true});
 await h.tick();await h.tick();
 assert.equal(h.sent.length,2);
 assert.equal(h.sent[1].opts.queueWhileBusy,true);
 assert.equal(h.lease().steering.steered,true);
 await h.run('accept','telegram-one');
 await h.run('finish','discord-first');
 await h.tick();
 assert.equal(h.lease().eventId,'telegram-one');
 assert.equal(h.get('telegram-one').status,'processing');
 assert.equal(h.get('slack-two').status,'pending');
 await h.run('finish','telegram-one');
 await h.tick();
 assert.equal(h.get('slack-two').status,'submitted');
});
test('idle-only bounded digest has one lease; both receipts settle all members across restart',async t=>{
 const h=fixture(t,{cfg:{leadPane:'test',digestSize:2}});
 h.state='busy';
 for(const id of ['a','b','c'])h.put({source:'health',id});
 await h.tick();
 assert.equal(h.sent.length,0);
 h.state='idle';await h.tick();
 const id=h.lease().eventId;
 assert.match(id,/^digest-\d+$/);
 assert.deepEqual(h.get(id).members,['health-a','health-b']);
 await h.run('accept',id);await h.restart()();
 assert.deepEqual(['a','b','c'].map(k=>h.get('health-'+k).status),['processing','processing','pending']);
 await assert.rejects(h.run('finish','health-a'),/lease_mismatch/);
 await h.run('finish',id);await h.tick();
 assert.deepEqual(['a','b'].map(k=>h.get('health-'+k).status),['handled','handled']);
 assert.deepEqual(h.lease().members,['health-c']);
});
test('a notice past noticeMaxWaitMs goes before needed work but after owner work, and the digest holds only notices',async t=>{
 const h=fixture(t,{cfg:{leadPane:'test',noticeMaxWaitMs:1000}});
 h.put({source:'health',id:'old'});
 h.now+=1000;
 h.put({source:'stall',id:'work'});
 h.put({source:'slack',id:'boss',owner:true});
 await h.tick();
 assert.equal(h.lease().eventId,'slack-boss');
 await h.run('finish','slack-boss');await h.tick();
 const id=h.lease().eventId;
 assert.match(id,/^digest-\d+$/);
 assert.deepEqual(h.get(id).members,['health-old']);
 assert.equal(h.get('stall-work').status,'pending');
});
test('unaccepted idle submission is retried after the threshold; processing gets a nudge, not a replay',async t=>{
 const h=fixture(t);
 h.put({source:'slack',id:'retry'});
 await h.tick();
 h.now+=REDISPATCH_MS-1;await h.tick();
 assert.equal(h.get('slack-retry').status,'submitted');
 h.now++;await h.tick();await h.tick();
 assert.equal(h.get('slack-retry').redispatchCount,1);
 assert.equal(h.sent.length,2);
 await h.run('accept','slack-retry');await h.tick();
 h.now=Date.parse(h.get('slack-retry').acceptedAt)+NUDGE_MS;
 await h.tick();
 assert.match(h.sent.at(-1).line,/inbox finish --event slack-retry/);
 assert.equal(h.get('slack-retry').status,'processing');
});
for(const restart of [false,true])test((restart?'interrupted dispatch':'ambiguous send')+' blocks once until operator action',async t=>{
 const h=fixture(t);
 h.put({source:'slack',id:'uncertain'});
 if(restart)save(h.dir,{...h.get('slack-uncertain'),status:'dispatching'});
 h.result='failed';await h.tick();
 h.now+=10*REDISPATCH_MS;
 await h.tick();await h.restart()();
 assert.equal(h.get('slack-uncertain').status,'blocked');
 assert.equal(h.alerts.length,1);
 assert.equal(h.sent.length,restart?0:1);
 await h.run(restart?'ack':'resend','slack-uncertain');
 h.result='delivered';await h.tick();
 assert.equal(h.get('slack-uncertain').status,restart?'handled':'submitted');
});
test('a blocked delivery stays leased but never holds the queue',async t=>{
 const h=fixture(t);
 h.put({source:'slack',id:'uncertain'});
 h.result='failed';await h.tick();
 assert.equal(h.get('slack-uncertain').status,'blocked');
 h.now++;h.put({source:'telegram',id:'next',owner:true});
 h.result='delivered';await h.tick();
 assert.equal(h.get('telegram-next').status,'submitted');
 assert.equal(h.sent.length,2);
 assert.deepEqual(h.lease().held.map(e=>e.eventId),['slack-uncertain']);
 assert.equal(await h.run('ack','slack-uncertain'),'HANDLED slack-uncertain');
 await h.run('accept','telegram-next');await h.tick();
 assert.equal(h.get('slack-uncertain').status,'handled');
 assert.equal(h.get('telegram-next').status,'processing');
});
test('a second dispatcher cannot acquire the same directory',async t=>{
 const h=fixture(t),release=await acquire(h.dir);
 try{await assert.rejects(acquire(h.dir),/already_running/);}finally{await release();}
});
test('ambiguous submission after a long busy wait still alerts Telegram exactly once',async t=>{
 const h=fixture(t),token=join(h.dir,'test-token'),calls=[];
 writeFileSync(token,'test');
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  calls.push([url,JSON.parse(init.body).chat_id]);
  return Response.json({ok:true});
 });
 const tick=createDispatcher({dir:h.dir,cfg:{leadPane:'test',telegramTokenFile:token,telegramAlertChat:'test-chat'},
  clock:()=>h.now,leadState:async()=>h.state,deliver:async()=>h.result});
 h.put({source:'slack',id:'wait'});
 h.state='busy';await tick();h.now+=REDISPATCH_MS;await tick();
 h.state='idle';h.result='failed';await tick();await tick();
 assert.deepEqual(calls,Array(2).fill(['https://api.telegram.org/bottest/sendMessage','test-chat']));
});
test('watch cursor advances only through complete lines with external Slack',async t=>{
 const h=fixture(t);
 const file=join(h.dir,'watch.log'),slack={stateDir:h.dir,dispatch:'external'};
 writeFileSync(file,'LANE_CLOSED old\nLANE_NOT_DONE work\nLANE_CLOSED unfinished');
 const tick=createDispatcher({dir:h.dir,cfg:{leadPane:'test'},slack,leadState:async()=>'busy'});
 await tick();await tick();
 assert.deepEqual(list(h.dir).map(e=>e.text),['LANE_NOT_DONE work','LANE_CLOSED old']);
 assert.ok(readJson(join(h.dir,'dispatcher-health.json')).heartbeatAt);
});
for(const external of [false,true])test('poll transport writes only the '+(external?'unified':'legacy')+' inbox without a dispatcher',async t=>{
 const h=fixture(t),stateDir=join(h.dir,'state'),config=join(h.dir,'slack-dat-runtime.json');
 for(const [key,value] of Object.entries({DORI_INBOX_DIR:h.dir,DORI_SLACK_CONFIG:config})){
  const old=process.env[key];process.env[key]=value;
  t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
 }
 const cfg={stateDir,teamId:'TEST',allowedChannels:['C1'],ownerUserIds:['owner'],startAt:'0'};
 if(external)cfg.dispatch='external';
 const api=async()=>({messages:[{user:'owner',ts:'1.2',text:'test'}]});
 assert.equal((await pollInbox({cfg,api,atomic,json})).created,1);
 const id='poll-TEST-C1-1-2',legacy=readJson(join(stateDir,'inbox',id+'.json'));
 assert.equal(legacy?.text,external?undefined:'test');
 assert.equal(h.get('slack-dat-'+id)?.config,external?config:undefined);
});
test('Slack send binds to the selected workspace and steering ID, and finish revokes context immediately',async t=>{
 const h=fixture(t),config=join(h.dir,'slack-runtime.json'),dat=join(h.dir,'slack-dat-runtime.json');
 const cfg={enabled:true,dispatch:'external',teamId:'TEST',selfUserId:'self',stateDir:join(h.dir,'state'),
  ownerUserIds:['owner'],allowedChannels:['C1','C2'],userSecret:'test',tokenFiles:{test:join(h.dir,'token')}};
 await atomic(join(cfg.stateDir,'slack-threads.json'),[]);
 writeFileSync(cfg.tokenFiles.test,'fake');
 for(const file of [config,dat])writeFileSync(file,JSON.stringify(cfg));
 h.put({source:'slack',id:'guest',user:'guest',channel:'C1',threadTs:'1',config});
 await h.tick();
 h.put({source:'slack',id:'owner',user:'owner',owner:true,config});
 await h.tick();
 const fake=`globalThis.fetch=async url=>Response.json(url.pathname.endsWith('auth.test')?{ok:true,user_id:'self',team_id:'TEST'}:{ok:true,ts:'2.3'});`;
 const send=(id,file=config)=>spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(fake),
  new URL('./slack-command.mjs',import.meta.url).pathname,'send','--to','C2','--text','test','--event',id],
  {encoding:'utf8',timeout:5000,env:{...process.env,DORI_INBOX_DIR:h.dir,DORI_SLACK_CONFIG:file,IYEN_PRIVATE_DIR:new URL('../private.example',import.meta.url).pathname}});
 assert.match(send('slack-guest').stderr,/event_context_mismatch/);
 assert.match(send('slack-owner',dat).stderr,/event_context_required/);
 const result=send('slack-owner');
 assert.equal(result.status,0,result.stderr);
 assert.match(result.stdout,/SENT 2\.3/);
 await h.run('finish','slack-owner');
 assert.match(send('slack-owner').stderr,/event_context_required/);
 // With no lease the lead can still post a lane result to the lane's own thread.
 await h.run('finish','slack-guest');await h.tick();
 await atomic(join(cfg.stateDir,'lanes','lane-a.json'),{key:'lane-a',thread:'slack:C2/1.1'});
 const reply=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(fake),
  new URL('./slack-command.mjs',import.meta.url).pathname,'reply-ref','--ref','slack:C2/1.1','--text','done'],
  {encoding:'utf8',timeout:5000,env:{...process.env,DORI_INBOX_DIR:h.dir,DORI_SLACK_CONFIG:config,IYEN_PRIVATE_DIR:new URL('../private.example',import.meta.url).pathname}});
 assert.equal(reply.status,0,reply.stderr);
 assert.match(reply.stdout,/SENT 2\.3/);
});
test('a report whose input is missing stays open, frees the queue and comes back until it is done',async t=>{
 const h=fixture(t),handed=()=>h.sent.filter(({line})=>line.startsWith('Read ')),prompt=()=>readFileSync(handed().at(-1).line.split(' ')[1],'utf8');
 h.put({source:'dori-watch',id:'promise',text:'LANE_NOT_DONE owed report'});
 await h.tick();
 await assert.rejects(command('owe','dori-watch-promise',h.dir,{missing:'draft.json'}),/owe_requires_accept/);
 await h.run('accept','dori-watch-promise');await h.tick();
 await assert.rejects(command('owe','dori-watch-promise',h.dir),/usage/);
 await command('owe','dori-watch-promise',h.dir,{missing:'draft.json'});
 await assert.rejects(h.run('finish','dori-watch-promise'),/still_owed/);
 h.now=Date.parse(readJson(join(h.dir,'receipts/dori-watch-promise.owe.json')).at);
 h.put({source:'slack',id:'next'});
 await h.tick();
 assert.equal(h.get('dori-watch-promise').status,'pending');
 assert.match(h.sent.at(-1).line,/slack-next/);
 await h.run('finish','slack-next');await h.tick();
 h.now+=OWED_RETRY_MS-1;await h.restart()();
 assert.equal(handed().length,2);
 h.now+=1;await h.tick();
 assert.equal(handed().length,3);
 assert.match(prompt(),/draft\.json/);
 await h.run('accept','dori-watch-promise');await h.tick();
 await assert.rejects(h.run('finish','dori-watch-promise'),/still_owed/);
 await command('finish','dori-watch-promise',h.dir,{settled:'thread 1.2'});await h.tick();
 assert.deepEqual([h.get('dori-watch-promise').status,h.get('dori-watch-promise').settled],['handled','thread 1.2']);
 h.now+=OWED_RETRY_MS*20;await h.tick();
 assert.equal(handed().length,3);
});
test('an owed report that came back can be owed again without a second accept',async t=>{
 const h=fixture(t),id='dori-watch-promise',owe=()=>command('owe',id,h.dir,{missing:'draft.json'});
 h.put({source:'dori-watch',id:'promise',text:'LANE_NOT_DONE owed report'});
 await h.tick();await h.run('accept',id);await h.tick();await owe();await h.tick();
 h.now=Date.parse(h.get(id).owed.at)+OWED_RETRY_MS;await h.tick();
 assert.equal(h.get(id).status,'submitted');
 assert.equal(await owe(),'OWED '+id);await h.tick();
 assert.deepEqual([h.get(id).status,h.get(id).owed.count],['pending',2]);
});
