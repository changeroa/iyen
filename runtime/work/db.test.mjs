// workd and the `work` command against a real PostgreSQL 18 with the real schema. Skipped without WORK_DB_PG.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {after, before, test} from 'node:test';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {enqueue, list, readEvent, save} from '../inbox.mjs';
import {command} from '../inbox-command.mjs';
import {outbound} from '../outbound.mjs';
import {connect} from './db.mjs';
import {database, machine, NODE, PG, BOTS, until} from './fixtures.mjs';
import {audit, reconcile} from './nightly.mjs';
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
    h.workd = await createWorkd({dir: m.dir, cfg: m.cfg, backoff: 30, intakeMs: 100, laneState: async lane => h.terminals?.[lane.key], ...extra});
    await h.workd.start();
    return h.workd;
  }, async stop() { await h.workd?.stop(); h.workd = null; }};
  t.after(async () => { await h.stop(); old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; });
  return h;
}
const sent = h => until(() => h.workd.connected && h.workd.spool.pending() === 0, 'everything sent');
const owner = (h, n, more = {}) => ({source: 'slack', id: `C1.${n}.000001`, channel: 'C1', ts: `${1798600000 + n}.000001`, threadTs: `${1798600000 + n}.000001`, user: 'U1', owner: true, principal: true, text: '비밀스러운 본문이 여기 있어요 ' + n, config: h.slack, ...more});
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const work = (h, args, env = {}) => new Promise(resolve => execFile(process.execPath, [cli, ...args], {env: {...process.env, WORK_DIR: h.dir, HC_TERMINAL_ID: '', ...env}}, (error, stdout, stderr) => {
  let answer; try { answer = JSON.parse(stdout); } catch {}
  resolve({...answer, stdout, stderr, code: error?.code ?? 0});
}));

/** One owner message through the real programs: saved, handed over, answered, closed. */
async function conversation(h, n) {
  const item = owner(h, n);
  assert.equal(enqueue(item, h.inbox), true);
  const id = `slack-${item.id}`;
  save(h.inbox, {...readEvent(h.inbox, id), status: 'submitted', submittedAt: new Date().toISOString()});
  writeFileSync(join(h.inbox, 'active-event.json'), JSON.stringify({eventId: id}));
  await outbound({stateDir: h.state, service: 'slack', fields: {eventId: item.id, channel: 'C1', threadTs: item.ts}, text: '확인했어요. 18:00까지 정리해 드릴게요', item: readEvent(h.inbox, id), send: async () => ({channel: 'C1', ts: `${1798600500 + n}.000001`})});
  assert.equal(await command('finish', id, h.inbox), 'HANDLED ' + id);
}

test('an owner message is recorded from arrival to answer, without its text', options, async t => {
  const h = await setup(t);
  await h.start();
  await conversation(h, 1);
  await sent(h);
  const [message] = pg.rows('SELECT * FROM work.message');
  assert.equal(message.msg_key, 'msg:slack:C1/1798600001.000001#iyen');
  assert.deepEqual([message.sender, message.outcome, message.outcome_ref], ['owner', 'replied', 'slack:C1/1798600501.000001']);
  assert.ok(message.received_at && message.closed_at);
  const [ob] = pg.rows('SELECT * FROM work.obligation');
  assert.deepEqual([ob.ob_id, ob.state, ob.holder], ['ob:reply:' + message.msg_key, 'done', 'iyen']);
  assert.equal(Date.parse(ob.due_at) - Date.parse(message.posted_at), 120_000);
  const [effect] = pg.rows('SELECT * FROM work.effect');
  assert.deepEqual([effect.result, effect.recipient, effect.ob_id], ['confirmed', 'owner', ob.ob_id]);
  assert.equal(pg.sql("SELECT count(*) FROM work.event_result WHERE result <> 'applied'"), '0');
  assert.ok(!pg.sql('SELECT coalesce(string_agg(body::text, \'\'), \'\') FROM work.event').includes('본문'));
  // The promise in the post is only noted; the finish went through as before.
  assert.deepEqual(h.lines('refusals.jsonl').map(r => r.codes), [['OUTCOME_REQUIRED', 'PROMISE_UNREGISTERED']]);
});

test('with the database down, then workd killed, nothing changes for the programs and every record arrives once', options, async t => {
  const h = await setup(t);
  await h.start();
  await conversation(h, 1);
  await sent(h);
  pg.pg('stop');
  try {
    for (const n of [2, 3]) await conversation(h, n);
    await until(() => h.workd.spool.pending() > 0, 'records kept');
    await h.stop();                                    // now no socket either
    for (const n of [4, 5]) await conversation(h, n);
    await h.start();
    await conversation(h, 6);
  } finally { pg.pg('start'); }
  await sent(h);
  await h.workd.catchUp();
  await sent(h);
  assert.deepEqual(pg.rows('SELECT msg_key, received_at IS NOT NULL r, handed_at IS NOT NULL h, outcome FROM work.message ORDER BY msg_key').map(r => [r.r, r.h, r.outcome]), Array(6).fill([true, true, 'replied']));
  assert.equal(pg.sql("SELECT count(*) FROM work.effect WHERE result = 'confirmed'"), '6');
  assert.equal(pg.sql('SELECT count(*) = max(node_seq) AND max(node_seq) = (SELECT last_seq FROM work.node WHERE node_id = \'mac-test\') FROM work.event'), 't');
  assert.equal(pg.sql("SELECT count(*) FROM work.event WHERE kind = 'noop'"), '0');
  assert.equal(pg.sql("SELECT count(*) FROM work.event_result WHERE result <> 'applied'"), '0');
});

