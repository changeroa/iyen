// Names the files of the lead's running runtime/ that main does not hold in the same form (IYEN-348). It only reads
// and tells: nothing on either side is changed and no deploy is stopped. Files that exist only in the repository are
// not listed, since not every one is installed on this machine.
import {iyenHome} from '../../runtime/home.mjs';
import {execFileSync} from 'node:child_process';
import {existsSync,readdirSync,readFileSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,relative} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

// Private by decision: the running LEAD.md has sections the public repository leaves out, so a change in it is not
// seen here. The two documents exist only on the machine.
// Drop WORKER-SETUP.md from this list once IYEN-321 puts it in the repository.
export const SKIP=new Set(['LEAD.md','VIDEO-PREUPLOAD.md','WORKER-SETUP.md']);
// Every other file counts, whatever its extension. Left out are installed packages, what editing leaves behind and
// what a run writes (logs, the last synced commit).
const checked=name=>!name.startsWith('._')&&name!=='.DS_Store'&&!/\.(bak|orig$|before-)/.test(name)&&!name.endsWith('.log')&&name!=='last-sha';

export function drift(live,repo){
 const out=[];
 const walk=dir=>{
  for(const entry of readdirSync(dir,{withFileTypes:true})){
   if(entry.name==='node_modules')continue;
   const path=join(dir,entry.name);
   if(entry.isDirectory()){walk(path);continue;}
   const name=relative(live,path);
   if(SKIP.has(name)||!checked(entry.name))continue;
   const other=join(repo,name);
   if(!existsSync(other)||!readFileSync(path).equals(readFileSync(other)))out.push(name);
  }
 };
 walk(live);
 return out.sort();
}

export const report=names=>names.length?`*맥미니 runtime/이 저장소 main과 달라요* (${names.length}개)\n${names.map(n=>'• '+n).join('\n')}`:'NO_REPLY';

function main(){
 const root=iyenHome(),clone=join(root,'state/runtime-drift-repo');
 const git=(...args)=>execFileSync('git',args,{stdio:['ignore','pipe','inherit'],timeout:120000});
 if(!existsSync(join(clone,'.git')))git('clone','--depth','1','--branch','main','https://github.com/changeroa/iyen.git',clone);
 git('-C',clone,'fetch','--depth','1','origin','main');
 git('-C',clone,'checkout','--quiet','--force','FETCH_HEAD');
 console.log(report(drift(fileURLToPath(new URL('../../runtime',import.meta.url)),join(clone,'runtime'))));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href)main();
