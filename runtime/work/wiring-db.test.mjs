// The existing programs, workd and a real PostgreSQL 18 with the real schema. Set WORK_DB_PG to run them.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {command} from '../inbox-command.mjs';
import {enqueue, readEvent, save} from '../inbox.mjs';
import {noteHanded, noteReceived} from './hooks.mjs';
import {outbound} from '../outbound.mjs';
import {connect} from './db.mjs';
import {BOTS, database, machine, NODE, PG, until} from './fixtures.mjs';
import {audit, reconcile, suspicious} from './nightly.mjs';
import {createWorkd} from './workd.mjs';

process.env.IYEN_PRIVATE_DIR = fileURLToPath(new URL('../../private.example', import.meta.url));
const options = {skip: PG ? false : 'WORK_DB_PG is not set'}, DEV = 'U0TEST00036';
let pg, blank;
before(() => { if (PG) { pg = database(); pg.sql('CREATE DATABASE blank TEMPLATE work', 'postgres'); blank = true; } });
after(() => pg?.stop());

async function setup(t, more = {}) {
  if (blank) { pg.sql('DROP DATABASE work WITH (FORCE)', 'postgres'); pg.sql('CREATE DATABASE work TEMPLATE blank', 'postgres'); }
  const old = process.env.WORK_DIR, h = join_(t, more);
  process.env.WORK_DIR = h.dir;
  t.after(() => { old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; });
  return h;
}
function join_(t, more = {}) {
  const m = machine(t, {db: pg.config(), ...more}), h = {...m, terminals: {}, async start() {
    h.workd = await createWorkd({dir: m.dir, cfg: m.cfg, backoff: 30, intakeMs: 50, laneState: async lane => h.terminals[lane.key]});
    await h.workd.start();
  }, async stop() { await h.workd?.stop(); h.workd = null; }};
  t.after(() => h.stop());
  return h;
}
const sent = h => until(() => h.workd.connected && h.workd.spool.pending() === 0, 'everything sent');
const wrong = () => pg.rows("SELECT e.kind, r.result, r.detail FROM work.event_result r JOIN work.event e USING (event_id) WHERE r.result <> 'applied'");
const events = () => pg.rows('SELECT kind, subject, body FROM work.event ORDER BY event_id');
/** What the watch would say about runs, this long from now. */
const alarms = later => pg.rows(`SELECT rule, subject FROM work.problems(clock_timestamp() + interval '${later}') WHERE rule LIKE 'run_%' ORDER BY rule, subject`);
const work = (h, args, env = {}) => new Promise(done => execFile(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), ...args], {env: {...process.env, WORK_DIR: h.dir, HC_TERMINAL_ID: '', ...env}}, (error, stdout) => done({...JSON.parse(stdout), code: error?.code ?? 0})));

const owner = (h, n, more = {}) => ({source: 'slack', id: `C1.${n}.000001`, channel: 'C1', ts: `${1798600000 + n}.000001`, threadTs: `${1798600000 + n}.000001`, user: 'U1', owner: true, principal: true, text: '비밀스러운 본문이 여기 있어요 ' + n, config: h.slack, ...more});
function take(h, item) {
  assert.equal(enqueue(item, h.inbox), true);
  const id = `slack-${item.id}`;
  save(h.inbox, {...readEvent(h.inbox, id), status: 'submitted', submittedAt: new Date().toISOString()});
  void noteHanded([readEvent(h.inbox, id)], h.inbox);    // as the dispatcher does
  writeFileSync(join(h.inbox, 'active-event.json'), JSON.stringify({eventId: id}));
  return id;
}
const post = (h, item, ts, text = '확인했어요. 18:00까지 정리해 드릴게요') => outbound({stateDir: h.state, service: 'slack', fields: {eventId: item.id, channel: 'C1', threadTs: item.ts}, text, item, send: async () => ({channel: 'C1', ts})});
/** One owner message through the real programs: saved, given to the lead, answered, closed. */
async function conversation(h, n) {
  const item = owner(h, n), id = take(h, item);
  await post(h, item, `${1798600500 + n}.000001`);
  assert.equal(await command('finish', id, h.inbox), 'HANDLED ' + id);
}

