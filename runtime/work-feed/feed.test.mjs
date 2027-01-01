// The parts that need no DB: what is masked, which links pass, and how a round treats what the receiver answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createFeed,loadConfig,MANIFEST_MS,poster,reason} from './feed.mjs';
import {MASK,masker,sha256} from './mask.mjs';
import {linkOf,snapshot,toRow} from './rows.mjs';
import {fakeReceiver} from './fake-receiver.mjs';

// Put together here, so that no scanner takes this file for a leak.
const mix='aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3';
export const SECRETS=['sk'+'-proj-abcd1234efgh','ghp'+'_abcd1234efgh','gho'+'_abcd1234efgh','github'+'_pat_11ABCDEFG0abcd','xox'+'b-123456789012-abcdef','xox'+'p-123456789012-abcdef',
 'lin'+'_api_abcd1234efgh','AKIA'+'IOSFODNN7EXAMPLE','dui'+'_ab12_cd34ef56','eyJ'+'hbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl','0123456789abcdef'.repeat(2),mix,mix.slice(0,20)+'/+'+mix.slice(0,20)+'=='];
const PRIVATE=['10.1.2.3','172.16.0.9','172.31.255.1','192.168.0.7','100.64.0.1','100.127.9.9','127.0.0.1','169.254.1.1','fc00::1','fd12:3456:789a:1::42','fe80::1','::1','0:0:0:0:0:0:0:1'];
const HOSTS=['localhost','printer.local','db.prod.internal','nas.lan','box.tail1234.ts.net','pi.home.arpa'];

test('secrets, internal addresses and internal hosts are masked wherever they stand',()=>{
 const m=masker(['buildbox','corp.example']);
 for(const secret of [...SECRETS,...PRIVATE,...HOSTS,'buildbox','BUILDBOX','a.corp.example'])
  for(const text of [secret,`점검 ${secret} 끝`,`앞(${secret})`,`주소:${secret}를 봄`])
   {const out=m.text(text);assert.ok(!out.includes(secret)&&out.includes(MASK),`${text} -> ${out}`);}
 for(const [text,want] of [['password=hunter2 끝',`password=${MASK} 끝`],['API_KEY: abc',`API_KEY: ${MASK}`],['{"token":"a b c"}',`{"token":${MASK}}`],['secret = "끊긴 말',`secret = ${MASK}`],
  ['Token: Bearer abc.def',`Token: ${MASK}`],['postgres://user:p@ss/w@db.example.com/x 접속',`${MASK} 접속`]])assert.equal(m.text(text),want);
});
test('ordinary text stays',()=>{
 const m=masker(['box']);
 for(const text of ['IYEN-365 보내는 쪽 만들기','risk-free task-list','8.8.8.8과 172.32.0.1','버전 1.10.0.0.5','monkey 토큰','sandbox','2026-12-30T10:20:30Z','docs/work/feed/how-to-turn-it-on-and-off.md','0f8fad5b-d9cb-469f-a165-70867728950e','localhosts','std::1st'])assert.equal(m.text(text),text);
});
test('a title is masked first and cut at 200 code points after',()=>{
 const m=masker();
 assert.equal([...m.title('😀'.repeat(250))].length,200);
 const out=m.title('가'.repeat(190)+' '+mix);
 assert.ok(!out.includes(mix.slice(0,8)));assert.equal([...out].length,195);
});
test('a key with such a shape is replaced by its SHA-256, the same one everywhere',()=>{
 const m=masker(['host-a']),bad='ob:'+SECRETS[1];
 assert.equal(m.id(bad),sha256(bad));assert.equal(m.id('host-a'),sha256('host-a'));assert.equal(m.id('x'.repeat(201)),sha256('x'.repeat(201)));
 for(const id of ['ob:reply:msg:slack:C0123456789/1700000000.000100#iyen','pr:Some-Organisation/some-Repository-name#12','dec:merge:r#1','node-a'])assert.equal(m.id(id),id);
 const {id,data}=toRow('obligation',{ob_id:bad,root_id:bad,title:'x'});
 assert.equal(id,sha256(bad));assert.equal(data.ob_id,id);assert.equal(data.root_id,id);
});
test('links: slack references become permalinks, only three sites pass',()=>{
 const o={slack:'https://example.slack.com',mask:masker()};
 const link='https://example.slack.com/archives/C0123456789/p1700000000000100';
 for(const ref of ['slack:C0123456789/1700000000.000100','msg:slack:C0123456789/1700000000.000100#iyen',link])assert.equal(linkOf(ref,o),link);
 assert.equal(linkOf('slack:C0123456789/1700000000.000100',{...o,slack:undefined}),null);
 assert.equal(linkOf('https://linear.app/x/issue/AB-1/title-of-it#comment-1a2b',o),'https://linear.app/x/issue/AB-1#comment-1a2b');
 assert.equal(linkOf('https://github.com/example/app/pull/3#issuecomment-1',o),'https://github.com/example/app/pull/3#issuecomment-1');
 for(const ref of [null,'','본문','telegram:1/2','http://github.com/a/b','https://gist.github.com/a','https://github.com.example.com/a','https://notslack.com/a','https://a:b@github.com/x','https://github.com:8443/x',
  'https://hooks.slack.com/services/T0/B0/abc','https://github.com/a/b?token=abc','https://github.com/a/b?x='+SECRETS[1],'https://github.com/a/b?x='+encodeURIComponent('password=abc'),'https://github.com/a 비밀 본문'])assert.equal(linkOf(ref,o),null,ref);
});
test('times without an ISO form become null',()=>{
 const {data}=toRow('run',{run_id:'run:1',quiet_until:Infinity,progress_at:new Date(8.6e15),started_at:new Date(0),max_silence:600});
 assert.deepEqual([data.quiet_until,data.progress_at,data.started_at,data.max_silence],[null,null,'1970-01-01T00:00:00.000Z',600]);
});

