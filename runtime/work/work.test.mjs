// The parts that need no database: what is recorded, what is left out, and that the programs do not notice any of it.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {enqueue, readEvent, save} from '../inbox.mjs';
import {command} from '../inbox-command.mjs';
import {outbound} from '../outbound.mjs';
import {post, recording} from './client.mjs';
import {errorOf} from './commands.mjs';
import {closed, effect, handed, laneFields, laneOb, laneOpened, messageKey, received, turnRun} from './events.mjs';
import {machine, until} from './fixtures.mjs';
import {terminalState} from './lanes.mjs';
import {suspicious} from './nightly.mjs';
import {createWorkd} from './workd.mjs';
import {duration, when} from './when.mjs';

const cfg = {node: 'n1', actor: 'iyen'};
const slack = {source: 'slack', id: 'C1.1798600000.000100', channel: 'C1', ts: '1798600000.000100', user: 'U1', text: 'BODY words', receivedAt: '2026-12-30T00:00:00.000Z'};
function use(t, m) {
  const old = process.env.WORK_DIR;
  process.env.WORK_DIR = m.dir;
  t.after(() => { old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; });
}
const kept = m => existsSync(join(m.dir, 'fallback')) ? readdirSync(join(m.dir, 'fallback')).sort().flatMap(name => JSON.parse(readFileSync(join(m.dir, 'fallback', name))).events ?? []) : [];

test('each messenger has its key, and only the owner and callers open a reply', () => {
  const body = item => received(item, cfg)?.body;
  assert.equal(messageKey(slack, 'iyen'), 'msg:slack:C1/1798600000.000100#iyen');
  assert.equal(messageKey({...slack, source: 'slack-dat', id: 'poll-T1-C1-1'}, 'iyen'), 'msg:slack:C1/1798600000.000100#iyen');
  assert.deepEqual(body({...slack, owner: true, principal: true}), {recipient: 'iyen', sender: 'owner', posted_at: new Date(1798600000.0001 * 1000).toISOString(), reply: {title: '회장님 글에 답하기 (slack)', due_in: '2 min'}});
  // Owner rights in one channel do not make a guest the owner.
  assert.deepEqual([body({...slack, owner: true, mention: true}).sender, body({...slack, mention: true}).reply.due_in], ['slack:U1', '30 min']);
  assert.equal(body(slack).reply, undefined);
  const telegram = {source: 'telegram', id: 'telegram--100200-7', user: '5', owner: true, sentAt: '2026-12-30T00:00:00.000Z', receivedAt: '2026-12-30T00:00:01.000Z', text: 'BODY'};
  assert.deepEqual([received(telegram, cfg).subject, body(telegram).sender], ['msg:telegram:-100200/7#iyen', 'owner']);
  const discord = {source: 'discord', id: 'discord-175928847299117063', channel: '9', messageId: '175928847299117063', user: '5', text: 'BODY', receivedAt: slack.receivedAt};
  assert.deepEqual([received(discord, cfg).subject, body(discord).posted_at], ['msg:discord:9/175928847299117063#iyen', '2016-04-30T11:18:25.796Z']);
  for (const item of [{...slack, qa: true}, {source: 'stall', id: 's', text: 'x'}, {source: 'lane', id: 'l'}, {source: 'kakao', kind: 'approval_request', id: 'k'}]) assert.equal(received({...item, receivedAt: slack.receivedAt}, cfg), null);
});

