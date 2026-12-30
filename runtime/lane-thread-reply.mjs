// hooks.threadReply: a lane's report goes to its thread; the "silent for 2 hours" alert goes only to the lead inbox.
import {code} from './home.mjs';
import {execFileSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {enqueue} from './inbox.mjs';
const [ref,text]=process.argv.slice(2);
if(text.startsWith('무보고 ')){const now=new Date();
 enqueue({id:`silence-${createHash('sha1').update(ref+text).digest('hex').slice(0,16)}`,source:'dori-watch',ts:String(now/1000),receivedAt:now.toISOString(),text:`[레인 침묵] ${text}\n작업 스레드 ${ref}. 끝난 레인이면 닫고, 아니면 이어 가게 한다. 스레드에는 올리지 않는다.`});
}else process.stdout.write(execFileSync(code+'/bin/slack',['reply-ref','--ref',ref,'--text',text]));
