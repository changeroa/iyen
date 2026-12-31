// The gate against the real SQL functions of work-db/server/sql, through a `work` that only passes each command on.
// Needs PostgreSQL 18: WORK_DB_PG=<folder made by work-db/backup/bin/get-pg18.sh>. Skipped without it.
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';

const PG = process.env.WORK_DB_PG, repo = join(import.meta.dirname, '../..');
const SHA = 'c'.repeat(40), NEW = 'd'.repeat(40), OID = 'e'.repeat(40), OLD = 'b'.repeat(40);
const WORK = `#!/usr/bin/env node
const fs = require('node:fs'), {spawnSync} = require('node:child_process');
const [verb, a, b, ...rest] = process.argv.slice(2), opt = n => process.argv.find(v => v.startsWith(n + '='))?.slice(n.length + 1) ?? (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined), role = process.env.DB_ROLE;
const say = o => { console.log(JSON.stringify(o)); process.exit(o.error ? 1 : 0); };
const q = v => v === undefined ? 'NULL' : "'" + String(v).replaceAll("'", "''") + "'";
const sql = text => {
  const r = spawnSync('psql', ['-qAtX', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-U', role, '-d', 'aw'], {input: text, encoding: 'utf8'});
  if (r.status === 0) return r.stdout.trim();
  const [, state, message] = /(AS\\d{3}): (.*)/.exec(r.stderr) ?? [];
  say({error: {AS020: 'HELD', AS021: 'BUSY'}[state] ?? (state ? 'REFUSED' : 'OFFLINE'), message});
};
const blockers = text => { const list = JSON.parse(sql('SELECT to_json(' + text + ')')); return {ok: !list.length, blockers: list}; };
const event = (kind, subject, body) => {
  const file = process.env.HOME + '/seq', seq = (fs.existsSync(file) ? Number(fs.readFileSync(file)) : 0) + 1;
  fs.writeFileSync(file, String(seq));
  const nth = kind === 'effect.settled' ? seq : 1, e = {seq, key: kind === 'effect.intended' ? opt('--key') : kind + ':' + subject + ':' + nth, kind, subject, actor: 'iyen', at: new Date().toISOString(), body};
  return {queued: true, key: e.key, result: sql("SELECT concat_ws(':', result, detail) FROM work.sync('node-" + role.slice(-1) + "', " + q(JSON.stringify([e])) + ")")};
};
if (verb === 'changes') say({repos: JSON.parse(sql("SELECT coalesce(json_agg(r), '[]'::json) FROM (SELECT repo, ci_required FROM work.repo_policy) r")), open: [], no_ci: []});
if (verb === 'gate') say(blockers('work.merge_blockers(' + q('pr:' + a) + ',' + q(b) + ')'));
if (verb === 'lease') {
  const token = sql('SELECT work.lease_take(' + q(a) + ',' + q('run:' + role) + ",'iyen')");
  if (process.env.HOLD_AFTER_LEASE) spawnSync('psql', ['-qAtX', '-U', 'postgres', '-d', 'aw', '-c', process.env.HOLD_AFTER_LEASE]);
  say({token: Number(token), until: 'later'});
}
if (verb === 'check') say(blockers('work.final_check(' + [q(a), b, rest.includes('--pr') ? q('pr:' + opt('--pr')) : 'NULL', q(opt('--sha')), 'p_effect => ' + (rest.includes('--effect') ? q(opt('--effect')) : 'NULL')] + ')'));
if (verb === 'free') say({ok: sql('SELECT work.lease_release(' + q(a) + ',' + b + ')') === 't'});
if (verb === 'record') say(event(a, b, JSON.parse(opt('--body'))));
if (verb === 'show') { const row = sql('SELECT row_to_json(e) FROM work.effect e WHERE effect_id=' + q(a)); say(row ? JSON.parse(row) : {error: 'NOT_FOUND'}); }
if (verb === 'settle') { const ref = opt('--confirmed'); event('effect.settled', a, ref !== undefined ? {result: 'confirmed', ref} : {result: 'failed'}); say({queued: true}); }
if (verb === 'deployed') say({sha: sql("SELECT substring(effect_id from ':([0-9a-f]{40})') FROM work.effect WHERE kind = 'deploy' AND target = " + q(a) + " AND result = 'confirmed' ORDER BY settled_no DESC NULLS LAST, settled_at DESC LIMIT 1") || null});`;
const GH = `#!/usr/bin/env node
const fs = require('node:fs'), [a, b, n, ...rest] = process.argv.slice(2), at = f => process.env.HOME + '/../' + f + '-' + n;
if (a === 'api') console.log(JSON.stringify([{total_count: 1, workflow_runs: [{id: 1, workflow_id: 1, run_number: 1, run_attempt: 1, head_sha: '${SHA}', head_branch: 'fix/x', event: 'pull_request', status: 'completed', conclusion: 'success'}]}]));
if (b === 'view') { const merged = fs.existsSync(at('merged')); console.log(JSON.stringify({number: Number(n), state: merged ? 'MERGED' : 'OPEN', headRefOid: '${SHA}', baseRefName: 'main', baseRefOid: '${SHA}', mergeable: 'MERGEABLE', statusCheckRollup: [{__typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/example/app/actions/runs/1/job/1'}], mergeCommit: merged ? {oid: '${OID}'} : null})); }
if (b === 'merge') { fs.appendFileSync(at('merges'), 'x'); setTimeout(() => { if (process.env.GH_HOW !== 'queued') fs.writeFileSync(at('merged'), ''); }, 800); }`;

