// What the refutation review of the gate found (IYEN-353), each with the real `work` command and a workd per machine.
// Needs PostgreSQL 18 (WORK_DB_PG). Skipped without it.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {after, before, test} from 'node:test';
import {database, machine, PG, until} from '../work/fixtures.mjs';

const repo = join(import.meta.dirname, '../..');
const [ONE, TWO, THREE] = ['1', '2', '3'].map(n => n.repeat(40)), HEAD = 'c'.repeat(40);
const skip = PG ? false : 'WORK_DB_PG is not set';
let db, seq = 0, machines = 0;

const facts = (...events) => db.sql(`SET ROLE seed; SELECT work.sync('seed', $J$${JSON.stringify(events.map(([kind, subject, body, at]) =>
  ({seq: ++seq, key: `seed:${seq}`, kind, subject, actor: kind.startsWith('change.') && kind !== 'change.verdict' ? 'ops' : 'iyen', at: at ?? new Date().toISOString(), body})))}$J$)`);
before(() => {
  if (!PG) return;
  db = database();
  db.sql(`SET search_path = work; CREATE ROLE seed LOGIN IN ROLE work_node; INSERT INTO node (node_id, db_role) VALUES ('seed', 'seed');
    INSERT INTO node_actor VALUES ('seed', 'iyen'), ('seed', 'ops'); INSERT INTO repo_policy (repo, required) VALUES ('example/app', '{review}');`);
  facts(...[ONE, TWO, THREE].flatMap((sha, i) => [['change.seen', `pr:example/app#${i + 1}`, {repo: 'example/app', head_sha: HEAD, ci: 'success', ci_sha: HEAD}],
    ['change.merged', `pr:example/app#${i + 1}`, {sha}]]));
});
after(() => db?.stop());

/** A machine of its own with the gate on. `target` registers a deploy target nobody used yet. */
async function start(t) {
  const n = ++machines, node = `gate-${n}`, user = `gate_${n}`;
  db.sql(`SET search_path = work; CREATE ROLE ${user} LOGIN IN ROLE work_node; INSERT INTO node (node_id, db_role) VALUES ('${node}', '${user}'); INSERT INTO node_actor VALUES ('${node}', 'iyen')`);
  const m = machine(t, {db: db.config(user), node});
  mkdirSync(join(m.home, 'bin'));
  writeFileSync(join(m.dir, 'gate.json'), '{"mode":"on"}');
  const env = {...process.env, HOME: m.home, WORK_DIR: m.dir, HC_TERMINAL_ID: '', IYEN_PRIVATE_DIR: join(repo, 'private.example'), PATH: [join(m.home, 'bin'), process.env.PATH].join(delimiter)};
  delete env.WORK_BIN;
  const workd = spawn(process.execPath, [join(repo, 'runtime/work/workd.mjs')], {env, stdio: 'ignore'});
  t.after(() => workd.kill('SIGKILL'));
  await until(() => existsSync(join(m.dir, 'workd.sock')), 'workd up');
  const run = (file, args, extra = {}) => new Promise(resolve => {
    const child = spawn('/bin/bash', [join(repo, file), ...args], {env: {...env, ...extra}});
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    child.on('close', status => resolve({status, out}));
  });
  const ran = join(m.home, 'ran');
  return {
    ...m, run, ran: () => existsSync(ran),
    gate: (args, extra) => run('bin/work-gate', args, extra),
    work: (...args) => run('bin/work', args),
    deploy: (target, sha, command = `echo x >> '${ran}'`, verify) => run('bin/work-gate', ['deploy', target, sha, ...(verify ? ['--verify', verify] : []), '--', 'bash', '-c', command]),
  };
}
const target = name => { db.sql(`INSERT INTO work.deploy_target VALUES ('deploy:${name}', 'example/app')`); return name; };
const effect = (name, sha) => db.sql(`SELECT coalesce(result, 'unknown') || ' ' || target FROM work.effect WHERE effect_id = 'eff:deploy:${name}:${sha}'`);
const free = name => db.sql(`UPDATE work.resource SET run_id = NULL, until = NULL WHERE resource_id = 'deploy:${name}'`);

test('critical 1: the commit the target has is not deployed again unless its check says it is not there', {skip}, async t => {
  const a = await start(t), b = await start(t), name = target('c1');
  assert.equal((await a.deploy(name, ONE, 'true', 'false')).status, 76); // looked up and not there, exit 0: unknown
  free(name);
  assert.equal((await a.gate(['settle', `eff:deploy:${name}:${ONE}`, '--confirmed', 'seen'])).status, 0);
  for (const on of [a, b]) {
    const again = await on.deploy(name, ONE);
    assert.equal(again.status, 75, again.out);
    assert.ok(!on.ran());
  }
  assert.equal((await b.deploy(name, ONE, undefined, 'false')).status, 76, 'the check says it is not there: it goes out');
  assert.ok(b.ran());
  // A commit nobody recorded, which the check finds already there.
  const found = await a.deploy(target('c1v'), ONE, undefined, 'true');
  assert.equal(found.status, 75, found.out);
  assert.ok(!a.ran());
});

