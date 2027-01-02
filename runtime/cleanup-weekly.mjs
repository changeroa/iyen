// Weekly cleanup candidates (IYEN-443): open issues and pull requests untouched for more than 14 days, and pull
// requests more than 30 commits behind their default branch. One inbox event for the lead; nothing is closed and
// nothing goes to the owner from here. launchd com.iyen.dori.cleanup-weekly, Mondays 09:30 KST.
// node cleanup-weekly.mjs [--dry-run]
import {appendFileSync,existsSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {cleanupRepos,closeTargets,openItems} from './close-check.mjs';
import {readGql} from './linear-decisions.mjs';
import {ghEnv,ghGraphql} from './merged-check.mjs';
import {enqueue} from './inbox.mjs';
import {atomic,config,run,selectedConfigPath} from './slack-common.mjs';

export const STALE_DAYS=14,BEHIND=30;
const GH='/opt/homebrew/bin/gh';   // launchd's PATH has no Homebrew.
export async function behindBy(pull){
 const {code,out,err}=await run([existsSync(GH)?GH:'gh','api',`repos/${pull.repo}/compare/${encodeURIComponent(pull.defaultBranch)}...${pull.headRefOid}`,'--jq','.behind_by'],await ghEnv(pull.repo));
 const n=Number(out.trim());
 if(code!==0||!out.trim()||!Number.isFinite(n))throw new Error('github_compare_failed: '+err.trim().split('\n')[0].slice(0,120));
 return n;
}

export async function candidates({repos=cleanupRepos(),github=ghGraphql,linear=readGql,compare=behindBy,now=Date.now()}={}){
 const items=await openItems(repos,github);
 // What is plainly finished is told by the 15 minute sweep, not here.
 const {targets,failures}=await closeTargets({items:{...items,failures:[...items.failures]},github,linear});
 const ending=new Set(targets.map(t=>t.url)),found=[];
 for(const item of [...items.issues,...items.pulls]){
  if(ending.has(item.url))continue;
  const why=[],days=Math.floor((now-Date.parse(item.updatedAt))/86400000);
  if(now-Date.parse(item.updatedAt)>STALE_DAYS*86400000)why.push(`${days}일 갱신 없음`);
  if(item.headRefOid){
   try{const n=await compare(item);if(n>BEHIND)why.push(`기본 브랜치보다 ${n}커밋 뒤`);}
   catch(e){failures.push({what:item.url,error:e.message});}
  }
  if(why.length)found.push({url:item.url,title:item.title,why:why.join(', ')});
 }
 return {found,failures};
}

const oneLine=s=>String(s).replace(/[\r\n]+/g,' ').replace(/</g,'‹').replace(/>/g,'›').slice(0,100);
export function eventText({found,failures}){
 if(!found.length&&!failures.length)return null;
 return ['[정리 후보] 주간 점검 (Slack 메시지가 아닌 점검 알림). 먼저 보고, 끝난 일이나 다른 PR로 대체된 것처럼 팀이 정할 수 있는 것은 근거 링크를 남기고 닫은 뒤 소유자께 알립니다. 소유자가 고르셔야 하는 것만 한 번에 여쭙고, 05:20~08:00에는 보내지 않습니다.',
  `후보 ${found.length}건`,
  ...found.map(f=>`- ${f.url} ${oneLine(f.title)} (${f.why})`),
  ...failures.map(f=>`- 조회 실패: ${f.what} (${oneLine(f.error)})`)].join('\n');
}

export async function weekly({dryRun=false,now=Date.now(),...readers}={}){
 const result=await candidates({now,...readers});
 const text=eventText(result);
 if(dryRun)return {...result,text,delivered:null};
 const cfg=await config();
 let delivered=null;
 if(text){
  delivered='cleanup-'+now;
  const entry={id:delivered,source:'dori-watch',owner:true,status:'pending',ts:String(now/1000),receivedAt:new Date(now).toISOString(),text};
  if(cfg.dispatch==='external')enqueue({...entry,source:'stall',config:selectedConfigPath()});else await atomic(cfg.stateDir+'/inbox/'+delivered+'.json',entry);
 }
 const log=join(cfg.stateDir,'cleanup-weekly.log');
 mkdirSync(dirname(log),{recursive:true});
 appendFileSync(log,`${new Date(now).toISOString()} 후보 ${result.found.length}건, 조회 실패 ${result.failures.length}건${result.failures.length?': '+result.failures.map(f=>f.what).join(', '):''}\n`);
 return {...result,text,delivered};
}

if(import.meta.main??process.argv[1]?.endsWith('cleanup-weekly.mjs')){
 const r=await weekly({dryRun:process.argv.includes('--dry-run')});
 console.log(r.text??'후보 0건');
 console.log(r.delivered?'DELIVERED '+r.delivered:'NO_DELIVERY');
}
