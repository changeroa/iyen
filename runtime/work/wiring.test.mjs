// What the existing programs record, what is left out, and that they do not notice any of it. Needs no database.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {command} from '../inbox-command.mjs';
import {enqueue, readEvent, save} from '../inbox.mjs';
import {createDispatcher} from '../lead-dispatcher.mjs';
import {outbound} from '../outbound.mjs';
import {answered, effect, finished, laneOb, laneOpened, laneRun, messageKey, received} from './events.mjs';
import {machine} from './fixtures.mjs';
import {createLanes, terminalState} from './lanes.mjs';

process.env.IYEN_PRIVATE_DIR = fileURLToPath(new URL('../../private.example', import.meta.url));
const DEV = 'U0TEST00036', cfg = {node: 'n1', actor: 'iyen'}, at = '2026-12-30T00:00:00.000Z';
const slack = {source: 'slack', id: 'C1.1798600000.000100', channel: 'C1', ts: '1798600000.000100', user: 'U1', text: 'BODY words', receivedAt: at};
const kept = m => existsSync(join(m.dir, 'fallback')) ? readdirSync(join(m.dir, 'fallback')).sort().flatMap(name => JSON.parse(readFileSync(join(m.dir, 'fallback', name))).events) : [];

test('each messenger has its key, and only the owner and callers open a reply', () => {
  const body = item => received(item, cfg)?.body;
  assert.equal(messageKey(slack, 'iyen'), 'msg:slack:C1/1798600000.000100#iyen');
  assert.equal(messageKey({...slack, source: 'slack-dat', id: 'poll-T1-C1-1'}, 'iyen'), 'msg:slack:C1/1798600000.000100#iyen');
  assert.deepEqual(body({...slack, owner: true, principal: true}), {recipient: 'iyen', sender: 'owner', posted_at: new Date(1798600000.0001 * 1000).toISOString(), reply: {title: '소유자 글에 답하기 (slack)', due_at: '2026-12-30T00:02:00.000Z'}});
  // Owner rights in one channel do not make a guest the owner.
  assert.deepEqual([body({...slack, owner: true, mention: true}).sender, body({...slack, mention: true}).reply.due_in], ['slack:U1', '30 min']);
  assert.equal(body(slack).reply, undefined);
  const telegram = {source: 'telegram', id: 'telegram--100200-7', user: '5', owner: true, sentAt: at, receivedAt: at, text: 'BODY'};
  assert.deepEqual([received(telegram, cfg).subject, body(telegram).sender], ['msg:telegram:-100200/7#iyen', 'owner']);
  assert.deepEqual([received({...telegram, id: 'pendant-ab12', kind: 'pendant_call'}, cfg).subject], ['msg:pendant:ab12#iyen']);
  assert.deepEqual([received({source: 'dui', id: 'msg-1', owner: true, message: {id: '1'}, receivedAt: at}, cfg).subject], ['msg:dui:msg-1#iyen']);
  const discord = {source: 'discord', id: 'discord-175928847299117063', channel: '9', messageId: '175928847299117063', user: '5', text: 'BODY', receivedAt: at};
  assert.deepEqual([received(discord, cfg).subject, body(discord).posted_at], ['msg:discord:9/175928847299117063#iyen', '2016-04-30T11:18:25.796Z']);
  for (const item of [{...slack, qa: true}, {source: 'stall', id: 's'}, {source: 'lane', id: 'l'}, {source: 'wake', id: 'w', owner: true}, {source: 'dui', id: 'a', owner: true}, {source: 'kakao', kind: 'approval_request', id: 'k'}])
    assert.equal(received({...item, receivedAt: at}, cfg), null);
});

