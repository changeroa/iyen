// The PR copy and the verdicts (IYEN-353, criterion 10): the real `work` command and workd, a stand-in `gh`.
// The parts that need PostgreSQL 18 (WORK_DB_PG) are skipped without it.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {after, before, test} from 'node:test';
import {database, machine, PG, until} from '../work/fixtures.mjs';
import {checked, maker} from './github-sync.mjs';
import {choose} from './gate.mjs';

const repo = join(import.meta.dirname, '../..');
const skip = PG ? false : 'WORK_DB_PG is not set';
const A = 'a'.repeat(40), B = 'b'.repeat(40), MERGED = 'd'.repeat(40);
const run = (name, conclusion, more = {}) => ({workflowName: 'ci', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt: '2026-01-01T00:00:00Z', ...more});

test('the checks of a commit', () => {
  assert.equal(checked([]), null);
  assert.equal(checked([run('a', 'SUCCESS'), run('b', 'SKIPPED')]), 'success');
  assert.equal(checked([run('a', 'SUCCESS'), run('b')]), 'pending');
  assert.equal(checked([run('a', 'FAILURE'), run('b')]), 'failure');
  assert.equal(checked([{context: 'deploy', state: 'PENDING'}]), 'pending');
  assert.equal(checked([run('a', 'CANCELLED'), run('a', 'SUCCESS', {startedAt: '2026-01-01T00:01:00Z'})]), 'failure', 'ambiguous same-name checks stay conservative');
});

test('who made a pull request', () => {
  assert.equal(maker({headRefName: 'role-agents/IYEN-1-x'}), 'dev');
  assert.equal(maker({headRefName: 'policy/iyen-x'}), 'iyen');
  assert.equal(maker({headRefName: 'role-agents/x', body: 'IYEN-1\nMade-by: design\n'}), 'design');
  assert.equal(maker({headRefName: 'fix/x'}), undefined);
});

test('another config file cannot be looser than the one of this account', t => {
  const m = machine(t, {node: 'x'}), own = join(m.dir, 'gate.json'), other = join(m.home, 'other.json');
  writeFileSync(other, '{"mode":"off"}');
  assert.deepEqual(choose(own, other), {file: other, locked: false});
  writeFileSync(own, '{"mode":"on"}');
  assert.deepEqual(choose(own, other), {file: own, locked: true});
  writeFileSync(own, '{"mode":"shadow"}');
  assert.deepEqual(choose(own, other), {file: own, locked: false});
  writeFileSync(other, '{"mode":"on"}');
  assert.deepEqual(choose(own, other), {file: other, locked: false});
});

let db;
before(() => {
  if (!PG) return;
  db = database();
  db.sql(`SET search_path = work; CREATE ROLE sync_node LOGIN IN ROLE work_node; INSERT INTO node (node_id, db_role) VALUES ('sync', 'sync_node');
    INSERT INTO actor VALUES ('plan', 'role_bot', 'sync', 'iyen');
    INSERT INTO node_actor VALUES ('sync', 'ops'), ('sync', 'dev'), ('sync', 'plan'), ('sync', 'iyen');
    INSERT INTO repo_policy (repo, required) VALUES ('example/app', '{review}');`);
});
after(() => db?.stop());