// A made-up DB: state is a map of run id -> progress_at, asOf moves with every look.
async function world(t,options){
 const receiver=await fakeReceiver(options);t.after(()=>receiver.close());
 const base=Date.now()-3600000,h=/** @type {any} */({receiver,minute:0,state:{'run-a':1},logs:[],looks:0});
 h.post=poster({url:receiver.url,token:{clientId:'id',clientSecret:'cs'}},300);
 h.read=async()=>({asOf:new Date(base+h.looks++*1000).toISOString(),rows:Object.entries(h.state).map(([id,at])=>toRow('run',{run_id:id,progress_at:new Date(at*1000),max_silence:180}))});
 h.start=()=>createFeed({read:()=>h.read(),post:h.post,log:x=>h.logs.push(x),now:()=>h.minute*60000});
 h.feed=h.start();
 h.bodies=()=>receiver.requests.map(r=>JSON.parse(r.body));
 h.same=()=>assert.deepEqual(receiver.rows('run').map(n=>[n.run_id,Date.parse(n.progress_at)/1000]).sort(),Object.entries(h.state).sort());
 return h;
}
test('first everything and the list, then only what changed, an empty batch when nothing did, the list after ten minutes',async t=>{
 const h=await world(t);h.state={'run-a':1,'run-b':1};
 await h.feed.round();await h.feed.round();h.state['run-b']=2;await h.feed.round();
 h.minute=MANIFEST_MS/60000;delete h.state['run-a'];await h.feed.round();
 assert.deepEqual(h.bodies().map(b=>[b.rows.map(r=>r.id).join(),b.manifest?.length]),[['run-a,run-b',undefined],['',2],['',undefined],['run-b',undefined],['',1]]);
 h.same();
 assert.match(h.logs.at(-1),/^manifest rows=1 mismatch=0 missing=0 removed=1$/);
 const {headers}=h.receiver.requests[0];assert.equal(headers['cf-access-client-id'],'id');assert.equal(headers['cf-access-client-secret'],'cs');
});
test('no more than 200 rows and 1 MB in a request, and the list only after the last of them',async t=>{
 const h=await world(t);h.state=Object.fromEntries(Array.from({length:450},(_,i)=>['run-'+i,1]));
 await h.feed.round();
 assert.deepEqual(h.bodies().map(b=>[b.rows.length,b.manifest?.length]),[[200,undefined],[200,undefined],[50,undefined],[0,450]]);h.same();
});
test('an answer that was lost leaves nothing taken for sent: A, B (stored, unanswered), A again',async t=>{
 const h=await world(t);await h.feed.round();
 h.state['run-a']=2;h.receiver.mode='lose';await assert.rejects(h.feed.round());
 assert.equal(h.receiver.rows('run')[0].progress_at,'1970-01-01T00:00:02.000Z');
 h.state['run-a']=1;h.receiver.mode='ok';await h.feed.round();h.same();
});
test('what the receiver lost is named by the list, logged, and sent again in the next round',async t=>{
 const h=await world(t);h.state={'run-a':1,'run-b':1};await h.feed.round();
 h.receiver.store.clear();h.minute=10;await h.feed.round();
 assert.match(h.logs.at(-1),/mismatch=2 missing=2/);
 await h.feed.round();h.same();
});
test('a row the receiver does not take is left out and named; the others arrive',async t=>{
 const h=await world(t,{refuse:r=>r.id==='run-7'});h.state=Object.fromEntries(Array.from({length:30},(_,i)=>['run-'+i,1]));
 await h.feed.round();assert.equal(h.receiver.rows('run').length,29);
 assert.deepEqual(h.logs.filter(l=>l.startsWith('row_refused')),['row_refused table=run code=http_422']);
 assert.match(h.logs.at(-1),/mismatch=1 missing=1/);
});
test('when the envelope itself is refused no row is blamed',async t=>{
 const h=await world(t,{now:()=>0});h.state={'run-a':1,'run-b':1};
 await assert.rejects(h.feed.round(),/http_422/);
 assert.equal(h.receiver.requests.length,2);assert.deepEqual(h.logs,[]);
});
test('a machine row of which only the times moved goes once a minute, and anything else in it at once',async t=>{
 const h=await world(t);let seen=1,error=null;
 h.read=async()=>({asOf:new Date(Date.now()-600000+h.looks++*1000).toISOString(),rows:[toRow('node',{node_id:'node-a',last_sync_at:new Date(0),max_silence:180,hc_ok_at:new Date(seen*1000),hc_error:error})]});
 const sent=()=>h.bodies().flatMap(b=>b.rows).length,round=async()=>{seen++;await h.feed.round();h.minute+=1/3;};
 for(let i=0;i<30;i++)await round();
 assert.equal(sent(),10);assert.match(h.logs.at(-1),/mismatch=0/);
 error='timeout';await round();
 assert.equal(sent(),11);assert.equal(h.receiver.rows('node')[0].hc_error,'timeout');
});
test('a failed look sends nothing, an empty one never sends an empty list, a DB clock that went back sends nothing',async t=>{
 const h=await world(t),read=h.read;
 h.read=async()=>{throw new Error('gone');};await assert.rejects(h.feed.round());assert.equal(h.receiver.requests.length,0);
 h.read=read;h.state={};await h.feed.round();
 assert.deepEqual(h.bodies().map(b=>'manifest' in b),[false]);assert.deepEqual(h.logs,['manifest_skipped empty']);
 h.looks=0;await assert.rejects(h.feed.round(),/db_clock_went_back/);assert.equal(h.receiver.requests.length,1);
});
test('a DB that never answers ends the look in time, and a connection that comes late is closed',async()=>{
 let ended=0;const db={query:()=>new Promise(()=>{}),end:()=>{ended++;}};
 await assert.rejects(snapshot(async()=>db,{timeout:50}),/db_timeout/);assert.equal(ended,1);
 await assert.rejects(snapshot(()=>new Promise(r=>setTimeout(()=>r(db),100)),{timeout:50}),/db_timeout/);
 await new Promise(r=>setTimeout(r,100));assert.equal(ended,2);
});
test('error text with an address is not logged',()=>{
 assert.equal(reason(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'),{code:'ECONNREFUSED'})),'ECONNREFUSED');
 assert.equal(reason(new Error('no route to 10.0.0.1')),'Error');assert.equal(reason(new Error('timeout expired')),'timeout_expired');
});
test('config: none means off, others must not be able to read it, https only',t=>{
 const dir=mkdtempSync(join(tmpdir(),'work-feed-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'feed.json'),token=join(dir,'token.json');
 const put=(cfg,mode=0o600)=>{writeFileSync(file,JSON.stringify({url:'https://board.example.com/api/v1/work/batch',serviceToken:token,db:{host:'x'},...cfg}));chmodSync(file,mode);};
 assert.equal(loadConfig(file),null);
 const r=spawnSync(process.execPath,[fileURLToPath(new URL('feed.mjs',import.meta.url))],{env:{...process.env,WORK_FEED_CONFIG:file},encoding:'utf8'});
 assert.deepEqual([r.status,r.stdout,r.stderr],[0,'','']);
 writeFileSync(token,JSON.stringify({clientId:'a',clientSecret:'b'}),{mode:0o600});
 put({});assert.equal(loadConfig(file).token.clientId,'a');
 put({},0o644);assert.throws(()=>loadConfig(file),/config_must_be_0600/);
 put({url:'http://board.example.com/x'});assert.throws(()=>loadConfig(file),/url_must_be_https/);
 put({slack:'https://example.com'});assert.throws(()=>loadConfig(file),/slack_must_be/);
 put({});chmodSync(token,0o640);assert.throws(()=>loadConfig(file),/service_token_must_be_0600/);
});
