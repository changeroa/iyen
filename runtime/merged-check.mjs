// Finds an In Progress ticket whose linked pull requests are all merged, so it should have moved to 검수, even
// while its GitHub issue is still open: whoever forgets the move may forget to close the issue too (IYEN-430)
// (first IYEN-308, the "감시" 15 min rule in agent-team policies/iyen-operations.md). It only reads; it moves nothing.
// A failed read throws, so no caller takes it for "nothing to move".
import {existsSync,readFileSync} from 'node:fs';
import {run} from './slack-common.mjs';
import {everyPage,readGql} from './linear-decisions.mjs';

const BREW_GH='/opt/homebrew/bin/gh';   // launchd's PATH has no Homebrew.
// Repositories the default account cannot see are read as the account named in cleanup-repos.json (IYEN-443). The
// token goes only into that one gh process.
export async function ghEnv(repo,exec=run){
 const account=JSON.parse(readFileSync(new URL('./cleanup-repos.json',import.meta.url),'utf8')).readAs?.[repo];
 if(!account)return {};
 const {code,out}=await exec([existsSync(BREW_GH)?BREW_GH:'gh','auth','token','--user',account]);
 if(code!==0||!out.trim())throw new Error('github_account_unavailable: '+account);
 return {GH_TOKEN:out.trim()};
}
export async function ghGraphql(query,variables){
 const args=Object.entries(variables).filter(([,v])=>v!=null).flatMap(([k,v])=>[typeof v==='number'?'-F':'-f',`${k}=${v}`]);
 const {code,out,err}=await run([existsSync(BREW_GH)?BREW_GH:'gh','api','graphql','-f','query='+query,...args],await ghEnv(`${variables.owner}/${variables.name}`));
 if(code!==0)throw new Error('github_lookup_failed: '+err.trim().split('\n')[0].slice(0,120));
 return JSON.parse(out).data;
}

const PR='url state mergedAt baseRefName headRefName body repository{nameWithOwner defaultBranchRef{name}}';
const ISSUE=`query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){
 closedByPullRequestsReferences(first:100,includeClosedPrs:true){pageInfo{hasNextPage} nodes{${PR}}}
 timelineItems(first:100,after:$after,itemTypes:[CROSS_REFERENCED_EVENT]){pageInfo{hasNextPage endCursor} nodes{... on CrossReferencedEvent{source{... on PullRequest{${PR}}}}}}}}}`;
const PULL=`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${PR}
 closingIssuesReferences(first:20){nodes{url}}}}}`;
const LANDED=`query($owner:String!,$name:String!,$head:String!){repository(owner:$owner,name:$name){
 pullRequests(states:MERGED,headRefName:$head,first:50){nodes{mergedAt baseRefName headRefName}}}}`;

const GITHUB=/^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(issues|pull)\/(\d+)/;
const githubLinks=ticket=>(ticket.attachments?.nodes??[]).map(a=>GITHUB.exec(a.url??'')).filter(Boolean)
 .map(([,owner,name,kind,number])=>({owner,name,kind,number:Number(number)}));
export const hasGithubLink=ticket=>githubLinks(ticket).length>0;

const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
// The pull request body names the issue by its URL or as owner/repo#n.
function names(body,{owner,name,number}){
 const repo=escape(`${owner}/${name}`);
 return new RegExp(`(https://github\\.com/${repo}/issues/|(?<![\\w./-])${repo}#)${number}(?!\\d)`,'i').test(body??'');
}