/** A machine with a workd of its own and a stand-in `gh` that answers from one file the test writes. */
async function start(t, {node = 'sync', user = 'sync_node'} = {}) {
  const m = machine(t, {db: db.config(user), node, actor: 'ops'}), bin = join(m.home, 'bin'), state = join(m.home, 'github.json');
  mkdirSync(bin);
  // A stand-in gh that answers from one file the test writes.
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
    const s = JSON.parse(require('fs').readFileSync('${state}', 'utf8')), a = process.argv.slice(2);
    const out = v => console.log(JSON.stringify(v));
    if (a[0] === 'pr' && a[1] === 'list') out(s.open);
    else if (a[0] === 'pr' && a[1] === 'merge') { const p=s.view[a[2]]; s.view[a[2]]={...p,state:'MERGED',mergeCommit:{oid:'${MERGED}'}}; require('fs').writeFileSync('${state}',JSON.stringify(s)); out({merged:true}); }
    else if (a[0] === 'pr') out(s.view[a[2]] ?? {state: 'OPEN'});
    else if (a[1].includes('/actions/runs')) { const pages = [{workflow_runs: s.runObjects ?? (s.runs ? [{id:1,workflow_id:1,run_number:1,run_attempt:1,head_sha:s.open[0].headRefOid,head_branch:'fix/x',event:'pull_request',status:'queued'}] : s.open.filter(p => p.statusCheckRollup.length).map(p => ({id:p.number,workflow_id:p.number,run_number:1,run_attempt:1,head_sha:p.headRefOid,head_branch:'fix/x',event:'pull_request',status:'completed',conclusion:'success'})).filter(r => a[1].includes(r.head_sha)))}]; pages[0].total_count=pages[0].workflow_runs.length; out(pages); }
    else out({commit: {message: s.message ?? 'x'}});\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const env = {...process.env, HOME: m.home, WORK_DIR: m.dir, HC_TERMINAL_ID: '', IYEN_PRIVATE_DIR: join(repo, 'private.example'), PATH: [bin, process.env.PATH].join(delimiter)};
  delete env.WORK_BIN;
  const workd = spawn(process.execPath, [join(repo, 'runtime/work/workd.mjs')], {env, stdio: ['ignore', 'ignore', 'inherit']});
  t.after(() => workd.kill('SIGKILL'));
  await until(() => existsSync(join(m.dir, 'workd.sock')), 'workd up');
  const sh = (command, args) => new Promise(resolve => {
    const child = spawn(command, args, {env});
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    child.on('close', status => resolve({status, out}));
  });
  return {sh, state, dir: m.dir};
}