test('an owner message is recorded from arrival to answer, without its text', options, async t => {
  const h = await setup(t);
  await h.start();
  await conversation(h, 1);
  await sent(h);
  const [message] = pg.rows('SELECT * FROM work.message');
  assert.deepEqual([message.msg_key, message.sender, message.outcome, message.outcome_ref], ['msg:slack:C1/1798600001.000001#iyen', 'owner', 'replied', 'slack:C1/1798600501.000001']);
  assert.ok(message.received_at && message.handed_at && message.closed_at);
  const [ob] = pg.rows('SELECT * FROM work.obligation');
  assert.deepEqual([ob.ob_id, ob.state, ob.holder], ['ob:reply:' + message.msg_key, 'done', 'iyen']);
  assert.deepEqual(pg.rows('SELECT result, recipient, ob_id FROM work.effect'), [{result: 'confirmed', recipient: 'owner', ob_id: ob.ob_id}]);
  assert.deepEqual(pg.rows('SELECT kind, outcome, ob_id FROM work.run'), [{kind: 'turn', outcome: 'ok', ob_id: ob.ob_id}]);
  assert.deepEqual(wrong(), []);
  assert.doesNotMatch(JSON.stringify(events()), /본문|정리해/);
  assert.ok(events().every(e => Object.values(e.body).every(v => typeof v !== 'string' || v.length <= 200)));
  assert.deepEqual(h.lines('refusals.jsonl').map(r => r.code), ['PROMISE_UNREGISTERED']);
  assert.deepEqual(alarms('1 hour'), []);
});

test('the owner answer is late from when the words arrived, and an answer that went out closes it before the finish', options, async t => {
  const h = await setup(t);
  await h.start();
  const late = later => pg.rows(`SELECT subject FROM work.problems(clock_timestamp() + interval '${later}') WHERE rule = 'overdue'`).length;
  // Said long before it arrived: the two minutes start at the arrival.
  const item = owner(h, 1), id = take(h, item);
  await sent(h);
  assert.deepEqual([late('1 minute'), late('150 seconds')], [0, 1]);
  await post(h, item, '1798600501.000001');
  await sent(h);
  assert.equal(late('150 seconds'), 0);
  assert.equal(await command('finish', id, h.inbox), 'HANDLED ' + id);
  await sent(h);
  assert.deepEqual(wrong(), []);
  assert.equal(pg.rows('SELECT * FROM work.event_key_clash').length, 0);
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
  await until(() => h.workd.connected && h.workd.spool.pending() === 0, 'everything sent');
  await h.workd.catchUp();
  await until(() => h.workd.spool.pending() === 0, 'everything sent');
  assert.deepEqual(h.workd.spool.scanned(), []);       // what waited in files was recorded by the programs
  assert.deepEqual(pg.rows('SELECT received_at IS NOT NULL r, handed_at IS NOT NULL h, outcome FROM work.message').map(r => [r.r, r.h, r.outcome]), Array(6).fill([true, true, 'replied']));
  assert.deepEqual(pg.rows('SELECT kind, count(*) FROM work.event GROUP BY kind ORDER BY kind'), ['effect.intended', 'effect.settled', 'message.closed', 'message.handed', 'message.received', 'run.ended', 'run.started'].map(kind => ({kind, count: 6})));
  assert.equal(pg.sql("SELECT max(node_seq) = count(*) AND max(node_seq) = (SELECT last_seq FROM work.node WHERE node_id = 'mac-test') FROM work.event"), 't');
  assert.deepEqual(wrong(), []);
});

