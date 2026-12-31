// The gate with the real `work` command and a real workd for each of two machines, so that the two cannot drift apart.
// Needs PostgreSQL 18 (WORK_DB_PG) and runtime/node_modules. Skipped without the first.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {after, before, test} from 'node:test';
import {database, machine, NODE, PG, until} from '../work/fixtures.mjs';

const repo = join(import.meta.dirname, '../..');
const SHA = 'c'.repeat(40), OID = 'e'.repeat(40);
const GH = `#!/usr/bin/env node
const fs = require('node:fs'), [a, b, n] = process.argv.slice(2), at = f => process.env.SHARED + '/' + f + '-' + n;
if (a === 'api') console.log(JSON.stringify([{total_count: 1, workflow_runs: [{id: 1, workflow_id: 1, run_number: 1, run_attempt: 1, head_sha: '${SHA}', head_branch: 'fix/x', event: 'pull_request', status: 'completed', conclusion: 'success'}]}]));
if (b === 'view') { const merged = fs.existsSync(at('merged')); console.log(JSON.stringify({number: Number(n), state: merged ? 'MERGED' : 'OPEN', headRefOid: '${SHA}', baseRefName: 'main', baseRefOid: '${SHA}', mergeable: 'MERGEABLE', statusCheckRollup: [{__typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/example/app/actions/runs/1/job/1'}], mergeCommit: merged ? {oid: '${OID}'} : null})); }
if (b === 'merge') { fs.appendFileSync(at('merges'), 'x'); if (process.env.GH_HOW === 'refused') process.exit(1); fs.writeFileSync(at('merged'), ''); }`;

let db;
before(() => {
  if (!PG) return;
  db = database();
  db.sql(`SET search_path = work; CREATE ROLE mac_b LOGIN IN ROLE work_node; CREATE ROLE seed LOGIN IN ROLE work_node;
    INSERT INTO node (node_id, db_role) VALUES ('mac-b', 'mac_b'), ('seed', 'seed'); INSERT INTO node_actor VALUES ('mac-b', 'iyen'), ('seed', 'iyen'), ('seed', 'ops');
    INSERT INTO repo_policy (repo, required) VALUES ('example/app', '{review}'); INSERT INTO deploy_target VALUES ('deploy:app-prod', 'example/app');`);
});
after(() => db?.stop());