export async function linkedWork(ticket,github){
 const links=githubLinks(ticket),issues=new Map(),pulls=new Map();
 const key=({owner,name,number})=>`${owner}/${name}#${number}`.toLowerCase();
 const addIssue=i=>issues.set(key(i),i);
 const addPull=p=>pulls.set(p.url,p);
 for(const link of links.filter(l=>l.kind==='issues'))addIssue(link);
 const fromPulls=!issues.size;
 for(const {owner,name,number} of links.filter(l=>l.kind==='pull')){
  const pull=(await github(PULL,{owner,name,number})).repository?.pullRequest;
  if(!pull)throw new Error(`github_lookup_failed: no pull request ${owner}/${name}#${number}`);
  addPull(pull);
  if(fromPulls)for(const {url} of pull.closingIssuesReferences.nodes){
   const [,o,n,,num]=GITHUB.exec(url);addIssue({owner:o,name:n,number:Number(num)});
  }
 }
 for(const link of issues.values()){
  let after=null;
  do{
   const issue=(await github(ISSUE,{owner:link.owner,name:link.name,number:link.number,after})).repository?.issue;
   if(!issue)throw new Error(`github_lookup_failed: no issue ${key(link)}`);
   if(issue.closedByPullRequestsReferences.pageInfo.hasNextPage)throw new Error('github_lookup_incomplete: '+key(link));
   if(!after)issue.closedByPullRequestsReferences.nodes.forEach(addPull);
   for(const {source} of issue.timelineItems.nodes)if(source?.url&&names(source.body,link))addPull(source);
   after=issue.timelineItems.pageInfo.hasNextPage?issue.timelineItems.pageInfo.endCursor:null;
  }while(after);
 }
 return [...pulls.values()];
}

// When a merged pull request reached the default branch: its own merge, or the later merge of the branch it went into.
// null: it is still only on a working branch.
export async function landed(pull,github,seen=new Set()){
 const main=pull.repository.defaultBranchRef.name;
 if(pull.baseRefName===main)return Date.parse(pull.mergedAt);
 if(seen.has(pull.baseRefName))return null;
 seen.add(pull.baseRefName);
 const [owner,name]=pull.repository.nameWithOwner.split('/');
 const next=(await github(LANDED,{owner,name,head:pull.baseRefName})).repository.pullRequests.nodes;
 for(const up of next){
  if(Date.parse(up.mergedAt)<Date.parse(pull.mergedAt))continue;
  const at=await landed({...up,repository:pull.repository},github,new Set(seen));
  if(at!==null)return at;
 }
 return null;
}

export const HISTORY=`query($id:String!,$after:String){issue(id:$id){history(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{createdAt fromState{name} toState{name}}}}}`;
export const COMMENTS=`query($id:String!,$after:String){issue(id:$id){comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{body createdAt}}}}`;
export async function all(linear,query,field,id){
 const list=async after=>(await linear(query,{id,after})).issue[field];
 return everyPage(await list(),list,`${field} ${id}`);
}

const FINISHED=new Set(['검수','Done']);
// The last time the ticket was sent back from 검수 or Done, or 0.
export const sentBack=history=>Math.max(0,...history
 .filter(h=>FINISHED.has(h.fromState?.name)&&h.toState&&!FINISHED.has(h.toState.name)&&h.toState.name!=='Canceled')
 .map(h=>Date.parse(h.createdAt)));

export function workLeft(text){
 return (text??'').split(/\r?\n/).some(line=>{
  const m=/^\s*(?:(?:[-*+]|\d+\.)\s+)?(?:\*\*)?남은 일(?:\*\*)?\s*:(.*)$/.exec(line);
  return m!==null&&!/^[\s*]*없음[\s.*]*$/.test(m[1]);
 });
}

// True when the ticket should have moved to 검수.
export async function readyForReview(ticket,{github=ghGraphql,linear=readGql}={}){
 const pulls=await linkedWork(ticket,github);
 if(pulls.some(p=>p.state==='OPEN'))return false;
 const arrivals=[];
 for(const pull of pulls.filter(p=>p.state==='MERGED')){
  const at=await landed(pull,github);
  if(at===null)return false;
  arrivals.push(at);
 }
 if(!arrivals.length)return false;
 const last=Math.max(...arrivals);
 if(workLeft(ticket.description))return false;
 if(last<=sentBack(await all(linear,HISTORY,'history',ticket.identifier)))return false;
 const comments=await all(linear,COMMENTS,'comments',ticket.identifier);
 return !comments.some(c=>Date.parse(c.createdAt)>last&&workLeft(c.body));
}