test('a hung workd does not hold the post, and what it missed arrives once when it goes on', options, async t => {
  const h = await setup(t), child = spawn(process.execPath, [fileURLToPath(new URL('./workd.mjs', import.meta.url))], {env: {...process.env, WORK_DIR: h.dir}, stdio: 'ignore'});
  t.after(() => child.kill('SIGKILL'));
  await until(() => existsSync(join(h.dir, 'workd.sock')), 'workd up');
  child.kill('SIGSTOP');
  const started = performance.now();
  await conversation(h, 1);
  const took = performance.now() - started;
  assert.ok(took < 500, `${took} ms`);
  child.kill('SIGCONT');
  await until(() => pg.sql("SELECT count(*) FROM work.message WHERE outcome = 'replied'") === '1', 'recorded', 20_000);
  await until(() => pg.sql("SELECT count(*) FROM work.effect WHERE result = 'confirmed'") === '1', 'the post');
  assert.equal(pg.sql("SELECT count(*) FROM work.event WHERE kind = 'message.closed'"), '1');
  assert.deepEqual(pg.rows("SELECT result FROM work.event_result WHERE result NOT IN ('applied')"), []);
});

test('messages no hook recorded are found in the inbox files; older ones are left alone', options, async t => {
  const h = await setup(t), hidden = async fn => { delete process.env.WORK_DIR; try { await fn(); } finally { process.env.WORK_DIR = h.dir; } };
  await hidden(() => conversation(h, 1));               // before this machine began to record
  await h.start();
  await sent(h);
  assert.equal(pg.sql('SELECT count(*) FROM work.message'), '0');
  await hidden(async () => {
    await conversation(h, 2);
    enqueue(owner(h, 3, {principal: undefined, owner: false, mention: true}), h.inbox);
    enqueue({source: 'stall', id: 's1', text: '[STALL] x'}, h.inbox);
    enqueue({source: 'slack', id: 'odd', channel: 'C1', ts: 'x'}, h.inbox);
  });
  assert.equal(await h.workd.catchUp(), 6);
  assert.equal(await h.workd.catchUp(), 0);
  await sent(h);
  assert.deepEqual(pg.rows('SELECT sender, outcome FROM work.message ORDER BY msg_key'), [{sender: 'owner', outcome: 'replied'}, {sender: 'slack:U1', outcome: null}]);
});

const unrecorded = async (h, fn) => { delete process.env.WORK_DIR; try { return await fn(); } finally { process.env.WORK_DIR = h.dir; } };
const inboxMisses = async (h, t) => {
  const db = await connect(pg.config()); t.after(() => db.end());
  return async () => (await reconcile({cfg: h.cfg, query: db.query, spool: h.workd.spool, places: {inboxes: [h.inbox], lanes: [], turns: join(h.home, 'none')},
    from: Date.now() - 60_000, until: Date.now() + 60_000})).inbox.missing.map(m => m.filled);
};

test('a missed hook stays missing after the close hook repeats the item, until its own record arrives', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const misses = await inboxMisses(h, t);
  const item = owner(h, 1), id = await unrecorded(h, () => take(h, item));
  await h.workd.catchUp();                              // neither hook got through
  await command('finish', id, h.inbox);                 // its hook repeats the whole item
  await sent(h);
  assert.deepEqual(await misses(), [['received_at', 'handed_at']]);
  await noteReceived(readEvent(h.inbox, id), h.inbox);  // late after all
  await noteHanded([{...readEvent(h.inbox, id), status: 'submitted'}], h.inbox);
  await sent(h);
  assert.deepEqual(await misses(), []);
});

test('a hook missed on an item closed before the look is missing too', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const misses = await inboxMisses(h, t);
  const item = owner(h, 1), id = await unrecorded(h, () => take(h, item));
  await command('finish', id, h.inbox);
  await sent(h);
  assert.equal(await h.workd.catchUp(), 0);
  assert.deepEqual(await misses(), [['received_at', 'handed_at']]);
});

