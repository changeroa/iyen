import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {api,config,configPath,run,selectedConfigPath} from './slack-common.mjs';

async function fixture(fn){
 const dir=await mkdtemp(join(tmpdir(),'slack-common-test-'));
 const previous=process.env.DORI_SLACK_CONFIG,oldFetch=globalThis.fetch,calls=[];
 const first=join(dir,'first.json'),second=join(dir,'second.json');
 await writeFile(join(dir,'first-cookie'),'first-cookie');await writeFile(join(dir,'second-cookie'),'second-cookie');
 await writeFile(first,JSON.stringify({teamId:'FIRST',cookieFile:join(dir,'first-cookie')}));
 await writeFile(second,JSON.stringify({teamId:'SECOND',cookieFile:join(dir,'second-cookie')}));
 globalThis.fetch=async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({ok:true})};};
 try{await fn({dir,first,second,calls});}finally{
  globalThis.fetch=oldFetch;
  if(previous===undefined)delete process.env.DORI_SLACK_CONFIG;else process.env.DORI_SLACK_CONFIG=previous;
  await rm(dir,{recursive:true,force:true});
 }
}

test('default config path stays unchanged and env selects a second config',()=>fixture(async({first,second})=>{
 delete process.env.DORI_SLACK_CONFIG;assert.equal(selectedConfigPath(),configPath);
 assert.equal(configPath,join(homedir(),'.dori/slack-runtime.json'));
 process.env.DORI_SLACK_CONFIG=first;assert.equal((await config()).teamId,'FIRST');
 process.env.DORI_SLACK_CONFIG=second;assert.equal((await config()).teamId,'SECOND');
 process.env.DORI_SLACK_CONFIG=second+'.missing';await assert.rejects(config(),{code:'ENOENT'});
}));

test('cookies follow only selected config, are not cached across workspaces, and never attach to bot/app tokens',()=>fixture(async({dir,first,second,calls})=>{
 process.env.DORI_SLACK_CONFIG=first;await api('xoxc-fake','auth.test');
 process.env.DORI_SLACK_CONFIG=second;await api('xoxc-fake','auth.test');
 assert.equal(calls[0].options.headers.Cookie,'d=first-cookie');assert.equal(calls[1].options.headers.Cookie,'d=second-cookie');
 for(const token of ['xoxb-fake','xapp-fake']){await api(token,'auth.test');assert.equal(calls.at(-1).options.headers.Cookie,undefined);}
 await writeFile(second,JSON.stringify({teamId:'SECOND'}));await api('xoxc-fake','auth.test');
 assert.equal(calls.at(-1).options.headers.Cookie,undefined);
 await writeFile(second,JSON.stringify({cookieFile:join(dir,'missing-cookie')}));
 await assert.rejects(api('xoxc-fake','auth.test'),{message:'cookie_unavailable'});
 assert.equal(calls.length,5);
}));

test('raw cookie validation rejects header injection and empty values before fetch',()=>fixture(async({dir,first,calls})=>{
 process.env.DORI_SLACK_CONFIG=first;
 for(const bad of ['', 'private\r\nInjected: secret', 'private; other=secret']){
  await writeFile(join(dir,'first-cookie'),bad);
  await assert.rejects(api('xoxc-fake','auth.test'),{message:'invalid_cookie'});
 }
 assert.equal(calls.length,0);
}));

test('official read methods use query GET and writes retain JSON POST',()=>fixture(async({first,calls})=>{
 process.env.DORI_SLACK_CONFIG=first;
 for(const method of ['conversations.history','conversations.replies','conversations.info','conversations.list','users.info','users.list','users.lookupByEmail']){
  await api('xoxc-fake',method,{channel:'C1',cursor:'a+/=',limit:20,omit:undefined});
  const {url,options}=calls.at(-1);
  assert.equal(url.origin,'https://slack.com');assert.equal(url.pathname,'/api/'+method);
  assert.equal(url.searchParams.get('cursor'),'a+/=');assert.equal(url.searchParams.get('limit'),'20');assert.equal(url.searchParams.has('omit'),false);
  assert.equal(options.method,'GET');assert.equal(options.body,undefined);assert.equal(options.redirect,'error');
 }
 await api('xoxc-fake','chat.postMessage',{channel:'C1',text:'local fixture'});
 const {url,options}=calls.at(-1);assert.equal(url.search,'');assert.equal(options.method,'POST');
 assert.deepEqual(JSON.parse(options.body),{channel:'C1',text:'local fixture'});
}));

test('invalid methods cannot escape the trusted Slack API origin/path',()=>fixture(async({calls})=>{
 for(const method of ['https://evil.invalid/api','//evil.invalid','../other','chat.postMessage?x=1','auth.test#fragment',''])
  await assert.rejects(api('xoxb-fake',method),{message:'invalid_api_method'});
 assert.equal(calls.length,0);
}));

test('file methods send form fields and other writes send JSON',()=>fixture(async({calls})=>{
 await api('xoxp-t','files.info',{file:'F1'});await api('xoxp-t','reactions.add',{name:'eyes'});
 const [file,reaction]=calls.map(c=>c.options);
 assert.equal(String(file.body),'file=F1');assert.equal(file.headers['Content-Type'],undefined);
 assert.equal(reaction.body,'{"name":"eyes"}');assert.match(reaction.headers['Content-Type'],/json/);
}));

test('run passes input on, and a command that ignores it is judged by its exit code',async()=>{
 assert.deepEqual(await run(['cat'],{},5000,'한글'),{code:0,out:'한글',err:''});
 assert.equal((await run(['sh','-c','exit 4'],{},5000,'x'.repeat(1e6))).code,4);
 await assert.rejects(run(['sleep','30'],{},100),/command_timeout/);
});
