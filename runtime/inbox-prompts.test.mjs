import {test} from 'node:test';
import assert from 'node:assert/strict';
import {instructions,skillLine} from './inbox-prompts.mjs';
import {route} from './slack-policy.mjs';

const slack={source:'slack',eventId:'slack-1',owner:true,principal:true,channel:'C1',ts:'1',text:'새 일이에요'};
const count=item=>instructions(item,'/item').split('`search_skills`').length-1;

test('IYEN-338 the line reads as agreed and is once in the instructions, before only the owner words',()=>{
 assert.equal(skillLine,' 새로운 종류의 일이면 시작하기 전에 `search_skills`로 찾고, 맞는 것이 있으면 본문까지 읽어요. 인사, 짧은 답, 하던 일 이어 하기면 건너뛰어요.');
 for(const item of [slack,{...slack,source:'slack-dat'},{...slack,dm:true},{...slack,ambient:true},
  {source:'telegram',eventId:'telegram-1',owner:true,chat:'1',text:'x'},
  {source:'kakao',eventId:'kakao-1',owner:true,kind:'message',text:'x'},
  {source:'discord',eventId:'discord-1',owner:true,channel:'1',text:'x'},
  {source:'dui',eventId:'dui-1',owner:true,message:{id:'m'},text:'x'}]){
  const text=instructions(item,'/item');
  // The owner's words follow, whole and last (IYEN-345).
  const tail=text.slice(text.indexOf(skillLine)+skillLine.length);
  assert.match(tail,/^(\n\n(회장님 글|음성 받아쓰기) 전문[\s\S]*)?\n\n\(전문 끝\. 첨부와 답장 대상은 위 JSON에 있어요\.\)$/,item.source);
  assert.equal(count(item),1,item.source);
 }
});

test('IYEN-338 nothing else gets it, even when marked owner',()=>{
 const owned={eventId:'x-1',owner:true,text:'x'};
 for(const item of [
  {...owned,source:'wake'},{...owned,source:'overdue'},{...owned,source:'stall',text:'[STALL] x'},
  {...owned,source:'automation-health'},{...owned,source:'health'},{...owned,source:'recovery',text:'[수신 복구 지연] x'},
  {...owned,source:'dori-watch',text:'[새 봇 수신 확인] x'},{...owned,source:'dori-watch',text:'[봇 등록 확인] x'},
  {...owned,source:'dui',text:'[DUI 결정] x'},{...owned,source:'lane'},{...owned,source:'bot-notice'},{...owned,source:'digest',eventId:'digest-1'},
  {...slack,qa:true},{...slack,owner:false,principal:undefined,guestWork:true},{...slack,principal:undefined},
  {...owned,source:'telegram',owner:false},{...owned,source:'kakao',owner:false,kind:'approval_request'},
 ])assert.ok(!instructions(item,'/item').includes(skillLine),item.source+' '+item.text);
});

test('IYEN-338 only an owner of the whole workspace is marked, not an owner of one channel',()=>{
 const cfg={ownerUserIds:['BOSS'],channelOwnerUserIds:{C2:['GUEST']},allowedChannels:['C2'],selfUserId:'SELF'};
 const at=user=>route({type:'message',channel:'C2',ts:'1.0',user,text:'x'},cfg);
 assert.equal(at('BOSS').principal,true);
 assert.equal(at('GUEST').owner,true);
 assert.equal('principal' in at('GUEST'),false);
});
