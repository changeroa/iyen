import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createWatch,sendTelegram,DOWN_TEXT,UP_TEXT} from './watch.mjs';
import {parseSeen} from './receive.mjs';
import {aliveAt,freshAliveAt} from './send.mjs';

const here=name=>fileURLToPath(new URL(name,import.meta.url));
const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'lead-watch-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;};
const T0=1_800_000_000;

// The real watch on a clock the test moves. signal() is what receive.mjs leaves behind.
async function setup(t){
 const dir=temp(t),h={now:T0,sent:[],attempts:0,fails:false,dir,
  signal(at=h.now){writeFileSync(join(dir,'last-seen'),at+'\n');},
  async restart(){h.tick=await createWatch({dir,now:()=>h.now,send:async text=>{
   h.attempts++;if(h.fails)throw new Error('telegram_request_failed');h.sent.push([text,h.now]);
  }});},
  // Seconds of 30-second ticks, with or without the lead's signal before each.
  async pass(seconds,{alive=false}={}){
   for(const end=h.now+seconds;h.now<end;){h.now+=30;if(alive)h.signal();await h.tick().catch(()=>{});}
  },
  texts:()=>h.sent.map(([text])=>text),
 };
 await h.restart();
 return h;
}

test('a stop is told once within five minutes, and once more when it ends (1, 3)',async t=>{
 const h=await setup(t);
 h.signal();await h.pass(300,{alive:true});
 const stoppedAt=h.now;
 await h.pass(300);
 assert.deepEqual(h.texts(),[DOWN_TEXT]);
 assert.ok(h.sent[0][1]-stoppedAt<=240);
 await h.pass(1800);
 assert.deepEqual(h.texts(),[DOWN_TEXT]);
 const backAt=h.now;
 await h.pass(1800,{alive:true});
 assert.deepEqual(h.texts(),[DOWN_TEXT,UP_TEXT]);
 assert.ok(h.sent[1][1]-backAt<=30);
 await h.pass(300);
 assert.deepEqual(h.texts(),[DOWN_TEXT,UP_TEXT,DOWN_TEXT]);
});

test('exactly 210 seconds is not a stop, one more is',async t=>{
 const h=await setup(t);h.signal();
 h.now+=210;await h.tick();assert.deepEqual(h.texts(),[]);
 h.now+=1;await h.tick();assert.deepEqual(h.texts(),[DOWN_TEXT]);
});

test('a two-minute gap is not told, even from a time that was already 60 seconds old (4)',async t=>{
 const h=await setup(t);
 for(let i=0;i<5;i++){
  h.signal(h.now-60);await h.pass(120);
  h.signal();await h.tick();
 }
 assert.equal(h.attempts,0);
});

test('nothing is told before the first signal ever',async t=>{
 const h=await setup(t);await h.pass(3600);assert.equal(h.attempts,0);
});

test('a failed text is tried again and a sent one is not (5)',async t=>{
 const h=await setup(t);h.signal();h.fails=true;
 await h.pass(600);assert.ok(h.attempts>1);
 h.fails=false;await h.pass(600);assert.deepEqual(h.texts(),[DOWN_TEXT]);
 h.fails=true;await h.pass(120,{alive:true});
 h.fails=false;await h.pass(600,{alive:true});assert.deepEqual(h.texts(),[DOWN_TEXT,UP_TEXT]);
});

test('a stop that ended before its text went out leaves no "came back" either (3)',async t=>{
 const h=await setup(t);h.signal();h.fails=true;await h.pass(600);
 h.fails=false;await h.pass(600,{alive:true});
 assert.deepEqual(h.sent,[]);
});

test('a restarted watch does not repeat either text (5)',async t=>{
 const h=await setup(t);h.signal();await h.pass(300);
 await h.restart();await h.pass(600);assert.deepEqual(h.texts(),[DOWN_TEXT]);
 await h.restart();await h.pass(60,{alive:true});assert.deepEqual(h.texts(),[DOWN_TEXT,UP_TEXT]);
 await h.restart();await h.pass(600,{alive:true});assert.deepEqual(h.texts(),[DOWN_TEXT,UP_TEXT]);
});

test('a state that cannot be written does not repeat the text, and is written once it can be',async t=>{
 const h=await setup(t),blocker=join(h.dir,'alert-state.json');h.signal();
 mkdirSync(blocker);
 await h.pass(600);assert.deepEqual(h.texts(),[DOWN_TEXT]);
 rmSync(blocker,{recursive:true});
 await h.tick();await h.restart();await h.pass(300);
 assert.deepEqual(h.texts(),[DOWN_TEXT]);
});

test('Telegram gets only sendMessage, and no error names the token or the chat (6, 7)',async t=>{
 const etc=temp(t),token='123:SECRET',chatId=-987654321;
 writeFileSync(join(etc,'telegram.token'),token+'\n');writeFileSync(join(etc,'config.json'),JSON.stringify({chatId}));
 const calls=[];
 await sendTelegram(DOWN_TEXT,{etc,fetch:async(url,o)=>{calls.push([url,JSON.parse(o.body)]);return Response.json({ok:true});}});
 assert.deepEqual(calls,[['https://api.telegram.org/bot'+token+'/sendMessage',{chat_id:chatId,text:DOWN_TEXT}]]);
 const failure=async fetch=>{
  const e=await sendTelegram(DOWN_TEXT,{etc,fetch}).then(()=>assert.fail('sent'),e=>e);
  assert.doesNotMatch(e.stack+JSON.stringify(e)+String(e.cause),/SECRET|987654321/);
  return e.message;
 };
 assert.equal(await failure(async url=>{throw new TypeError('fetch failed '+url,{cause:{code:'ECONNRESET'}});}),'telegram_request_failed ECONNRESET');
 assert.equal(await failure(async()=>Response.json({ok:false,description:'chat '+chatId},{status:400})),'telegram_rejected 400');
 assert.equal(await failure(async()=>new Response('<html>',{status:502})),'telegram_request_failed 502');
 writeFileSync(join(etc,'config.json'),chatId+' SECRET');
 assert.equal(await failure(),'telegram_config_unreadable SyntaxError');
});