test('the owner answer deadline starts when the words arrive, and the answer closes the message as it goes out', () => {
  const said = '2026-12-29T23:57:00.000Z';
  const pendant = {source: 'telegram', id: 'pendant-ab12', kind: 'pendant_call', owner: true, chat: '7', sentAt: said, receivedAt: at};
  const body = received(pendant, cfg).body;
  assert.deepEqual([body.posted_at, body.reply.due_at], [said, '2026-12-30T00:02:00.000Z']);
  const owner = {...slack, owner: true, principal: true}, post = {attempt: 'a1', channel: 'C1', ts: '2.1'}, out = '2026-12-30T00:00:15.000Z';
  const closed = answered(owner, {service: 'slack', post, at: out}, cfg);
  assert.deepEqual([closed.subject, closed.at, closed.body], ['msg:slack:C1/1798600000.000100#iyen', out, {outcome: 'replied', ref: 'slack:C1/2.1'}]);
  // The finish that comes later writes the same record, also when another post went elsewhere first.
  const late = finished({...owner, submittedAt: at}, {at: '2026-12-30T00:05:00.000Z'}, [{status: 'delivered', channel: 'C9', ts: '1.9'}, {...post, status: 'delivered'}], cfg).at(-1);
  assert.deepEqual([late.key, late.body], [closed.key, closed.body]);
  assert.equal(answered(owner, {service: 'slack', post: {...post, channel: 'C2'}, at: out}, cfg), null);
  assert.equal(answered(owner, {service: 'slack', post: {...post, edit: '2.0'}, at: out}, cfg), null);
  assert.equal(answered({...slack, mention: true}, {service: 'slack', post, at: out}, cfg), null);
  // A post that also calls a role bot answers when it is in the owner's thread, and is a hand-over anywhere else.
  const called = {...post, asked: ['dev'], threadTs: slack.ts};
  assert.equal(answered(owner, {service: 'slack', post: called, at: out}, cfg).body.ref, 'slack:C1/2.1');
  assert.equal(answered(owner, {service: 'slack', post: {...called, threadTs: '9.9'}, at: out}, cfg), null);
  const handedOver = finished({...owner, submittedAt: at}, {at}, [{...called, status: 'delivered'}, {...post, ts: '3.1', status: 'delivered'}], cfg).at(-1);
  assert.equal(handedOver.body.ref, 'slack:C1/2.1');
  const voice = answered(pendant, {service: 'telegram', post: {attempt: 'a2', chat: '7'}, at: out}, cfg);
  assert.deepEqual([voice.subject, voice.body.ref], ['msg:pendant:ab12#iyen', 'telegram:7/a2']);
});

test('no event holds message text, a file name, a brief or a settled note', () => {
  const item = {...slack, mention: true, submittedAt: at, name: 'BODY', files: [{name: 'BODY'}]}, lane = {key: 'a', title: 't', brief: 'BODY', openedAt: at, sessionRef: {runtime: 'hc', id: 't1'}, history: ['BODY']};
  const about = effect({service: 'slack', fields: {eventId: 'e', channel: 'C1'}, digest: 'd'.repeat(64), item, text: 'BODY'}, cfg);
  const all = [...finished(item, {at, settled: 'BODY'}, [{status: 'delivered', channel: 'C1', ts: '2.1', text: 'BODY'}], cfg), ...finished(item, {at, settled: 'BODY'}, [], cfg),
    about.intended(at), about.settled('1', at, 'confirmed', 'slack:C1/2.1'), ...Object.values(laneOpened(lane, laneOb(lane), cfg))];
  assert.equal(all.length, 14);
  assert.ok(!JSON.stringify(all).includes('BODY'));
});

test('the lead ends its run before it closes the work: handed when a post called a role bot, else ok', () => {
  const item = {...slack, mention: true, submittedAt: at}, post = {status: 'delivered', channel: 'C1', ts: '2.1'};
  const told = (sent, more) => finished({...item, ...more}, {at}, sent, cfg).map(e => [e.kind, e.body.outcome, e.body.ref]);
  const run = outcome => [['message.received', undefined, undefined], ['message.handed', undefined, undefined], ['run.started', undefined, undefined], ['run.ended', outcome, undefined]];
  assert.deepEqual(told([{...post, status: 'intent', asked: ['dev']}, post]), [...run('ok'), ['message.closed', 'replied', 'slack:C1/2.1']]);
  assert.deepEqual(told([{...post, ts: '3.1', asked: ['dev']}, post]), [...run('handed'), ['message.closed', 'replied', 'slack:C1/2.1']]);
  assert.deepEqual(told([]).at(-1), ['message.closed', 'no_reply', undefined]);
  // Nothing was asked of the lead: no work, so no run on it.
  assert.deepEqual(told([post], {mention: false}).map(([kind]) => kind), ['message.received', 'message.handed', 'message.closed']);
});