test('a hung workd holds a program for 0.3 seconds at most, and both copies of the record are one', options, async t => {
  const h = await setup(t);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./workd.mjs', import.meta.url))], {env: {...process.env, WORK_DIR: h.dir}, stdio: 'ignore'});
  t.after(() => child.kill('SIGKILL'));
  await until(() => existsSync(join(h.dir, 'workd.sock')), 'workd up');
  child.kill('SIGSTOP');
  const started = performance.now();
  await conversation(h, 1);                            // three waits: before the post, after it, and the finish
  assert.ok(performance.now() - started < 1500, `${performance.now() - started} ms`);
  child.kill('SIGCONT');
  await until(() => pg.sql("SELECT count(*) FROM work.message WHERE outcome = 'replied'") === '1', 'recorded');
  await until(() => pg.sql('SELECT count(*) FROM work.event') === pg.sql('SELECT last_seq FROM work.node WHERE node_id = \'mac-test\''), 'no gaps');
  assert.equal(pg.sql("SELECT count(*) FROM work.event WHERE kind = 'message.closed'"), '1');
});

test('messages no hook recorded are found in the inbox files', options, async t => {
  const h = await setup(t);
  delete process.env.WORK_DIR;                          // the hooks are off under the test runner without it
  await conversation(h, 1);
  process.env.WORK_DIR = h.dir;
  await h.start();
  await sent(h);
  // Handled before this machine began to record: not taken in.
  assert.equal(pg.sql('SELECT count(*) FROM work.message'), '0');
  delete process.env.WORK_DIR;
  await conversation(h, 2);
  enqueue(owner(h, 3, {principal: undefined, owner: false, mention: true}), h.inbox);
  enqueue({source: 'stall', id: 's1', text: '[STALL] x'}, h.inbox);
  process.env.WORK_DIR = h.dir;
  assert.ok(await h.workd.catchUp() >= 4);
  assert.equal(await h.workd.catchUp(), 0);
  await sent(h);
  assert.deepEqual(pg.rows('SELECT sender, outcome FROM work.message ORDER BY msg_key'), [{sender: 'owner', outcome: 'replied'}, {sender: 'slack:U1', outcome: null}]);
});

test('a lane is opened, claimed and closed; a second lane for the same work is only noted', options, async t => {
  const h = await setup(t);
  h.terminals = {a: {live: true, moved: Date.now()}, b: {live: true, moved: Date.now()}, c: {outcome: 'lost', detail: '창을 찾을 수 없음'}};
  await h.start();
  const lane = (key, more = {}) => writeFileSync(join(h.state, 'lanes', key + '.json'), JSON.stringify({key, title: `IYEN-9 ${key}`, task: 'coding', thread: 'slack:C1/1.1', done: 'merged o/r#1', brief: '/secret/brief.md',
    openedAt: new Date(Date.now() + 1000).toISOString(), sessionRef: {runtime: 'hc', id: `box/t-${key}`}, ...more}));
  lane('a'); lane('c', {task: 'review'});
  await h.workd.minute(); await sent(h); await h.workd.minute(); await sent(h);
  lane('b');
  await h.workd.minute(); await sent(h); await h.workd.minute(); await sent(h);
  const runs = () => Object.fromEntries(pg.rows('SELECT address, ob_id, outcome FROM work.run').map(r => [r.address, [r.ob_id, r.outcome]]));
  assert.deepEqual(runs(), {'box/t-a': ['ob:IYEN-9/coding', null], 'box/t-b': ['ob:IYEN-9/coding', null], 'box/t-c': ['ob:IYEN-9/review', 'lost']});
  assert.match(pg.sql("SELECT claimed_run FROM work.obligation WHERE ob_id = 'ob:IYEN-9/coding'"), /^run:box\/t-a:/);
  assert.deepEqual(h.lines('refusals.jsonl').map(r => r.code), ['CLAIMED_BY']);
  const file = join(h.state, 'lanes/a.json');
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), closedAt: new Date(Date.now() + 2000).toISOString()}));
  await h.workd.minute(); await sent(h); await h.workd.minute(); await sent(h);
  assert.deepEqual(pg.rows("SELECT state, evidence FROM work.obligation WHERE ob_id = 'ob:IYEN-9/coding'"), [{state: 'done', evidence: 'merged o/r#1'}]);
  assert.equal(runs()['box/t-a'][1], 'ok');
  assert.equal(pg.sql("SELECT count(*) FROM work.event_result WHERE result <> 'applied'"), '0');
  assert.ok(!pg.sql("SELECT string_agg(body::text, '') FROM work.event").includes('brief'));
  // The same work once more is a new piece of work.
  lane('d'); h.terminals.d = {live: true};
  await h.workd.minute(); await sent(h);
  assert.equal(runs()['box/t-d'][0], 'ob:IYEN-9/coding#2');
});

