// Watch server side: the only command the lead machine's SSH key may run. Reads one epoch-second time from standard
// input and keeps it.
import {pathToFileURL} from 'node:url';
import {lastSeenFile,save,stateDir} from './store.mjs';

// Ten digits hold every second until 2286; a time in milliseconds is longer and is refused.
export function parseSeen(text,nowSeconds){
 if(!/^\d{1,10}\n?$/.test(text))throw new Error('invalid_time');
 return Math.min(Number(text),nowSeconds);
}

async function main(){
 setTimeout(()=>{console.error('input_timeout');process.exit(1);},10000).unref();
 let text='';
 for await(const chunk of process.stdin.setEncoding('utf8')){
  text+=chunk;
  if(text.length>64)throw new Error('invalid_time');
 }
 await save(lastSeenFile(stateDir),parseSeen(text,Math.floor(Date.now()/1000))+'\n');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 await main().catch(e=>{console.error(e.message);process.exit(1);});
}