test('with the real work command: merges, deploys and retries leave no conflict, and reasons reach the screen', {skip: PG ? false : 'WORK_DB_PG is not set'}, async t => {
  let seq = 0;
  const facts = (...events) => db.sql(`SET ROLE seed; SELECT work.sync('seed', $J$${JSON.stringify(events.map(([kind, subject, body]) =>
    ({seq: ++seq, key: `seed:${seq}`, kind, subject, actor: kind === 'change.seen' ? 'ops' : 'iyen', at: new Date().toISOString(), body})))}$J$)`);
  const ready = n => facts(['change.seen', `pr:example/app#${n}`, {repo: 'example/app', head_sha: SHA, ci: 'success', ci_sha: SHA}],
    ['change.verdict', `pr:example/app#${n}`, {head_sha: SHA, gate: 'review', result: 'pass', ref: 'x'}]);
  const start = async (node, user) => {
    const m = machine(t, {db: db.config(user), node});
    mkdirSync(join(m.home, 'bin'));
    writeFileSync(join(m.home, 'bin/gh'), GH, {mode: 0o755});
    writeFileSync(join(m.dir, 'gate.json'), '{"mode":"on","waitMs":5}');
    const env = {...process.env, HOME: m.home, WORK_DIR: m.dir, WORK_BIN: join(repo, 'bin/work'), HC_TERMINAL_ID: '', SHARED: db.sock,
      PATH: [join(m.home, 'bin'), process.env.PATH].join(delimiter), IYEN_PRIVATE_DIR: join(repo, 'private.example')};
    const workd = spawn(process.execPath, [join(repo, 'runtime/work/workd.mjs')], {env, stdio: 'ignore'});
    t.after(() => workd.kill('SIGKILL'));
    await until(() => existsSync(join(m.dir, 'workd.sock')), 'workd up');
    return (args, extra = {}) => new Promise(resolve => {
      const child = spawn('/bin/bash', [join(repo, 'bin/work-gate'), ...args], {env: {...env, ...extra}});
      let out = '';
      child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
      child.on('close', status => resolve({status, out}));
    });
  };
  const a = await start(NODE, 'mac'), b = await start('mac-b', 'mac_b');
  const merge = (on, n, extra) => on(['merge', '--', 'gh', 'pr', 'merge', String(n), '--repo', 'example/app', '--match-head-commit', SHA], extra);
  const deploy = on => on(['deploy', 'app-prod', OID, '--', 'true']);
  const effect = id => db.sql(`SELECT coalesce(result, 'open') FROM work.effect WHERE effect_id = '${id}'`);
  const ok = result => assert.equal(result.status, 0, result.out);

  ready(1); ready(2);
  ok(await merge(a, 1));
  assert.equal(effect(`eff:merge:example/app#1:${SHA}`), 'confirmed');
  // The same commit again does not go out, from either machine. After another one, going back to it does.
  const other = 'f'.repeat(40), deployOther = on => on(['deploy', 'app-prod', other, '--', 'true']);
  facts(['change.seen', 'pr:example/app#3', {repo: 'example/app', head_sha: SHA, ci: 'success', ci_sha: SHA}], ['change.merged', 'pr:example/app#3', {sha: other}]);
  ok(await deploy(a));
  for (const on of [a, b]) assert.match((await deploy(on)).out, /ALREADY_DONE: eff:deploy:app-prod/);
  ok(await deployOther(b)); ok(await deploy(b));
  assert.equal(db.sql("SELECT count(*) FROM work.effect WHERE kind = 'deploy' AND result = 'confirmed'"), '3');

  // A merge that failed and is tried again on the other machine: the database hears how the second one ended.
  assert.notEqual((await merge(a, 2, {GH_HOW: 'refused'})).status, 0);
  await until(() => effect(`eff:merge:example/app#2:${SHA}`) === 'failed', 'the failure in the database');
  ok(await merge(b, 2));
  await until(() => effect(`eff:merge:example/app#2:${SHA}`) === 'confirmed', 'the retry in the database');

  facts(['hold.set', 'hold:prod', {resource: 'deploy:app-prod', reason: '운영 금지'}]);
  const held = await deployOther(a);
  assert.equal(held.status, 75, held.out);
  assert.match(held.out, /운영 금지/);
  facts(['hold.released', 'hold:prod', {ref: 'x'}]);
  db.sql("SELECT work.lease_take('deploy:app-prod', 'run:other', 'iyen')");
  assert.match((await deployOther(a)).out, /BUSY: .*run:other/);

  assert.equal(db.sql("SELECT string_agg(r.result || ' ' || coalesce(r.detail, ''), ',') FROM work.event_result r JOIN work.event e USING (event_id) WHERE e.node_id <> 'seed' AND r.result <> 'applied'"), '');
});