/** A lead that takes the item before the dispatcher saw it in the session: the file never says `submitted`. */
function takeEarly(h, item) {
  assert.equal(enqueue(item, h.inbox), true);
  const id = `slack-${item.id}`;
  save(h.inbox, {...readEvent(h.inbox, id), status: 'dispatching'});
  writeFileSync(join(h.inbox, 'active-event.json'), JSON.stringify({eventId: id}));
  return id;
}

test('accept records the hand-over at once, when the lead finishes before the dispatcher ever marked the item', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const misses = await inboxMisses(h, t);
  const id = takeEarly(h, owner(h, 1));
  await command('accept', id, h.inbox);
  await sent(h);
  const handedAt = () => pg.rows('SELECT handed_at FROM work.message')[0].handed_at;
  const {at} = JSON.parse(readFileSync(join(h.inbox, 'receipts', id + '.accept.json')));
  assert.equal(new Date(handedAt()).toISOString(), at);
  await command('finish', id, h.inbox);
  await sent(h);
  assert.deepEqual(await misses(), []);
  assert.deepEqual(h.workd.spool.scanned(), []);
  assert.deepEqual(pg.rows('SELECT outcome FROM work.run'), [{outcome: 'ok'}]);
  assert.deepEqual(wrong(), []);
});

test('an accept that was not recorded counts as a missed hand-over', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const misses = await inboxMisses(h, t);
  const id = takeEarly(h, owner(h, 1));
  await sent(h);
  await unrecorded(h, () => command('accept', id, h.inbox));
  await command('finish', id, h.inbox);                 // fills it from the accept receipt
  await sent(h);
  assert.deepEqual(await misses(), [['handed_at']]);
  assert.ok(pg.rows('SELECT handed_at FROM work.message')[0].handed_at);
});

test('what came before recording began is filled by the close hook without counting', options, async t => {
  const h = await setup(t), item = owner(h, 1), id = await unrecorded(h, () => take(h, item));
  await new Promise(done => setTimeout(done, 5));
  await h.start(); await sent(h);
  await command('finish', id, h.inbox);
  await sent(h);
  assert.deepEqual(h.workd.spool.scanned(), []);
});

test('a finish without an accept or the dispatcher mark hands the item over as it finishes', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const misses = await inboxMisses(h, t);
  const id = takeEarly(h, owner(h, 1));
  await sent(h);
  await command('finish', id, h.inbox);
  await sent(h);
  const [message] = pg.rows('SELECT handed_at, closed_at FROM work.message');
  assert.equal(message.handed_at, message.closed_at);
  assert.deepEqual(await misses(), []);
  assert.deepEqual(h.workd.spool.scanned(), []);
  assert.deepEqual(wrong(), []);
});

test('such a finish that no hook recorded counts as a missed hand-over', options, async t => {
  const h = await setup(t);
  await h.start(); await sent(h);
  const misses = await inboxMisses(h, t);
  const id = takeEarly(h, owner(h, 1));
  await sent(h);
  await unrecorded(h, () => command('finish', id, h.inbox));
  assert.deepEqual(await misses(), [undefined]);      // nothing has filled it yet
  await h.workd.catchUp();
  await sent(h);
  assert.deepEqual(await misses(), [['handed_at', 'closed_at']]);
  assert.ok(pg.rows('SELECT handed_at FROM work.message')[0].handed_at);
});

const lane = (h, key, more = {}) => writeFileSync(join(h.state, 'lanes', key + '.json'), JSON.stringify({key, title: `IYEN-9 ${key}`, task: 'coding', thread: 'slack:C1/1.1', done: 'merged o/r#1', brief: '/secret/brief.md',
  openedAt: new Date(Date.now() + 5).toISOString(), sessionRef: {runtime: 'hc', id: `box/t-${key}`}, ...more}));
const closeLane = (h, key) => { const file = join(h.state, 'lanes', key + '.json'); writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), closedAt: new Date().toISOString()})); };
const minutes = async (h, n = 2) => { for (let i = 0; i < n; i++) { await h.workd.minute(); await sent(h); } };

