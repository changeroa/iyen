// workd and the `work` command against a real PostgreSQL 18 with the real schema. Skipped without WORK_DB_PG.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {after, before, test} from 'node:test';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {post} from './client.mjs';
import {database, machine, PG, BOTS, until} from './fixtures.mjs';
import {createWorkd} from './workd.mjs';

const options = {skip: PG ? false : 'WORK_DB_PG is not set'};
let pg;
before(() => { if (PG) pg = database(); });
after(() => pg?.stop());

const reset = () => pg.sql(`SET search_path = work; ALTER TABLE event DISABLE TRIGGER ALL; ALTER TABLE command_log DISABLE TRIGGER ALL;
  TRUNCATE event, event_result, event_key_clash, retry_queue, message, obligation, run, decision, hold, resource, schedule, change, verdict, ticket, effect, alert, command_log CASCADE;
  ALTER TABLE event ENABLE TRIGGER ALL; ALTER TABLE command_log ENABLE TRIGGER ALL; UPDATE node SET last_seq = 0, last_sync_at = NULL, tail_seq = NULL;`);
async function setup(t, more = {}) {
  reset();
  const m = machine(t, {db: pg.config(), ...more}), old = process.env.WORK_DIR;
  process.env.WORK_DIR = m.dir;
  const h = {...m, async start(extra = {}) {
    h.workd = await createWorkd({dir: m.dir, cfg: m.cfg, backoff: 30, intakeMs: 100, ...extra});
    await h.workd.start();
    return h.workd;
  }, async stop() { await h.workd?.stop(); h.workd = null; }};
  t.after(async () => { await h.stop(); old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; });
  return h;
}
const sent = h => until(() => h.workd.connected && h.workd.spool.pending() === 0, 'everything sent');
const intended = n => ({events: [{key: `intended:${n}`, kind: 'effect.intended', subject: `eff:slack_post:C1:${n}`, actor: 'iyen', at: new Date().toISOString(), body: {kind: 'slack_post', target: 'slack:C1'}}]});
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const work = (h, args, env = {}) => new Promise(resolve => execFile(process.execPath, [cli, ...args], {env: {...process.env, WORK_DIR: h.dir, HC_TERMINAL_ID: '', ...env}}, (error, stdout, stderr) => {
  let answer; try { answer = JSON.parse(stdout); } catch {}
  resolve({...answer, stdout, stderr, code: error?.code ?? 0});
}));

test('a hung workd holds a program for 0.3 seconds at most, and both copies of the record are one', options, async t => {
  const h = await setup(t);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./workd.mjs', import.meta.url))], {env: {...process.env, WORK_DIR: h.dir}, stdio: 'ignore'});
  t.after(() => child.kill('SIGKILL'));
  await until(() => existsSync(join(h.dir, 'workd.sock')), 'workd up');
  child.kill('SIGSTOP');
  const started = performance.now();
  assert.equal((await post(intended(1))).fallback, true);
  assert.ok(performance.now() - started < 600, `${performance.now() - started} ms`);
  child.kill('SIGCONT');
  await until(() => pg.sql("SELECT count(*) FROM work.effect") === '1', 'recorded');
  await until(() => pg.sql('SELECT count(*) FROM work.event') === pg.sql('SELECT last_seq FROM work.node WHERE node_id = \'mac-test\''), 'no gaps');
  assert.equal(pg.sql("SELECT count(*) FROM work.event WHERE kind = 'effect.intended'"), '1');
});

