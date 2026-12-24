// Upload a local file into a Slack thread, or download a Slack file, with the lead's Slack identity.
// usage: node slack-file.mjs upload --to C... [--thread TS] --file PATH [--title T] [--comment TEXT]
//        node slack-file.mjs download --id F... --out PATH
import {assertLeadMay} from './lead-mode.mjs';
import {config,secret} from './slack-common.mjs';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {basename} from 'node:path';

const [command,...args]=process.argv.slice(2);
const opt=k=>{const i=args.indexOf('--'+k);return i>=0?args[i+1]:undefined;};
// These file methods take form-encoded arguments, not the JSON body the shared api() sends.
async function api(token,method,params){
 const res=await fetch('https://slack.com/api/'+method,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(params)});
 const d=await res.json();if(!d.ok)throw new Error(method+':'+d.error);return d;
}
try{
 assertLeadMay(command);
 const cfg=await config();
 const token=await secret(cfg,cfg.userSecret);
 if(command==='upload'){
  const to=opt('to'),thread=opt('thread'),file=opt('file');
  if(!to||!file)throw new Error('to_and_file_required');
  if(!cfg.allowedChannels.includes(to)&&!to.startsWith('D'))throw new Error('channel_not_allowed');
  const bytes=await readFile(file),name=basename(file);
  const ticket=await api(token,'files.getUploadURLExternal',{filename:name,length:String((await stat(file)).size)});
  const put=await fetch(ticket.upload_url,{method:'POST',body:bytes});
  if(!put.ok)throw new Error('upload_http_'+put.status);
  const done=await api(token,'files.completeUploadExternal',{files:JSON.stringify([{id:ticket.file_id,title:opt('title')??name}]),channel_id:to,...(thread?{thread_ts:thread}:{}),...(opt('comment')?{initial_comment:opt('comment')}:{})});
  console.log('UPLOADED '+(done.files?.[0]?.id??ticket.file_id));
 }else if(command==='reactions'){
  // List files posted in a thread with the reactions on each message: name<TAB>file_id<TAB>reactions
  const to=opt('to'),thread=opt('thread');
  if(!to||!thread)throw new Error('to_and_thread_required');
  let cursor,rows=[];
  do{const d=await api(token,'conversations.replies',{channel:to,ts:thread,limit:'200',...(cursor?{cursor}:{})});
   for(const m of d.messages??[])for(const f of m.files??[])rows.push([f.name,f.id,(m.reactions??[]).map(r=>r.name+':'+r.users.join('|')).join(',')].join('\t'));
   cursor=d.response_metadata?.next_cursor;}while(cursor);
  console.log(rows.join('\n'));
 }else if(command==='delete'){
  // Delete files this bot uploaded (e.g. a hand-off file holding secrets once it is no longer needed)
  const ids=(opt('id')??'').split(',').filter(Boolean);
  if(!ids.length)throw new Error('id_required');
  for(const id of ids){await api(token,'files.delete',{file:id});console.log('DELETED '+id);}
 }else if(command==='download'){
  const id=opt('id'),out=opt('out');
  if(!id||!out)throw new Error('id_and_out_required');
  const info=await api(token,'files.info',{file:id});
  const res=await fetch(info.file.url_private_download??info.file.url_private,{headers:{Authorization:'Bearer '+token}});
  if(!res.ok)throw new Error('download_http_'+res.status);
  await writeFile(out,Buffer.from(await res.arrayBuffer()));
  console.log('DOWNLOADED '+out);
 }else throw new Error('unknown_command');
}catch(e){console.error(e.message);process.exit(1);}
