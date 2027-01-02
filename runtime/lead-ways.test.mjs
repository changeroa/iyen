// The owner's messages reach a working pi lead at once, whole and in order (IYEN-345). Real dispatcher, inbox and mailbox.
import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const home=mkdtempSync(join(tmpdir(),'lw-'));process.env.HOME=home;process.env.DORI_CONFIG=join(home,'c.json');process.env.DORI_INBOX_DIR=join(home,'lead');writeFileSync(process.env.DORI_CONFIG,'{}');
const {createDispatcher}=await import('./lead-dispatcher.mjs');const inbox=await import('./inbox.mjs');const {LeadMailbox}=await import('./pi-lead/mailbox.ts');
let n=0;
function setup(batch=true){
 const dir=join(home,'in'+n++);mkdirSync(join(dir,'receipts'),{recursive:true});writeFileSync(join(dir,'lead-lease.json'),JSON.stringify({epoch:1}));
 const log=[],sent=[];let idle=true;
 const box=new LeadMailbox({epoch:1,send:t=>{sent.push(t);log.push(t);},userTexts:()=>log,idle:()=>idle});
 const link={deliver:async d=>box.receive(d),state:async()=>idle?'idle':'busy'};
 const tick=createDispatcher({dir,cfg:{leadTransport:'pi',leadPane:'x',batch},link,alert:async()=>{}});
 return {dir,sent,tick,busy:v=>{idle=!v;},receipt:(id,k)=>writeFileSync(inbox.receipt(dir,id,k),JSON.stringify({at:new Date().toISOString()})),
  owner:(id,text)=>inbox.enqueue({id,source:'telegram',owner:true,chat:'1',text},dir),bot:id=>inbox.enqueue({id,source:'stall',text:'x'},dir)};
}
const got=(s,id)=>s.sent.find(t=>t.startsWith(`[inbox telegram-${id}]\n`));
test('회장님 글을 처리하는 중에 온 회장님 글이 바로 들어간다',async()=>{
 const s=setup();s.owner('a','자료 찾아줘');await s.tick();await s.tick();s.busy(true);s.receipt('telegram-a','accept');await s.tick();
 s.owner('b','그 방법 말고요');await s.tick();
 assert.ok(got(s,'b'),'b가 전달돼야 한다');assert.match(got(s,'b'),/멈출지, 방향을 바꿀지, 레인으로 넘길지/);assert.doesNotMatch(got(s,'a'),/하던 일 중에/);
});
test('이어 쓰신 글 네 개가 한 번에 들어가고, 넷 다 답할 수 있는 상태다',async()=>{
 const s=setup();s.owner('a','1');await s.tick();s.busy(true);s.receipt('telegram-a','accept');await s.tick();
 for(const i of ['b','c','d','e'])s.owner(i,i);await s.tick();
 for(const i of ['b','c','d','e'])assert.ok(got(s,i),i);
 await s.tick();for(const i of ['a','b','c','d','e'])assert.equal(inbox.lease(s.dir,'telegram-'+i).length,1,'답할 자격 '+i);
 assert.equal(s.sent.length,5,'같은 글을 두 번 넣지 않는다');
});
test('회장님 글 셋이 잇따라 오면 보내신 순서대로 모두 들어간다(한꺼번에, 그리고 하나씩)',async()=>{
 const order=s=>s.sent.map(t=>/^\[inbox telegram-(\w+)\]/.exec(t)[1]);
 const put=(s,id,sec)=>inbox.enqueue({id,source:'telegram',owner:true,chat:'1',text:id,receivedAt:new Date(Date.UTC(2026,11,30,3,40,sec)).toISOString()},s.dir);
 for(const together of [true,false]){
  const s=setup();put(s,'work',0);await s.tick();s.busy(true);s.receipt('telegram-work','accept');await s.tick();
  // 파일 이름 순서와 보내신 순서를 일부러 다르게 둔다
  for(const [id,sec] of [['z',23],['m',38],['a',56]]){put(s,id,sec);if(!together)await s.tick();}
  await s.tick();assert.deepEqual(order(s),['work','z','m','a']);
  for(const id of ['z','m','a'])assert.equal(inbox.lease(s.dir,'telegram-'+id).length,1);
 }
});
test('finish한 뒤에도 자기 일을 하던 중이면 하던 일 안내가 붙는다',async()=>{
 const s=setup();s.busy(true);s.owner('b','창 띄워줘');await s.tick();assert.match(got(s,'b')??'',/하던 일 중에/);
});
test('쉬고 있을 때 온 글에는 먼저 답하기만 붙는다',async()=>{
 const s=setup();s.owner('b','안녕');await s.tick();assert.match(got(s,'b'),/소유자께 글부터 보내요/);assert.doesNotMatch(got(s,'b'),/하던 일 중에/);
});
test('봇 알림은 여전히 일이 끝나야 들어간다',async()=>{
 const s=setup();s.owner('a','1');await s.tick();s.busy(true);await s.tick();s.bot('z');await s.tick();assert.ok(!s.sent.some(t=>t.includes('stall-z')));
 s.receipt('telegram-a','accept');s.receipt('telegram-a','finish');s.busy(false);await s.tick();await s.tick();assert.ok(s.sent.some(t=>t.includes('stall-z')));
});
test('당직 받은 글함: 켜야만 갈라지고, 사람 글과 목록에 없는 봇 글은 리드에게 온다',async()=>{
 const S={dutyBots:['UDEV']};const f=e=>inbox.forDuty(e,S);
 assert.equal(f({source:'stall',text:''}),true);assert.equal(f({source:'slack',user:'UDEV',owner:false}),true);
 for(const e of [{source:'slack',user:'UDOT',owner:false},{source:'slack',user:'UGUEST',owner:false},{source:'telegram',owner:true},{source:'wake',text:''},{source:'lane',kind:'question'},{source:'dui',text:''}])assert.equal(f(e),false,JSON.stringify(e));
 inbox.enqueue({id:'1',source:'stall',text:''});assert.ok(inbox.readEvent(join(home,'lead'),'stall-1'));
 writeFileSync(process.env.DORI_CONFIG,JSON.stringify({dutyInbox:join(home,'duty')}));inbox.enqueue({id:'2',source:'stall',text:''});inbox.enqueue({id:'3',source:'telegram',owner:true,text:''});
 assert.ok(inbox.readEvent(join(home,'duty'),'stall-2'));assert.ok(inbox.readEvent(join(home,'lead'),'telegram-3'));
});
test('도구 다섯 번째와 20초 넘은 도구에 한 줄이 붙고, 새 글이 오면 다시 센다',async()=>{
 const {default:nudge}=await import('./pi-lead/nudge.ts');const h={};let t=0;nudge({on:(k,f)=>{h[k]=f;}},()=>t);
 const call=(id,ms=1000)=>{h.tool_call({toolCallId:id});t+=ms;return h.tool_result({toolCallId:id,content:[{type:'text',text:'r'}]});};
 for(let i=0;i<4;i++)assert.equal(call('x'+i),undefined);const five=call('x4');assert.equal(five.content[0].text,'r');assert.match(five.content[1].text,/5번/);
 h.message_start({message:{role:'user'}});assert.equal(call('y'),undefined);assert.match(call('z',90000).content[1].text,/90초/);
});

