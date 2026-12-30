// 회장님 글마다 리드가 회장님께 실제로 보낸 첫 글이 언제 갔고 계획이었는지 센다:  node runtime/lead-ways-check.mjs [시간]
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inboxDir,list,readJson,receipt,root} from './inbox.mjs';
import {receiptsOf} from './outbound.mjs';

const PLAN=/(하겠습니다|할게요|볼게요|넘길게요|띄울게요|드릴게요|올릴게요|고칠게요|멈출게요|멈췄어요|넘겼어요|띄웠어요)/;
const stateDir=e=>e.config?readJson(e.config,{}).stateDir:join(root,'state',e.source);
const posted=e=>e.source.startsWith('slack')&&Number(e.ts)>0?Number(e.ts)*1000:Date.parse(e.receivedAt);
const middle=v=>v.length?v.toSorted((a,b)=>a-b)[Math.floor(v.length/2)]:null;
export function count(items,sentFor,acceptedAt,since){
 const rows=items.filter(e=>e.class==='owner'&&!e.duplicateOf&&posted(e)>=since).map(e=>{
  const first=sentFor(e).filter(r=>r.status==='delivered').sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))[0];
  const accept=acceptedAt(e);
  return {id:e.eventId,wait:accept?Math.round((Date.parse(accept)-Date.parse(e.receivedAt))/1000):null,
   first:first?Math.round((Date.parse(first.at)-posted(e))/1000):null,plan:first?PLAN.test(first.text??''):null,midwork:!!e.midwork,text:(first?.text??'').slice(0,60)};
 });
 const sent=rows.filter(r=>r.first!==null),waits=rows.map(r=>r.wait).filter(w=>w!==null);
 return {rows,summary:{글:rows.length,첫글_찾음:sent.length,첫글_중간값초:middle(sent.map(r=>r.first)),첫글_2분초과:sent.filter(r=>r.first>120).length,
  첫글이_계획:sent.filter(r=>r.plan).length,첫글이_답이나_결과:sent.filter(r=>!r.plan).length,받기까지_30초초과:waits.filter(w=>w>30).length,받기까지_최대초:waits.length?Math.max(...waits):null}};
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){
 const dir=inboxDir(),{rows,summary}=count(list(dir),e=>{const d=stateDir(e);return d?receiptsOf(d,e.id):[];},
  e=>e.acceptedAt??readJson(receipt(dir,e.eventId,'accept'))?.at,Date.now()-Number(process.argv[2]??24)*3600000);
 for(const r of rows)console.log([r.id,'받기 '+r.wait+'초','첫 글 '+r.first+'초',r.plan===null?'첫 글 못 찾음':r.plan?'계획':'답·결과',r.text.replaceAll('\n',' ')].join('\t'));
 console.log(JSON.stringify(summary,null,1));
}