test('critical 2: a deploy settled by hand is written under the target the check looks at', {skip}, async t => {
  const a = await start(t), b = await start(t), name = target('c2');
  const settled = await a.gate(['settle', `eff:deploy:${name}:${ONE}`, '--failed', 'it never ran']);
  assert.equal(settled.status, 0, settled.out);
  assert.equal(effect(name, ONE), `failed deploy:${name}`);
  assert.equal((await a.deploy(name, ONE, 'exit 1')).status, 76);
  free(name);
  const other = await b.deploy(name, TWO);
  assert.equal(other.status, 75, other.out);
  assert.ok(!b.ran());
});

test('high 1: refused twice within ten minutes stays a known failure', {skip}, async t => {
  const a = await start(t), name = target('h1'), missing = 'd'.repeat(40);
  for (let i = 0; i < 2; i++) {
    const refused = await a.deploy(name, missing);
    assert.equal(refused.status, 75, refused.out);
  }
  await until(() => effect(name, missing) === `failed deploy:${name}`, 'the second refusal in the database');
  assert.equal((await a.deploy(name, ONE)).status, 0);
});

test('high 3: a skillar deploy that stops before it starts the workflow is a failure, not unknown', {skip}, async t => {
  const a = await start(t), name = target('skillar:mcp');
  writeFileSync(join(a.home, 'bin/gh'), `#!/bin/sh\necho ${TWO}\n`, {mode: 0o755}); // main is already another commit
  const stopped = await a.run('bin/skillar-deploy.sh', ['mcp', ONE]);
  assert.equal(stopped.status, 1, stopped.out);
  await until(() => effect(name, ONE) === `failed deploy:${name}`, 'failed in the database');
  assert.equal((await a.deploy(name, TWO)).status, 0);
});

test('high 4: records switched off during a deploy are told later', {skip}, async t => {
  const a = await start(t), name = target('h4'), off = join(a.dir, 'disabled');
  assert.equal((await a.deploy(name, ONE, `touch '${off}'`)).status, 0);
  assert.equal(effect(name, ONE), `unknown deploy:${name}`);
  rmSync(off);
  assert.equal((await a.gate(['recheck'])).status, 0);
  await until(() => effect(name, ONE) === `confirmed deploy:${name}`, 'told after all');
});

test('high 5: a hold on a name nobody knows is refused, with the names there are', {skip}, async t => {
  const a = await start(t), name = target('h5:mcp');
  for (const place of ['deploy:h5', `deploy:${name.toUpperCase()}`, name, 'merge:example/App']) {
    const held = await a.work('hold', place, '--reason', 'not before the answer');
    assert.equal(held.status, 1, held.out);
    assert.match(held.out, /unknown_place/, place);
  }
  assert.match((await a.work('hold', 'deploy:h5', '--reason', 'x')).out, /deploy:h5:mcp/);
  for (const place of [`deploy:${name}`, 'merge:example/app']) assert.equal((await a.work('hold', place, '--reason', 'x')).status, 0);
  assert.equal((await a.deploy(name, ONE)).status, 75);
  db.sql('UPDATE work.hold SET released_at = now(), released_ref = \'test\'');
});

test('high 6: a later fail from a slow clock still blocks the merge', {skip}, () => {
  const verdict = (result, at) => facts(['change.verdict', 'pr:example/app#9', {head_sha: HEAD, gate: 'review', result, ref: 'x'}, at]);
  const blockers = () => db.sql(`SELECT array_to_string(work.merge_blockers('pr:example/app#9', '${HEAD}'), ',')`);
  facts(['change.seen', 'pr:example/app#9', {repo: 'example/app', head_sha: HEAD, ci: 'success', ci_sha: HEAD}]);
  verdict('pass');
  assert.equal(blockers(), '');
  verdict('fail', new Date(Date.now() - 5 * 60_000).toISOString());
  assert.equal(blockers(), 'missing:review');
  verdict('pass');
  assert.equal(blockers(), '');
});

test('high 7: the gate finds its own work command without it on PATH', {skip}, async t => {
  const a = await start(t), result = await a.deploy(target('h7'), ONE);
  assert.equal(result.status, 0, result.out);
});

