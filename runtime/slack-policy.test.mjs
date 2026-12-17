import {test} from 'node:test';import assert from 'node:assert/strict';import {route,isOwner,untrustedBotNotice} from './slack-policy.mjs';
const cfg={selfUserId:'SELF',ownerUserIds:['OWNER'],allowedChannels:['C1'],requireMention:true};
const event={type:'message',user:'OWNER',channel:'C1',ts:'1.1',text:'<@SELF> hello'};
test('routes allowed explicit mention and identifies owner',()=>assert.equal(route(event,cfg).owner,true));
test('ignores self messages and bot events',()=>{assert.equal(route({...event,user:'SELF'},cfg),null);assert.equal(route({...event,bot_id:'BOT'},cfg),null);});
test('ignores disallowed channels and unmentioned channel chatter',()=>{assert.equal(route({...event,channel:'C2'},cfg),null);assert.equal(route({...event,text:'hi'},cfg),null);});
test('routes unmentioned reply in watched thread',()=>assert.ok(route({...event,text:'follow-up',thread_ts:'0.1'},cfg,[{channel:'C1',rootTs:'0.1'}])));
test('DM routes without mention; guests never get owner privileges',()=>{assert.ok(route({...event,channel:'D1',text:'hi'},cfg));assert.equal(route({...event,user:'GUEST'},cfg).owner,false);});
test('ignores message_changed and delivery without actor',()=>{assert.equal(route({...event,subtype:'message_changed'},cfg),null);assert.equal(route({...event,user:undefined},cfg),null);});
test('ambient conversation intake is channel scoped and preserves actor boundaries',()=>{
 const ambient={...cfg,allowedChannels:['C1','C2'],ambientChannels:['C1']};
 assert.ok(route({...event,text:'여기서 도움이 필요할까?'},ambient).ambient);
 assert.equal(route({...event,user:'GUEST',text:'질문 있어요'},ambient).owner,false);
 assert.equal(route({...event,channel:'C2',text:'잡담'},ambient),null);
 assert.equal(route({...event,channel:'C3',text:'잡담'},ambient),null);
 for(const extra of [{user:'SELF'},{bot_id:'BOT'},{subtype:'message_changed'}])assert.equal(route({...event,text:'잡담',...extra},ambient),null);
});
test('name calls route only in configured channels and preserve guest permissions',()=>{
 const names={...cfg,nameCallChannels:['C1']};
 for(const text of ['이연이','이연아 답해줘','안녕 이연이!','이연이야','Iyeon hello'])assert.ok(route({...event,text},names));
 assert.equal(route({...event,user:'GUEST',text:'이연아'},names).owner,false);
 assert.equal(route({...event,text:'이연아'},cfg),null);
 assert.equal(route({...event,channel:'C2',text:'이연아'},names),null);
 for(const text of ['일반 대화','이연결을 확인해','지연이연이','이연이름'])assert.equal(route({...event,text},names),null);
 assert.equal(route({...event,user:'SELF',text:'이연아'},names),null);
});

test('routes owner messages with attachments (file_share) and keeps file metadata',()=>{const r=route({...event,subtype:'file_share',files:[{id:'F1',name:'clip.mp4',mimetype:'video/mp4',size:10,url_private:'secret-url'}]},cfg);assert.ok(r);assert.deepEqual(r.files,[{id:'F1',name:'clip.mp4',mimetype:'video/mp4',size:10}]);assert.equal(route({...event,subtype:'thread_broadcast'},cfg).ts,'1.1');assert.equal(route({...event,subtype:'channel_join'},cfg),null);});

test('owner-only workspace rejects guests in DMs, mentions, watched and ambient channels',()=>{
 const owners={...cfg,ownerOnly:true,ambientChannels:['C1']};
 for(const extra of [{},{channel:'D1',text:'hello'},{thread_ts:'0.1',text:'reply'},{text:'ambient'}]){
  assert.equal(route({...event,...extra,user:'GUEST'},owners,[{channel:'C1',rootTs:'0.1'}]),null);
  assert.equal(route({...event,...extra},owners,[{channel:'C1',rootTs:'0.1'}]).owner,true);
 }
 assert.equal(route({...event,user:'GUEST'},cfg).owner,false);
});

test('channel-scoped owner and guest work apply only in their channel',()=>{
 const c={...cfg,allowedChannels:['C1','C2'],ambientChannels:['C1','C2'],channelOwnerUserIds:{C1:['CTO']},guestWorkChannels:['C1']};
 const cto=route({...event,user:'CTO'},c);assert.equal(cto.owner,true);assert.equal(cto.guestWork,false);
 for(const extra of [{channel:'C2'},{channel:'D1',text:'hi'}]){const r=route({...event,user:'CTO',...extra},c);assert.equal(r.owner,false);assert.equal(r.guestWork,false);}
 const guest=route({...event,user:'GUEST'},c);assert.equal(guest.owner,false);assert.equal(guest.guestWork,true);
 for(const extra of [{channel:'C2'},{channel:'D1',text:'hi'}]){const r=route({...event,user:'GUEST',...extra},c);assert.equal(r.owner,false);assert.equal(r.guestWork,false);}
 assert.equal(route(event,c).guestWork,false);
 assert.equal(route({...event,user:'RB',bot_id:'B1'},{...c,trustedBotUserIds:['RB']}).guestWork,false);
 assert.equal(route({...event,user:'CTO',channel:'C2'},{...c,ownerOnly:true}),null);
 assert.equal(isOwner(c,'CTO','C1'),true);assert.equal(isOwner(c,'CTO','D1'),false);assert.equal(isOwner(c,'OWNER','D1'),true);
});

test('trusted role bots reach Iyeon only by mentioning her, without owner privileges',()=>{const c={...cfg,trustedBotUserIds:['RB']};const b={...event,user:'RB',bot_id:'B1'};const r=route(b,c);assert.ok(r);assert.equal(r.owner,false);assert.equal(route({...b,text:'hi'},c),null);assert.equal(route({...b,user:'OTHER'},c),null);assert.equal(route(b,cfg),null);});

test('untrusted bot notice: allowed-channel calls only, one id per bot per KST day, never for trusted bots',()=>{
 const c={...cfg,nameCallChannels:['C1'],trustedBotUserIds:['RB']};const b={...event,user:'NB',bot_id:'B9'};const day=new Date('2026-12-16T14:00:00Z');
 assert.equal(route(b,c),null);
 const n=untrustedBotNotice(b,c,day);assert.equal(n.id,'botcheck-NB-20261216');assert.equal(n.botUserId,'NB');
 assert.equal(untrustedBotNotice({...b,ts:'9.9',text:'이연아'},c,new Date('2026-12-16T14:59:00Z')).id,n.id);
 assert.equal(untrustedBotNotice(b,c,new Date('2026-12-16T15:00:00Z')).id,'botcheck-NB-20261217');
 for(const x of [{user:'RB'},{text:'hi'},{channel:'C2'},{bot_id:undefined}])assert.equal(untrustedBotNotice({...b,...x},c,day),null);
});

test('trusted bot reply in watched thread routes without mention; untrusted or unwatched does not',()=>{const c={...cfg,trustedBotUserIds:['PO']};const b={type:'message',user:'PO',bot_id:'B1',channel:'C1',ts:'2.2',thread_ts:'0.1',text:'design v2'};const w=[{channel:'C1',rootTs:'0.1'}];assert.ok(route(b,c,w));assert.equal(route(b,c,[]),null);assert.equal(route({...b,user:'X'},c,w),null);});