if (!PG) test('the gate against the real database', {skip: 'WORK_DB_PG is not set'}, () => {});
else {
  const root = mkdtempSync(join(tmpdir(), 'work-gate-db-')), sock = mkdtempSync('/tmp/wgdb.');
  const env = {...process.env, PATH: [join(root, 'bin'), join(PG, 'bin'), process.env.PATH].join(delimiter), LD_LIBRARY_PATH: join(PG, 'lib'),
    WORK_DB_TEST_DIR: root, WORK_DB_TEST_SOCK: sock, PGHOST: sock, WORK_BIN: join(root, 'bin/work'), IYEN_PRIVATE_DIR: join(repo, 'private.example')};
  const pg = action => execFileSync(join(repo, 'work-db/test/tmp-pg.sh'), [action], {env, stdio: ['ignore', 'ignore', 'inherit']});
  const psql = (text, db = 'aw') => execFileSync('psql', ['-qAtX', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], {env, input: text, encoding: 'utf8'}).trim();
  let seq = 0;
  const facts = (...events) => psql(`SELECT string_agg(concat_ws(':', result, detail), ',') FROM work.sync('node-c', $J$${JSON.stringify(events.map(([kind, subject, body, actor = 'ops']) =>
    ({seq: ++seq, key: `t:${seq}`, kind, subject, actor, at: new Date().toISOString(), body})))}$J$)`);
  const seen = (n, more = {}) => ['change.seen', `pr:example/app#${n}`, {repo: 'example/app', head_sha: SHA, ci: 'success', ci_sha: SHA, ...more}];
  const pass = (n, sha = SHA) => ['change.verdict', `pr:example/app#${n}`, {head_sha: sha, gate: 'review', result: 'pass', ref: 'x'}, 'po'];
  const ready = n => facts(seen(n), pass(n));
  const on = (machine, args, extra = {}) => new Promise(resolve => {
    const child = spawn('/bin/bash', [join(repo, 'bin/work-gate'), ...args], {env: {...env, HOME: join(root, machine), DB_ROLE: `t_${machine}`, ...extra}});
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    child.on('close', status => resolve({status, out}));
  });
  const merge = (n, machine = 'a', extra) => on(machine, ['merge', '--', 'gh', 'pr', 'merge', String(n), '--repo', 'example/app', '--match-head-commit', SHA], extra);
  const deploy = (sha, machine = 'a', command = `echo ${sha} >> ${root}/deploys`) => on(machine, ['deploy', 'app-prod', sha, '--', 'bash', '-c', command]);
  const merges = n => existsSync(join(root, `merges-${n}`)) ? readFileSync(join(root, `merges-${n}`), 'utf8').length : 0;
  const stopped = (result, said, n) => { assert.equal(result.status, 75, result.out); assert.match(result.out, said); if (n) assert.equal(merges(n), 0); };

  before(() => {
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/work'), WORK, {mode: 0o755}); writeFileSync(join(root, 'bin/gh'), GH, {mode: 0o755});
    for (const m of ['a', 'b']) { mkdirSync(join(root, m, '.work'), {recursive: true}); writeFileSync(join(root, m, '.work/gate.json'), '{"mode":"on","waitMs":5}'); }
    pg('init'); pg('start');
    psql('CREATE DATABASE aw', 'postgres');
    for (const file of ['server/sql/schema.sql', 'test/seed.sql']) psql(readFileSync(join(repo, 'work-db', file), 'utf8'));
    psql(['a', 'b'].map(m => `CREATE ROLE t_${m} LOGIN IN ROLE work_node; UPDATE work.node SET db_role='t_${m}' WHERE node_id='node-${m}';`).join(''));
  });
  after(() => { if (existsSync(join(root, 'data/postmaster.pid'))) pg('stop'); for (const dir of [root, sock]) rmSync(dir, {recursive: true, force: true}); });

  test('what must stop a merge stops it with the reason the database gives', async () => {
    stopped(await merge(1), /DB가 모르는 PR/, 1);
    facts(seen(1));
    stopped(await merge(1), /통과 판정이 없음 \(missing:review/, 1);
    facts(pass(1, OLD));
    stopped(await merge(1), /통과 판정이 없음/, 1);
    facts(seen(2, {ci_sha: OLD}), pass(2));
    stopped(await merge(2), /CI가 다른 커밋의 것/, 2);
    facts(seen(3, {ci: 'failure'}), pass(3));
    stopped(await merge(3), /CI 실패/, 3);
    facts(seen(4, {head_sha: NEW, ci_sha: NEW}), pass(4, NEW));
    stopped(await merge(4), /커밋이 병합할 커밋과 다름/, 4);
    ready(5); facts(['hold.set', 'hold:pr5', {resource: 'pr:example/app#5', reason: '답 전에는 금지'}, 'iyen']);
    stopped(await merge(5), /보류 중 \(held:답 전에는 금지/, 5);
    facts(['hold.released', 'hold:pr5', {ref: 'x'}, 'iyen'], ['hold.set', 'hold:repo', {resource: 'merge:example/app', reason: '저장소 금지'}, 'iyen']);
    stopped(await merge(5), /저장소 금지/, 5);
    facts(['hold.released', 'hold:repo', {ref: 'x'}, 'iyen']);
    psql("SELECT work.lease_take('merge:example/app','run:other','iyen')");
    stopped(await merge(5), /자리를 쓰는 중 \(BUSY: busy: run:other/, 5);
    psql("UPDATE work.resource SET run_id = NULL, until = NULL");
    assert.equal((await merge(5)).status, 0);
    assert.equal(merges(5), 1);
    assert.equal(psql("SELECT merged_sha FROM work.change WHERE change_id='pr:example/app#5'"), OID);
    assert.equal(psql(`SELECT result || ref FROM work.effect WHERE effect_id='eff:merge:example/app#5:${SHA}'`), `confirmed${OID}`);
  });

  test('CI seen as failed and passed at the same moment is not a pass', async () => {
    const at = new Date().toISOString(), one = ci => JSON.stringify([{seq: ++seq, key: `t:${seq}`, kind: 'change.seen', subject: 'pr:example/app#6', actor: 'ops', at, body: {repo: 'example/app', head_sha: SHA, ci, ci_sha: SHA}}]);
    for (const ci of ['failure', 'success']) psql(`SELECT work.sync('node-c', $J$${one(ci)}$J$)`);
    facts(pass(6));
    stopped(await merge(6), /CI가 아직 성공이 아님/, 6);
  });

  test('a hold set after the place was taken stops it right before the merge', async () => {
    ready(7);
    const set = "INSERT INTO work.hold VALUES ('hold:late','pr:example/app#7','방금 걸림',NULL,'iyen',now())";
    stopped(await merge(7, 'a', {HOLD_AFTER_LEASE: set}), /방금 걸림/, 7);
    assert.equal(psql("SELECT count(*) FROM work.resource WHERE run_id IS NOT NULL"), '0');
    facts(['hold.released', 'hold:late', {ref: 'x'}, 'iyen']);
    assert.equal((await merge(7)).status, 0);
  });

  test('two machines at once: one merge', async () => {
    ready(8);
    const results = await Promise.all([merge(8), merge(8, 'b')]);
    assert.deepEqual(results.map(r => r.status).sort(), [0, 75], results.map(r => r.out).join('\n'));
    assert.equal(merges(8), 1);
  });

  test('an unknown result is an open effect in the database, and no machine runs it again before it is settled', async () => {
    ready(9);
    const effect = `eff:merge:example/app#9:${SHA}`;
    assert.equal((await merge(9, 'a', {GH_HOW: 'queued'})).status, 76);
    assert.equal(psql(`SELECT count(*) FROM work.problems(now() + interval '3 min') WHERE rule='effect_unknown' AND subject='${effect}'`), '1');
    stopped(await merge(9, 'b'), /자리를 쓰는 중/);
    psql("UPDATE work.resource SET until = now() - interval '1 min'");
    stopped(await merge(9), /앞선 실행의 결과를 아직/);
    stopped(await merge(9, 'b'), /다른 곳에서 시작한/);
    assert.equal(merges(9), 1);
    assert.equal((await on('a', ['settle', effect, '--failed', '대기열에서 빠짐'])).status, 0);
    assert.equal((await merge(9, 'b')).status, 0);
    assert.equal(merges(9), 2);
  });

  test('only a commit merged into the right repository is deployed, also a second time', async () => {
    facts(['change.seen', 'pr:r#1', {repo: 'r', head_sha: OLD}], ['change.merged', 'pr:r#1', {sha: OLD}]);
    for (const sha of [SHA, OLD]) stopped(await deploy(sha), /이 저장소에 병합된 커밋이 아님/);
    assert.equal((await deploy(OID)).status, 0);
    stopped(await deploy(OID, 'b'), /이미 배포된 커밋/);
    assert.equal(readFileSync(join(root, 'deploys'), 'utf8'), `${OID}\n`);
    assert.equal(psql("SELECT count(*) FROM work.effect WHERE kind='deploy' AND result='confirmed'"), '1');
    facts(['hold.set', 'hold:prod', {resource: 'deploy:app-prod', reason: '운영 금지'}, 'iyen']);
    stopped(await deploy(OID, 'b'), /운영 금지/);
  });

  test('nothing the gate wrote was refused or left hanging by the database', () => {
    assert.equal(psql("SELECT string_agg(result || coalesce(detail,''), ',') FROM work.event_result r JOIN work.event e USING (event_id) WHERE e.node_id <> 'node-c' AND r.result NOT IN ('applied') "), '');
  });

  test('while the commands are closed after a restore, and with the server really off, nothing goes out', async () => {
    ready(10);
    psql('UPDATE work.db_state SET paused = true');
    stopped(await merge(10), /restoring/, 10);
    psql('UPDATE work.db_state SET paused = false');
    pg('stop');
    stopped(await merge(10), /DB에 닿지 않음/, 10);
  });
}
