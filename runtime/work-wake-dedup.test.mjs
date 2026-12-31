import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createWorkWake} from './work-wake.mjs';
import {inboxSender} from './work-watch/send.mjs';
import {tick} from './work-watch/watch.mjs';
import {list} from './inbox.mjs';

for(const order of ['DB first','watch first','overlap'])test('same deadline episode wakes once: '+order,async t=>{
 const dir=mkdtempSync(join(tmpdir(),'wake-dedup-')),inbox=join(dir,'inbox');mkdirSync(inbox);
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 for(const [key,value] of Object.entries({DORI_INBOX_DIR:inbox,DORI_CONFIG:join(dir,'absent.json')})){
  const old=process.env[key];process.env[key]=value;t.after(()=>old===undefined?delete process.env[key]:process.env[key]=old);
 }
 const now=Date.parse('2026-12-31T00:00:00Z'),raised_at=new Date(now),a={id:'1',rule:'overdue',subject:'ob:test',episode:'episode',notify:'iyen',message:'기한 지남',raised_at,now:raised_at,unknown:false,leased:false};
 let delivered=null;
 const db={end:async()=>{},query:async(sql)=>{
  if(sql.includes('work.alert_sent')){delivered='inbox';return [{r:'ok'}];}
  if(sql.includes('work.alert_take'))return [{id:'1'}];
  if(sql.includes('FROM work.alert a CROSS JOIN t'))return delivered?[]:[a];
  return [];
 }};
 writeFileSync(join(inbox,'work-wake-seen'),'{}'); // switched on before this deadline passed
 const gate=createWorkWake({dir:inbox,cfg:{},clock:()=>now,readConfig:()=>({mode:'on',botUserIds:['BOT']}),query:async()=>({healthy:true,at:raised_at.toISOString(),turns:[{ob_id:'ob:test',title:'제출 확인',state:'open',rev:1,alerts:[{...a,raised_at:raised_at.toISOString(),delivered_at:delivered}]}]})});
 gate.refresh();await gate.ready;
 const watch=async()=>tick({cfg:{mode:'on',node:'mac-test',role:'lead',stateFile:join(dir,'watch.txt')},open:async()=>db,sender:await inboxSender(),now,log:()=>{}});
 if(order==='DB first'){await gate.collect();await watch();}
 else if(order==='watch first'){await watch();await gate.collect();}
 else await Promise.all([gate.collect(),watch()]);
 assert.equal(list(inbox).length,1);assert.equal(delivered,'inbox');
 await gate.collect();await watch();assert.equal(list(inbox).length,1);
 const item=list(inbox)[0];
 assert.equal(item.wakeGate.reason,'db_overdue');
 assert.equal(gate.urgent(item),true); // a pending watch copy still steers a working lead within the DB deadline
});
