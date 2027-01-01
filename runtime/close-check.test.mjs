import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {closeTargets} from './close-check.mjs';
import {candidates,eventText,weekly} from './cleanup-weekly.mjs';
import {mergeRequired} from './automation-health.mjs';
import {ghEnv} from './merged-check.mjs';

const R='o/r',issueUrl=n=>`https://github.com/o/r/issues/${n}`,pullUrl=n=>`https://github.com/o/r/pull/${n}`;
const NOW=Date.parse('2027-01-04T00:30:00Z'),OLD='2026-12-01T00:00:00Z',FRESH='2027-01-03T00:00:00Z';
const page=nodes=>({pageInfo:{hasNextPage:false},nodes});
const ticket=(identifier,state,extra={})=>({identifier,url:'https://linear.app/t/'+identifier,state:{name:state},description:'',completedAt:null,...extra});
const pr=(n,state='MERGED')=>({url:pullUrl(n),state,mergedAt:state==='MERGED'?'2026-12-30T00:00:00Z':null,baseRefName:'main',headRefName:'b'+n,body:'',repository:{nameWithOwner:R,defaultBranchRef:{name:'main'}}});
const openPr=(n,extra={})=>({url:pullUrl(n),number:n,title:'fix',updatedAt:FRESH,headRefOid:'sha'+n,closingIssuesReferences:{nodes:[]},...extra});
const openIssue=(n,updatedAt=FRESH)=>({url:issueUrl(n),number:n,title:'t'+n,updatedAt});