test('a received time must be whole seconds, and one from the future becomes now',()=>{
 assert.equal(parseSeen('1799999999\n',T0),1799999999);
 assert.equal(parseSeen('1800000500',T0),T0);
 for(const bad of ['','\n','abc','-5','1.5','1e9','1800000000000','1800000000\n1','1800000000; id'])assert.throws(()=>parseSeen(bad,T0),/invalid_time/);
});

const iso=ms=>new Date(ms).toISOString();
test('both services must be alive, and the older time counts (2)',()=>{
 const telegram={bot:'b',pollError:null,lastPollAt:iso(5000),updatedAt:iso(5000)},slack={connected:true,heartbeatAt:iso(7000),updatedAt:iso(9000)};
 assert.equal(aliveAt(telegram,slack),5000);
 assert.equal(aliveAt({...telegram,lastPollAt:iso(8000)},slack),7000);
 assert.equal(aliveAt(telegram,{...slack,connected:false}),null);
 assert.equal(aliveAt(null,slack),null);
 assert.equal(aliveAt(telegram,null),null);
 // Just started: connected, but not yet a first poll or heartbeat.
 const started={bot:'b',pollError:null,updatedAt:iso(6000)};
 assert.equal(aliveAt(started,{connected:true,updatedAt:iso(6500)}),6000);
 for(const patch of [{bot:undefined},{pollError:'x'},{stoppedAt:iso(6000)}])assert.equal(aliveAt({...started,...patch},slack),null);
});

test('the sender waits for a service that is coming back, and gives up before its next run',async()=>{
 let now=1_000_000;const clock={now:()=>now,pause:async()=>{now+=1000;}};
 const health=at=>[{lastPollAt:iso(at)},{connected:true,heartbeatAt:iso(at)}];
 const old=health(now-61000);
 assert.equal(await freshAliveAt(async()=>now<1_010_000?old:health(1_010_000),clock),1_010_000);
 const from=now;
 assert.equal(await freshAliveAt(async()=>old,clock),null);
 assert.ok(now-from<30000);
});

// send.mjs as launchd runs it; ssh is replaced by a script that hands standard input to the real receive.mjs.
test('a run of the sender leaves the older time on the server through ssh',t=>{
 const dir=temp(t),state=join(dir,'server'),write=(name,value)=>{writeFileSync(join(dir,name),JSON.stringify(value));return join(dir,name);};
 mkdirSync(state);
 const now=Date.now();
 for(const name of ['tg','sl'])mkdirSync(join(dir,name));
 write('tg/telegram-health.json',{lastPollAt:iso(now-20000)});write('sl/slack-health.json',{connected:true,heartbeatAt:iso(now-5000)});
 writeFileSync(join(dir,'ssh'),`#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\nLEADWATCH_STATE='${state}' exec '${process.execPath}' '${here('receive.mjs')}'\n`);
 chmodSync(join(dir,'ssh'),0o700);
 const env={PATH:dir+':/usr/bin:/bin',HOME:dir,DORI_TELEGRAM_CONFIG:write('tg.json',{stateDir:join(dir,'tg')}),DORI_SLACK_CONFIG:write('sl.json',{stateDir:join(dir,'sl')}),
  DORI_LEAD_WATCH_CONFIG:write('lead-watch.json',{target:'leadwatch@server.example',identityFile:'/key'})};
 const run=()=>spawnSync(process.execPath,[here('send.mjs')],{env,encoding:'utf8'});
 const r=run();
 assert.equal(r.status,0,r.stderr);
 assert.equal(readFileSync(join(state,'last-seen'),'utf8'),Math.floor((now-20000)/1000)+'\n');
 assert.deepEqual(readdirSync(state),['last-seen']);
 assert.equal(readFileSync(join(dir,'args'),'utf8').trim().split('\n').at(-1),'leadwatch@server.example');
 writeFileSync(join(dir,'ssh'),'#!/bin/sh\necho denied >&2\nexit 255\n');
 const failed=run();
 assert.equal(failed.status,1);assert.match(failed.stderr,/ssh_failed 255 denied/);
});

test('receive.mjs keeps the last good time when the input is refused',t=>{
 const dir=temp(t),receive=input=>spawnSync(process.execPath,[here('receive.mjs')],{env:{LEADWATCH_STATE:dir},input,encoding:'utf8'});
 assert.equal(receive('1700000000\n').status,0);
 for(const bad of ['later\n','9'.repeat(100000)])assert.equal(receive(bad).status,1);
 assert.equal(readFileSync(join(dir,'last-seen'),'utf8'),'1700000000\n');
 assert.equal(existsSync(join(dir,'alert-state.json')),false);
});
