// Open issues and pull requests that should be closed (IYEN-443; the rules are agent-team policies
// tree/done/merge/cleanup.md). It only reads: the lead closes. A failed read is returned as a failure, never as
// "nothing to close".
import {readFileSync} from 'node:fs';
import {readGql} from './linear-decisions.mjs';
import {all,COMMENTS,ghGraphql,HISTORY,landed,linkedWork,sentBack,workLeft} from './merged-check.mjs';

export const cleanupRepos=()=>JSON.parse(readFileSync(new URL('./cleanup-repos.json',import.meta.url),'utf8')).repos;

const ITEM='url number title updatedAt';
const OPEN_ISSUES=`query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
 issues(states:OPEN,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${ITEM}}}}}`;
const OPEN_PULLS=`query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){defaultBranchRef{name}
 pullRequests(states:OPEN,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${ITEM} body headRefOid closingIssuesReferences(first:20){nodes{url}}}}}}`;

async function pages(github,query,repo,field){
 const [owner,name]=repo.split('/');
 const nodes=[];let after=null,repository;
 do{
  repository=(await github(query,{owner,name,after})).repository;
  if(!repository)throw new Error('github_lookup_failed: no repository '+repo);
  nodes.push(...repository[field].nodes);
  after=repository[field].pageInfo.hasNextPage?repository[field].pageInfo.endCursor:null;
 }while(after);
 return {nodes,defaultBranch:repository.defaultBranchRef?.name};
}

export async function openItems(repos,github=ghGraphql){
 const issues=[],pulls=[],failures=[];
 for(const repo of repos){
  try{
   const i=await pages(github,OPEN_ISSUES,repo,'issues'),p=await pages(github,OPEN_PULLS,repo,'pullRequests');
   issues.push(...i.nodes.map(n=>({...n,repo})));
   pulls.push(...p.nodes.map(n=>({...n,repo,defaultBranch:p.defaultBranch})));
  }catch(e){failures.push({what:repo,error:e.message});}
 }
 return {issues,pulls,failures};
}

const TICKET='identifier url description completedAt state{name}';
// url -> the tickets that have it attached. One request for many urls.
export async function ticketsByUrl(urls,linear){
 const map=new Map();
 for(let i=0;i<urls.length;i+=20){
  const group=urls.slice(i,i+20);
  const data=await linear(`{${group.map((u,n)=>`a${n}:attachmentsForURL(url:${JSON.stringify(u)}){pageInfo{hasNextPage} nodes{issue{${TICKET}}}}`).join(' ')}}`,{});
  group.forEach((u,n)=>{
   if(data[`a${n}`].pageInfo.hasNextPage)throw new Error('linear_lookup_incomplete: '+u);
   map.set(u,data[`a${n}`].nodes.map(x=>x.issue));
  });
 }
 return map;
}

// The issues a pull request body names, by URL or as owner/repo#n. Such a pull request is linked to them without Closes.
const NAMED=/(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|(?<![\w./-])([\w.-]+\/[\w.-]+)#)(\d+)/g;
const linkedUrls=pull=>[pull.url,...pull.closingIssuesReferences.nodes.map(n=>n.url),
 ...[...(pull.body??'').matchAll(NAMED)].map(([,a,b,n])=>`https://github.com/${a??b}/issues/${n}`)];

const FINISHED=new Set(['Done','Canceled']);
const finished=t=>FINISHED.has(t.state?.name);
const canceled=t=>t.state?.name==='Canceled';
const unique=tickets=>[...new Map(tickets.map(t=>[t.identifier,t])).values()];
const label=tickets=>tickets.map(t=>`${t.identifier}(${t.state.name})`).join(', ');

// A ticket that is still open and uses this issue or pull request: its description names the url, or the comments of
// a canceled ticket say it goes on there ("IYEN-9에서 이어 …").
async function reusedBy(url,owners,linear){
 const own=new Set(owners.map(t=>t.identifier));
 const exact=new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?!\\d)');
 const found=(await linear(`query($url:String!){issues(first:50,filter:{team:{key:{eq:"IYEN"}},state:{type:{nin:["completed","canceled"]}},description:{contains:$url}}){pageInfo{hasNextPage} nodes{identifier description}}}`,{url})).issues;
 if(found.pageInfo.hasNextPage)throw new Error('linear_lookup_incomplete: '+url);
 if(found.nodes.some(t=>!own.has(t.identifier)&&exact.test(t.description??'')))return true;
 for(const ticket of owners.filter(canceled)){
  for(const comment of await all(linear,COMMENTS,'comments',ticket.identifier)){
   for(const line of comment.body.split('\n').filter(l=>l.includes('이어'))){
    for(const [key] of line.matchAll(/IYEN-\d+/g)){
     if(own.has(key))continue;
     const next=(await linear('query($id:String!){issue(id:$id){state{name}}}',{id:key})).issue;
     if(!finished(next))return true;
    }
   }
  }
 }
 return false;
}