test('no event holds message text, a brief or an error', () => {
  const item = {...slack, submittedAt: slack.receivedAt, name: 'BODY', files: [{name: 'BODY'}]}, lane = laneFields({key: 'a', title: 't', brief: 'BODY', openedAt: slack.receivedAt, sessionRef: {runtime: 'hc', id: 't1'}, history: ['BODY']});
  const sent = [{status: 'delivered', channel: 'C1', ts: '2.1', text: 'BODY'}];
  const about = effect({service: 'slack', fields: {eventId: 'e', channel: 'C1'}, digest: 'd'.repeat(64), item}, cfg);
  const all = [received(item, cfg), handed(item, cfg), closed(item, {at: slack.receivedAt, settled: 'BODY'}, sent, cfg), about.intended(slack.receivedAt), about.settled('1', slack.receivedAt, 'confirmed', 'slack:C1/2.1'),
    ...Object.values(laneOpened(lane, laneOb(lane), cfg)), ...Object.values(turnRun({role: 'dev', key: 'C1/1.1', startedAt: 1, endedAt: 2, outcome: 'failed', error: 'BODY'}, cfg))];
  assert.ok(!JSON.stringify(all).includes('BODY'));
});

test('what a finish was comes from what was given, else from the posts that went out', () => {
  const body = (result, sent = [], more = {}) => closed(slack, {at: slack.receivedAt, result, ...more}, sent, cfg).body, post_ = {status: 'delivered', channel: 'C1', ts: '2.1'};
  assert.deepEqual(body(undefined, [{status: 'intent'}, post_]), {outcome: 'replied', ref: 'slack:C1/2.1'});
  assert.deepEqual(body(undefined), {outcome: 'no_reply', reason: '보낸 기록 없이 닫음'});
  assert.deepEqual(body({noReply: '인사예요'}, [post_]), {outcome: 'no_reply', reason: '인사예요'});
  const carry = [{kind: 'followup', title: '표', holder: 'iyen', due_at: '2026-12-30T09:00:00.000Z'}];
  assert.deepEqual(body({carry: '표', due: carry[0].due_at}), {outcome: 'carried', carry});
  assert.deepEqual(body({carry: '표', due: carry[0].due_at}, [post_]), {outcome: 'replied', ref: 'slack:C1/2.1', carry});
  assert.equal(body({carry: '표'}).outcome, 'no_reply');
});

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
  enqueue({...slack, config: m.slack}, m.inbox);
  await outbound({stateDir: m.state, service: 'slack', fields: {eventId: slack.id, channel: 'C1'}, text: 'x', item: slack, send: async () => ({channel: 'C1', ts: '2.1'})});
  assert.deepEqual(readdirSync(m.dir).sort(), ['config.json', 'disabled']);
  delete process.env.WORK_DIR;
  assert.equal(recording(), false);
});

test('the inbox, the post and the finish give the same results with recording on, off, broken or hung', async t => {
  async function run(prepare) {
    const m = machine(t), old = process.env.WORK_DIR;
    process.env.WORK_DIR = m.dir;
    const stop = await prepare?.(m), out = [], log = console.log;
    console.log = line => out.push(line);
    try {
      const item = {...slack, owner: true, principal: true, config: m.slack}, id = 'slack-' + slack.id;
      out.push(enqueue(item, m.inbox), enqueue(item, m.inbox));
      save(m.inbox, {...readEvent(m.inbox, id), status: 'submitted', submittedAt: slack.receivedAt});
      writeFileSync(join(m.inbox, 'active-event.json'), JSON.stringify({eventId: id}));
      const send = (text, act) => outbound({stateDir: m.state, service: 'slack', fields: {eventId: item.id, channel: 'C1'}, text, item, send: act, after: ({ts}) => console.log('SENT ' + ts)});
      await send('one', async () => ({channel: 'C1', ts: '2.1'}));
      await send('one', async () => assert.fail('sent twice'));
      await assert.rejects(send('two', async () => { throw Object.assign(new Error('chat.postMessage:denied'), {slackRejected: true}); }), /denied/);
      out.push(await command('finish', id, m.inbox), await command('finish', id, m.inbox));
    } finally { console.log = log; await stop?.(); old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; }
    return {m, out};
  }
  const plain = await run(m => writeFileSync(join(m.dir, 'disabled'), ''));
  assert.deepEqual(plain.out, [true, false, 'SENT 2.1', 'ALREADY_SENT ' + slack.id, 'HANDLED slack-' + slack.id, 'ALREADY_HANDLED slack-' + slack.id]);
  const none = await run();                             // no workd: a file each
  assert.deepEqual(none.out, plain.out);
  assert.deepEqual([...new Set(kept(none.m).map(e => e.kind))].sort(), ['effect.intended', 'effect.settled', 'message.closed', 'message.handed', 'message.received']);
  assert.deepEqual(kept(none.m).filter(e => e.kind === 'effect.settled').map(e => e.body.result), ['confirmed', 'failed']);
  const hung = await run(async m => {
    const server = createServer(() => {}); await new Promise(done => server.listen(join(m.dir, 'workd.sock'), done));
    return () => { server.close(); server.unref(); };
  });
  assert.deepEqual(hung.out, plain.out);
  const errors = [], error = console.error;
  console.error = line => errors.push(line);
  try {
    assert.deepEqual((await run(m => writeFileSync(join(m.dir, 'fallback'), 'not a folder'))).out, plain.out);
    assert.deepEqual((await run(m => writeFileSync(join(m.dir, 'config.json'), '{broken'))).out, plain.out);
  } finally { console.error = error; }
  assert.ok(errors.length && errors.every(line => line.startsWith('work_record_failed ')));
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
  const add = n => post({events: [{key: 'k' + n, kind: 'message.handed', subject: 's', actor: 'iyen', at: slack.receivedAt, body: {}}]});
  let w = await start();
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
  await w.stop();
});

