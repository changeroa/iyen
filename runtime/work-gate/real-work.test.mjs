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
const fs = require('node:fs'), [, b, n] = process.argv.slice(2), at = f => process.env.SHARED + '/' + f + '-' + n;
if (b === 'view') { const merged = fs.existsSync(at('merged')); console.log(JSON.stringify({state: merged ? 'MERGED' : 'OPEN', headRefOid: '${SHA}', mergeCommit: merged ? {oid: '${OID}'} : null})); }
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
  // The same commit again (a rollback), from both machines.
  ok(await deploy(a)); ok(await deploy(a)); ok(await deploy(b));
  assert.equal(db.sql("SELECT count(*) FROM work.effect WHERE kind = 'deploy' AND result = 'confirmed'"), '3');

  // A merge that failed and is tried again on the other machine: the database hears how the second one ended.
  assert.notEqual((await merge(a, 2, {GH_HOW: 'refused'})).status, 0);
  await until(() => effect(`eff:merge:example/app#2:${SHA}`) === 'failed', 'the failure in the database');
  ok(await merge(b, 2));
  await until(() => effect(`eff:merge:example/app#2:${SHA}`) === 'confirmed', 'the retry in the database');

  facts(['hold.set', 'hold:prod', {resource: 'deploy:app-prod', reason: '운영 금지'}]);
  const held = await deploy(a);
  assert.equal(held.status, 75, held.out);
  assert.match(held.out, /운영 금지/);
  facts(['hold.released', 'hold:prod', {ref: 'x'}]);
  db.sql("SELECT work.lease_take('deploy:app-prod', 'run:other', 'iyen')");
  assert.match((await deploy(a)).out, /BUSY: .*run:other/);

  assert.equal(db.sql("SELECT string_agg(r.result || ' ' || coalesce(r.detail, ''), ',') FROM work.event_result r JOIN work.event e USING (event_id) WHERE e.node_id <> 'seed' AND r.result <> 'applied'"), '');
});