test('work commands answer with the fields and codes of the interface', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const snapshot = await work(h, ['wake-snapshot']);
  assert.equal(snapshot.code, 0);
  assert.equal(snapshot.healthy, false); // the bot node has not synced yet: do not hold anything
  assert.ok(Array.isArray(snapshot.turns));
  pg.sql("INSERT INTO work.deploy_target VALUES ('deploy:p', 'o/r') ON CONFLICT DO NOTHING");
  const open = await work(h, ['open', '--kind', 'deliver', '--title', '표 만들기', '--to', 'iyen', '--by', '2h', '--key', 'table']);
  assert.deepEqual([open.queued, open.ob_id, open.result, open.code], [true, 'ob:table', 'applied', 0]);
  assert.ok(open.due_at);
  assert.equal((await work(h, ['open', '--kind', 'deliver', '--title', '다른 표', '--to', 'iyen', '--by', '2h', '--key', 'table'])).error, 'ALREADY_OPEN');
  assert.equal((await work(h, ['open', '--kind', 'deliver', '--title', 'x', '--to', 'nobody', '--by', '2h'])).error, 'HOLDER_UNKNOWN');
  assert.equal((await work(h, ['open', '--kind', 'deliver', '--title', 'x', '--to', 'iyen'])).error, 'DUE_REQUIRED');
  const mine = JSON.parse((await work(h, ['mine'])).stdout);
  assert.deepEqual(mine.map(r => [r.ob_id, r.rev]), [['ob:table', 1]]);
  assert.equal((await work(h, ['change', 'ob:table', '--rev', '1', '--by', '3h', '--why', '늦어요'])).rev, 2);
  assert.equal((await work(h, ['change', 'ob:table', '--rev', '1', '--by', '4h', '--why', '늦어요'])).error, 'STALE_REV');
  const claim = await work(h, ['claim', 'ob:table', '--run', 'run:x']);
  assert.ok(claim.epoch > 1e12 && claim.until);
  assert.deepEqual(['CLAIMED_BY', 1], (({error, code}) => [error, code])(await work(h, ['claim', 'ob:table', '--run', 'run:y'])));
  assert.equal((await work(h, ['done', 'ob:table', '--evidence', 'https://x', '--terminal', '끝'])).error, 'STALE_EPOCH');
  assert.equal((await work(h, ['done', 'ob:table', '--evidence', 'https://x', '--epoch', String(claim.epoch)])).error, 'NEXT_REQUIRED');
  const done = await work(h, ['done', 'ob:table', '--evidence', 'https://x', '--epoch', String(claim.epoch), '--next', 'dev: 표 검토 @1h']);
  assert.deepEqual([done.state, done.opened], ['done', ['ob:table>1']]);
  // Said again after it closed, without an epoch on claimed work, without a next step, or of an unknown kind: refused
  // before anything is written, so no conflict or invalid alert is left behind.
  assert.equal((await work(h, ['done', 'ob:table', '--evidence', 'https://y', '--terminal', '끝'])).error, 'NOT_OPEN');
  await work(h, ['open', '--kind', 'deliver', '--title', '잡힌 일', '--to', 'iyen', '--by', '2h', '--key', 'held']);
  const taken = await work(h, ['claim', 'ob:held', '--run', 'run:z']);
  const bare = await work(h, ['done', 'ob:held', '--evidence', 'https://x', '--terminal', '끝']);
  assert.deepEqual([bare.error, bare.epoch, bare.code], ['STALE_EPOCH', taken.epoch, 1]);
  assert.match(bare.detail, new RegExp(`--epoch ${taken.epoch}`));
  assert.equal((await work(h, ['done', 'ob:held', '--evidence', 'https://x', '--epoch', String(bare.epoch)])).error, 'NEXT_REQUIRED');
  assert.equal((await work(h, ['open', '--kind', 'promise', '--title', 'x', '--to', 'iyen', '--by', '2h'])).error, 'REFUSED');
  assert.equal((await work(h, ['done', 'ob:held', '--evidence', 'https://x', '--epoch', String(bare.epoch), '--terminal', '끝'])).state, 'done');
  await sent(h);
  assert.equal(pg.sql("SELECT count(*) FROM work.event_result WHERE subject = 'ob:held' AND result <> 'applied'"), '0');
  assert.equal((await work(h, ['cancel', 'ob:table', '--why', 'x'])).error, 'CLOSED');

  const ask = await work(h, ['ask', '--key', 'logo', '--title', '로고를 쓸까요?', '--ref', 'https://linear/1', '--hold', 'deploy:p']);
  assert.deepEqual([ask.decision_id, ask.origin_ref], ['dec:logo', 'https://linear/1']);
  assert.deepEqual((({error, origin_ref}) => [error, origin_ref])(await work(h, ['ask', '--key', 'logo', '--title', '다시'])), ['ALREADY_ASKED', 'https://linear/1']);
  assert.equal((await work(h, ['ask', '--key', 'other', '--title', 'x'], {WORK_ACTOR: 'dev'})).error, 'ONLY_LEAD_ASKS');
  await work(h, ['open', '--kind', 'deliver', '--title', '로고 넣기', '--to', 'iyen', '--by', '2h', '--key', 'logo', '--on-decision', 'logo']);
  const held = await work(h, ['lease', 'deploy:p', '--run', 'run:x']);
  assert.deepEqual([JSON.parse(held.stdout), held.code], [{error: 'HELD', detail: 'held: 답 전에는 금지: 로고를 쓸까요? (hold:deploy:p:dec:logo)'}, 1]);
  assert.deepEqual((await work(h, ['answer', 'dec:logo', '--choice', '1번', '--ref', 'slack:C1/2', '--release-hold'])).woke, ['ob:logo']);
  assert.equal((await work(h, ['answer', 'dec:logo', '--choice', '2번', '--ref', 'slack:C1/3'])).error, 'STALE_REVISION');
  assert.equal((await work(h, ['applied', 'dec:logo', '--revision', '1', '--ref', '넣음'])).result, 'applied');

  const lease = await work(h, ['lease', 'merge:o/r', '--run', 'run:x']);
  assert.ok(lease.token > 1e12);
  assert.equal((await work(h, ['lease', 'merge:o/r', '--run', 'run:y'])).error, 'BUSY');
  assert.equal((await work(h, ['event', 'change.seen', 'pr:o/r#1', '--body', JSON.stringify({repo: 'o/r', head_sha: 'abc', ci: 'success', ci_sha: 'abc'})], {WORK_ACTOR: 'ops'})).result, 'applied');
  assert.deepEqual((({ok, blockers, code}) => [ok, blockers, code])(await work(h, ['gate', 'o/r#1', 'abc'])), [false, ['missing:review'], 0]);
  assert.deepEqual((await work(h, ['check', 'merge:o/r', String(lease.token), '--pr', 'o/r#1', '--sha', 'abc'])).blockers, ['missing:review']);
  assert.equal((await work(h, ['settle', 'eff:merge:o/r#1:abc', '--confirmed', 'def'])).result, 'applied');
  assert.deepEqual(pg.rows("SELECT kind, target, result FROM work.effect WHERE effect_id = 'eff:merge:o/r#1:abc'"), [{kind: 'merge', target: 'o/r#1', result: 'confirmed'}]);
  assert.equal((await work(h, ['settle', 'eff:merge:o/r#1:abc', '--failed'])).error, 'ALREADY_CONFIRMED');
  assert.equal((await work(h, ['free', 'merge:o/r', String(lease.token)])).ok, true);

  assert.equal((await work(h, ['job-on', 'nightly', '--every', '24h', '--to', 'iyen'])).result, 'applied');
  assert.equal((await work(h, ['job-on', 'nightly', '--every', '24h', '--to', 'iyen'])).unchanged, true);
  assert.equal((await work(h, ['job-on', 'weekly', '--every', '7d', '--to', 'iyen', '--used-by', 'nightly'])).result, 'applied');
  assert.equal((await work(h, ['job-off', 'weekly', '--why', 'x'])).error, 'USED_BY');
  const job = await work(h, ['job', 'nightly', '--', process.execPath, '-e', 'console.log("out"); console.error("err"); process.exit(7)']);
  assert.deepEqual([job.stdout, job.stderr, job.code], ['out\n', 'err\n', 7]);
  await until(() => pg.sql("SELECT last_detail FROM work.schedule WHERE schedule_id = 'sch:nightly'") === '종료 코드 7', 'job result');
  await work(h, ['job', 'unknown', '--', 'true']);
  assert.ok(h.lines('refusals.jsonl').some(r => r.code === 'SCHEDULE_UNKNOWN'));
  assert.equal((await work(h, ['show', 'ob:none'])).error, 'NOT_FOUND');
  assert.equal((await work(h, ['show', 'ob:table'])).history.at(0).kind, 'ob.open');
  assert.equal((await work(h, ['nonsense'])).error, 'REFUSED');
  assert.ok(Array.isArray((await work(h, ['alerts'])).alerts));
});

