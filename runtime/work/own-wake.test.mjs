// IYEN-400 criterion 15: what the lead did itself does not wake it. The real `work` command, workd, the real schema and
// the real gate. Set WORK_DB_PG to run them.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync, readFileSync, utimesSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {list} from '../inbox.mjs';
import {createWorkWake} from '../work-wake.mjs';
import {call} from './client.mjs';
import {hash} from './events.mjs';
import {database, machine, PG, until} from './fixtures.mjs';
import {isLead, own, PENDING_MS} from './own.mjs';
import {createWorkd} from './workd.mjs';

const options = {skip: PG ? false : 'WORK_DB_PG is not set'};
let pg;
before(() => { if (PG) { pg = database(); pg.sql('CREATE DATABASE blank TEMPLATE work', 'postgres'); } });
after(() => pg?.stop());

const LEAD = {HC_TERMINAL_ID: 'lead-term', IYEN_LEAD_TERMINAL: 'lead-term'};
// A lane on the lead's machine: the same actor name, the inherited lead name, its own terminal.
const LANE = {HC_TERMINAL_ID: 'lane-term', IYEN_LEAD_TERMINAL: 'lead-term'};

async function setup(t) {
  pg.sql('DROP DATABASE work WITH (FORCE)', 'postgres'); pg.sql('CREATE DATABASE work TEMPLATE blank', 'postgres');
  const m = machine(t, {db: pg.config()}), terminals = {}, inbox = join(m.home, 'wake');
  mkdirSync(inbox);
  for (const [key, value] of Object.entries({DORI_INBOX_DIR: inbox, DORI_CONFIG: join(m.home, 'absent.json')})) {
    const old = process.env[key]; process.env[key] = value;
    t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old);
  }
  const workd = await createWorkd({dir: m.dir, cfg: m.cfg, backoff: 30, intakeMs: 50, laneState: async lane => terminals[lane.key]});
  await workd.start();
  t.after(() => workd.stop());
  const sent = () => until(() => workd.connected && workd.spool.pending() === 0, 'everything sent');
  await sent();
  /** One look of a dispatcher that has just started: all it knows is what it left in the inbox folder. */
  const look = async () => {
    await sent();
    pg.sql('UPDATE work.node SET last_sync_at = clock_timestamp()');
    const gate = createWorkWake({dir: inbox, cfg: {}, ownDir: m.dir, readConfig: () => ({mode: 'on'}), query: () => call({op: 'wake-snapshot'}, {dir: m.dir, timeout: 5000})});
    gate.refresh(); await gate.ready; await gate.collect();
    return list(inbox).filter(e => e.source === 'work-wake');
  };
  const woke = async () => (await look()).map(e => `${e.wakeGate.reason} ${e.workSubject}`).sort();
  const work = (args, env = LEAD) => new Promise((done, fail) => execFile(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), ...args],
    {env: {...process.env, WORK_DIR: m.dir, HC_TERMINAL_ID: '', IYEN_LEAD_TERMINAL: '', ...env}},
    (error, stdout) => { const answer = JSON.parse(stdout); answer.error ? fail(new Error(stdout)) : done(answer); }));
  const open = (name, env, more = []) => work(['open', '--kind', 'check', '--title', name, '--to', 'iyen', '--by', '2h', '--key', name, ...more], env);
  const rev = ob => Number(pg.sql(`SELECT rev FROM work.obligation WHERE ob_id = '${ob}'`));
  const launch = async (key, more = {}) => {
    terminals[key] = {live: true, moved: Date.now()};
    writeFileSync(join(m.state, 'lanes', key + '.json'), JSON.stringify({key, title: key + ' 작업', openedAt: new Date().toISOString(), sessionRef: {runtime: 'hc', id: key}, ...more}));
    await workd.minute();   // workd reads the lane records once a minute
    await sent();
    assert.equal(pg.sql(`SELECT count(*) FROM work.obligation WHERE ob_id = 'ob:lane/${key}'`), '1');
  };
  assert.deepEqual(await woke(), []);   // the baseline: switched on with nothing open
  return {m, inbox, terminals, workd, sent, look, woke, work, open, rev, launch};
}

