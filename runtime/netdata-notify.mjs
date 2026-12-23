// Netdata alert -> one "[모니터링]" notice in the lead inbox. Called by custom_sender in health_alarm_notify.conf.
import {enqueue} from './inbox.mjs';
const [status,name,chart,value,info,uid]=process.argv.slice(2);
const now=new Date();
enqueue({id:`netdata-${uid.replace(/[^\w.-]/g,'_')}`,source:'dori-watch',ts:String(now/1000),receivedAt:now.toISOString(),
 text:`[모니터링] 맥미니 ${status} · ${name} · ${chart} · ${value}\n${info}\nhttp://100.70.0.120:19999`});