test('a lane is opened, claimed and closed; a second lane for the same work is only noted', options, async t => {
  const h = await setup(t);
  h.terminals = {a: {live: true}, b: {live: true}, d: {live: true}, c: {outcome: 'lost', detail: '창을 찾을 수 없음'}};
  await h.start(); await sent(h);
  lane(h, 'a'); lane(h, 'c', {task: 'review'}); await minutes(h);
  lane(h, 'b'); await minutes(h);
  const runs = () => Object.fromEntries(pg.rows('SELECT address, ob_id, outcome FROM work.run').map(r => [r.address, [r.ob_id, r.outcome]]));
  assert.deepEqual(runs(), {'box/t-a': ['ob:IYEN-9/coding', null], 'box/t-b': ['ob:IYEN-9/coding', null], 'box/t-c': ['ob:IYEN-9/review', 'lost']});
  assert.match(pg.sql("SELECT claimed_run FROM work.obligation WHERE ob_id = 'ob:IYEN-9/coding'"), /^run:box\/t-a:/);
  assert.deepEqual(h.lines('refusals.jsonl').map(r => r.code), ['CLAIMED_BY']);
  closeLane(h, 'b'); await minutes(h);                  // the second one ends and leaves the work to the first
  assert.equal(pg.sql("SELECT state FROM work.obligation WHERE ob_id = 'ob:IYEN-9/coding'"), 'open');
  closeLane(h, 'a'); await minutes(h);
  assert.deepEqual(pg.rows("SELECT state, evidence FROM work.obligation WHERE ob_id = 'ob:IYEN-9/coding'"), [{state: 'done', evidence: 'merged o/r#1'}]);
  assert.deepEqual([runs()['box/t-a'][1], runs()['box/t-b'][1]], ['ok', 'ok']);
  lane(h, 'd'); await minutes(h);                       // the same work once more is a new piece of work
  assert.equal(runs()['box/t-d'][0], 'ob:IYEN-9/coding#2');
  assert.deepEqual(wrong(), []);
  assert.ok(!JSON.stringify(events()).includes('brief'));
});

test('a cancelled lane cancels its work instead of finishing it, unless the successor carries it on', options, async t => {
  const h = await setup(t);
  h.terminals = {a: {live: true}, b: {live: true}, c: {live: true}};
  await h.start(); await sent(h);
  const cancel = (key, successor) => { const file = join(h.state, 'lanes', key + '.json'), at = new Date().toISOString();
    writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), closedAt: at, cancelled: {at, reason: '막힘', successor}})); };
  const state = task => pg.rows(`SELECT state FROM work.obligation WHERE ob_id = 'ob:IYEN-9/${task}'`)[0].state;
  lane(h, 'a'); lane(h, 'c', {task: 'review'}); await minutes(h);
  lane(h, 'b'); await minutes(h);
  cancel('a', 'b'); cancel('c'); await minutes(h);
  assert.deepEqual([state('coding'), state('review')], ['open', 'cancelled']);
  assert.equal(pg.sql("SELECT terminal_reason FROM work.obligation WHERE ob_id = 'ob:IYEN-9/review'"), '막힘');
  assert.deepEqual(wrong(), []);
});

test('lanes cancelled together all end in one look, with their work cancelled', options, async t => {
  const h = await setup(t), keys = ['a', 'b', 'c'];
  h.terminals = {a: {live: true}, b: {live: true}, c: {live: true}};
  await h.start(); await sent(h);
  for (const key of keys) lane(h, key, {task: key});
  await minutes(h);
  for (const key of keys) {
    const file = join(h.state, 'lanes', key + '.json'), at = new Date().toISOString();
    writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), closedAt: at, cancelled: {at, reason: '창이 꺼짐'}}));
  }
  await h.workd.minute();
  await sent(h);
  assert.deepEqual(pg.rows('SELECT o.state, r.ended_at IS NOT NULL AS ended FROM work.run r JOIN work.obligation o USING (ob_id)'),
    keys.map(() => ({state: 'cancelled', ended: true})));
  assert.deepEqual(wrong(), []);
});

