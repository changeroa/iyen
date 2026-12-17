#!/Users/iyen/.bun/bin/bun
import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2);
if(args.includes('--no-tools')){
 console.log('DORI_MODEL_OK');
}else{
 appendFileSync(process.env.DORI_TEST_CALLS,JSON.stringify(args)+'\n');
 console.log(process.env.DORI_TEST_FAILURE?'PARTIAL_WORK_MARKER':'NO_REPLY');
 if(process.env.DORI_TEST_FAILURE){
  console.error("You've hit your weekly limit · resets Oct 24 at 3am (Asia/Seoul)");
  process.exitCode=1;
 }
}