/** One owner message through the real programs, and everything the caller can see of it. */
async function through(t, prepare) {
  const m = machine(t), old = process.env.WORK_DIR;
  process.env.WORK_DIR = m.dir;
  const stop = await prepare?.(m), out = [], {log, error} = console;
  console.log = line => out.push(line); console.error = line => out.push('stderr ' + line);
  try {
    const item = {...slack, owner: true, principal: true, config: m.slack}, id = 'slack-' + slack.id, sent = [];
    out.push(enqueue(item, m.inbox), enqueue(item, m.inbox));
    await createDispatcher({dir: m.inbox, cfg: {leadPane: 'p'}, leadState: async () => 'idle', deliver: async () => 'delivered', alert: () => out.push('ALERT')})();
    out.push(readEvent(m.inbox, id).status);
    const send = (text, act) => outbound({stateDir: m.state, service: 'slack', fields: {eventId: item.id, channel: 'C1'}, text, item, send: act, after: ({ts}) => console.log('SENT ' + ts)});
    const started = performance.now();
    await send(`<@${DEV}> 18:00까지 봐 주세요`, async () => { sent.push(performance.now() - started); return {channel: 'C1', ts: '2.1'}; });
    await send(`<@${DEV}> 18:00까지 봐 주세요`, async () => assert.fail('sent twice'));
    await assert.rejects(send('two', async () => { throw Object.assign(new Error('denied'), {slackRejected: true}); }), /^Error: denied$/);
    await assert.rejects(send('three', async () => { throw new Error('socket closed'); }), /socket closed/);
    out.push(await command('finish', id, m.inbox), await command('finish', id, m.inbox));
    out.push(sent[0] < 60 ? 'sent at once' : `sent after ${sent[0]} ms`, performance.now() - started < 700 ? 'quick' : `took ${performance.now() - started} ms`);
  } finally { Object.assign(console, {log, error}); await stop?.(); old === undefined ? delete process.env.WORK_DIR : process.env.WORK_DIR = old; }
  return {m, out};
}

test('the inbox, the dispatcher, the post and the finish give the same results with recording off, without workd, hung and broken', async t => {
  const off = await through(t, m => writeFileSync(join(m.dir, 'disabled'), ''));
  assert.deepEqual(off.out, [true, false, 'submitted', 'SENT 2.1', 'ALREADY_SENT ' + slack.id, 'HANDLED slack-' + slack.id, 'ALREADY_HANDLED slack-' + slack.id, 'sent at once', 'quick']);
  // Turned off, this machine writes nothing at all.
  assert.deepEqual(readdirSync(off.m.dir).sort(), ['config.json', 'disabled']);
  assert.ok(!readdirSync(join(off.m.state, 'outbound')).some(name => readFileSync(join(off.m.state, 'outbound', name), 'utf8').includes('asked')));

  const none = await through(t);                       // no workd: a file each
  assert.deepEqual(none.out, off.out);
  const events = kept(none.m), key = 'msg:slack:C1/1798600000.000100#iyen';
  assert.deepEqual(events.filter(e => e.kind === 'effect.settled').map(e => e.body.result), ['confirmed', 'failed']);   // the third is not known
  assert.equal(events.filter(e => e.kind === 'effect.intended').length, 3);
  assert.deepEqual(events.filter(e => e.kind === 'ob.open').map(e => [e.subject, e.body.holder]), [['ob:reply:msg:slack:C1/2.1#dev', 'dev']]);
  assert.deepEqual(events.slice(-5).map(e => [e.kind, e.subject, e.body.outcome]), [['message.received', key, undefined], ['message.handed', key, undefined], ['run.started', `run:mac-test/lead:${key}`, undefined], ['run.ended', `run:mac-test/lead:${key}`, 'handed'], ['message.closed', key, 'replied']]);
  assert.ok(!JSON.stringify(events).includes('봐 주세요') && !JSON.stringify(events).includes('BODY'));
  // What a later stage would refuse is noted in a file, with the key only, and nothing else happens.
  assert.deepEqual(none.m.lines('refusals.jsonl').map(({at: _, ...r}) => r), [{code: 'PROMISE_UNREGISTERED', subject: key}]);

  const hung = await through(t, async m => {
    const sockets = new Set(), server = createServer(socket => { sockets.add(socket); socket.on('error', () => {}); }); await new Promise(done => server.listen(join(m.dir, 'workd.sock'), done));
    return () => { for (const socket of sockets) socket.destroy(); server.close(); };
  });
  assert.deepEqual(hung.out, off.out);
  assert.ok(kept(hung.m).some(e => e.kind === 'message.closed'));
  assert.deepEqual((await through(t, m => writeFileSync(join(m.dir, 'fallback'), 'not a folder'))).out, off.out);
  const broken = await through(t, m => writeFileSync(join(m.dir, 'config.json'), '{broken'));
  assert.deepEqual(broken.out, off.out);
  assert.ok(broken.m.lines('workd-alerts.jsonl').every(r => r.code === 'HOOK_FAILED'));
});

