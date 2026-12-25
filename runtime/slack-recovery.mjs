// Slack does not send again what was posted while the connection was down. After a reconnect this reads
// history and replies from the last time reception was confirmed, and hands every message to the normal
// intake, which applies the routing rules and drops what it already has.
const MARGIN_MS=120000,UNTIL_MARGIN_MS=5000,RETRY_MAX_MS=60000,RATE_LIMIT_MS=30000;
export const ALERT_AFTER_MS=30*60*1000;

export async function createRecovery({cfg,token,api,json,atomic,accept,alert,clock=Date.now}){
 const path=cfg.stateDir+'/slack-recovery.json';
 // One entry per thing to read: 'dms' (the DM list), 'C1' (its history), 'C1:1.2' (one thread).
 // gap is when the recovery that asked for a read started; a stuck one must not silence a later one.
 const state={aliveAt:null,alerted:[],notBefore:0,pending:{},...await json(path,{})};
 const listDms=cfg.transport!=='poll'||cfg.pollOwnerDms;
 const ownerDmsOnly=cfg.transport==='poll'||cfg.ownerOnly;
 let saving=Promise.resolve(),running=false,reading=null;
 const save=()=>saving=saving.catch(()=>{}).then(()=>atomic(path,state));
 // A later gap never moves a started read forward: it is read again after the current pass.
 const widen=(t,since,until,gap)=>({since:Math.min(t?.since??since,since),until:Math.max(t?.until??until,until),gap:Math.min(t?.gap??gap,gap)});
 function add(key,since,until,gap){
  const t=state.pending[key];
  if(t&&(t.cursor||reading===key))t.again=widen(t.again,since,until,gap);
  else state.pending[key]={...t,...widen(t,since,until,gap)};
 }
 const toBack=(key,t)=>{delete state.pending[key];state.pending[key]=t;};
 async function read(key,t){
  const [channel,root]=key.split(':');
  const method=key==='dms'?'conversations.list':root?'conversations.replies':'conversations.history';
  const d=await api(token,method,{limit:100,...(t.cursor?{cursor:t.cursor}:{}),
   ...(key==='dms'?{types:'im',exclude_archived:true}:root?{channel,ts:root,oldest:String(t.since)}:{channel})});
  if(key==='dms'){
   for(const c of d.channels??[])if(!c.is_user_deleted&&(!ownerDmsOnly||cfg.ownerUserIds.includes(c.user)))add(c.id,t.since,t.until,t.gap);
  }else for(const m of [...(d.messages??[])].sort((a,b)=>Number(a.ts)-Number(b.ts))){
   // Parents are not filtered by age: an old one can have a new reply.
   if(!root&&m.reply_count>0&&Number(m.latest_reply??m.ts)>t.since)add(channel+':'+m.ts,t.since,t.until,t.gap);
   if(m.ts!==root&&Number(m.ts)>t.since&&Number(m.ts)<=t.until)await accept(channel,root?{...m,thread_ts:root}:m);
  }
  const cursor=d.response_metadata?.next_cursor;
  if(!cursor&&d.has_more)throw new Error('slack_recovery_pagination_incomplete');
  return cursor;
 }
 async function overdue(){
  const waiting=Object.entries(state.pending);
  state.alerted=state.alerted.filter(gap=>waiting.some(([,t])=>t.gap===gap));
  for(const gap of new Set(waiting.map(([,t])=>t.gap))){
   if(state.alerted.includes(gap)||clock()-gap<ALERT_AFTER_MS)continue;
   const same=waiting.filter(([,t])=>t.gap===gap),failed=same.filter(([,t])=>t.fails);
   await alert({startedAt:gap,targets:(failed.length?failed:same).map(([key])=>key)});
   state.alerted.push(gap);await save();
  }
 }
 return {
  get aliveAt(){return state.aliveAt;},
  get idle(){return Object.keys(state.pending).length===0;},
  async alive(){state.aliveAt=clock();await save();},
  // advance=false keeps the confirmed time where it is, for a poll that is still failing.
  async reconnected({advance=true}={}){
   const now=clock();
   if(state.aliveAt!==null){
    const since=(state.aliveAt-MARGIN_MS)/1000,until=(now+UNTIL_MARGIN_MS)/1000;
    if(listDms)add('dms',since,until,now);
    for(const channel of new Set(cfg.allowedChannels??[]))add(channel,since,until,now);
   }
   if(advance||state.aliveAt===null)state.aliveAt=now;
   await save();
  },
  async tick(stopped=()=>false){
   if(running)return;running=true;
   try{
    while(!stopped()){
     await overdue();
     const now=clock();if(now<state.notBefore)return;
     const next=Object.entries(state.pending).find(([,t])=>(t.notBefore??0)<=now);
     if(!next)return;
     const [key,t]=next;
     reading=key;
     try{
      const cursor=await read(key,t);
      t.fails=0;delete t.notBefore;
      // One page each in turn, so every place gets its newest page first.
      if(cursor){t.cursor=cursor;toBack(key,t);}
      else if(t.again)state.pending[key]={...t.again};
      else delete state.pending[key];
     }catch(e){
      console.error('recovery_failed '+key+' '+e.message);
      t.fails=(t.fails??0)+1;
      if(e.slackError==='invalid_cursor')delete t.cursor;
      if(e.httpStatus===429)state.notBefore=clock()+(Number(e.retryAfter)*1000||RATE_LIMIT_MS);
      else t.notBefore=clock()+Math.min(RETRY_MAX_MS,5000*2**(t.fails-1));
      toBack(key,t);
     }finally{reading=null;}
     await save();
    }
   }finally{running=false;}
  },
 };
}
