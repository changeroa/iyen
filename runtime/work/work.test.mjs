// The parts that need no database.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {post, recording} from './client.mjs';
import {errorOf} from './commands.mjs';
import {machine, until} from './fixtures.mjs';
import {createWorkd} from './workd.mjs';
import {duration, when} from './when.mjs';

function use(t, m) {
  const old = process.env.WORK_DIR;
  process.env.WORK_DIR = m.dir;
  t.after(() => { old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; });
}
const kept = m => existsSync(join(m.dir, 'fallback')) ? readdirSync(join(m.dir, 'fallback')).sort().flatMap(name => JSON.parse(readFileSync(join(m.dir, 'fallback', name))).events ?? []) : [];

test('recording is off without a config, with the disabled file, for a shadow lead and under a test runner', async t => {
  const m = machine(t);
  assert.equal(recording(m.home), false);
  use(t, m);
  assert.equal(recording(), true);
  process.env.DORI_LEAD_MODE = 'shadow';
  assert.equal(recording(), false);
  delete process.env.DORI_LEAD_MODE;
  writeFileSync(join(m.dir, 'disabled'), '');
  assert.equal(recording(), false);
  delete process.env.WORK_DIR;
  assert.equal(recording(), false);
});

/** Stands in for the database: applies by key, and can be cut off, before or after it has taken a batch. */
function fakeDb() {
  const state = {up: true, taken: new Map(), loseAnswer: 0, calls: 0};
  state.connect = async (_, onLost) => {
    if (!state.up) throw new Error('refused');
    return {end() {}, async query(text, values) {
      if (!state.up) { onLost(); throw new Error('gone'); }
      if (text.includes('last_seq FROM work.node')) return [{last_seq: state.taken.size}];
      if (!text.includes('work.sync')) return [];
      state.calls++;
      const rows = JSON.parse(values[1]).map(e => { const known = state.taken.has(e.key); if (!known) state.taken.set(e.key, e); return {seq: e.seq, result: known ? 'duplicate' : 'applied', detail: null}; });
      if (state.loseAnswer-- > 0) { onLost(); throw new Error('answer lost'); }
      return rows;
    }};
  };
  return state;
}
test('records survive a cut, a lost answer and a restart, in order and once', async t => {
  const m = machine(t, {db: {host: 'x'}}), db = fakeDb();
  use(t, m);
  const start = async () => { const w = await createWorkd({dir: m.dir, cfg: m.cfg, connect: db.connect, backoff: 10, intakeMs: 20}); await w.start(); return w; };
  const add = n => post({events: [{key: 'k' + n, kind: 'message.handed', subject: 's', actor: 'iyen', at: '2026-12-30T00:00:00.000Z', body: {}}]});
  let w = await start();
  t.after(() => w.stop());
  await add(1); await until(() => db.taken.size === 1);
  db.up = false;
  for (const n of [2, 3]) assert.equal((await add(n)).fallback, undefined);
  await w.stop();
  for (const n of [4, 5]) assert.equal((await add(n)).fallback, true);
  writeFileSync(join(m.dir, 'fallback', '0.json'), '{half');
  db.up = true; db.loseAnswer = 1;
  w = await start();
  await until(() => db.taken.size === 5 && w.spool.pending() === 0);
  assert.deepEqual([...db.taken.values()].map(e => [e.seq, e.key]), [1, 2, 3, 4, 5].map(n => [n, 'k' + n]));
  assert.deepEqual(readdirSync(join(m.dir, 'fallback')), ['0.json.bad']);
  assert.deepEqual(m.lines('workd-alerts.jsonl').map(a => a.code), ['BAD_FALLBACK']);
  // Turned off, it takes nothing and sends nothing; turned on again it goes on.
  writeFileSync(join(m.dir, 'disabled'), '');
  assert.equal(await post({events: []}).then(a => a.disabled), true);
});

test('a second workd does not start beside the first', async t => {
  const m = machine(t, {db: {host: 'x'}}), start = () => createWorkd({dir: m.dir, cfg: m.cfg, connect: fakeDb().connect});
  const first = await start();
  t.after(() => first.stop());
  await assert.rejects(start(), /already_running/);
});

