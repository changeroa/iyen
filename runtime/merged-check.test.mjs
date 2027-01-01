import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sweep} from './stall-sweep.mjs';
import {readyForReview,workLeft} from './merged-check.mjs';

const GH='https://github.com/IYENTeam/skillar';
const at=iso=>Date.parse(iso);
const MERGED_AT='2026-12-30T09:00:00Z',NOW=at('2026-12-31T01:00:00Z'),DAY=24*60*60000;

const pr=(number,extra={})=>({url:`${GH}/pull/${number}`,state:'MERGED',mergedAt:MERGED_AT,baseRefName:'main',headRefName:'b'+number,body:'',
 repository:{nameWithOwner:'IYENTeam/skillar',defaultBranchRef:{name:'main'}},...extra});
const ticket=(links=[`${GH}/pull/363`,`${GH}/issues/362`],extra={})=>({identifier:'IYEN-330',url:'https://linear.app/iyen-team/issue/IYEN-330',
 state:{name:'In Progress'},labels:{nodes:[]},description:'',attachments:{nodes:links.map(url=>({url}))},...extra});

// IYEN-330 as it stood: issue #362 closed, #363 merged into main.
function world(extra={}){
 return {state:'CLOSED',closing:[pr(363)],mentions:[],pulls:{363:pr(363)},closes:[`${GH}/issues/362`],upstream:{},history:[],comments:[],...extra};
}
function readers(w){
 const page=nodes=>({pageInfo:{hasNextPage:false,endCursor:null},nodes});
 return {
  github:async(query,v)=>{
   if(query.includes('pullRequests('))return {repository:{pullRequests:{nodes:w.upstream[v.head]??[]}}};
   if(query.includes('pullRequest('))return {repository:{pullRequest:{...w.pulls[v.number],closingIssuesReferences:{nodes:w.closes.map(url=>({url}))}}}};
   return {repository:{issue:{state:w.state,closedByPullRequestsReferences:page(w.closing),timelineItems:page(w.mentions.map(source=>({source})))}}};
  },
  linear:async query=>({issue:query.includes('history(')?{history:page(w.history)}:{comments:page(w.comments)}}),
 };
}
const ready=(extra,t=ticket())=>readyForReview(t,readers(world(extra)));
const move=(from,to,createdAt)=>({createdAt,fromState:{name:from},toState:{name:to}});
const note=(body,createdAt)=>({body,createdAt});
const mention=(extra,body=`Refs ${GH}/issues/362`)=>pr(9,{body,repository:{nameWithOwner:'IYENTeam/agent-team',defaultBranchRef:{name:'main'}},url:'https://github.com/IYENTeam/agent-team/pull/9',...extra});

test('IYEN-330: merged pull request and closed issue should be in 검수, with an issue link or only the pull request link',async()=>{
 assert.equal(await ready(),true);
 assert.equal(await ready({},ticket([`${GH}/pull/363`])),true);
});

test('IYEN-273, 317, 420: an open issue does not keep merged work out, a 남은 일 line or an open pull request does',async()=>{
 const open={state:'OPEN'};
 assert.equal(await ready(open),true);
 assert.equal(await ready(open,ticket([`${GH}/issues/362`])),true);
 assert.equal(await ready(open,ticket(undefined,{description:'남은 일: 배포 확인'})),false);
 assert.equal(await ready({...open,comments:[note('남은 일: 화면 PR','2026-12-30T11:00:00Z')]}),false);
 assert.equal(await ready({...open,mentions:[mention({state:'OPEN',mergedAt:null})]}),false);
 // A pull request that closes no issue counts too.
 assert.equal(await ready({closes:[]},ticket([`${GH}/pull/363`])),true);
});

test('an open pull request (also in another repository) or no merge keeps it out',async()=>{
 assert.equal(await ready({mentions:[mention({state:'OPEN',mergedAt:null})]}),false);
 assert.equal(await ready({mentions:[mention({state:'OPEN',mergedAt:null},'Refs IYENTeam/skillar#362')]}),false);
 assert.equal(await ready({closing:[pr(363,{state:'CLOSED',mergedAt:null})],pulls:{363:pr(363,{state:'CLOSED',mergedAt:null})}}),false);
 assert.equal(await ready({},ticket([])),false);
 // Another issue's URL that only starts with the same number does not link it.
 assert.equal(await ready({mentions:[mention({state:'OPEN'},`${GH}/issues/3620`)]}),true);
});

test('a merge into a working branch counts only once that branch reached the default branch',async()=>{
 const stacked=pr(363,{baseRefName:'redesign'}),w={closing:[stacked],pulls:{363:stacked}};
 assert.equal(await ready(w),false);
 const up=(base,mergedAt)=>({redesign:[{baseRefName:base,headRefName:'redesign',mergedAt}]});
 assert.equal(await ready({...w,upstream:up('main','2026-12-30T10:00:00Z')}),true);
 assert.equal(await ready({...w,upstream:up('main','2026-12-30T08:00:00Z')}),false,'the branch landed before this merge');
});