test('handing over: the lead calls a role bot, and its run ends as handed before its work closes', options, async t => {
  const h = await setup(t), item = owner(h, 1);
  await h.start();
  const id = take(h, item);
  // Asked in another thread: this hands the work over and is not the answer to the owner.
  await outbound({stateDir: h.state, service: 'slack', fields: {eventId: item.id, channel: 'C1', threadTs: '1798600400.000001'}, text: `<@${DEV}> 로고를 바꿔 주세요`, item, send: async () => ({channel: 'C1', ts: '1798600501.000001'})});
  await command('finish', id, h.inbox);
  await sent(h);
  const order = events().map(e => e.kind);
  assert.ok(order.indexOf('run.ended') < order.indexOf('message.closed'));
  assert.deepEqual(events().filter(e => e.kind === 'run.ended').map(e => e.body.outcome), ['handed']);
  assert.deepEqual(pg.rows("SELECT ob_id, holder, state FROM work.obligation WHERE holder = 'dev'"), [{ob_id: 'ob:reply:msg:slack:C1/1798600501.000001#dev', holder: 'dev', state: 'open'}]);
  assert.deepEqual([wrong(), alarms('1 hour')], [[], []]);
});

test('handing over: work change --to ends the run of the lead\'s lane or of a role bot as handed first, and no alarm follows', options, async t => {
  const h = await setup(t), bots = join_(t, {db: pg.config('bots'), node: BOTS, actor: 'dev'});
  h.terminals = {a: {live: true}};
  await h.start(); await bots.start(); await sent(h);
  lane(h, 'a'); await minutes(h);
  const change = (m, ob, to, env, rev = '1') => work(m, ['change', ob, '--rev', rev, '--to', to, '--why', '넘김'], env);
  // A change the database refuses ends nothing.
  assert.equal((await change(h, 'ob:IYEN-9/coding', 'dev', {WORK_RUN: pg.sql('SELECT run_id FROM work.run')}, '0')).error, 'STALE_REV');
  assert.equal(pg.sql('SELECT count(*) FROM work.run WHERE ended_at IS NOT NULL'), '0');
  const changed = await change(h, 'ob:IYEN-9/coding', 'dev', {WORK_RUN: pg.sql('SELECT run_id FROM work.run')});
  assert.deepEqual([changed.result, changed.rev, changed.key.startsWith('ob.change:'), changed.code], ['applied', 2, true, 0]);
  // The role bot takes it, and gives it back at the end of its turn.
  const run = 'run:bot-test/dev:1';
  await work(bots, ['record', 'run.started', run, '--body', JSON.stringify({kind: 'turn', address: 'bot-test/dev', ob_id: 'ob:IYEN-9/coding'})]);
  assert.equal((await change(bots, 'ob:IYEN-9/coding', 'iyen', {WORK_RUN: run}, '2')).result, 'applied');
  assert.deepEqual(events().filter(e => ['run.ended', 'ob.change'].includes(e.kind)).map(e => e.body.outcome ?? e.body.holder), ['dev', 'handed', 'dev', 'handed', 'iyen']);
  assert.deepEqual(alarms('15 min').filter(a => a.rule.endsWith('_open')), []);
  // Closing the lane afterwards does not close what is no longer its own claim, nor end the run a second time.
  await change(h, 'ob:IYEN-9/coding', 'dev', {}, '3');
  closeLane(h, 'a'); await minutes(h);
  assert.equal(pg.sql("SELECT state || holder FROM work.obligation"), 'opendev');
  assert.equal(pg.sql("SELECT count(*) FROM work.event WHERE kind = 'run.ended'"), '2');
  // The other way round the watch does not see anyone take over: this is the false alarm the order prevents.
  const late = 'run:bot-test/dev:2', at = s => ['--at', new Date(Date.now() - s * 1000).toISOString()];
  await work(bots, ['record', 'ob.open', 'ob:late', ...at(9), '--body', JSON.stringify({kind: 'deliver', title: 't', holder: 'dev', due_in: '2 hours'})]);
  await work(bots, ['record', 'run.started', late, ...at(8), '--body', JSON.stringify({kind: 'turn', ob_id: 'ob:late'})]);
  await work(bots, ['record', 'ob.change', 'ob:late', ...at(7), '--body', JSON.stringify({base_rev: 1, holder: 'iyen', why: 'x'})]);
  await work(bots, ['record', 'run.ended', late, ...at(6), '--body', '{"outcome":"handed"}']);
  assert.deepEqual(alarms('15 min').filter(a => a.rule === 'run_handed_open'), [{rule: 'run_handed_open', subject: late}]);
});