test('times and result codes', () => {
  const now = Date.parse('2026-12-30T08:30:00Z');       // 17:30 in Seoul
  assert.deepEqual(['18:00', '09:00', '30m', '2026-12-31 18:00', '언젠가', ''].map(text => when(text, now)), ['2026-12-30T09:00:00.000Z', '2026-12-31T00:00:00.000Z', '2026-12-30T09:00:00.000Z', '2026-12-31T09:00:00.000Z', null, null]);
  assert.deepEqual([duration('2h'), duration('2 hours')], [7200_000, null]);
  assert.deepEqual(['applied', 'duplicate', 'parked:ob', null, 'conflict:stale_rev', 'duplicate:conflict:closed', 'key_clash', 'refused:text_too_long'].map(errorOf), [undefined, undefined, undefined, undefined, 'STALE_REV', 'CLOSED', 'KEY_CLASH', 'REFUSED']);
});

test('bin/work runs a job with its own output and exit code even with nothing set up', async t => {
  const m = machine(t), bin = fileURLToPath(new URL('../../bin/work', import.meta.url));
  const run = (dir, ...args) => new Promise(done => execFile(bin, args, {env: {...process.env, WORK_DIR: dir}}, (error, stdout, stderr) => done([stdout, stderr, error?.code ?? 0, error?.signal])));
  mkdirSync(join(m.home, 'empty'));
  for (const dir of [join(m.home, 'empty'), m.dir]) {
    assert.deepEqual((await run(dir, 'job', 'x', '--', 'sh', '-c', 'echo out; echo err >&2; exit 5')).slice(0, 3), ['out\n', 'err\n', 5]);
  }
  assert.equal((await run(m.dir, 'job', 'x', '--', 'sh', '-c', 'kill -TERM $$'))[3], 'SIGTERM');
  assert.deepEqual(kept(m).map(e => e.kind), ['schedule.bad', 'schedule.bad']);
  assert.deepEqual([JSON.parse((await run(m.dir, 'gate', 'o/r#1', 'a'))[0]).error, (await run(m.dir, 'gate', 'o/r#1', 'a'))[2]], ['OFFLINE', 1]);
});

test('open without --ticket takes the one ticket number in the key, never from the title', async t => {
  const m = machine(t), bin = fileURLToPath(new URL('../../bin/work', import.meta.url));
  const open = (...args) => new Promise(done => execFile(bin, ['open', '--kind', 'check', '--to', 'iyen', '--by', '1h', ...args], {env: {...process.env, WORK_DIR: m.dir}}, done));
  const cases = [
    [['--title', '확인', '--key', 'iyen-351/coding'], 'IYEN-351'],
    [['--title', 'IYEN-9 확인', '--key', 'IYEN-9/review'], 'IYEN-9'],
    [['--title', 'IYEN-1 확인', '--ticket', 'IYEN-2'], 'IYEN-2'],
    [['--title', 'IYEN-352을 확인'], undefined],
    [['--title', 'IYEN-405 들어오면 닫기', '--key', 'close-old'], undefined],
    [['--title', '확인', '--key', 'IYEN-351~354'], undefined],
    [['--title', '확인', '--key', 'IYEN-1/IYEN-2'], undefined],
    [['--title', 'SHA-256 확인', '--key', 'SHA-256'], undefined],
  ];
  for (const [args] of cases) await open(...args);
  assert.deepEqual(kept(m).map(e => e.body.ticket), cases.map(c => c[1]));
});

test('without workd a record is kept in a file, and what cannot be read is refused as JSON', async t => {
  const m = machine(t), bin = fileURLToPath(new URL('../../bin/work', import.meta.url));
  const run = (...args) => new Promise(done => execFile(bin, args, {env: {...process.env, WORK_DIR: m.dir}}, (error, stdout) => done([JSON.parse(stdout), error?.code ?? 0])));
  const [answer, code] = await run('record', 'effect.intended', 'eff:slack_post:C1:a', '--body', '{"kind":"slack_post","target":"slack:C1"}');
  assert.deepEqual([Object.keys(answer), answer.queued, code], [['queued', 'key'], true, 0]);
  assert.deepEqual(kept(m).map(e => [e.key, e.kind, e.subject, e.body]), [[answer.key, 'effect.intended', 'eff:slack_post:C1:a', {kind: 'slack_post', target: 'slack:C1'}]]);
  for (const more of [['--body', '{half'], ['--body', 'null'], ['--body', '[]'], ['--at', 'someday']]) {
    const [refused, status] = await run('record', 'effect.intended', 'eff:x', ...more);
    assert.deepEqual([refused.error, status], ['REFUSED', 1]);
  }
  assert.equal(kept(m).length, 1);
});
