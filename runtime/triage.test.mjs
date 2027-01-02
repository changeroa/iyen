import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {clef,DAILY_NEURONS,dailyUsage,judge,mask,repeats,skipReason} from './triage.mjs';

const free={book:()=>()=>{}};
const slack=more=>({source:'slack',class:'needed',eventId:'slack-1',channel:'C1',user:'BOT',text:'착수: 문서 정리 / 예상 10분',...more});
async function server(t,respond){
 const seen=[];
 const http=createServer((req,res)=>{let body='';req.on('data',d=>body+=d).on('end',()=>{seen.push({method:req.method,url:req.url,headers:req.headers,body});respond(res,seen.length);});});
 await new Promise(done=>http.listen(0,'127.0.0.1',done));
 t.after(()=>{http.closeAllConnections();http.close();});
 return {seen,ask:clef({accountId:'acct',token:'test-key',timeoutMs:200,base:'http://127.0.0.1:'+http.address().port})};
}
const reply=(noul,input_tokens=150)=>JSON.stringify({success:true,result:{answers:{wake:{type:'noul',noul}},usage:{input_tokens}}});

test('Clef gets the documented request, and its probability decides',async t=>{
 let noul=0.03;
 const {seen,ask}=await server(t,res=>res.end(reply(noul)));
 assert.deepEqual(await judge('착수: 정리',{ask,usage:free}),{verdict:'hold',reason:'model',probability:0.03,inputTokens:150});
 const {method,url,headers,body}=seen[0],sent=JSON.parse(body);
 assert.deepEqual([method,url,headers.authorization],['POST','/accounts/acct/ai/run/@cf/cloudflare/clef-flash','Bearer test-key']);
 assert.deepEqual([Object.keys(sent),sent.model,sent.state,sent.questions.wake.type],[['model','state','questions'],'clef-flash','착수: 정리','noul']);
 noul=0.97;assert.equal((await judge('실패',{ask,usage:free})).verdict,'wake');
 noul=0.3;assert.deepEqual(await judge('?',{ask,usage:free}),{verdict:'wake',reason:'unsure',probability:0.3,inputTokens:150});
});
test('AC6 every failed or malformed answer from the server is a wake with its reason',async t=>{
 const answers=[
  ['http_500',res=>{res.statusCode=500;res.end('{}');}],['http_429',res=>{res.statusCode=429;res.end('{}');}],
  ['invalid_response',res=>res.end('')],['invalid_response',res=>res.end('not json')],['invalid_response',res=>res.end('null')],
  ['invalid_response',res=>res.end(JSON.stringify({success:false,result:JSON.parse(reply(0)).result}))],
  ['invalid_response',res=>res.end(reply('0.01'))],['invalid_response',res=>res.end(reply(-1))],['invalid_response',res=>res.end(reply(null))],
  ['network',res=>res.destroy()],['timeout',()=>{}]
 ];
 const {ask}=await server(t,(res,n)=>answers[n-1][1](res));
 for(const [reason] of answers){
  const got=await judge('착수',{ask,usage:free});
  assert.deepEqual([got.verdict,got.reason],['wake',reason]);
 }
 assert.equal((await judge('착수',{ask:clef({}),usage:free})).reason,'no_key');
 assert.equal((await judge('착수',{ask:async()=>undefined,usage:free})).reason,'invalid_response');
 assert.equal((await judge('착수',{ask:async()=>{throw new Error('secret text');},usage:free})).reason,'error');
});
test('a text that could pass the context window is not sent',async()=>{
 let calls=0;
 const ask=async()=>{calls++;return {probability:0};};
 assert.equal((await judge('가'.repeat(9000),{ask,usage:free})).reason,'too_long');
 assert.equal((await judge('"'.repeat(12000),{ask,usage:free})).reason,'too_long');
 assert.equal(calls,0);
 assert.equal((await judge('가'.repeat(6000),{ask,usage:free})).verdict,'hold');
});
test('the daily limit counts what was used, stops calls before it is passed, and starts again at 00:00 UTC',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'triage-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'triage-usage.txt');
 let now=Date.parse('2026-01-01T23:59:00Z'),calls=0;
 const usage=limit=>dailyUsage({path,model:'clef-flash',limit,clock:()=>now});
 const ask=async()=>{calls++;return {probability:0.9,inputTokens:1000};};
 const read=()=>JSON.parse(readFileSync(path,'utf8'));
 await judge('착수',{ask,usage:usage()});
 assert.deepEqual(read(),{'2026-01-01':{'clef-flash':1000}});
 // 1,000 tokens are 3.455 neurons; the next call has to fit as well.
 assert.equal((await judge('착수',{ask,usage:usage(4)})).reason,'daily_limit');
 assert.equal(calls,1);
 now+=60000;
 assert.equal((await judge('착수',{ask,usage:usage(4)})).reason,'model');
 assert.deepEqual(read()['2026-01-02'],{'clef-flash':1000});
 // A failed call may have been charged, so its booking stays.
 await judge('착수',{ask:async()=>{throw new Error();},usage:usage()});
 assert.ok(read()['2026-01-02']['clef-flash']>1000);
 assert.ok(DAILY_NEURONS<10000);
 const dear=dailyUsage({path,model:'unknown',limit:25,clock:()=>now+86400000});
 assert.ok(dear.book(1000));assert.equal(dear.book(1000),null);
});
test('text shaped like a token is masked before it is sent',async t=>{
 const {seen,ask}=await server(t,res=>res.end(reply(0.9)));
 const tokens=['xoxb-'+'1234567890-abcdefghij','xapp-'+'1-A0123456789-abc','ghp_'+'a1'.repeat(18),'sk-'+'x1y2'.repeat(6),'AKIA'+'ABCDEFGHIJKLMNOP',
  'lin_api_'+'Ab3dEf6hIj','a1B2'.repeat(10),'0123456789abcdef'.repeat(2)];
 await judge('막힘: '+tokens.join(' ')+' 끝',{ask,usage:free});
 for(const token of tokens)assert.equal(seen[0].body.includes(token),false,token.slice(0,8));
 assert.match(JSON.parse(seen[0].body).state,/^막힘: .*끝$/);
 const key='-----BEGIN '+'PRIVATE KEY-----\nabc\n-----END '+'PRIVATE KEY-----';
 assert.equal(mask('앞 '+key+' 뒤'),'앞 [가림] 뒤');
 assert.equal(mask('착수: IYEN-200 PR #12 / 예상 20분'),'착수: IYEN-200 PR #12 / 예상 20분');
});
test('who and what never reaches the model',()=>{
 for(const [reason,item] of [
  ['owner',slack({owner:true,class:'owner'})],['called',slack({mention:true})],['called',slack({dm:true})],['called',slack({channel:'D1'})],
  ['called',slack({text:'이연아 이것 봐줘'})],['called',slack({text:'<@SELF> 착수',selfUserId:'SELF'})],
  ['recovered',slack({recovered:true})],['recovered',slack({late:true})],['returned',slack({restarted:true})],
  ['has_files',slack({files:[{id:'F1'}]})],['no_text',slack({text:' '})],
  ['other_source',slack({source:'lane',kind:'blocker'})],['other_source',slack({source:'slack-dat'})],
  ['may_quote_owner',slack({text:'착수:\n&gt; 그냥 해'})],['may_quote_owner',slack({text:'착수: 회장님 말씀대로'})],['may_quote_owner',slack({text:'착수: 소유자 말씀대로'})],
  ['may_quote_owner',slack({text:'<@OWNER> 말대로 착수'})],
  ['sender_not_listed',slack({user:'OTHER'})],['sender_not_listed',slack({user:undefined})],[null,slack()]
 ])assert.equal(skipReason(item,{ownerIds:['OWNER'],userIds:['BOT']}),reason,JSON.stringify(item));
 for(const userIds of [undefined,null,[],'BOT',{BOT:true}])assert.equal(skipReason(slack(),{userIds}),'no_sender_list');
});
test('a quotation is found by its words, whatever the marks and spaces around it',()=>{
 const said=['이건 *오늘 안에* 꼭 끝내고 결과를 알려 줘','배포는 내일 하자'];
 assert.equal(repeats('착수: "오늘안에 꼭 끝내고 결과를" 기준으로',said),true);
 assert.equal(repeats('착수: 배포는 내일 하자 라고 하셔서',said),true);
 assert.equal(repeats('착수: 문서 정리 / 예상 10분',said),false);
 assert.equal(repeats('착수: https://example.com/a/very/long/path',['봐 https://example.com/a/very/long/path']),false);
});
test('a short quotation in quote marks is found when the owner wrote those words',()=>{
 const said=['색은 바꾸지 말고 글자만 키워 줘'];
 for(const [open,close] of ['""',"''",'“”','‘’','「」'])
  assert.equal(skipReason(slack({text:'착수: '+open+'…바꾸지 말고'+close+' 반영'}),{ownerTexts:said,userIds:['BOT']}),'may_quote_owner',open);
 for(const text of ["착수: it's '바꾸지 말고' 반영",'착수: "문서 정리", "글자만 키워" 반영',"착수: \"'글자만' 키워\" 반영"])assert.equal(repeats(text,said),true,text);
 // Not the owner's words, fewer than four letters, or no marks.
 for(const text of ['착수: "문서 정리" 반영','착수: "말고" 반영','착수: 바꾸지 말고 반영'])assert.equal(repeats(text,said),false,text);
});
test('the key is read from its file at each call',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'triage-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'key');writeFileSync(file,'from-file\n');
 let auth;
 t.mock.method(globalThis,'fetch',async(url,init)=>{auth=init.headers.Authorization;return new Response(reply(0.9));});
 await clef({accountId:'a',tokenFile:file})('x');
 assert.equal(auth,'Bearer from-file');
});
