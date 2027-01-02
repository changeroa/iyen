import {kstDay} from './kst.mjs';
// Owner status is channel-aware: global owners everywhere, channel-scoped owners only in their channel.
export function isOwner(cfg,user,channel){return (cfg.ownerUserIds??[]).includes(user)||(cfg.channelOwnerUserIds?.[channel]??[]).includes(user);}
export const NAME_CALL=/(^|[^\p{L}\p{N}_])(?:이연이야|이연이|이연아|이연님|이연|iyeon)(?=$|[^\p{L}\p{N}_])/iu;
// A bot outside trustedBotUserIds that calls Iyen in an allowed channel stays blocked by route().
// This builds the lead notice for it; the id is per bot per KST day, so the inbox file itself dedupes.
export function untrustedBotNotice(event,cfg,now=new Date()){
 if(event.type!=='message'||!event.bot_id||!event.user||event.user===cfg.selfUserId||!event.ts||!event.channel||(cfg.trustedBotUserIds??[]).includes(event.user)||!cfg.allowedChannels.includes(event.channel))return null;
 const text=event.text??'';
 if(!text.includes('<@'+cfg.selfUserId+'>')&&!((cfg.nameCallChannels??[]).includes(event.channel)&&NAME_CALL.test(text)))return null;
 const link='https://slack.com/archives/'+event.channel+'/p'+event.ts.replace('.','')+(event.thread_ts?'?thread_ts='+event.thread_ts+'&cid='+event.channel:'');
 const name=event.bot_profile?.name??event.username;
 return {id:'botcheck-'+event.user+'-'+kstDay(now).replaceAll('-',''),source:'dori-watch',owner:true,status:'pending',ts:String(now.getTime()/1000),receivedAt:now.toISOString(),botUserId:event.user,text:'[새 봇 수신 확인] '+event.user+(name?' ('+name+')':'')+' '+link+' — 신뢰 목록에 없음'};
}
// A message that did not come in as it was posted says when it was, so the lead can apologize for the delay first.
const LATE_AFTER_MS=5*60*1000;
export function lateness(ts,recovered=false,now=Date.now()){
 const posted=Number(ts)*1000;
 if(!recovered&&!(now-posted>LATE_AFTER_MS))return {};
 return {late:true,...(recovered?{recovered:true}:{}),postedAtKst:new Date(posted+9*3600000).toISOString().slice(0,16).replace('T',' ')+' KST',at:new Date(posted).toISOString()};
}
export function route(event,cfg,watched=[]){
 // Trusted role bots reach the lead when they mention it or reply in a thread the lead is watching (a ticket it handed off).
 const botRoot=event.thread_ts??event.ts;
 const trustedBot=event.bot_id&&(cfg.trustedBotUserIds??[]).includes(event.user)&&((event.text??'').includes('<@'+cfg.selfUserId+'>')||watched.some(t=>t.channel===event.channel&&t.rootTs===botRoot));
 if(event.type!=='message'||(event.subtype&&!['file_share','thread_broadcast','bot_message'].includes(event.subtype))||(event.bot_id&&!trustedBot)||!event.user||event.user===cfg.selfUserId||!event.ts||!event.channel)return null;
 const owner=isOwner(cfg,event.user,event.channel);
 if(cfg.ownerOnly&&!owner)return null;
 const dm=event.channel_type==='im'||event.channel.startsWith('D');
 if(!dm&&!cfg.allowedChannels.includes(event.channel))return null;
 const mention=(event.text??'').includes('<@'+cfg.selfUserId+'>');
 const ambient=(cfg.ambientChannels??[]).includes(event.channel);
 const nameCall=(cfg.nameCallChannels??[]).includes(event.channel)&&NAME_CALL.test(event.text??'');
 const root=event.thread_ts??event.ts;
 const watching=watched.some(t=>t.channel===event.channel&&t.rootTs===root);
 if(!dm&&cfg.requireMention&&!mention&&!nameCall&&!watching&&!ambient)return null;
 return {channel:event.channel,ts:event.ts,threadTs:root,user:event.user,text:event.text??'',owner,guestWork:!owner&&!event.bot_id&&(cfg.guestWorkChannels??[]).includes(event.channel),mention,dm,ambient,...((cfg.ownerUserIds??[]).includes(event.user)?{principal:true}:{}),files:(event.files??[]).map(f=>({id:f.id,name:f.name,mimetype:f.mimetype,size:f.size}))};
}
