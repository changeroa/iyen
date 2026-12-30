// Polls Iyen voice call summaries and prints one line per new summary for the Dori lead.
// The lead posts each summary to Slack and then acks it; this script never acks.
import {iyenHome} from './home.mjs';
import {readFile,writeFile} from 'node:fs/promises';
const {id,secret}=JSON.parse(await readFile(iyenHome()+'/secrets/iyen-voice-summaries.json','utf8'));
const seen=new Set();
for(;;){
 try{
  const r=await fetch('https://voice.iyen.dev/api/summaries?pending=1',{headers:{'CF-Access-Client-Id':id,'CF-Access-Client-Secret':secret},redirect:'manual',signal:AbortSignal.timeout(20000)});
  if(r.status!==200)console.log('VOICE_POLL_ERROR status='+r.status);
  else for(const s of await r.json()){if(seen.has(s.id))continue;seen.add(s.id);const p=iyenHome()+'/state/voice-summaries/'+s.id+'.json';await writeFile(p,JSON.stringify(s,null,1));console.log('VOICE_SUMMARY '+s.id+' '+p);}
 }catch(e){console.log('VOICE_POLL_ERROR '+(e?.name??'error'));}
 await new Promise(r=>setTimeout(r,60000));
}