test('only the terminal start.ts named is the lead', () => {
  assert.equal(isLead(LEAD), true);
  assert.equal(isLead(LANE), false);
  assert.equal(isLead({}), false);
  assert.equal(isLead({HC_TERMINAL_ID: '', IYEN_LEAD_TERMINAL: ''}), false);
});

test('twenty works the lead puts in at once, a changed deadline and a launched lane wake nobody', options, async t => {
  const h = await setup(t);
  for (let i = 0; i < 20; i++) await h.open('own' + i);
  assert.deepEqual(await h.woke(), []);
  await h.work(['change', 'ob:own0', '--rev', '1', '--by', '5h', '--why', '기한만']);
  assert.equal(h.rev('ob:own0'), 2);
  assert.deepEqual(await h.woke(), []);
  await h.work(['change', 'ob:own1', '--rev', '1', '--to', 'iyen', '--why', '담당을 다시 적음']);
  await h.work(['done', 'ob:own2', '--evidence', '끝', '--next', 'iyen: 이어서 볼 것 @2h']);
  assert.deepEqual(await h.woke(), []);
  await h.launch('mine', {openedByLead: true});
  assert.deepEqual(await h.woke(), []);
});

test('what others hand over still wakes, also under the lead\'s own name', options, async t => {
  const h = await setup(t);
  await h.open('from-lane', LANE);
  await h.open('from-program', {});
  await h.launch('theirs');
  assert.deepEqual(await h.woke(), ['db_turn ob:from-lane', 'db_turn ob:from-program', 'db_turn ob:lane/theirs']);
});

test('the next works that follow what the lead closed or accepted wake nobody', options, async t => {
  const h = await setup(t);
  const then = JSON.stringify([{kind: 'check', title: '적어 둔 다음 일', holder: 'iyen', due_in: '2 hours'}]);
  await h.open('chain', LEAD, ['--then', then]);
  await h.work(['done', 'ob:chain', '--evidence', '끝', '--next', 'iyen: 더 볼 것 @2h']);
  await h.open('reviewed', LEAD, ['--then', then, '--accept-by', 'iyen']);
  await h.work(['done', 'ob:reviewed', '--evidence', '냄', '--next', 'iyen: 더 볼 것 @2h']);
  assert.deepEqual(await h.woke(), []);
  await h.work(['accept', 'ob:reviewed', '--submission', '1']);
  assert.equal(pg.sql("SELECT count(*) FROM work.obligation WHERE state = 'open' AND parent_id IN ('ob:chain', 'ob:reviewed')"), '4');
  assert.deepEqual(await h.woke(), []);
  await h.open('returned', LEAD, ['--accept-by', 'iyen']);
  await h.work(['done', 'ob:returned', '--evidence', '냄', '--terminal', '끝']);
  await h.work(['reject', 'ob:returned', '--submission', '1', '--why', '다시']);
  assert.deepEqual(await h.woke(), []);
});

test('the same next works wake the lead when somebody else closed or accepted', options, async t => {
  const h = await setup(t);
  const then = JSON.stringify([{kind: 'check', title: '적어 둔 다음 일', holder: 'iyen', due_in: '2 hours'}]);
  await h.open('chain', LEAD, ['--then', then]);
  await h.work(['done', 'ob:chain', '--evidence', '끝'], LANE);
  assert.deepEqual(await h.woke(), ['db_turn ob:chain>1']);
  await h.open('reviewed', LEAD, ['--then', then, '--accept-by', 'iyen']);
  await h.work(['done', 'ob:reviewed', '--evidence', '냄'], LANE);
  assert.equal((await h.look()).length, 2);   // it is the lead's to accept
  await h.work(['accept', 'ob:reviewed', '--submission', '1'], LANE);
  assert.deepEqual(await h.woke(), ['db_accept ob:reviewed', 'db_turn ob:chain>1', 'db_turn ob:reviewed>1']);
});

