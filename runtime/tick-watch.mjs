// A tick that never ends stops every later one, and the process stays alive, so nothing restarts it. The limit is kept by a
// thread of its own: a synchronous call that does not return blocks the timers of the main thread. Past the limit it writes
// the stage and kills the process, and launchd starts it again.
import {AsyncLocalStorage,createHook} from 'node:async_hooks';
import {Worker} from 'node:worker_threads';

export const TICK_LIMIT_MS=60000;
const STAGES=['wait','start','inbox','state_write','watch_log','wakes','db','lead_state','deliver','alert'];
export const noWatch={begin(){},end(){},run:(_stage,fn)=>fn(),side:(_stage,fn)=>fn()};

// The log line is written to the descriptor itself: console in a worker goes through the main thread.
const source=`
const {workerData:{buffer,limitMs,stages}}=require('node:worker_threads');
const {writeSync}=require('node:fs');
const state=new BigInt64Array(buffer);
setInterval(()=>{
 const elapsed=Number(process.hrtime.bigint()/1000000n-Atomics.load(state,0));
 if(elapsed<limitMs)return;
 try{writeSync(2,'tick_stalled '+JSON.stringify({at:new Date().toISOString(),stage:stages[Number(Atomics.load(state,1))],elapsedMs:elapsed})+'\\n');}
 finally{process.kill(process.pid,'SIGKILL');}
},Math.min(500,Math.ceil(limitMs/10)));
`;

export function createTickWatch({limitMs=TICK_LIMIT_MS}={}){
 const buffer=new SharedArrayBuffer(16),state=new BigInt64Array(buffer);
 let stage='start';
 // Work left aside goes on between and during the ticks. Whatever of it runs, also after it has waited, is under its own
 // name; in between the stage is the tick's again, which is where a call that never answers is found.
 const context=new AsyncLocalStorage();
 const show=name=>Atomics.store(state,1,BigInt(STAGES.indexOf(name)));
 const enter=name=>{stage=name;show(name);};
 const hook=createHook({before:()=>show(context.getStore()??stage),after:()=>show(stage)}).enable();
 const restart=name=>{Atomics.store(state,0,process.hrtime.bigint()/1000000n);enter(name);};
 restart('start');
 // Not unref'd: a hang that holds no handle must still be named before the process ends.
 const worker=new Worker(source,{eval:true,workerData:{buffer,limitMs,stages:STAGES}});
 return {
  begin:()=>restart('inbox'),
  end:()=>restart('wait'),
  async run(name,fn){
   const before=stage;
   enter(name);
   try{return await fn();}finally{enter(before);}
  },
  /** For work the tick does not wait for: the stage covers it until it ends. */
  side(name,fn){
   return context.run(name,()=>{
    show(name);
    try{return fn();}finally{show(stage);}
   });
  },
  close:()=>{hook.disable();return worker.terminate();},
 };
}