test('second H1: a given_up conflict cannot starve independent results and can be repaired in place', {skip}, async t => {
  const a = await start(t), name = target('second-h1'), id = `eff:deploy:${name}:${ONE}`;
  assert.equal((await a.deploy(name, ONE, 'false')).status, 76);
  free(name);
  assert.equal((await a.work('settle', id, '--given-up', 'unknown')).status, 0);
  assert.equal((await a.gate(['settle', id, '--failed', 'saw'])).status, 76);
  assert.equal((await a.deploy(name, TWO)).status, 0);
  assert.equal(effect(name, TWO), `confirmed deploy:${name}`, 'second result reaches DB despite first refusal');
  const recheck = await a.gate(['recheck']);
  assert.equal(recheck.status, 76, recheck.out);
  assert.match(recheck.out, /TELL_ERROR.*already_given_up/);
  assert.doesNotMatch(recheck.out, /결과를 모르는 실행 없음/);
  assert.equal((await a.gate(['settle', id, '--confirmed=- viewed'])).status, 0);
  assert.equal((await a.gate(['recheck'])).status, 0);
  const {openJournal} = await import('./journal.mjs'), journal = await openJournal(join(a.dir, 'gate.db'));
  assert.equal(journal.untold().length, 0);
  journal.close();
});

test('second H1: a hyphen-starting confirmation is a value, never a work option', {skip}, async t => {
  const a = await start(t), name = target('second-hyphen'), id = `eff:deploy:${name}:${ONE}`;
  assert.equal((await a.deploy(name, ONE, 'false')).status, 76);
  const result = await a.gate(['settle', id, '--confirmed', '- 화면에서 봄']);
  assert.equal(result.status, 0, result.out);
  assert.equal(effect(name, ONE), `confirmed deploy:${name}`);
});

test('second C1: a hold arriving during GitHub CI fetch is checked afterward against the real DB', {skip}, async t => {
  const a = await start(t), started = join(a.home, 'ci-started'), id = `eff:merge:example/app#96:${HEAD}`;
  facts(['change.seen','pr:example/app#96',{repo:'example/app',head_sha:HEAD,ci:'success',ci_sha:HEAD}],
    ['change.verdict','pr:example/app#96',{head_sha:HEAD,gate:'review',result:'pass',ref:'review'}]);
  writeFileSync(join(a.home, 'bin/gh'), `#!/usr/bin/env node
const fs=require('fs'), {spawnSync}=require('child_process'), args=process.argv.slice(2);
if(args[0]==='api') {
  fs.writeFileSync('${started}',''); spawnSync('sleep',['1']);
  console.log(JSON.stringify([{total_count:1,workflow_runs:[{id:1,workflow_id:1,run_number:1,run_attempt:1,head_sha:'${HEAD}',head_branch:'fix/x',event:'pull_request',status:'completed',conclusion:'success'}]}]));
} else if(args[1]==='view') console.log(JSON.stringify({number:96,state:'OPEN',headRefOid:'${HEAD}',baseRefName:'main',baseRefOid:'${HEAD}',mergeable:'MERGEABLE',statusCheckRollup:[{status:'COMPLETED',conclusion:'SUCCESS',detailsUrl:'https://github.com/example/app/actions/runs/1/job/1'}]}));
else if(args[1]==='merge') fs.writeFileSync('${a.home}/ran','BAD');
`, {mode:0o755});
  const merging = a.run('bin/guarded-gh', ['pr','merge','96','--repo','example/app','--match-head-commit',HEAD]);
  await until(() => existsSync(started), 'CI fetch started');
  facts(['hold.set','hold:during-ci',{resource:'merge:example/app',reason:'hold during CI fetch'}]);
  const result = await merging;
  assert.equal(a.ran(), false, 'hold arrived during CI; merge must not execute: '+result.out);
  assert.equal(result.status, 75, result.out);
  assert.match(result.out, /held:hold during CI fetch/);
  assert.equal(db.sql(`SELECT count(*) FROM work.event WHERE kind='effect.intended' AND subject='${id}'`), '1', 'final recheck records no new intention');
  db.sql("UPDATE work.hold SET released_at=now(),released_ref='test cleanup' WHERE hold_id='hold:during-ci'");
});

test('second H1: a refusal before intention does not swallow a later explicit settlement', {skip}, async t => {
  const a = await start(t), name = target('second-no-intent'), id = `eff:deploy:${name}:${ONE}`;
  const {openJournal} = await import('./journal.mjs'), journal = await openJournal(join(a.dir,'gate.db'));
  const {id: row} = journal.begin({effect:id,resource:`deploy:${name}`});
  journal.set(row,{state:'failed',ref:'before intention'}); journal.close();
  const result = await a.gate(['settle',id,'--confirmed=- observed']);
  assert.equal(result.status,0,result.out);
  assert.equal(effect(name,ONE),`confirmed deploy:${name}`);
});