// world: issues/pulls open in o/r, linked[n] = pull requests of issue n, tickets[url], comments[key], mentions.
function fake({issues=[],pulls=[],linked={},tickets={},comments={},mentions=[],fail}={}){
 const github=async(q,v)=>{
  if(fail==='github')throw new Error('github_lookup_failed: 502');
  if(q.includes('issues(states:OPEN'))return {repository:{issues:page(issues)}};
  if(q.includes('pullRequests(states:OPEN'))return {repository:{defaultBranchRef:{name:'main'},pullRequests:page(pulls)}};
  return {repository:{issue:{closedByPullRequestsReferences:page(linked[v.number]??[]),timelineItems:page([])}}};
 };
 const linear=async(q,v)=>{
  if(fail==='linear')throw new Error('linear_lookup_failed:500');
  if(q.includes('attachmentsForURL'))return Object.fromEntries([...q.matchAll(/(a\d+):attachmentsForURL\(url:"([^"]+)"\)/g)].map(([,k,url])=>[k,page((tickets[url]??[]).map(issue=>({issue})))]));
  if(q.includes('comments(first'))return {issue:{comments:page(comments[v.id]??[])}};
  if(q.includes('description:{contains'))return {issues:page(mentions)};
  return {issue:{state:{name:'In Progress'}}};
 };
 return {repos:[R],github,linear};
}
const urls=async world=>(await closeTargets(fake(world))).targets.map(t=>t.url);

test('tells an open issue whose linked pull requests are all merged, with evidence',async()=>{
 const {targets,failures}=await closeTargets(fake({issues:[openIssue(1)],linked:{1:[pr(2)]}}));
 assert.deepEqual(failures,[]);
 assert.equal(targets[0].url,issueUrl(1));assert.deepEqual(targets[0].evidence,[pullUrl(2)]);
 assert.deepEqual(await urls({issues:[openIssue(1)],linked:{1:[pr(2),pr(3,'OPEN')]}}),[]);
 assert.deepEqual(await urls({issues:[openIssue(1)]}),[]);
});

test('tells the open issue of a Done or Canceled ticket, and the open pull request of a Canceled one',async()=>{
 for(const state of ['Done','Canceled'])
  assert.deepEqual(await urls({issues:[openIssue(1)],tickets:{[issueUrl(1)]:[ticket('IYEN-1',state)]}}),[issueUrl(1)]);
 assert.deepEqual(await urls({pulls:[openPr(5)],tickets:{[pullUrl(5)]:[ticket('IYEN-1','Canceled')]}}),[pullUrl(5)]);
 assert.deepEqual(await urls({pulls:[openPr(5)],tickets:{[pullUrl(5)]:[ticket('IYEN-1','Done')]}}),[]);
});

test('a Canceled ticket reaches the open pull request that only names its issue, open or already closed',async()=>{
 const tickets={[issueUrl(1)]:[ticket('IYEN-1','Canceled')]};
 for(const body of ['이슈 '+issueUrl(1),'o/r#1 의 첫 PR']){
  assert.deepEqual(await urls({issues:[openIssue(1)],pulls:[openPr(2,{body})],tickets}),[issueUrl(1),pullUrl(2)]);
  assert.deepEqual(await urls({pulls:[openPr(2,{body})],tickets}),[pullUrl(2)]);
 }
 assert.deepEqual(await urls({pulls:[openPr(2,{body:issueUrl(10)})],tickets}),[]);
});

test("tells an open test pull request marked '닫을 예정'",async()=>{
 assert.deepEqual(await urls({pulls:[openPr(5,{title:'시험 (닫을 예정)'})]}),[pullUrl(5)]);
});

test('the issue of an unfinished ticket is not told, though its pull requests are all merged',async()=>{
 for(const state of ['To Do','Ready','In Progress','검수'])
  assert.deepEqual(await urls({issues:[openIssue(1)],linked:{1:[pr(2)]},tickets:{[issueUrl(1)]:[ticket('IYEN-1',state)]}}),[]);
 assert.deepEqual(await urls({issues:[openIssue(1)],linked:{1:[pr(2)]},tickets:{[issueUrl(1)]:[ticket('IYEN-1','Done')]}}),[issueUrl(1)]);
});

test('an issue whose ticket carries only the pull request waits for that ticket too',async()=>{
 const world=state=>({issues:[openIssue(1)],linked:{1:[pr(2)]},tickets:{[pullUrl(2)]:[ticket('IYEN-1',state)]}});
 assert.deepEqual(await urls(world('검수')),[]);
 assert.deepEqual(await urls(world('Done')),[issueUrl(1)]);
});

test('only the repositories listed in readAs are read as another account',async()=>{
 const asked=[],exec=async argv=>{asked.push(argv.slice(1));return {code:0,out:'fake-token\n'};};
 assert.deepEqual(await ghEnv('IYENTeam/skillar',exec),{});assert.equal(asked.length,0);
 for(const repo of ['changeroa/philopont','changeroa/youtube-automation'])
  assert.deepEqual(await ghEnv(repo,exec),{GH_TOKEN:'fake-token'});
 assert.deepEqual(asked[0],['auth','token','--user','changeroa']);
 await assert.rejects(ghEnv('changeroa/philopont',async()=>({code:1,out:''})),/github_account_unavailable/);
});

test('exception: another unfinished ticket goes on with it',async()=>{
 assert.deepEqual(await urls({issues:[openIssue(1)],tickets:{[issueUrl(1)]:[ticket('IYEN-1','Done'),ticket('IYEN-2','Ready')]}}),[]);
 assert.deepEqual(await urls({issues:[openIssue(1)],tickets:{[issueUrl(1)]:[ticket('IYEN-1','Done')]},mentions:[{identifier:'IYEN-3',description:'이슈 '+issueUrl(1)}]}),[]);
 assert.deepEqual(await urls({issues:[openIssue(1)],tickets:{[issueUrl(1)]:[ticket('IYEN-1','Canceled')]},comments:{'IYEN-1':[{body:'IYEN-4에서 이어 씁니다',createdAt:FRESH}]}}),[]);
});

test('exception: 남은 일 on a ticket that is not Canceled',async()=>{
 const comments={'IYEN-1':[{body:'남은 일: 기준 2',createdAt:FRESH}]};
 const world=state=>({issues:[openIssue(1)],linked:{1:[pr(2)]},tickets:{[issueUrl(1)]:[ticket('IYEN-1',state)]},comments});
 assert.deepEqual(await urls(world('In Progress')),[]);
 assert.deepEqual(await urls(world('Canceled')),[issueUrl(1)]);
});

test('exception: 남은 일 on a Done ticket keeps the pull request it shares with a Canceled one',async()=>{
 const pulls=[openPr(5)];
 const world=(extra,comments)=>({pulls,comments,tickets:{[pullUrl(5)]:[ticket('IYEN-1','Canceled'),ticket('IYEN-2','Done',extra)]}});
 assert.deepEqual(await urls(world({description:'남은 일: 기준 3'})),[]);
 assert.deepEqual(await urls(world({completedAt:FRESH},{'IYEN-2':[{body:'남은 일: 기준 3',createdAt:OLD}]})),[]);
 assert.deepEqual(await urls(world({description:'남은 일: 없음'})),[pullUrl(5)]);
});

test('a failed read is a failure, not an empty result',async()=>{
 for(const fail of ['github','linear']){
  const r=await closeTargets(fake({issues:[openIssue(1)],linked:{1:[pr(2)]},fail}));
  assert.equal(r.targets.length,0);assert.equal(r.failures.length,1);
 }
});

async function withConfig(fn){
 const dir=mkdtempSync(join(tmpdir(),'cleanup-'));
 writeFileSync(join(dir,'slack-runtime.json'),JSON.stringify({stateDir:dir}));
 const old=process.env.DORI_SLACK_CONFIG;process.env.DORI_SLACK_CONFIG=join(dir,'slack-runtime.json');
 try{return await fn(dir);}finally{old===undefined?delete process.env.DORI_SLACK_CONFIG:process.env.DORI_SLACK_CONFIG=old;}
}

test('weekly: stale and far-behind items are candidates, finished ones are not',async()=>{
 const world={issues:[openIssue(1,OLD),openIssue(2),openIssue(3,OLD)],pulls:[openPr(5)],tickets:{[issueUrl(3)]:[ticket('IYEN-3','Done')]}};
 const r=await candidates({...fake(world),compare:async()=>31,now:NOW});
 assert.deepEqual(r.found.map(f=>f.url),[issueUrl(1),pullUrl(5)]);
 assert.match(eventText(r),/후보 2건/);
});

test('weekly: nothing to tell logs 0건 and sends nothing; a failed repository is named',async()=>{
 await withConfig(async dir=>{
  const none=await weekly({...fake({}),compare:async()=>0,now:NOW});
  assert.equal(none.delivered,null);
  assert.match(readFileSync(join(dir,'cleanup-weekly.log'),'utf8'),/후보 0건/);
  assert.equal(readdirSync(dir).includes('inbox'),false);
  const failed=await weekly({...fake({fail:'github'}),now:NOW});
  assert.match(failed.text,/조회 실패: o\/r/);
  assert.equal(readdirSync(join(dir,'inbox')).length,1);
 });
});

test('required jobs: missing, not loaded, .disabled are told; one off on purpose with a link is not',()=>{
 const required=[{label:'a',does:'x'},{label:'b',does:'x'},{label:'c',does:'x'},{label:'d',does:'x',off:{why:'w',link:'https://e'}},{label:'e',does:'x'}];
 const problems=mergeRequired([{job:'b',kind:'not-loaded'}],required,['b.plist','c.plist.disabled','e.plist'],new Map([['e',{}]]));
 assert.deepEqual(problems.map(p=>p.job),['a','b','c']);
 assert.match(problems[0].detail,/없음/);assert.match(problems[1].detail,/launchd/);assert.match(problems[2].detail,/disabled/);
});