test('what GitHub shows becomes what the gate answers from', {skip}, async t => {
  const {sh, state} = await start(t);
  const github = (open, more = {}) => writeFileSync(state, JSON.stringify({open, view: {}, ...more}));
  const sync = async () => { const r = await sh(process.execPath, [join(repo, 'runtime/work-gate/github-sync.mjs'), '--repo', 'example/app']); assert.equal(r.status, 0, r.out); return r.out; };
  const gate = async (n, sha) => JSON.parse((await sh(join(repo, 'bin/work'), ['gate', `example/app#${n}`, sha])).out).blockers;
  const verdict = async (n, sha, actor, result = 'pass') => JSON.parse((await sh(join(repo, 'bin/work'), ['verdict', result, `example/app#${n}`, sha, '--ref', 'slack:C1/1.2', '--actor', actor])).out);
  const pr = (number, headRefName, headRefOid, statusCheckRollup) => ({number, headRefName, headRefOid, body: 'IYEN-1\n', baseRefName:'main', baseRefOid:A, mergeable: 'MERGEABLE', statusCheckRollup});

  // A role bot's pull request and a lane's one, as GitHub lists them.
  github([pr(1, 'role-agents/IYEN-1-x', A, [run('t', 'SUCCESS')]), pr(2, 'fix/lane', A, [run('t', 'FAILURE')])]);
  // Written before the database knows who made it: taken, but not counted.
  assert.equal((await verdict(1, A, 'dev')).result, 'applied');
  await sync();
  assert.deepEqual(await gate(1, A), ['missing:review']);
  assert.deepEqual(await gate(2, A), ['ci:failure', 'missing:review']);
  assert.match((await verdict(1, A, 'dev')).result, /^conflict:self_verdict/, 'the maker of the pull request');
  assert.deepEqual(await gate(1, A), ['missing:review']);
  assert.equal((await verdict(1, A, 'plan')).result, 'applied');
  assert.deepEqual(await gate(1, A), []);
  assert.equal((await verdict(2, A, 'iyen')).result, 'applied');
  assert.deepEqual(await gate(2, A), ['ci:failure']);
  assert.deepEqual(await gate(1, B), [`head_moved:${A}`]);
  assert.match(await sync(), /"wrote":0/, 'nothing changed, nothing written');

  // No check at all stays pending regardless of elapsed time; independent scoped acknowledgement permits docs-only PRs.
  github([pr(3, 'fix/docs', B, [])]);
  await sync();
  assert.equal((await verdict(3, B, 'plan')).result, 'applied');
  assert.deepEqual(await gate(3, B), ['ci:pending']);
  await sync();
  assert.deepEqual(await gate(3, B), ['ci:pending']);
  db.sql(`UPDATE work.change SET head_at = head_at - interval '11 min' WHERE change_id = 'pr:example/app#3'`);
  for (const waiting of [{runs: 1}, {message: 'docs [skip ci]'}]) {
    github([pr(3, 'fix/docs', B, [])], waiting);
    await sync();
    assert.deepEqual(await gate(3, B), ['ci:pending'], JSON.stringify(waiting));
  }
  github([{...pr(3, 'fix/docs', B, []), mergeable: 'CONFLICTING'}]);
  await sync();
  assert.deepEqual(await gate(3, B), ['ci:pending']);
  // #1 and #2 are no longer listed: one was merged and one closed elsewhere.
  github([pr(3, 'fix/docs', B, [])], {view: {1: {state: 'MERGED', mergeCommit: {oid: MERGED}}, 2: {state: 'CLOSED'}}});
  db.sql(`UPDATE work.change SET head_at = head_at - interval '11 min', closed_at = NULL, merged_at = NULL WHERE change_id IN ('pr:example/app#1','pr:example/app#2','pr:example/app#3')`);
  await sync();
  assert.deepEqual(await gate(3, B), ['ci:pending']);
  db.sql(`UPDATE work.change SET author='dev' WHERE change_id='pr:example/app#3'`);
  assert.equal(JSON.parse((await sh(join(repo, 'bin/work'), ['record','change.verdict','pr:example/app#3','--body',JSON.stringify({head_sha:B,gate:`no-ci:main:${A}`,result:'pass',ref:'reviewed workflow filters and changed paths'}),'--actor','plan'])).out).result, 'applied');
  await sync();
  assert.deepEqual(await gate(3, B), []);
  assert.deepEqual(await gate(1, A), ['already_merged']);
  assert.deepEqual(await gate(2, A), ['closed', 'ci:failure']);
});

test('the last deploy is the one the database took last, whatever the clock of the machine said', {skip}, async t => {
  db.sql(`INSERT INTO work.deploy_target VALUES ('deploy:clock', 'example/app')`);
  let seq = 1000;
  const send = (kind, subject, body, at) => db.sql(`SELECT work.sync('sync', $J$${JSON.stringify([{seq: ++seq, key: `clock:${seq}`, kind, subject, actor: 'iyen', at, body}])}$J$)`);
  const deploy = (sha, at) => {
    send('effect.intended', `eff:deploy:clock:${sha}`, {kind: 'deploy', target: 'deploy:clock'}, at);
    send('effect.settled', `eff:deploy:clock:${sha}`, {result: 'confirmed', ref: 'x'}, at);
  };
  deploy(A, '2026-01-01T00:10:00Z');
  deploy(B, '2026-01-01T00:05:00Z'); // five minutes slow
  const {sh} = await start(t);
  assert.equal(JSON.parse((await sh(join(repo, 'bin/work'), ['deployed', 'deploy:clock'])).out).sha, B);
});


