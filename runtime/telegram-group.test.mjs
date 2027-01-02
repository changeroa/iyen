// IYEN-348: what ran only on the lead's machine for group chats, dropped connections and typed board answers.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {route,editedAsMessage,mayReply,EVENT_RE} from './telegram-policy.mjs';
import {sendRetrying} from './telegram-send.mjs';
import {decisionText} from './dui-answers-poll.mjs';

const cfg={enabled:true,ownerUserIds:['1'],botUsername:'DoriBot',selfUserId:'99'};
const group=(extra={})=>({message_id:5,date:0,chat:{id:-100,type:'supergroup',title:'g'},from:{id:2,first_name:'a'},...extra});

test('only an @mention wakes the lead in a group, whatever its case; a reply to the bot does not',()=>{
 assert.equal(route({message:group({text:'hi @doribot'})},cfg).id,'telegram--100-5');
 assert.equal(route({message:group({text:'hi',reply_to_message:{message_id:4,from:{id:99}}})},cfg),null);
});
test('a mention added by editing is taken, under the same event id',()=>{
 const u=editedAsMessage({update_id:1,edited_message:group({text:'@DoriBot'})});
 assert.equal(route(u,cfg).id,'telegram--100-5');
 assert.equal(editedAsMessage({edited_message:{chat:{type:'private'}}}).message,undefined);
});
test('a negative chat id and messageIdBase stay in a valid event id',()=>{
 const e=route({message:group({text:'@DoriBot'})},{...cfg,messageIdBase:1000});
 assert.equal(e.id,'telegram--100-1005');assert.match(e.id,EVENT_RE);
});
test('a reply goes to the owner or to the group the event came from, nowhere else',()=>{
 const event={group:'g',chat:'-100'};
 assert.equal(mayReply(cfg,event,'-100'),true);assert.equal(mayReply(cfg,event,'1'),true);
 assert.equal(mayReply(cfg,event,'-200'),false);assert.equal(mayReply(cfg,{group:null,chat:'7'},'7'),false);
});
test('a dropped connection is retried twice, then reported as maybe not sent',async()=>{
 let n=0;
 assert.equal((await sendRetrying(async()=>++n<3?{code:1,err:'ECONNRESET'}:{code:0},0)).code,0);assert.equal(n,3);
 n=0;await assert.rejects(sendRetrying(async()=>{n++;return {code:1,err:'fetch failed'};},0),/telegram_send_unconfirmed: 소유자께 안 갔을 수/);assert.equal(n,3);
 n=0;await assert.rejects(sendRetrying(async()=>{n++;return {code:1,err:'bad request'};},0),/unconfirmed/);assert.equal(n,1);
});
test('an answer typed without choosing is passed on as such',()=>{
 assert.equal(decisionText({memo:'둘 다'}),'직접 적은 답: 둘 다');
 assert.equal(decisionText({label:'승인'}),'승인');
});