// "남은 일:" on a ticket that is not canceled: in its description, or in a comment written after the work arrived.
async function hasWorkLeft(ticket,since,linear){
 if(canceled(ticket))return false;
 if(workLeft(ticket.description))return true;
 const after=since||Date.parse(ticket.completedAt??0)||0;
 return (await all(linear,COMMENTS,'comments',ticket.identifier)).some(c=>Date.parse(c.createdAt)>after&&workLeft(c.body));
}

// What one open issue is, or null when it stays open.
async function judgeIssue(issue,owners,{github,linear}){
 const open=owners.filter(t=>!finished(t)),done=owners.filter(finished);
 // Another unfinished ticket uses it.
 if(done.length&&open.length||open.length>1)return null;
 const pulls=await linkedWork({attachments:{nodes:[{url:issue.url}]}},github);
 const merged=pulls.filter(p=>p.state==='MERGED');
 let last=0,arrived=merged.length>0&&!pulls.some(p=>p.state==='OPEN');
 for(const pull of merged){
  const at=await landed(pull,github);
  if(at===null)arrived=false;else last=Math.max(last,at);
 }
 if(!done.length&&!arrived)return null;
 if(await reusedBy(issue.url,owners,linear))return null;
 for(const ticket of owners)if(await hasWorkLeft(ticket,last,linear))return null;
 // Sent back to fix a missing requirement: the fix has not arrived yet. Canceled tickets are never in this state.
 for(const ticket of open)if(last<=sentBack(await all(linear,HISTORY,'history',ticket.identifier)))return null;
 const dropped=pulls.filter(p=>p.state==='CLOSED');
 const reason=done.length?`끝난 티켓 ${label(done)}의 열린 이슈`
  :'연결 PR이 모두 병합된 열린 이슈'+(dropped.length?' (병합 없이 닫힌 PR 있음, 대체·폐기 기록 확인)':'');
 return {reason,evidence:[...done.map(t=>t.url),...[...merged,...dropped].map(p=>p.url)]};
}

export async function closeTargets({repos=cleanupRepos(),github=ghGraphql,linear=readGql,items}={}){
 const {issues,pulls,failures}=items??await openItems(repos,github);
 const targets=[],add=(item,found)=>targets.push({url:item.url,repo:item.repo,...found});
 const marked=new Set(pulls.filter(p=>p.title.includes('닫을 예정')).map(p=>p.url));
 for(const pull of pulls.filter(p=>marked.has(p.url)))add(pull,{reason:"제목에 '닫을 예정'이 적힌 테스트 PR",evidence:[pull.url]});
 let byUrl;
 try{
  byUrl=await ticketsByUrl([...new Set([...issues.map(i=>i.url),...pulls.flatMap(linkedUrls)])],linear);
 }catch(e){return {targets,failures:[...failures,{what:'Linear',error:e.message}]};}
 for(const issue of issues){
  try{const found=await judgeIssue(issue,unique(byUrl.get(issue.url)),{github,linear});if(found)add(issue,found);}
  catch(e){failures.push({what:issue.url,error:e.message});}
 }
 for(const pull of pulls.filter(p=>!marked.has(p.url))){
  const owners=unique(linkedUrls(pull).flatMap(u=>byUrl.get(u)??[]));
  if(!owners.some(canceled)||!owners.every(finished))continue;
  try{
   // "남은 일:" on any ticket that is not canceled keeps it: nothing arrived here to date the comments from.
   let left=false;
   for(const ticket of owners)left||=await hasWorkLeft(ticket,1,linear);
   if(left)continue;
   if(!await reusedBy(pull.url,owners,linear))add(pull,{reason:`취소한 티켓 ${label(owners.filter(canceled))}의 열린 PR`,evidence:owners.map(t=>t.url)});
  }catch(e){failures.push({what:pull.url,error:e.message});}
 }
 return {targets,failures};
}