test('repository no-CI policy is shared by sync and actual guarded merges without bypassing visible CI', {skip}, async t => {
  db.sql(`CREATE ROLE policy_node LOGIN IN ROLE work_node; INSERT INTO work.node(node_id,db_role) VALUES ('policy-node','policy_node'); INSERT INTO work.node_actor VALUES ('policy-node','ops'),('policy-node','plan')`);
  const {sh, state, dir} = await start(t,{node:'policy-node',user:'policy_node'}), name = 'example/policy';
  writeFileSync(join(dir,'gate.json'), JSON.stringify({mode:'on',waitMs:5}));
  db.sql(`INSERT INTO work.repo_policy(repo,required,ci_required) VALUES ('${name}','{review}',false)`);
  const run = {id:97,workflow_id:97,run_number:1,run_attempt:1,head_sha:B,head_branch:'fix/docs',event:'pull_request',status:'completed',conclusion:'success'};
  const cases = [
    {name:'false policy permits no checks/runs',required:false,checks:[],runs:[],ci:'none',code:0},
    {name:'true policy still requires scoped acknowledgement',required:true,checks:[],runs:[],ci:'pending',code:75,cached:true},
    {name:'true policy accepts independent scoped acknowledgement',required:true,ack:true,checks:[],runs:[],ci:'none',code:0},
    {name:'false policy cannot skip queued workflow',required:false,checks:[],runs:[{...run,status:'queued',conclusion:null}],ci:'pending',code:75},
    {name:'false policy cannot skip failed workflow',required:false,checks:[],runs:[{...run,conclusion:'failure'}],ci:'failure',code:75},
    {name:'false policy cannot skip pending status context',required:false,checks:[{context:'external',state:'PENDING'}],runs:[],ci:'pending',code:75},
    {name:'false policy cannot skip failed status context',required:false,checks:[{context:'external',state:'FAILURE'}],runs:[],ci:'failure',code:75},
    {name:'false policy cannot grant none to unmergeable PR',required:false,checks:[],runs:[],ci:'pending',code:75,mergeable:'CONFLICTING'},
  ];
  for (const [i, c] of cases.entries()) await t.test(c.name, async () => {
    const n=97+i, key=`pr:${name}#${n}`;
    db.sql(`UPDATE work.repo_policy SET ci_required=${c.required} WHERE repo='${name}'`);
    const pr={number:n,state:'OPEN',headRefName:'fix/docs',headRefOid:B,baseRefName:'main',baseRefOid:A,body:'Made-by: dev',mergeable:c.mergeable ?? 'MERGEABLE',statusCheckRollup:c.checks};
    writeFileSync(state,JSON.stringify({open:[pr],view:{[n]:pr},runObjects:c.runs}));
    const sync=() => sh(process.execPath,[join(repo,'runtime/work-gate/github-sync.mjs'),'--repo',name]);
    let synced=await sync(); assert.equal(synced.status,0,synced.out);
    const verdict=await sh(join(repo,'bin/work'),['verdict','pass',`${name}#${n}`,B,'--actor','plan','--ref','independent review']);
    assert.equal(verdict.status,0,verdict.out);
    if(c.ack) {
      const ack=await sh(join(repo,'bin/work'),['record','change.verdict',key,'--actor','plan','--body',JSON.stringify({head_sha:B,gate:`no-ci:main:${A}`,result:'pass',ref:'reviewed path filters'})]);
      assert.equal(ack.status,0,ack.out);
      synced=await sync(); assert.equal(synced.status,0,synced.out);
    }
    assert.equal(db.sql(`SELECT ci FROM work.change WHERE change_id='${key}'`),c.ci,'sync observes policy/evidence');
    if(c.cached) db.sql(`UPDATE work.change SET ci='success' WHERE change_id='${key}'`);
    const result=await sh('/bin/bash',[join(repo,'bin/guarded-gh'),'pr','merge',String(n),'--repo',name,'--match-head-commit',B]);
    assert.equal(result.status,c.code,result.out);
    const github=JSON.parse(readFileSync(state,'utf8'));
    assert.equal(github.view[n].state,c.code===0?'MERGED':'OPEN','actual guarded path enforces the same policy');
  });
});