test('bin/inbox answers the same line and code with recording off, on and hung', async t => {
  const run = async prepare => {
    const m = machine(t), id = 'slack-' + slack.id, stop = await prepare?.(m);
    process.env.WORK_DIR = join(m.home, 'none');
    enqueue({...slack, mention: true, config: m.slack}, m.inbox);
    save(m.inbox, {...readEvent(m.inbox, id), status: 'submitted', submittedAt: at});
    writeFileSync(join(m.inbox, 'active-event.json'), JSON.stringify({eventId: id}));
    delete process.env.WORK_DIR;
    const {NODE_TEST_CONTEXT: _, ...env} = process.env, cli = fileURLToPath(new URL('../inbox-command.mjs', import.meta.url));
    const call = (...args) => new Promise(done => { const child = spawn(process.execPath, [cli, ...args], {env: {...env, WORK_DIR: m.dir, DORI_INBOX_DIR: m.inbox}}); let text = ''; for (const s of [child.stdout, child.stderr]) s.on('data', d => { text += d; }); child.on('close', code => done([text, code])); });
    const out = [await call('accept', '--event', id), await call('finish', '--event', id), await call('finish', '--event', id), await call('finish', '--event', 'slack-x'), await call('nothing')];
    stop?.();
    return {m, out};
  };
  const off = await run(m => writeFileSync(join(m.dir, 'disabled'), ''));
  assert.deepEqual(off.out.slice(0, 4), [[`ACCEPTED slack-${slack.id}\n`, 0], [`HANDLED slack-${slack.id}\n`, 0], [`ALREADY_HANDLED slack-${slack.id}\n`, 0], ['unknown_event\n', 1]]);
  const on = await run();
  assert.deepEqual(on.out, off.out);
  assert.equal(kept(on.m).at(-1).kind, 'message.closed');
  assert.deepEqual((await run(async m => { const server = createServer(s => s.on('error', () => {})); await new Promise(done => server.listen(join(m.dir, 'workd.sock'), done)); return () => server.close(); })).out, off.out);
});

test('hc: at work is progress, at rest is not, an end, a vanished terminal, and an answer that proves nothing', async () => {
  const lane = {openedAt: at, sessionRef: {runtime: 'hc', id: 'box/t1', hub: {hc: '/bin/hc', id: 't1'}}}, seen = [];
  const ask = out => terminalState(lane, 'hc', (...args) => { seen.push(args.slice(0, 2)); args[3](null, typeof out === 'string' ? out : JSON.stringify(out), ''); });
  assert.deepEqual(await ask({state: 'live', status: {state: 'idle'}, status_ms: 5, created_ms: 1}), {live: true, moved: 5});
  assert.deepEqual(seen, [['/bin/hc', ['get', 't1', '--json']]]);
  for (const status of [{state: 'working'}, null]) assert.ok((await ask({state: 'live', status, status_ms: 5, created_ms: 1})).moved > Date.now() - 5000);
  assert.deepEqual(await ask({state: 'finished', exit_code: 3, finished_ms: 9}), {at: 9, outcome: 'failed', detail: '종료 코드 3'});
  assert.equal((await ask({error: {kind: 'not_found'}})).outcome, 'lost');
  for (const nothing of ['', {error: {kind: 'unreachable'}}, {}]) assert.equal(await ask(nothing), undefined);
  assert.equal(laneRun({...lane, sessionRef: {runtime: 'tmux', id: '%1'}}, cfg), null);
});

test('a lane record that cannot be handled is told once and does not stop the other lanes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lanes-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const record = (key, openedAt) => writeFileSync(join(dir, key + '.json'), JSON.stringify({key, openedAt, sessionRef: {runtime: 'hc', id: 'box/' + key}}));
  record('a-broken', 'not a time');
  record('b-good', at);
  const written = [], told = [];
  const spool = {get: () => undefined, set() {}, has: () => false, result: () => undefined, history: () => [], pending: () => 0};
  const pass = createLanes({cfg, dirs: [dir], spool, write: events => written.push(...events), note: (file, record) => told.push([file, record.code, record.lane]), db: {connected: () => false}, state: async () => ({live: true})});
  for (let n = 0; n < 2; n++) assert.deepEqual((await pass(at)).map(r => r.run), [laneRun({openedAt: at, sessionRef: {runtime: 'hc', id: 'box/b-good'}}, cfg).run]);
  assert.ok(written.some(e => e.kind === 'run.started'));
  assert.deepEqual(told, [['alerts', 'LANE_FAILED', 'a-broken']]);
});
