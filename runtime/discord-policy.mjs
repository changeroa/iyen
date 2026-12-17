import {joinPoint} from './aspects/index.mjs';
// Guest room: Dori never receives from or sends to it. Inbound IDs arrive annotated with <field>_role by discord.inbound.
export const GUEST='@guest-room-channel';
export const guestRoomTarget=joinPoint('discord.inbound',target=>target.to_role===GUEST||target.thread_role===GUEST);
const NAME_CALL=/(^|[^\p{L}\p{N}_])(?:이연이야|이연이|이연아|이연님|이연|iyeon)(?=$|[^\p{L}\p{N}_])/iu;
export const route=joinPoint('discord.inbound',(event,cfg)=>routeEvent(event,cfg));
function routeEvent(event,cfg){
 const self=cfg.selfUserId,owners=cfg.ownerUserIds??[],roles=cfg.mentionRoleIds??[];
 if(cfg.enabled!==true||!event.id||!event.channel_id||!event.author?.id||event.author.bot||event.author.id===self||event.webhook_id||event.channel_id_role===GUEST)return null;
 const text=event.content??'',user=event.author.id,dm=!event.guild_id;
 let policy={};
 if(dm){if(!owners.includes(user))return null;}
 else{
  const guild=cfg.guilds?.[event.guild_id];if(!guild||guild.enabled===false)return null;
  const channels=guild.channels??{},restricted=Object.keys(channels).length>0;
  const channel=channels[event.channel_id]??channels[event.parent_id];
  if(restricted&&!channel||channel?.enabled===false||event.parent_id_role===GUEST)return null;
  policy={...guild,...channel};
  const users=policy.users;if(users&&!users.includes('*')&&!users.includes(user))return null;
  const mention=text.includes('<@'+self+'>')||text.includes('<@!'+self+'>')||roles.some(role=>text.includes('<@&'+role+'>'));
  const reply=event.referenced_message?.author?.id===self;
  if(policy.ignoreOtherMentions&&!mention&&/<@(?:!|&)?\d+>/.test(text))return null;
  const nameCall=policy.nameCall===true&&NAME_CALL.test(text);
  if(policy.requireMention&&!mention&&!reply&&!nameCall)return null;
 }
 return {channel:event.channel_id,guild:event.guild_id??null,user,text,owner:owners.includes(user),dm,systemPrompt:policy.systemPrompt??'',messageId:event.id,attachments:event.attachments??[],replyTo:event.message_reference?.message_id??null};
}
