#!/usr/bin/env node
// Connects this Dori (이연) session to DUI with the session-first registration flow (dui.iyen.dev /api/v1/register).
// The script makes the token secret itself and sends only its SHA-256; after the owner approves the card on /v2 it
// composes dui_<id>_<secret> and saves it to ~/.dori/secrets/dui-iyen.token (0600). Nothing secret is printed.
//   node dui-connect.mjs            request (or resume) registration and wait up to 30 minutes for approval
//   node dui-connect.mjs status     print the request state without waiting
import {iyenHome} from './home.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';

const HOME=homedir();
const BASE=process.env.DUI_URL??'https://dui.iyen.dev';
const SERVICE=join(iyenHome(), 'secrets/dui-ingest-service-token.json');
const TOKEN=join(iyenHome(), 'secrets/dui-iyen.token');
const PENDING=join(iyenHome(), 'secrets/dui-iyen.pending.json');
const INSTALL=join(iyenHome(), 'state/dui-connect/install-id');
const AGENT={name:'이연',role:'리드 · 회장님이 봐야 할 결정·검수·막힘·완료',id:'iyen',client:{name:'omo',version:'dori-lead'}};
const WAIT_MS=30*60_000, POLL_MS=5_000;

const sha=v=>createHash('sha256').update(v).digest('hex');
const save=async(path,data)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,data,{mode:0o600});};
const read=path=>readFile(path,'utf8').catch(()=>null);

async function call(path,body) {
  const tok=JSON.parse(await readFile(SERVICE,'utf8'));
  const res=await fetch(BASE+path,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
    headers:{'content-type':'application/json','user-agent':'dori-dui-connect/1','CF-Access-Client-Id':tok.clientId,'CF-Access-Client-Secret':tok.clientSecret}});
  const data=await res.json().catch(()=>({}));
  if (res.status>=500||res.status===401||res.status===422) throw new Error(`${path} ${res.status} ${data.error?.code??''}`);
  return data;
}

async function main() {
  if (await read(TOKEN)) return console.log('already connected: token file exists');
  let install=(await read(INSTALL))?.trim();
  if (!install) {install=randomBytes(16).toString('hex');await save(INSTALL,install);}
  const fingerprint=sha(`${install}\n${AGENT.client.name}\n${join(HOME,'.dori/workspace')}`);
  let pending=JSON.parse(await read(PENDING)??'null');
  if (!pending) {pending={secret:randomBytes(32).toString('hex')};await save(PENDING,JSON.stringify(pending));}

  let req=pending.id&&process.argv[2]==='status'?await call(`/api/v1/register/${pending.id}`):null;
  if (!req||req.state==='expired') req=await call('/api/v1/register',{...AGENT,fingerprint,secret_hash:sha(pending.secret)});
  if (req.id!==pending.id) await save(PENDING,JSON.stringify({...pending,id:req.id}));
  console.log(`request ${req.id} ${req.state} kind=${req.kind}`);
  if (process.argv[2]==='status') return;

  const until=Date.now()+WAIT_MS;
  while (req.state==='pending' && Date.now()<until) {
    await new Promise(r=>setTimeout(r,POLL_MS));
    req=await call(`/api/v1/register/${req.id}`).catch(e=>(console.error(`poll failed: ${e.message}`),req));
  }
  if (req.state!=='approved') return console.log(`not approved: ${req.state}`),process.exitCode=2;
  await save(TOKEN,`dui_${req.tokenId}_${pending.secret}\n`);
  await rm(PENDING,{force:true});
  console.log(`approved: ${req.owner} token saved to ${TOKEN}`);
}
await main();
