import {test} from 'node:test';
import assert from 'node:assert/strict';
import {route,pairingUser,groupRecord,attachments,isAudio,EVENT_RE} from './telegram-policy.mjs';
const cfg={enabled:true,ownerUserIds:['111'],pairingCode:'abc123XYZ',selfUserId:'900',botUsername:'iyen_test_bot'};
const msg=(o={})=>({update_id:1,message:{message_id:7,date:1796051400,chat:{id:111,type:'private'},from:{id:111,first_name:'홍길동',is_bot:false},text:'안녕',...o}});
test('owner private message becomes owner event',()=>{
 const e=route(msg(),cfg);
 assert.equal(e.id,'telegram-111-7');assert.match(e.id,EVENT_RE);
 assert.deepEqual([e.chat,e.user,e.owner,e.text,e.name],['111','111',true,'안녕','홍길동']);
});
test('non-owner, bot, uncalled group message and disabled runtime are dropped',()=>{
 assert.equal(route(msg({from:{id:222,is_bot:false},chat:{id:222,type:'private'}}),cfg),null);
 assert.equal(route(msg({from:{id:111,is_bot:true}}),cfg),null);
 assert.equal(route(msg({chat:{id:-5,type:'group'}}),cfg),null);
 assert.equal(route(msg(),{...cfg,enabled:false}),null);
 assert.equal(route({update_id:2,edited_message:msg().message},cfg),null);
});
test('group message that calls the bot becomes an event for any member',()=>{
 const room={chat:{id:-100,type:'supergroup',title:'vyv'},from:{id:222,first_name:'입주자',is_bot:false}};
 const e=route(msg({...room,text:'@iyen_test_bot 안녕'}),cfg);
 assert.deepEqual([e.id,e.owner,e.group],['telegram--100-7',false,'vyv']);
 // A reply without an @mention is not a call (owner, 2026-12-29).
 assert.equal(route(msg({...room,text:'답장',reply_to_message:{message_id:3,from:{id:900}}}),cfg),null);
 assert.equal(route(msg({...room,text:'그냥 대화'}),cfg),null);
});
test('every human group message is logged, private and bot messages are not',()=>{
 const g=groupRecord(msg({chat:{id:-100,type:'supergroup',title:'vyv'},text:'그냥 대화'}),cfg);
 assert.deepEqual([g.chat,g.title,g.owner,g.text],['-100','vyv',true,'그냥 대화']);
 assert.equal(groupRecord(msg(),cfg),null);
 assert.equal(groupRecord(msg({chat:{id:-100,type:'group'},from:{id:5,is_bot:true}}),cfg),null);
});
test('pairing accepts only exact code in private /start',()=>{
 const stranger={from:{id:999,is_bot:false},chat:{id:999,type:'private'}};
 assert.equal(pairingUser(msg({...stranger,text:'/start abc123XYZ'}),cfg),'999');
 assert.equal(pairingUser(msg({...stranger,text:'/start@iyen_test_bot abc123XYZ'}),cfg),'999');
 assert.equal(pairingUser(msg({...stranger,text:'/start abc123XYy'}),cfg),null);
 assert.equal(pairingUser(msg({...stranger,text:'/start'}),cfg),null);
 assert.equal(pairingUser(msg({...stranger,text:'abc123XYZ'}),cfg),null);
 assert.equal(pairingUser(msg({...stranger,text:'/start abc123XYZ'}),{...cfg,pairingCode:null}),null);
 assert.equal(pairingUser(msg({text:'/start abc123XYZ',chat:{id:-5,type:'group'}}),cfg),null);
});
test('attachment metadata keeps the largest photo and file details; caption is text',()=>{
 const e=route(msg({text:undefined,caption:'봐봐',photo:[{file_id:'s',file_unique_id:'us',width:90,height:90},{file_id:'l',file_unique_id:'ul',width:1280,height:960,file_size:5000}]}),cfg);
 assert.equal(e.text,'봐봐');
 assert.deepEqual(e.attachments,[{kind:'photo',fileId:'l',uniqueId:'ul',size:5000,width:1280,height:960,mime:'image/jpeg'}]);
 const [v]=attachments({voice:{file_id:'v',file_unique_id:'uv',mime_type:'audio/ogg',duration:3}});
 assert.equal(isAudio(v),true);
 assert.equal(isAudio(attachments({document:{file_id:'d',file_unique_id:'ud',file_name:'a.pdf'}})[0]),false);
});