test('IYEN-339: a deploy note without a next holder leaves the work open, and problems() names it', options, async t => {
  const h = await setup(t), bots = join_(t, {db: pg.config('bots'), node: BOTS, actor: 'dev'}), item = owner(h, 1);
  await h.start(); await bots.start();
  const id = take(h, item);
  await post(h, item, '1798600501.000001', `<@${DEV}> 배포해 주세요`);
  await command('finish', id, h.inbox);
  const ob = 'ob:reply:msg:slack:C1/1798600501.000001#dev';
  await until(() => pg.sql(`SELECT count(*) FROM work.obligation WHERE ob_id = '${ob}'`) === '1', 'the work of dev');
  // The role bot posts that it is deployed, calls nobody, and its turn ends.
  const fact = (kind, subject, body) => work(bots, ['record', kind, subject, '--body', JSON.stringify(body)]);
  await fact('run.started', 'run:bot-test/dev:1', {kind: 'turn', address: 'bot-test/dev', ob_id: ob});
  await fact('effect.intended', 'eff:slack:C1:note', {kind: 'slack_post', target: 'slack:C1', ob_id: ob});
  await fact('effect.settled', 'eff:slack:C1:note', {result: 'confirmed', ref: 'slack:C1/3.1'});
  await fact('run.ended', 'run:bot-test/dev:1', {outcome: 'ok'});
  assert.deepEqual(alarms('30 sec'), []);
  assert.deepEqual(alarms('2 min'), [{rule: 'run_ended_open', subject: 'run:bot-test/dev:1'}]);
  // A lane whose program ended after its note, and that nobody closed, is the same case.
  h.terminals = {a: {at: Date.now() + 1000, outcome: 'ok', detail: '종료 코드 0'}};
  lane(h, 'a'); await minutes(h);
  assert.deepEqual(alarms('5 min').map(a => [a.rule, a.subject.slice(0, 12)]), [['run_ended_open', 'run:bot-test'], ['run_ended_open', 'run:box/t-a:']]);
  assert.deepEqual(wrong(), []);
});

