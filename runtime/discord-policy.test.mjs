import {test} from 'node:test';
import assert from 'node:assert/strict';
process.env.IYEN_PRIVATE_DIR=new URL('../private.example',import.meta.url).pathname;
const {route,GUEST,guestRoomTarget}=await import('./discord-policy.mjs');
const GUEST_ID='100000000000000001'; // private.example guest-room-channel
const OWNER='999999999999999926',SELF='9999999999999999927',ROLE='9999999999999999928';
const cfg={enabled:true,selfUserId:SELF,ownerUserIds:[OWNER],mentionRoleIds:[ROLE],guilds:{G:{requireMention:true,users:[OWNER,'ALLOWED'],channels:{C:{users:[OWNER,'ALLOWED'],systemPrompt:'tone'}}}}};
const event={id:'1',guild_id:'G',channel_id:'C',author:{id:OWNER},content:'<@'+SELF+'> hello'};
test('mention routes with owner and channel prompt',()=>{const r=route(event,cfg);assert.equal(r.owner,true);assert.equal(r.systemPrompt,'tone');});
test('no mention denied when required',()=>assert.equal(route({...event,content:'hello'},cfg),null));
test('allowed guest stays non-owner',()=>assert.equal(route({...event,author:{id:'ALLOWED'}},cfg).owner,false));
test('non-allowed user returns null',()=>assert.equal(route({...event,author:{id:'DENIED'}},cfg),null));
test('channel user allowlist overrides the guild default; wildcard admits anyone',()=>{
 const c=structuredClone(cfg);c.guilds.G.channels.C.users=[OWNER];
 assert.equal(route({...event,author:{id:'ALLOWED'}},c),null);
 c.guilds.G.channels.C.users=['CHANNEL_ONLY'];assert.ok(route({...event,author:{id:'CHANNEL_ONLY'}},c));
 c.guilds.G.channels.C.users=['*'];
 assert.ok(route({...event,author:{id:'DENIED'}},c));
 delete c.guilds.G.channels.C.users;assert.equal(route({...event,author:{id:'DENIED'}},c),null);
 c.guilds.G.users=['*'];assert.ok(route({...event,author:{id:'DENIED'}},c));
});
test('role mention accepted',()=>assert.ok(route({...event,content:'<@&'+ROLE+'> hi'},cfg)));
test('reply to self accepted but other bot reply denied',()=>{
 assert.ok(route({...event,content:'reply',referenced_message:{author:{id:SELF,bot:true}}},cfg));
 assert.equal(route({...event,content:'reply',referenced_message:{author:{id:'OTHER',bot:true}}},cfg),null);
});
test('owner DM allowed without mention',()=>assert.ok(route({...event,guild_id:undefined,content:'hello'},cfg).owner));
test('non-owner DM denied',()=>assert.equal(route({...event,guild_id:undefined,author:{id:'ALLOWED'}},cfg),null));
test('bot self and webhook skipped',()=>{
 for(const extra of [{author:{id:OWNER,bot:true}},{author:{id:SELF}},{webhook_id:'HOOK'}])assert.equal(route({...event,...extra},cfg),null);
});
test('guest room and its threads never routed',()=>{
 const c={enabled:true,guilds:{G:{users:['*']}}};
 assert.equal(GUEST,'@guest-room-channel');
 assert.equal(route({...event,channel_id:GUEST_ID},c),null);
 assert.equal(route({...event,parent_id:GUEST_ID},c),null);
 assert.equal(guestRoomTarget({to:'C',thread:GUEST_ID}),true);
 assert.equal(guestRoomTarget({to:'C'}),false);
});
test('disabled routes nothing including owner DM',()=>{
 for(const extra of [{},{guild_id:undefined}])assert.equal(route({...event,...extra},{...cfg,enabled:false}),null);
});
test('unknown guild channel and disabled channel denied',()=>{
 assert.equal(route({...event,guild_id:'OTHER'},cfg),null);
 assert.equal(route({...event,channel_id:'OTHER'},cfg),null);
 const c=structuredClone(cfg);c.guilds.G.channels.C.enabled=false;assert.equal(route(event,c),null);
});
test('empty channel map allows all guild channels; mention override works',()=>{
 const c=structuredClone(cfg);c.guilds.G.channels={};c.guilds.G.requireMention=false;
 assert.ok(route({...event,channel_id:'OTHER',content:'hello'},c));
});
test('channel mention override and parent channel policy apply',()=>{
 const c=structuredClone(cfg);c.guilds.G.channels.C.requireMention=false;
 assert.ok(route({...event,content:'hello'},c));
 assert.ok(route({...event,channel_id:'THREAD',parent_id:'C'},c));
});
test('ignoreOtherMentions skips other mentions unless self or role explicitly called',()=>{
 const c=structuredClone(cfg);c.guilds.G.ignoreOtherMentions=true;c.guilds.G.requireMention=false;
 assert.equal(route({...event,content:'<@123> hi'},c),null);
 assert.ok(route({...event,content:'<@123> <@'+SELF+'> hi'},c));
 assert.ok(route({...event,content:'<@123> <@&'+ROLE+'> hi'},c));
});
test('configured self owner and role IDs replace the original identity',()=>{
 const c={...cfg,selfUserId:'222',ownerUserIds:['333','444'],mentionRoleIds:['555','666']};
 const dm={...event,guild_id:undefined,author:{id:'333'},content:'hello'};
 assert.equal(route(dm,c).owner,true);
 assert.equal(route({...dm,author:{id:'444'}},c).owner,true);
 assert.equal(route({...dm,author:{id:OWNER}},c),null);
 assert.equal(route({...event,author:{id:'222'}},c),null);
 for(const content of ['<@222> hi','<@!222> hi','<@&555> hi','<@&666> hi'])assert.ok(route({...event,content},c));
 for(const content of ['<@'+SELF+'> hi','<@&'+ROLE+'> hi'])assert.equal(route({...event,content},c),null);
 assert.ok(route({...event,content:'reply',referenced_message:{author:{id:'222'}}},c));
 assert.equal(route({...event,content:'reply',referenced_message:{author:{id:SELF}}},c),null);
 assert.equal(route({...event,content:'<@222>'},c).owner,false);
});
