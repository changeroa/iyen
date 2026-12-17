import {timingSafeEqual} from 'node:crypto';
export const EVENT_RE=/^telegram-\d+-\d+$/;
export function attachments(m){
 const out=[];
 if(m.photo?.length){const p=m.photo[m.photo.length-1];out.push({kind:'photo',fileId:p.file_id,uniqueId:p.file_unique_id,size:p.file_size??null,width:p.width,height:p.height,mime:'image/jpeg'});}
 for(const kind of ['document','voice','audio','video','video_note','animation','sticker']){
  const a=m[kind];if(!a)continue;
  out.push({kind,fileId:a.file_id,uniqueId:a.file_unique_id,name:a.file_name??null,mime:a.mime_type??null,size:a.file_size??null,duration:a.duration??null});
 }
 return out;
}
export const isAudio=a=>a.kind==='voice'||a.kind==='audio'||a.kind==='video_note';
// Returns the sender's user id when a private /start carries the current pairing code.
export function pairingUser(update,cfg){
 const m=update.message,code=cfg.pairingCode;
 if(!code||!m||m.chat?.type!=='private'||m.from?.is_bot)return null;
 const got=/^\/start(?:@\w+)?\s+(\S+)$/.exec(m.text??'')?.[1];
 if(!got||got.length!==code.length||!timingSafeEqual(Buffer.from(got),Buffer.from(code)))return null;
 return String(m.from.id);
}
const isGroup=m=>m?.chat?.type==='group'||m?.chat?.type==='supergroup';
// Group chats the owner added the bot to: every human message is logged so the lead can read the room.
export function groupRecord(update,cfg){
 const m=update.message;
 if(cfg.enabled!==true||!isGroup(m)||!m.from||m.from.is_bot)return null;
 return {chat:String(m.chat.id),title:m.chat.title??'',user:String(m.from.id),name:[m.from.first_name,m.from.last_name].filter(Boolean).join(' '),owner:(cfg.ownerUserIds??[]).includes(String(m.from.id)),text:m.text??m.caption??'',messageId:m.message_id,replyTo:m.reply_to_message?.message_id??null,sentAt:new Date(m.date*1000).toISOString()};
}
// A group message wakes the lead only when it calls the bot: an @mention or a reply to the bot.
const callsBot=(m,cfg)=>(cfg.botUsername&&(m.text??m.caption??'').includes('@'+cfg.botUsername))||(cfg.selfUserId&&String(m.reply_to_message?.from?.id)===String(cfg.selfUserId));
export function route(update,cfg){
 const m=update.message;
 if(cfg.enabled!==true||!m?.from||m.from.is_bot)return null;
 const user=String(m.from.id),owner=(cfg.ownerUserIds??[]).includes(user);
 if(isGroup(m)){if(!callsBot(m,cfg))return null;}
 else if(m.chat?.type!=='private'||!owner)return null;
 return {id:'telegram-'+m.chat.id+'-'+m.message_id,chat:String(m.chat.id),user,name:[m.from.first_name,m.from.last_name].filter(Boolean).join(' '),owner,group:isGroup(m)?(m.chat.title??''):null,text:m.text??m.caption??'',messageId:m.message_id,replyTo:m.reply_to_message?.message_id??null,forwarded:Boolean(m.forward_origin),attachments:attachments(m),sentAt:new Date(m.date*1000).toISOString()};
}