test('the nightly comparison names what is missing, and the audit finds text that should not be there', options, async t => {
  const h = await setup(t);
  await h.start();
  await conversation(h, 1);
  await sent(h);
  const db = await connect(pg.config()); t.after(() => db.end());
  const at = Date.now() - 30_000, turns = join(h.home, 'turns.jsonl');
  const compare = () => reconcile({cfg: h.cfg, query: db.query, spool: h.workd.spool, places: {inboxes: [h.inbox], lanes: [], turns}, from: at - 1000, until: Date.now() + 60_000});

  // Two lines of one batched turn, one turn nobody recorded, one that never started.
  const line = (startedAt, more) => JSON.stringify({role: 'dev', key: 'C1/1.000000', startedAt, endedAt: startedAt + 5, ...more}) + '\n';
  writeFileSync(turns, line(at) + line(at) + line(at + 100) + line(at + 200, {ran: false}) + '{"half');
  const run = `run:${NODE}/dev:C1/2.000000:${new Date(at).toISOString()}`;
  for (const [kind, body] of [['run.started', {kind: 'turn', address: `${NODE}/dev`}], ['run.ended', {outcome: 'ok'}]]) {
    const said = await work(h, ['record', kind, run, '--body', JSON.stringify(body), '--at', new Date(at).toISOString()]);
    assert.equal(said.result, 'applied', JSON.stringify(said));
  }
  await sent(h);
  assert.deepEqual((await compare()).turns, {files: 2, matched: 1, missing: [{key: `${NODE}/dev ${new Date(at + 100).toISOString()}`, lacks: ['row']}], extra: []});
  assert.deepEqual((await compare()).inbox, {files: 1, matched: 1, missing: [], extra: []});
  assert.deepEqual((await audit({cfg: h.cfg, query: db.query, spool: h.workd.spool})).found, []);

  delete process.env.WORK_DIR;
  enqueue(owner(h, 2), h.inbox);
  process.env.WORK_DIR = h.dir;
  assert.deepEqual((await compare()).inbox.missing, [{key: 'msg:slack:C1/1798600002.000001#iyen', lacks: ['row']}]);
  // The next look fills it in. That the row is there now does not mean the hook recorded it.
  assert.equal(await h.workd.catchUp(), 1);
  await sent(h);
  assert.equal(pg.sql('SELECT count(*) FROM work.message'), '2');
  assert.deepEqual((await compare()).inbox, {files: 2, matched: 1, missing: [{key: 'msg:slack:C1/1798600002.000001#iyen', lacks: ['received_at'], filled: ['received_at']}], extra: []});
  await work(h, ['open', '--kind', 'followup', '--title', '비밀스러운 본문이 여기 있어요 1', '--to', 'iyen', '--by', '1h', '--source', 'xoxb-1234567890-abc']);
  const {found} = await audit({cfg: h.cfg, query: db.query, spool: h.workd.spool});
  assert.ok(found.some(f => f.field === 'title' && f.why.includes('message_text')) && found.some(f => f.field === 'source_ref' && f.why.includes('looks_secret')));
});

test('the audit does not take the key of a Telegram effect for a bot token, and still finds one', () => {
  const key = 'eff:telegram:123456789:telegram-123456789-4321:0123456789abcdef';
  const found = text => suspicious('row', {subject: text}, []).map(f => f.why).flat();
  assert.deepEqual(found(key), []);
  assert.deepEqual(found(`effect.intended:${key}:1`), []);
  assert.deepEqual(found('eff:telegram:123456789:pendant-01234567-89ab-cdef-0123-456789abcdef:0123456789abcdef'), []);
  const token = ['123456789', 'A'.repeat(35)].join(':');
  assert.deepEqual(found(token), ['looks_secret']);
  assert.deepEqual(found(`eff:telegram:${token}`), ['looks_secret']);
  assert.deepEqual(found(`${key} ${token}`), ['looks_secret']);
});

test('an answer in the owner\'s thread that also calls a role bot closes it as it goes out, and a second answer writes nothing more', options, async t => {
  const h = await setup(t);
  await h.start();
  const item = owner(h, 1), id = take(h, item);
  await post(h, item, '1798600501.000001', `넘겼어요 <@${DEV}> 확인해 주세요`);
  await sent(h);
  assert.equal(pg.rows(`SELECT subject FROM work.problems(clock_timestamp() + interval '150 seconds') WHERE rule = 'overdue'`).length, 0);
  assert.deepEqual(pg.rows('SELECT outcome_ref FROM work.message'), [{outcome_ref: 'slack:C1/1798600501.000001'}]);
  await post(h, item, '1798600502.000001', '마저 적어요');
  assert.equal(await command('finish', id, h.inbox), 'HANDLED ' + id);
  await sent(h);
  assert.deepEqual(wrong(), []);
  assert.equal(pg.rows('SELECT * FROM work.event_key_clash').length, 0);
  assert.deepEqual(pg.rows("SELECT holder, state FROM work.obligation WHERE holder = 'dev'"), [{holder: 'dev', state: 'open'}]);
  assert.deepEqual(alarms('30 sec'), []);
});