test('a deadline alone is no new turn whoever moved it, a new holder is', options, async t => {
  const h = await setup(t);
  await h.open('theirs', LANE);
  assert.equal((await h.look()).length, 1);
  await h.work(['change', 'ob:theirs', '--rev', '1', '--by', '5h', '--why', '레인이 기한만'], LANE);
  assert.equal((await h.look()).length, 1);
  pg.sql("UPDATE work.obligation SET due_at = due_at + interval '1 hour', rev = rev + 1 WHERE ob_id = 'ob:theirs'");
  assert.equal((await h.look()).length, 1);
  await h.work(['change', 'ob:theirs', '--rev', '3', '--to', 'iyen', '--why', '다시 넘김'], LANE);
  assert.equal((await h.look()).length, 2);
});

for (const [name, end] of [
  ['fails', h => { h.terminals.job = {at: Date.now(), outcome: 'failed'}; }],
  ['is done', h => { writeFileSync(join(h.m.state, 'lanes', 'job.json'), JSON.stringify({key: 'job', title: 'job 작업', openedAt: h.openedAt, closedAt: new Date().toISOString(), openedByLead: true, sessionRef: {runtime: 'hc', id: 'job'}})); }],
]) test('the lead waits for its lane and is woken once when it ' + name, options, async t => {
  const h = await setup(t);
  await h.launch('job', {openedByLead: true});
  h.openedAt = JSON.parse(readFileSync(join(h.m.state, 'lanes', 'job.json'), 'utf8')).openedAt;
  await h.open('after-job');
  await h.work(['wait', 'ob:after-job', '--rev', '1', '--after', 'ob:lane/job', '--why', '레인 결과']);
  assert.deepEqual(await h.woke(), []);
  end(h);
  await h.workd.minute();
  await h.sent();
  await h.workd.minute();
  await h.look();
  await h.look();
  assert.deepEqual((await h.woke()).map(w => w.split(' ')[1]), ['ob:after-job']);
});

test('the lead\'s own work that is late wakes it, also after it moved the deadline', options, async t => {
  const h = await setup(t);
  await h.open('late');
  await h.work(['change', 'ob:late', '--rev', '1', '--by', '1h', '--why', '당김']);
  assert.deepEqual(await h.woke(), []);
  pg.sql("UPDATE work.obligation SET due_at = clock_timestamp() - interval '1 min' WHERE ob_id = 'ob:late'; SELECT work.watch();");
  assert.deepEqual(await h.woke(), ['db_overdue ob:late']);
  assert.deepEqual(await h.woke(), ['db_overdue ob:late']);
});

test('a change the database refused leaves no mark, so the other one\'s change still wakes', options, async t => {
  const h = await setup(t);
  await h.open('raced', {});
  assert.equal((await h.look()).length, 1);
  pg.sql("UPDATE work.obligation SET epoch = epoch + 1, rev = rev + 1 WHERE ob_id = 'ob:raced'");   // somebody else, first
  await assert.rejects(h.work(['change', 'ob:raced', '--rev', '1', '--to', 'iyen', '--why', '늦음']), /STALE_REV/);
  assert.equal((await h.look()).length, 2);
});

test('while a command of the lead is not answered its turn waits, and a mark that stayed does not keep it', options, async t => {
  const h = await setup(t);
  await h.open('slow', {});
  const mark = join(h.m.dir, 'own', 'pending-' + hash('ob:slow', 32));
  mkdirSync(join(h.m.dir, 'own'), {recursive: true});
  writeFileSync(mark, '');
  assert.deepEqual(await h.woke(), []);
  const old = new Date(Date.now() - PENDING_MS - 1000);
  utimesSync(mark, old, old);
  assert.deepEqual(await h.woke(), ['db_turn ob:slow']);
  own('ob:slow', 1, h.m.dir);
  assert.equal((await h.look()).length, 1);
});
