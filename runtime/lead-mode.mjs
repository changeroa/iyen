// A shadow lead (DORI_LEAD_MODE=shadow) runs beside the live one on the same events. It may read; every command that
// sends, or that writes a receipt the live dispatcher would act on, refuses. The shadow host also holds no send tokens.
// On its own copy of the inbox, a directory marked with the file SHADOW_COPY, it works through the items as the live lead does.
import {appendFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';

export const SHADOW_COPY='shadow-copy';
const READS=new Set(['list','read','identity','users','reactions','download','state']);
const ON_COPY=new Set(['lease','accept','finish','ack','owe']);
export function assertLeadMay(command,inbox){
 if(process.env.DORI_LEAD_MODE!=='shadow'||READS.has(command))return;
 if(inbox&&ON_COPY.has(command)&&existsSync(join(inbox,SHADOW_COPY)))return;
 const log=process.env.DORI_SHADOW_LOG;
 if(log)appendFileSync(log,JSON.stringify({at:new Date().toISOString(),command,argv:process.argv.slice(1)})+'\n',{mode:0o600});
 throw new Error('shadow_lead_is_read_only');
}
