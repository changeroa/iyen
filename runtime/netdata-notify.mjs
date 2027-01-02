// Netdata alert -> one "[모니터링]" notice in the lead inbox. Called by custom_sender in health_alarm_notify.conf.
import {idOf} from './aspects/personal.mjs';
import {enqueue} from './inbox.mjs';
const [status,name,chart,value,info,uid]=process.argv.slice(2);
const now=new Date();
// The notice goes out without the address too; the lead then reads which setting is missing.
const host=idOf('netdata-host','tailnet');
enqueue({id:`netdata-${uid.replace(/[^\w.-]/g,'_')}`,source:'dori-watch',ts:String(now/1000),receivedAt:now.toISOString(),
 text:`[모니터링] 맥미니 ${status} · ${name} · ${chart} · ${value}\n${info}\n${host?`http://${host}:19999`:'(대시보드 주소 없음: identity/people.json roles.netdata-host.tailnet)'}`});
