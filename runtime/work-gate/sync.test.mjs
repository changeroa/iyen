// The PR copy and the verdicts (IYEN-353, criterion 10): the real `work` command and workd, a stand-in `gh`.
// The parts that need PostgreSQL 18 (WORK_DB_PG) are skipped without it.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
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
  assert.equal(checked([run('a', 'CANCELLED'), run('a', 'SUCCESS', {startedAt: '2026-01-01T00:01:00Z'})]), 'success');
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
async function start(t) {
  const m = machine(t, {db: db.config('sync_node'), node: 'sync', actor: 'ops'}), bin = join(m.home, 'bin'), state = join(m.home, 'github.json');
  mkdirSync(bin);
  // A stand-in gh that answers from one file the test writes.
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
    const s = JSON.parse(require('fs').readFileSync('${state}', 'utf8')), a = process.argv.slice(2);
    const out = v => console.log(JSON.stringify(v));
    if (a[0] === 'pr' && a[1] === 'list') out(s.open);
    else if (a[0] === 'pr') out(s.view[a[2]] ?? {state: 'OPEN'});
    else if (a[1].includes('/actions/runs')) out({total_count: s.runs ?? 0});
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
  return {sh, state};
}

test('what GitHub shows becomes what the gate answers from', {skip}, async t => {
  const {sh, state} = await start(t);
  const github = (open, more = {}) => writeFileSync(state, JSON.stringify({open, view: {}, ...more}));
  const sync = async () => { const r = await sh(process.execPath, [join(repo, 'runtime/work-gate/github-sync.mjs'), '--repo', 'example/app']); assert.equal(r.status, 0, r.out); return r.out; };
  const gate = async (n, sha, name = 'example/app') => JSON.parse((await sh(join(repo, 'bin/work'), ['gate', `${name}#${n}`, sha])).out).blockers;
  const verdict = async (n, sha, actor, result = 'pass', name = 'example/app') => JSON.parse((await sh(join(repo, 'bin/work'), ['verdict', result, `${name}#${n}`, sha, '--ref', 'slack:C1/1.2', '--actor', actor])).out);
  const pr = (number, headRefName, headRefOid, statusCheckRollup) => ({number, headRefName, headRefOid, body: 'IYEN-1\n', mergeable: 'MERGEABLE', statusCheckRollup});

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

  // No check at all: not started until ten minutes passed, then none applies, and that does not block.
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
  assert.deepEqual(await gate(3, B), []);
  assert.deepEqual(await gate(1, A), ['already_merged']);
  assert.deepEqual(await gate(2, A), ['closed', 'ci:failure']);

  // A repository that only has its one result check on a docs change: it passes, and one with no check yet does not.
  db.sql(`INSERT INTO work.repo_policy (repo, required) VALUES ('example/docs', '{review}'), ('example/old', '{review}'), ('example/new', '{review}')`);
  const syncOf = async name => { const r = await sh(process.execPath, [join(repo, 'runtime/work-gate/github-sync.mjs'), '--repo', name]); assert.equal(r.status, 0, r.out); };
  github([pr(1, 'role-agents/x', A, [run('Server CI result', 'SUCCESS'), run('Server tests', 'SKIPPED'), run('Activity tests', 'SKIPPED')]), pr(2, 'role-agents/x', A, [])]);
  await syncOf('example/docs');
  for (const [n, blockers] of [[1, []], [2, ['ci:pending']]]) {
    await verdict(n, A, 'plan', 'pass', 'example/docs');
    assert.deepEqual(await gate(n, A, 'example/docs'), blockers);
  }

  // A renamed repository takes no new pull request, and the one already held is followed to its end.
  const held = () => db.sql(`SELECT string_agg(change_id || ' ' || (merged_at IS NOT NULL), ', ' ORDER BY change_id) FROM work.change WHERE repo = 'example/old'`);
  github([pr(1, 'role-agents/x', A, [run('t', 'SUCCESS')])]);
  await syncOf('example/old');
  db.sql(`UPDATE work.repo_policy SET renamed_to = 'example/new' WHERE repo = 'example/old'`);
  github([pr(1, 'role-agents/x', A, [run('t', 'SUCCESS')]), pr(2, 'role-agents/x', A, [run('t', 'SUCCESS')])], {view: {1: {state: 'MERGED', mergeCommit: {oid: MERGED}}}});
  await syncOf('example/old');
  assert.equal(held(), 'pr:example/old#1 true');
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