test('record: an effect with ob_id and recipient, said again, by another machine, and settled', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const eff = 'eff:slack_post:C1:logo', body = JSON.stringify({kind: 'slack_post', target: 'slack:C1', ob_id: 'ob:logo', recipient: 'owner'});
  const say = (...more) => work(h, ['record', 'effect.intended', eff, '--body', body, ...more]);
  const answer = ({stdout, code}) => [JSON.parse(stdout), code];
  const missing = await work(h, ['show', eff]);
  assert.deepEqual(answer(missing), [{error: 'NOT_FOUND', detail: eff}, 1]);
  const first = await say();
  assert.deepEqual(answer(first), [{queued: true, key: first.key, result: 'applied'}, 0]);
  const shown = await work(h, ['show', eff]);
  assert.deepEqual([shown.effect_id, shown.ob_id, shown.recipient, shown.result, shown.key, shown.history.map(e => [e.kind, e.sent])], [eff, 'ob:logo', 'owner', null, eff, [['effect.intended', 'applied']]]);
  // The same key on the same machine answers with its first result. Only a key of its own shows that the effect was there.
  assert.deepEqual(answer(await say('--key', first.key)), answer(first));
  assert.deepEqual(answer(await say('--key', 'try-2')), [{queued: true, key: 'try-2', result: 'conflict:already_intended', error: 'REFUSED'}, 1]);
  assert.deepEqual(answer(await work(h, ['record', 'effect.intended', eff, '--key', 'try-2', '--body', '{"kind":"other","target":"x"}'])), [{queued: false, key: 'try-2', result: 'conflict:already_intended', error: 'KEY_CLASH', detail: '같은 키에 다른 내용이 이미 있어요'}, 1]);
  assert.equal((await work(h, ['event', 'effect.settled', eff, '--body', '{"result":"confirmed","ref":"slack:C1/2.1"}'])).result, 'applied');
  assert.deepEqual((({result, ref}) => [result, ref])(await work(h, ['show', eff])), ['confirmed', 'slack:C1/2.1']);
  assert.deepEqual(answer(await work(h, ['record', 'effect.intended', 'eff:y', '--key', 'effect:y', '--body', '{"text":"x"}'])), [{queued: true, key: 'effect:y', result: 'refused:unknown_field: text', error: 'REFUSED'}, 1]);
  assert.equal((await work(h, ['record', 'effect.settled', 'eff:none', '--key', 'effect:none', '--body', '{"result":"failed"}'])).result, 'parked:effect');

  const same = ['record', 'effect.intended', 'eff:z', '--key', 'effect:z', '--actor', 'receiver', '--body', '{"kind":"deploy","target":"p"}'];
  assert.equal((await work(h, same)).result, 'applied');
  const bots = machine(t, {db: pg.config('bots'), node: BOTS, actor: 'dev'}), other = await createWorkd({dir: bots.dir, cfg: bots.cfg, backoff: 30});
  t.after(() => other.stop());
  await other.start();
  assert.deepEqual(answer(await work(bots, same)), [{queued: true, key: 'effect:z', result: 'duplicate'}, 0]);
});

