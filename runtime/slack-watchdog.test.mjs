import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,chmodSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('./slack-watchdog.mjs',import.meta.url));
const example=fileURLToPath(new URL('../private.example',import.meta.url));

// Runs the real script against a fake launchctl and a fake Telegram. h is the machine it sees.
function setup(t,settings=example){
 const home=mkdtempSync(join(tmpdir(),'watchdog-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
 const state=join(home,'.dori/state');mkdirSync(state,{recursive:true});
 writeFileSync(join(home,'.dori/telegram.token'),'fake-token\n');
 const fake=join(home,'launchctl');
 writeFileSync(fake,`#!${process.execPath}
const fs=require('fs'),h=JSON.parse(fs.readFileSync('${home}/machine.json'));
const [command,...args]=process.argv.slice(2);
fs.appendFileSync('${home}/calls',[command,...args].join(' ')+'\\n');
if(command==='print-disabled')console.log('disabled services = {\\n\\t"com.iyen.dori.slack" => '+(h.disabled?'disabled':'enabled')+'\\n}');
else if(command==='print')process.exit(h.registered?0:113);
else process.exit(h.fails?5:0);
`);
 chmodSync(fake,0o700);
 const fetch=join(home,'fetch.mjs');
 writeFileSync(fetch,`import {appendFileSync} from 'node:fs';
globalThis.fetch=async(url,options)=>{appendFileSync('${home}/telegram',options.body+'\\n');return Response.json({ok:true});};
`);
 const h={registered:true,disabled:false,fails:false,
  beat(secondsAgo){writeFileSync(join(state,'slack-health.json'),JSON.stringify({pid:1,heartbeatAt:new Date(Date.now()-secondsAgo*1000).toISOString()}));},
  health(text){writeFileSync(join(state,'slack-health.json'),text);},
  run(){
   writeFileSync(join(home,'machine.json'),JSON.stringify({registered:h.registered,disabled:h.disabled,fails:h.fails}));
   writeFileSync(join(home,'calls'),'');
   execFileSync(process.execPath,['--import',fetch,script],{env:{PATH:process.env.PATH,HOME:home,DORI_LAUNCHCTL:fake,IYEN_PRIVATE_DIR:settings},stdio:['ignore','pipe','ignore']});
   return readFileSync(join(home,'calls'),'utf8').split('\n').filter(l=>/^(kickstart|bootstrap)/.test(l)).map(l=>l.split(' ')[0]);
  },
  alerts:()=>existsSync(join(home,'telegram'))?readFileSync(join(home,'telegram'),'utf8').trim().split('\n').length:0,
  log:()=>readFileSync(join(state,'slack-watchdog.log'),'utf8'),
 };
 return h;
}

test('a service launchd lost is registered again, whatever the heartbeat says',t=>{
 for(const prepare of [h=>h.beat(10),h=>h.beat(600),h=>h.health('{'),()=>{}]){
  const h=setup(t);h.registered=false;prepare(h);
  assert.deepEqual(h.run(),['bootstrap']);
 }
});

test('a registered service is restarted when its heartbeat stops, and left alone while it beats or cannot be read',t=>{
 const h=setup(t);
 h.beat(10);assert.deepEqual(h.run(),[]);
 h.health('{');assert.deepEqual(h.run(),[]);
 h.beat(600);assert.deepEqual(h.run(),['kickstart']);
 assert.equal(h.alerts(),0);
});

test('a disabled service is neither revived nor reported, and that is logged once',t=>{
 const h=setup(t);h.disabled=true;h.registered=false;h.fails=true;h.beat(600);
 for(let i=0;i<3;i++)assert.deepEqual(h.run(),[]);
 assert.equal(h.alerts(),0);
 assert.equal(h.log().match(/disabled -> left alone/g).length,1);
});

test('without the owner\'s Telegram ID the service is still revived, nothing is sent and the log names the setting',t=>{
 const h=setup(t,join(tmpdir(),'no-such-private-folder'));
 h.registered=false;h.fails=true;
 h.run();assert.deepEqual(h.run(),['bootstrap']);
 assert.equal(h.alerts(),0);
 assert.match(h.log(),/telegram_alert_failed setting missing: identity\/people\.json roles\.owner\.telegram/);
});

test('two failed revivals send one alert, and a new failure after recovery alerts again',t=>{
 const h=setup(t);h.registered=false;h.fails=true;h.beat(600);
 h.run();assert.equal(h.alerts(),0);
 h.run();assert.equal(h.alerts(),1);
 h.run();h.run();assert.equal(h.alerts(),1);
 h.registered=true;h.fails=false;h.beat(0);assert.deepEqual(h.run(),[]);
 h.beat(-5);h.run();
 h.registered=false;h.fails=true;
 h.run();assert.equal(h.alerts(),1);
 h.run();assert.equal(h.alerts(),2);
});

test('revivals that run without bringing the heartbeat back count as failures too',t=>{
 const h=setup(t);h.beat(600);
 h.run();h.run();assert.equal(h.alerts(),0);
 h.run();assert.equal(h.alerts(),1);
});

test('an old heartbeat that is still recent does not count as recovery',t=>{
 const h=setup(t);h.registered=false;h.beat(10);
 h.run();h.registered=true;assert.deepEqual(h.run(),[]);
 h.beat(600);h.run();h.run();
 assert.equal(h.alerts(),1);
});
