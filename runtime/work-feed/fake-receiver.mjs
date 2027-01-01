// The receiving side for tests: POST /api/v1/work/batch and GET /api/work as agreed, in memory. One broken rule refuses
// the whole request with 422, like the real one. `mode` makes it die, hang, or lose its answer after storing.
import {createServer} from 'node:http';

const ID=['ob_id','root_id','holder','ticket','wait_ob','wait_decision','run_id','actor_id','node_id','decision_id','decider','change_id','window_id'];
const FIELDS={
 obligation:'ob_id root_id kind holder state ticket title opened_at started_at progress_at closed_at due_at wait_ob wait_decision links',
 run:'run_id kind actor_id ob_id node_id started_at last_seen_at progress_at ended_at quiet_until max_silence outcome window_id window_link window_reason',
 window:'window_id node_id state reason observed_at tried_at',
 node:'node_id last_sync_at max_silence hc_ok_at hc_error',
 decision:'decision_id decider title asked_at answered_at withdrawn_at applied_at links',
 change:'change_id ticket ci head_at merged_at closed_at',
};
const text=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max;
const time=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(v)&&!Number.isNaN(Date.parse(v));
const link=v=>{try{const u=new URL(v);return u.protocol==='https:'&&/^((.+\.)?slack\.com|linear\.app|github\.com)$/.test(u.hostname);}catch{return false;}};

function wrong(body,now){
 const bad=[],entry=(at,r)=>{if(!FIELDS[r?.table])bad.push(at+'.table');if(!text(r?.id,200))bad.push(at+'.id');if(!/^[0-9a-f]{64}$/.test(r?.hash))bad.push(at+'.hash');};
 if(body?.v!==1)bad.push('v');
 if(!time(body?.asOf)||Date.parse(body.asOf)>now+5*60000)bad.push('asOf');
 if(!Array.isArray(body?.rows)||body.rows.length>200)return [...bad,'rows'];
 for(const [i,r] of body.rows.entries()){
  const at=`rows[${i}]`;entry(at,r);
  const names=(FIELDS[r?.table]??'').split(' ');
  if(r?.data?.[names[0]]!==r?.id)bad.push(at+'.data.'+names[0]);
  for(const [k,v] of Object.entries(r?.data??{})){
   if(names.includes(k)&&v===null)continue;
   const ok=!names.includes(k)?false:k==='links'?Array.isArray(v)&&v.length<=50&&v.every(link):k==='max_silence'?Number.isFinite(v):/_at$|_until$/.test(k)?time(v):text(v,ID.includes(k)?200:4000);
   if(!ok)bad.push(`${at}.data.${k}`);
  }
 }
 for(const [i,r] of (body.manifest??[]).entries())entry(`manifest[${i}]`,r);
 return bad;
}

/** -> {url, store, requests, mode, rows(table), status(), close()}. requests holds {headers, body} of everything that came in.
 * @param {{now?:()=>number,refuse?:(row:any)=>boolean}} options */
export async function fakeReceiver({now=Date.now,refuse}={}){
 const store=new Map();let manifestAsOf='',receivedAt=null,lastAsOf=null;
 /** @type {any} */
 const self={mode:'ok',store,requests:[],
  rows:table=>[...store.values()].filter(r=>r.table===table&&!r.removed).map(r=>r.data),
  status:()=>({connected:receivedAt!==null,receivedAt,asOf:lastAsOf,stale:receivedAt!==null&&now()-receivedAt>5*60000,
   obligations:self.rows('obligation'),runs:self.rows('run'),nodes:self.rows('node'),windows:self.rows('window'),decisions:self.rows('decision'),changes:self.rows('change')})};
 function take(body){
  const {asOf,rows,manifest}=body,key=r=>r.table+'\n'+r.id;
  receivedAt=now();if(!lastAsOf||asOf>lastAsOf)lastAsOf=asOf;
  if(asOf>=manifestAsOf)for(const r of rows){const old=store.get(key(r));if(!old||old.asOf<=asOf)store.set(key(r),{...r,asOf,writes:(old?.writes??0)+1});}
  if(!manifest||asOf<manifestAsOf)return {ok:true,mismatch:0,missing:[],removed:0};
  manifestAsOf=asOf;
  const listed=new Set(manifest.map(key));let removed=0;
  for(const [k,r] of store)if(!listed.has(k)&&!r.removed&&r.asOf<=asOf){r.removed=true;r.asOf=asOf;removed++;}
  const missing=manifest.filter(m=>{const r=store.get(key(m));return !r||r.removed||r.hash!==m.hash;}).map(({table,id})=>({table,id}));
  return {ok:true,mismatch:missing.length,missing,removed};
 }
 const server=createServer(async(req,res)=>{
  const say=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  if(req.method==='GET'&&req.url==='/api/work')return say(200,self.status());
  if(self.mode==='dead')return req.socket.destroy();
  let body='';for await(const part of req)body+=part;
  self.requests.push({headers:req.headers,body});
  if(self.mode==='hang')return;
  if(req.method!=='POST'||req.url!=='/api/v1/work/batch')return say(404,{ok:false});
  if(!req.headers['cf-access-client-id']||!req.headers['cf-access-client-secret'])return say(302,{});
  if(Buffer.byteLength(body)>1e6)return say(413,{ok:false});
  let parsed;try{parsed=JSON.parse(body);}catch{return say(400,{ok:false});}
  const fields=wrong(parsed,now());
  if(refuse)for(const [i,r] of parsed.rows.entries())if(refuse(r))fields.push(`rows[${i}]`);
  if(fields.length)return say(422,{ok:false,error:{code:'invalid',fields}});
  const answer=take(parsed);
  if(self.mode==='lose')return req.socket.destroy();
  say(200,answer);
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',()=>done(null)));
 self.url=`http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */(server.address()).port}/api/v1/work/batch`;
 self.close=()=>{server.closeAllConnections();return new Promise(done=>server.close(done));};
 return self;
}