test('a second workd does not start beside the first', async t => {
  const m = machine(t, {db: {host: 'x'}}), start = () => createWorkd({dir: m.dir, cfg: m.cfg, connect: fakeDb().connect});
  const first = await start();
  await assert.rejects(start(), /already_running/);
  await first.stop();
});

test('hc: an end, a vanished terminal, and an answer that proves nothing', async () => {
  const lane = {sessionRef: {runtime: 'hc', id: 'box/t1', hub: {hc: '/bin/hc', id: 't1'}}}, ask = (out, seen = []) => terminalState(lane, 'hc', (...args) => { seen.push(args.slice(0, 2)); args[3](null, typeof out === 'string' ? out : JSON.stringify(out), ''); });
  const seen = [];
  assert.deepEqual(await ask({state: 'live', status_ms: 5, created_ms: 1}, seen), {live: true, moved: 5});
  assert.deepEqual(seen, [['/bin/hc', ['get', 't1', '--json']]]);
  assert.deepEqual(await ask({state: 'finished', exit_code: 3, finished_ms: 9}), {at: 9, outcome: 'failed', detail: '종료 코드 3'});
  assert.equal((await ask({error: {kind: 'not_found'}})).outcome, 'lost');
  for (const nothing of ['', {error: {kind: 'unreachable'}}, {}]) assert.equal(await ask(nothing), undefined);
});

test('times, result codes and the look for secrets', () => {
  const now = Date.parse('2026-12-30T08:30:00Z');       // 17:30 in Seoul
  assert.deepEqual(['18:00', '09:00', '30m', '2026-12-31 18:00', '언젠가', ''].map(text => when(text, now)), ['2026-12-30T09:00:00.000Z', '2026-12-31T00:00:00.000Z', '2026-12-30T09:00:00.000Z', '2026-12-31T09:00:00.000Z', null, null]);
  assert.deepEqual([duration('2h'), duration('2 hours')], [7200_000, null]);
  assert.deepEqual(['applied', 'duplicate', 'parked:ob', null, 'conflict:stale_rev', 'duplicate:conflict:closed', 'key_clash', 'refused:text_too_long'].map(errorOf), [undefined, undefined, undefined, undefined, 'STALE_REV', 'CLOSED', 'KEY_CLASH', 'REFUSED']);
  assert.deepEqual(suspicious('x', {title: 'a'.repeat(201), ref: 'https://u:pw@host', b: ['two\nlines'], ok: 'msg:slack:C1/1.1'}, []).map(f => [f.field, f.why]), [['title', ['too_long']], ['ref', ['looks_secret']], ['b', ['line_break']]]);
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
