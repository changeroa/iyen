// Linear against the work DB (IYEN-352 criterion 13): a ticket the DB does not know, or knows with another deadline, is a
// stop the DB alone cannot see. Linear only; no message text is read.
import {holdDeadline} from '../ticket-thread.mjs';

const ACTIVE=new Set(['Ready','In Progress']);
const time=ms=>new Date(ms+9*3600000).toISOString().slice(5,16).replace('T',' ');
const minute=ms=>Math.floor(ms/60000);

/** issues: every ticket that is not Done or Canceled. work: the open works of the DB ({ticket,due_at}). */
export function mismatches(issues,work,now){
 const dues=new Map();
 for(const w of work)dues.set(w.ticket,[...dues.get(w.ticket)??[],w.due_at.getTime()]);
 return issues.flatMap(issue=>{
  const ticket=issue.identifier,state=issue.state?.name,hold=holdDeadline(issue.description),due=dues.get(ticket);
  if(hold!==null&&now<hold)return [];
  const passed=hold===null?'':`미룬 시각(${time(hold)})이 지났는데 `;
  const found=(episode,what)=>[{ticket,episode,message:`${ticket} ${what} ${issue.url}`}];
  if(!due){
   if(hold!==null)return found('none:'+hold,passed+'DB에 열린 일이 없음');
   return ACTIVE.has(state)?found('none',`${state}인데 DB에 열린 일이 없음`):[];
  }
  if(hold===null||due.some(d=>minute(d)===minute(hold)))return [];
  return found('due:'+hold,passed+`DB 기한은 ${due.map(time).join(', ')}`);
 });
}