test('a ticket sent back from 검수 or Done needs a merge after that',async()=>{
 for(const from of ['검수','Done']){
  assert.equal(await ready({history:[move(from,'In Progress','2026-12-30T12:00:00Z')]}),false,from);
  assert.equal(await ready({history:[move(from,'To Do','2026-12-30T08:00:00Z'),move('To Do','In Progress','2026-12-30T12:00:00Z')]}),true);
 }
});

test('남은 일 in the description or in a comment after the last merge keeps it out, 없음 and older comments do not',async()=>{
 assert.equal(await ready({},ticket(undefined,{description:'범위\n* 남은 일: 화면 PR'})),false);
 assert.equal(await ready({comments:[note('남은 일: 배포 확인','2026-12-30T11:00:00Z')]}),false);
 assert.equal(await ready({comments:[note('남은 일: 화면 PR','2026-12-30T08:00:00Z')]}),true);
 assert.equal(await ready({comments:[note('남은 일: 없음','2026-12-30T11:00:00Z')]}),true);
 assert.equal(workLeft('검수로 옮기거나 "남은 일:" 줄을 적을 때까지'),false);
 assert.equal(workLeft('- **남은 일**: 없음.'),false);
});

function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'merged-')),saved={config:process.env.DORI_SLACK_CONFIG,watch:process.env.WORK_WATCH_CONFIG};
 t.after(()=>{for(const [name,v] of [['DORI_SLACK_CONFIG',saved.config],['WORK_WATCH_CONFIG',saved.watch]])
  if(v===undefined)delete process.env[name];else process.env[name]=v;rmSync(dir,{recursive:true});});
 writeFileSync(dir+'/token','x');
 writeFileSync(dir+'/cfg.json',JSON.stringify({userSecret:'T',tokenFiles:{T:dir+'/token'},stateDir:dir}));
 process.env.DORI_SLACK_CONFIG=dir+'/cfg.json';process.env.WORK_WATCH_CONFIG=dir+'/watch.json';
 const w=world(),h={dir,w,tickets:[ticket()],...readers(w)};
 h.at=async now=>(await sweep({now,roleBots:new Map(),loadIssues:async()=>h.tickets,loadSignals:async()=>'',readGithub:h.github,readLinear:h.linear})).delivered?.text??null;
 return h;
}
const LINE='[STALL] IYEN-330 https://linear.app/iyen-team/issue/IYEN-330 병합됨, 검수 전환 확인';

test('the sweep reports it without any new post, once a day, until the ticket moves',async t=>{
 const h=setup(t);
 assert.equal(await h.at(NOW),LINE);
 assert.equal(await h.at(NOW+DAY-60000),null);
 assert.equal(await h.at(NOW+DAY),LINE);
 h.tickets=[ticket(undefined,{state:{name:'검수'},attachments:{nodes:[{url:`${GH}/pull/363`}]}})];
 assert.equal(await h.at(NOW+2*DAY),null);
});

test('it rings while the DB watch has taken over the stalls',async t=>{
 const h=setup(t);
 writeFileSync(h.dir+'/watch.json','{"mode":"on"}');writeFileSync(h.dir+'/watch-state.json',JSON.stringify({lastOkAt:new Date(NOW).toISOString()}));
 assert.equal(await h.at(NOW),LINE);
});

test('an unreadable GitHub or Linear is said once a day and the stall alerts still go out',async t=>{
 for(const side of ['github','linear']){
  const h=setup(t),fetch=globalThis.fetch;t.after(()=>{globalThis.fetch=fetch;});
  globalThis.fetch=async()=>Response.json({ok:true,messages:[{ts:String((NOW-3600000)/1000),text:'<@U1>',user:'U2'}]});
  h.tickets=[ticket(),ticket([`https://iyen.slack.com/archives/C1/p1798000000000001`],{identifier:'IYEN-1'})];
  h[side]=async()=>{throw new Error(side+'_lookup_failed');};
  const text=await h.at(NOW);
  assert.match(text,new RegExp(`IYEN-330 \\S+ 병합 확인 못 함 \\(${side}_lookup_failed\\)`));
  assert.match(text,/IYEN-1 \S+ no message for 60 min/);
  assert.equal(await h.at(NOW+3600000),null);
 }
});

test('an unreadable ticket list is said, once a day, and the sweep still fails',async t=>{
 const h=setup(t),run=now=>assert.rejects(sweep({now,roleBots:new Map(),loadIssues:async()=>{throw new Error('linear_lookup_failed:500');}}),/linear_lookup_failed/);
 await run(NOW);await run(NOW+1800000);
 const inbox=readdirSync(h.dir+'/inbox');
 assert.equal(inbox.length,1);
 assert.match(JSON.parse(readFileSync(join(h.dir,'inbox',inbox[0]),'utf8')).text,/병합 확인 못 함, 티켓 목록을 읽지 못함/);
});