test('turns of role bots become runs', options, async t => {
  const h = await setup(t, {db: pg.config('bots'), node: BOTS, actor: 'dev'}), at = Date.now() + 1000;
  const turns = [{role: 'dev', key: 'C1/1.1', mention: '2.000001', receivedAt: at, startedAt: at, endedAt: at + 5, outcome: 'replied'}, {role: 'dev', key: 'C1/1.1', receivedAt: at, startedAt: at + 10, endedAt: at + 20, outcome: 'failed', error: 'secret text'}];
  await h.start();
  writeFileSync(h.cfg.turns, turns.map(turn => JSON.stringify(turn) + '\n').join('') + '{"half');
  await h.workd.catchUp(); await sent(h);
  assert.deepEqual(pg.rows('SELECT outcome, ob_id FROM work.run ORDER BY started_at'), [{outcome: 'ok', ob_id: 'ob:reply:msg:slack:C1/2.000001#dev'}, {outcome: 'failed', ob_id: null}]);
  const db = await connect(pg.config('bots')); t.after(() => db.end());
  const {turns: found} = await reconcile({cfg: h.cfg, query: db.query, from: at - 1, until: at + 60_000});
  assert.deepEqual(found, {files: 2, matched: 2, missing: [], extra: []});
});

test('the nightly comparison names what is missing, and the audit finds text that should not be there', options, async t => {
  const h = await setup(t);
  await h.start();
  await conversation(h, 1);
  await sent(h);
  const db = await connect(pg.config()); t.after(() => db.end());
  const compare = () => reconcile({cfg: h.cfg, query: db.query, from: Date.now() - 60_000, until: Date.now() + 60_000});
  assert.deepEqual((await compare()).inbox, {files: 1, matched: 1, missing: [], extra: []});
  assert.deepEqual((await audit({cfg: h.cfg, query: db.query, spool: h.workd.spool})).found, []);
  delete process.env.WORK_DIR;
  enqueue(owner(h, 2), h.inbox);
  process.env.WORK_DIR = h.dir;
  assert.deepEqual((await compare()).inbox.missing, [{key: 'msg:slack:C1/1798600002.000001#iyen', lacks: ['row']}]);
  await work(h, ['open', '--kind', 'followup', '--title', '비밀스러운 본문이 여기 있어요 1', '--to', 'iyen', '--by', '1h', '--source', 'xoxb-1234567890-abc']);
  const {found} = await audit({cfg: h.cfg, query: db.query, spool: h.workd.spool});
  assert.ok(found.some(f => f.field === 'title' && f.why.includes('message_text')) && found.some(f => f.field === 'source_ref' && f.why.includes('looks_secret')));
});

test('work commands answer with the fields and codes of the interface', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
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
  assert.equal((await work(h, ['cancel', 'ob:table', '--why', 'x'])).error, 'CLOSED');

  const ask = await work(h, ['ask', '--key', 'logo', '--title', '로고를 쓸까요?', '--ref', 'https://linear/1', '--hold', 'deploy:p']);
  assert.deepEqual([ask.decision_id, ask.origin_ref], ['dec:logo', 'https://linear/1']);
  assert.deepEqual((({error, origin_ref}) => [error, origin_ref])(await work(h, ['ask', '--key', 'logo', '--title', '다시'])), ['ALREADY_ASKED', 'https://linear/1']);
  assert.equal((await work(h, ['ask', '--key', 'other', '--title', 'x'], {WORK_ACTOR: 'dev'})).error, 'ONLY_LEAD_ASKS');
  await work(h, ['open', '--kind', 'deliver', '--title', '로고 넣기', '--to', 'iyen', '--by', '2h', '--key', 'logo', '--on-decision', 'logo']);
  assert.equal((await work(h, ['lease', 'deploy:p', '--run', 'run:x'])).error, 'HELD');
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
  await conversation(h, 1); await conversation(h, 2);
  await sent(h); await h.stop();
  const count = pg.sql('SELECT count(*) FROM work.event');
  reset();                                             // as after a restore from before the first record
  await h.start(); await sent(h);
  assert.equal(pg.sql('SELECT count(*) FROM work.event'), count);
  assert.equal(pg.sql('SELECT count(*) FROM work.message WHERE outcome = \'replied\''), '2');
  await until(() => pg.sql("SELECT tail_seq FROM work.node WHERE node_id = 'mac-test'") === count, 'tail');
  await h.stop();
  const lost = machine(t, {db: pg.config()});
  process.env.WORK_DIR = lost.dir;
  const other = await createWorkd({dir: lost.dir, cfg: lost.cfg, backoff: 30}); await other.start();
  await until(() => other.halted, 'halted');
  await other.stop();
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
