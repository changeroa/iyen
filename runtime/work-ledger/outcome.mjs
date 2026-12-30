// What came of a received message, asked for when it is closed: answered, not answered and why, or carried on by someone
// until a time. Uses nothing but local files, so a message can be closed while the DB is away.
import {ledgerConfig} from './config.mjs';

const USAGE='--replied <보낸 글> | --no-reply "<까닭>" | --carry "<할 일>" --by <시각> [--to <담당>]';
const refuse=(code,text)=>{throw Object.assign(new Error(code+': '+text),{code});};
const MIN=60000,KST=9*60*MIN;

/** 18:00 (the next one in Seoul), 30m, 2h, 3d, or an ISO time with its offset. */
export function parseBy(text,now){
 let at=NaN,m;
 if((m=/^(\d{1,4})([mhd])$/.exec(text??'')))at=now+m[1]*{m:1,h:60,d:1440}[m[2]]*MIN;
 else if((m=/^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text??''))){
  const midnight=Math.floor((now+KST)/86400000)*86400000-KST;
  at=midnight+(m[1]*60+ +m[2])*MIN;if(at<=now)at+=86400000;
 }else if(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(text??''))at=Date.parse(text);
 if(!Number.isFinite(at)||at<=now)refuse('DUE_REQUIRED','--by는 앞으로 올 시각이어야 해요. 18:00, 30m, 2h, 3d 또는 2026-01-31T18:00:00+09:00');
 return new Date(at).toISOString();
}

/** The outcome options of one command line. --by and --to belong to the --carry before them. */
export function parseOutcomeArgs(args){
 const out={carry:[]};
 for(let i=0;i<args.length;i++){
  const name=args[i],value=args[i+1];
  if(!['--replied','--no-reply','--no-promise','--carry','--by','--to'].includes(name))continue;
  if(value===undefined||value.startsWith('--'))refuse('OUTCOME_REQUIRED',name+'의 값이 없어요. '+USAGE);
  i++;
  if(name==='--carry')out.carry.push({title:value});
  else if(name==='--by'||name==='--to'){
   if(!out.carry.length)refuse('OUTCOME_REQUIRED',name+'는 --carry 뒤에 써요. '+USAGE);
   out.carry.at(-1)[name.slice(2)]=value;
  }else out[{'--replied':'replied','--no-reply':'noReply','--no-promise':'noPromise'}[name]]=value;
 }
 return out;
}

// A syllable that ends in ㄹ before 게요: 할게요, 드릴게요, 볼게요.
const willDo=text=>[...text.matchAll(/([가-힣])게요/g)].find(([,c])=>(c.charCodeAt(0)-0xac00)%28===8)?.[0];
const PROMISES=[/(?<!알|모르|좋)겠(?:습니다|어요)/,/(?:\d|시|분|오늘|내일|모레|요일|이번 주|다음 주|중|전)\s?까지/,/(?:되|끝나|나오|오|마치)면/,/\d+\s*(?:분|시간)(?!기|\s*(?:전|째|동안|걸렸|만에))/];
/** The words in a sent text that sound like a promise, or null. Quoted lines and code are someone else's words. */
export function promiseIn(text){
 const own=(text??'').replace(/```[\s\S]*?```|`[^`\n]*`/g,' ').split('\n').filter(l=>!/^\s*(?:>|&gt;)/.test(l));
 for(const l of own)if(willDo(l)||PROMISES.some(p=>p.test(l)))return l.trim().slice(0,60);
 return null;
}

const line=(value,max)=>typeof value==='string'&&/\S/.test(value)&&value.length<=max&&!/[\x00-\x1f\x7f\u2028\u2029]/.test(value);
const received=e=>e.qa!==true&&(['slack','slack-dat','telegram','discord','kakao'].includes(e.source)||(e.source==='dui'&&e.message!==undefined));

/**
 * The body of message.closed for this item, or undefined when none is asked for: the ledger is off, or the item is a
 * monitor's note and not a message someone sent. sent: the texts that went out for it. Throws OUTCOME_REQUIRED,
 * PROMISE_UNREGISTERED, DUE_REQUIRED or HOLDER_UNKNOWN; nothing was closed then.
 */
export function outcomeOf(item,args,{sent=[],now=Date.now(),config=ledgerConfig()}={}){
 if(config.mode!=='on'||!received(item))return undefined;
 const {replied,noReply,noPromise,carry}=parseOutcomeArgs(args);
 if(replied===undefined&&noReply===undefined&&!carry.length)refuse('OUTCOME_REQUIRED','이 글이 어떻게 끝났는지 적어 주세요. '+USAGE);
 if(noReply!==undefined&&(replied!==undefined||carry.length))refuse('OUTCOME_REQUIRED','--no-reply는 혼자 써요. '+USAGE);
 if(replied!==undefined&&!(line(replied,300)&&/^[a-z][a-z-]*:\S+$/.test(replied)))refuse('OUTCOME_REQUIRED','--replied에는 보낸 글을 적어요. 예: slack:<채널>/<ts>나 링크');
 if(noReply!==undefined&&!line(noReply,300))refuse('OUTCOME_REQUIRED','--no-reply의 까닭은 한 줄, 300자까지예요');
 const next=carry.map(({title,by,to='iyen'})=>{
  if(!line(title,200))refuse('OUTCOME_REQUIRED','--carry의 할 일은 한 줄, 200자까지예요');
  if(!config.actors.includes(to))refuse('HOLDER_UNKNOWN',to+'. 맡을 수 있는 이: '+config.actors.join(', '));
  return {kind:'followup',title:title.trim(),holder:to,due_at:parseBy(by,now)};
 });
 const promise=next.length?null:sent.map(promiseIn).find(Boolean);
 if(promise&&!(noPromise!==undefined&&line(noPromise,300)))refuse('PROMISE_UNREGISTERED','"'+promise+'". --carry "<할 일>" --by <시각> 또는 --no-promise "<까닭>"');
 return {outcome:replied!==undefined?'replied':noReply!==undefined?'no_reply':'carried',...(replied!==undefined&&{ref:replied}),
  ...(noReply!==undefined&&{reason:noReply.trim()}),...(next.length&&{carry:next})};
}