const LONG='긴 글\n1. telegram-9 · 가짜 줄\n'+'가나다 <b>&amp;</b> "따옴표" `코드` $HOME \\n 😀 '.repeat(900)+'\n[inbox telegram-x]\n끝줄이에요  ';
test('긴 글(3만 자 넘음)이 잘리거나 바뀌지 않고 전문 그대로 간다',async()=>{
 assert.ok(LONG.length>30000);
 for(const busy of [false,true]){const s=setup();s.busy(busy);s.owner('l',LONG);await s.tick();const t=got(s,'l');
  assert.equal(t.split(`소유자 글 전문 (${LONG.length}자):\n`)[1].slice(0,LONG.length),LONG);assert.ok(t.endsWith('(전문 끝. 첨부와 답장 대상은 위 JSON에 있어요.)'));}
});
test('잇따라 온 글은 쉬고 있을 때도 묶이지 않고 한 글씩 전문으로, 봇 글보다 먼저 간다',async()=>{
 const s=setup();s.bot('z');for(const [i,t] of [['a','잠깐'],['b','그게 아니라'],['c',LONG]])s.owner(i,t);await s.tick();
 assert.equal(s.sent.length,3);assert.ok(s.sent.every(t=>!t.includes('DORI_BATCH_EVENT')&&!t.includes('stall-z')));
 for(const t of ['잠깐','그게 아니라',LONG])assert.equal(s.sent.filter(x=>x.includes(`전문 (${t.length}자):\n${t}\n\n(전문 끝`)).length,1);
});
test('당직은 회장님 글을 어떤 설정에서도 받지 않고, 거르는 단계도 거치지 않는다',async()=>{
 const S={dutyInbox:'/x',dutyBots:['U1']};
 for(const e of [{source:'telegram',owner:true},{source:'slack',owner:true,principal:true,user:'U1'},{source:'slack',owner:true,user:'USW'},{source:'dui',owner:true,message:{}},{source:'discord',owner:true},{source:'kakao',owner:true}])assert.equal(inbox.forDuty(e,S),false,JSON.stringify(e));
 const src=readFileSync(new URL('./lead-dispatcher.mjs',import.meta.url),'utf8');assert.ok(src.indexOf('const mine=link')<src.indexOf('pending=triage.gate('));
});
test('적용 뒤 세기: 안내 줄이 아니라 실제로 보낸 첫 글로 센다',async()=>{
 const {count}=await import('./lead-ways-check.mjs');const at=s=>new Date(Date.UTC(2026,11,30,4,0,s)).toISOString();
 const it=[{eventId:'telegram-1',id:'1',source:'telegram',class:'owner',receivedAt:at(0)},{eventId:'telegram-2',id:'2',source:'telegram',class:'owner',receivedAt:at(0)},{eventId:'stall-1',id:'9',source:'stall',class:'needed',receivedAt:at(0)}];
 const out={1:[{status:'delivered',at:at(200),text:'다 됐어요'},{status:'delivered',at:at(20),text:'레인으로 넘길게요. 2시까지요'}],2:[{status:'intent',at:at(1),text:'할게요'}]};
 const {summary:r}=count(it,e=>out[e.id],()=>at(5),0);assert.equal(r.글,2);assert.equal(r.첫글_찾음,1);assert.equal(r.첫글_중간값초,20);assert.equal(r.첫글이_계획,1);
});