// Its own database records from here on: two targets nobody deployed to in the test above.
test('a deploy of unknown result stops another commit from another machine, and so does a failed one run again', {skip: PG ? false : 'WORK_DB_PG is not set'}, async t => {
  // Machines of their own: a node that numbers from one again would not be heard.
  db.sql(`SET search_path = work; CREATE ROLE mac_c LOGIN IN ROLE work_node; CREATE ROLE mac_d LOGIN IN ROLE work_node;
    INSERT INTO node (node_id, db_role) VALUES ('mac-c', 'mac_c'), ('mac-d', 'mac_d'); INSERT INTO node_actor VALUES ('mac-c', 'iyen'), ('mac-d', 'iyen')`);
  db.sql(`INSERT INTO work.deploy_target VALUES ('deploy:app-two', 'example/app'), ('deploy:app-three', 'example/app')`);
  const facts = (...events) => db.sql(`SET ROLE seed; SELECT work.sync('seed', $J$${JSON.stringify(events.map(([kind, subject, body], i) =>
    ({seq: 100 + i, key: `seed:${100 + i}`, kind, subject, actor: kind.startsWith('change.') ? 'ops' : 'iyen', at: new Date().toISOString(), body})))}$J$)`);
  const [first, second] = ['1'.repeat(40), '2'.repeat(40)];
  const merged = (n, sha) => [['change.seen', `pr:example/app#${n}`, {repo: 'example/app', head_sha: SHA, ci: 'success', ci_sha: SHA}], ['change.merged', `pr:example/app#${n}`, {sha}]];
  facts(...merged(11, first), ...merged(12, second));
  const start = async (node, user) => {
    const m = machine(t, {db: db.config(user), node});
    writeFileSync(join(m.dir, 'gate.json'), '{"mode":"on"}');
    const env = {...process.env, HOME: m.home, WORK_DIR: m.dir, WORK_BIN: join(repo, 'bin/work'), HC_TERMINAL_ID: '', IYEN_PRIVATE_DIR: join(repo, 'private.example')};
    const workd = spawn(process.execPath, [join(repo, 'runtime/work/workd.mjs')], {env, stdio: 'ignore'});
    t.after(() => workd.kill('SIGKILL'));
    await until(() => existsSync(join(m.dir, 'workd.sock')), 'workd up');
    return (target, sha, command, verify) => new Promise(resolve => {
      const child = spawn('/bin/bash', [join(repo, 'bin/work-gate'), 'deploy', target, sha, ...(verify ? ['--verify', verify] : []), '--', command], {env});
      let out = '';
      child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
      child.on('close', status => resolve({status, out}));
    });
  };
  const a = await start('mac-c', 'mac_c'), b = await start('mac-d', 'mac_d');
  const result = (target, sha) => db.sql(`SELECT coalesce(result, 'unknown') FROM work.effect WHERE effect_id = 'eff:deploy:${target}:${sha}'`);

  const lost = await a('app-two', first, 'false'); // ran, failed, and nothing to look it up with: unknown
  assert.equal(lost.status, 76, lost.out);
  // The place is kept until its time runs out; after that only the open effect stands in the way.
  const expire = () => db.sql("UPDATE work.resource SET run_id = NULL, until = NULL WHERE resource_id LIKE 'deploy:app-t%'");
  expire();
  const other = await b('app-two', second, 'true');
  assert.equal(other.status, 75, other.out);
  assert.match(other.out, /deploy_unknown:eff:deploy:app-two:1111/);

  const failed = await a('app-three', first, 'false', 'false'); // looked up: not there
  assert.equal(failed.status, 1, failed.out);
  await until(() => result('app-three', first) === 'failed', 'the failure in the database');
  const again = await a('app-three', first, 'false');
  assert.equal(again.status, 76, again.out);
  assert.equal(result('app-three', first), 'unknown');
  expire();
  assert.match(db.sql("SELECT string_agg(rule || ' ' || subject, ',') FROM work.problems(clock_timestamp() + interval '5 min') WHERE subject LIKE 'eff:deploy:app-three%'"), /effect_unknown/);
  assert.equal((await b('app-three', first, 'true')).status, 75);
  assert.equal((await b('app-three', second, 'true')).status, 75);
  // Looked up before running again: it is there after all, so it is written down as done and not run.
  const found = await b('app-three', first, 'false', 'true');
  assert.equal(found.status, 75, found.out);
  await until(() => result('app-three', first) === 'confirmed', 'what was looked up');
  const next = await b('app-three', second, 'true');
  assert.equal(next.status, 0, next.out);
});

test('a follow-up of a merge or deploy is not opened when the step before it is cancelled', {skip: PG ? false : 'WORK_DB_PG is not set'}, () => {
  db.sql(`SET ROLE seed; SELECT work.sync('seed', $J$${JSON.stringify([
    ['ob.open', 'ob:merge', {kind: 'deliver', title: 'merge', holder: 'iyen', due_in: '1 hour', then_next: [{title: 'deploy', holder: 'iyen', kind: 'deliver', due_in: '1 hour'}]}],
    ['ob.cancelled', 'ob:merge', {why: 'no'}]].map(([kind, subject, body], i) => ({seq: 200 + i, key: `seed:${200 + i}`, kind, subject, actor: 'iyen', at: new Date().toISOString(), body})))}$J$)`);
  assert.equal(db.sql("SELECT state FROM work.obligation WHERE ob_id = 'ob:merge'"), 'cancelled');
  assert.equal(db.sql("SELECT count(*) FROM work.obligation WHERE parent_id = 'ob:merge'"), '0');
});