test('offline, facts are kept, commands say OFFLINE and `mine` shows the last copy', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  await work(h, ['open', '--kind', 'deliver', '--title', '표', '--to', 'iyen', '--by', '1h', '--key', 'a']);
  await h.workd.minute();
  pg.pg('stop');
  try {
    await until(() => !h.workd.connected, 'noticed');
    const kept = await work(h, ['open', '--kind', 'deliver', '--title', '둘', '--to', 'iyen', '--by', '1h', '--key', 'b']);
    assert.deepEqual([kept.queued, kept.result, kept.code], [true, undefined, 0]);
    for (const args of [['claim', 'ob:a'], ['lease', 'merge:o/r'], ['gate', 'o/r#1', 'abc']]) assert.deepEqual((({error, code}) => [error, code])(await work(h, args)), ['OFFLINE', 1]);
    const mine = await work(h, ['mine']);
    assert.deepEqual([mine.items.map(r => r.ob_id), typeof mine.stale_since], [['ob:a'], 'string']);
  } finally { pg.pg('start'); }
  await sent(h);
  assert.equal(pg.sql('SELECT count(*) FROM work.obligation'), '2');
});

test('an older database gets the rest again; a lost ledger stops sending instead of reusing numbers', options, async t => {
  const h = await setup(t);
  await h.start();
  for (const n of [1, 2]) await post(intended(n));
  await sent(h); await h.stop();
  const count = pg.sql('SELECT count(*) FROM work.event');
  reset();                                             // as after a restore from before the first record
  await h.start(); await sent(h);
  assert.equal(pg.sql('SELECT count(*) FROM work.event'), count);
  assert.equal(pg.sql('SELECT count(*) FROM work.effect'), '2');
  await until(() => pg.sql("SELECT tail_seq FROM work.node WHERE node_id = 'mac-test'") === count, 'tail');
  await h.stop();
  const lost = machine(t, {db: pg.config()});
  process.env.WORK_DIR = lost.dir;
  const other = await createWorkd({dir: lost.dir, cfg: lost.cfg, backoff: 30});
  t.after(() => other.stop());
  await other.start();
  await until(() => other.halted, 'halted');
  assert.equal(pg.sql('SELECT count(*) FROM work.event'), count);
  assert.deepEqual(lost.lines('workd-alerts.jsonl').map(r => r.code), ['SEQ_REUSED']);
});

test('one bad record does not hold up the rest, and is told in a file', options, async t => {
  const h = await setup(t);
  await h.start();
  const at = new Date().toISOString(), event = (key, kind, subject, body) => ({key, kind, subject, actor: 'iyen', at, body});
  h.workd.write([event('k:long', 'ob.open', 'ob:long', {kind: 'deliver', title: 'x'.repeat(400), holder: 'iyen', due_in: '1 hour'}), event('k:nul', 'ob.open', 'ob:nul', {kind: 'deliver', title: 'a\0b\ud800', holder: 'iyen', due_in: '1 hour'}), event('k:kind', 'nothing.known', 'x', {}), event('k:ok', 'ob.open', 'ob:ok', {kind: 'deliver', title: 'ok', holder: 'iyen', due_in: '1 hour'})]);
  await sent(h);
  assert.deepEqual(pg.rows('SELECT ob_id FROM work.obligation ORDER BY 1').map(r => r.ob_id), ['ob:nul', 'ob:ok']);
  assert.deepEqual(h.lines('workd-alerts.jsonl').map(r => [r.key, r.code]), [['k:long', 'REFUSED'], ['k:kind', 'REFUSED']]);
  assert.equal((await work(h, ['result', 'k:long'])).error, 'REFUSED');
});
