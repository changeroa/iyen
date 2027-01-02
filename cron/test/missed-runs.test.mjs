import {afterEach, expect, test} from 'bun:test';
import {mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {listRounds, readRound, recordMissed, roundOf, setStatus} from '../lib/missed-runs.mjs';
import {findPublished, pickReel} from '../lib/reel-queue.mjs';
import {kstDay} from '../../runtime/kst.mjs';

const cron = fileURLToPath(new URL('../', import.meta.url));
const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, {recursive: true, force: true}))); });
const temp = async () => { const r = await mkdtemp(join(tmpdir(), 'dori-replay-')); roots.push(r); return r; };
const node = execFileSync('which', ['node'], {encoding: 'utf8'}).trim();

test('a round is the latest slot the run is responsible for, else its start time', () => {
  const slots = '12:00 15:00 18:00';
  expect(roundOf('20261224T145500', slots)).toBe('2026-12-24T15:00');
  expect(roundOf('20261224T115500', slots)).toBe('2026-12-24T12:00');
  expect(roundOf('20261224T063000', '')).toBe('2026-12-24T06:30');
});

test('recording twice keeps the first status of a round', async () => {
  const state = await temp();
  recordMissed(state, 'job', '2026-12-24T15:00', 'no_available_model');
  setStatus(state, 'job', '2026-12-24T15:00', 'failed');
  recordMissed(state, 'job', '2026-12-24T15:00', 'again');
  expect(readRound(state, 'job', '2026-12-24T15:00')).toMatchObject({status: 'failed', reason: 'no_available_model'});
  expect(listRounds(state)).toHaveLength(1);
});

test('a regular run leaves a missed item to its replay and posts its own slot', () => {
  const items = ['12:00', '15:00'].map(time => ({date: '2026-01-02', time, status: 'pending'}));
  const {item} = pickReel(items, {date: '2026-01-02', slotLimit: '15:10', exclude: ['2026-01-02T12:00']});
  expect(item.time).toBe('15:00');
});

test('a published item is found by caption on or after its day', () => {
  const item = {date: '2026-01-02', caption: 'hello\nworld '};
  const post = (caption, timestamp) => ({caption, timestamp, permalink: 'p', id: '1'});
  expect(findPublished([post('hello\nworld', '2026-01-02T03:00:00+0000')], item)?.id).toBe('1');
  expect(findPublished([post('hello\nworld', '2026-01-01T03:00:00+0000')], item)).toBeUndefined();
  expect(findPublished([post('other', '2026-01-02T03:00:00+0000')], item)).toBeUndefined();
});

// --- the actual runner and replay script, with a fake model CLI
async function fixture() {
  const root = await temp();
  for (const d of ['bin', 'state', 'jobs/check', 'work']) await mkdir(join(root, d), {recursive: true});
  await symlink(node, join(root, 'bin/node'));
  // a wrapper, not a symlink: run-job resolves lib/ from its own path, and node's main-module checks need the real one
  await writeFile(join(root, 'bin/run-job'), `exec /bin/bash '${join(cron, 'bin/run-job')}' "$@"\n`);
  await symlink(join(cron, 'lib'), join(root, 'lib'));
  await writeFile(join(root, 'jobs/check/job.env'), `TARGET=\nWORKDIR=${root}/work\nMODEL=chatgpt-subscription/gpt-6.1-sol\nREPLAY_MISSED=1\n`);
  await writeFile(join(root, 'jobs/check/prompt.md'), 'Return NO_REPLY.');
  await writeFile(join(root, 'state/check.alert'), '9999999999\n');
  await writeFile(join(root, 'omo'), `#!${node}
const fs = require('fs'), args = process.argv.slice(2), env = process.env;
if (args.includes('--no-tools')) { if (env.FAKE_OFFLINE || env.FAKE_PROBE_UNKNOWN) { console.error(env.FAKE_PROBE_UNKNOWN || 'fetch failed'); process.exit(1); } console.log('DORI_MODEL_OK'); }
else { fs.appendFileSync(env.FAKE_CALLS, JSON.stringify({prompt: args.at(-1)}) + '\\n');
  console.log(env.FAKE_AGENT_FAIL ? 'JOB_FAILED: nope' : env.FAKE_AGENT_OUT || 'NO_REPLY'); }
`);
  await chmod(join(root, 'omo'), 0o755);
  const env = extra => ({...process.env, DORI_CRON_ROOT: root, DORI_OMO_BIN: join(root, 'omo'), FAKE_CALLS: join(root, 'calls'),
    IYEN_PRIVATE_DIR: join(root, 'none'), ...extra});
  const spawn = async (cmd, extra) => Bun.spawn(cmd, {env: env(extra), stdout: 'ignore', stderr: 'ignore'}).exited;
  const run = (args = [], extra = {}) => spawn(['/bin/bash', join(cron, 'bin/run-job'), 'check', ...args], extra);
  const replay = (extra = {}) => spawn([node, join(cron, 'lib/replay-missed.mjs')], extra);
  // model blocks expire after minutes; drop them to stand for "the connection is back"
  const restore = () => rm(join(root, 'state/model-selection.json'), {force: true});
  const calls = async () => (await readFile(join(root, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
  const round = () => listRounds(join(root, 'state'))[0];
  return {root, spawn, run, replay, restore, calls, round};
}

test('a run without a model is recorded, stays missed offline, and is replayed exactly once', async () => {
  const f = await fixture();
  expect(await f.run([], {FAKE_OFFLINE: '1'})).toBe(1);
  expect(f.round()).toMatchObject({job: 'check', status: 'missed'});
  expect(f.round().reason).toContain('scheduled output unavailable');
  await f.replay({FAKE_OFFLINE: '1'});
  expect(f.round().status).toBe('missed');
  expect(await f.calls()).toHaveLength(0);
  await f.restore();
  await f.replay();
  await f.replay();
  const calls = await f.calls();
  expect(calls).toHaveLength(1);
  expect(calls[0].prompt).toContain(`놓친 ${f.round().round} 회차`);
  expect(f.round().status).toBe('done');
});

test.each(['probe timeout', 'unexpected provider response'])('a reachable but unknown probe (%s) starts the job and never creates a missed replay', async text => {
  const f = await fixture();
  expect(await f.run([], {FAKE_PROBE_UNKNOWN: text})).toBe(0);
  expect(await f.calls()).toHaveLength(1);
  expect(listRounds(join(f.root, 'state')).filter(r => r.status === 'missed')).toHaveLength(0);
  await f.replay();
  expect(await f.calls()).toHaveLength(1);
});

test('a failed replay is reported and never repeated', async () => {
  const f = await fixture();
  await f.run([], {FAKE_OFFLINE: '1'});
  await f.restore();
  await f.replay({FAKE_AGENT_FAIL: '1'});
  await f.replay({FAKE_AGENT_FAIL: '1'});
  expect(await f.calls()).toHaveLength(1);
  expect(f.round().status).toBe('failed');
  expect(JSON.parse(await readFile(join(f.root, 'state/check.last.json'), 'utf8')).status).toBe('fail');
});

test('a forced run without a model is not recorded', async () => {
  const f = await fixture();
  expect(await f.run(['--force'], {FAKE_OFFLINE: '1'})).toBe(1);
  expect(listRounds(join(f.root, 'state'))).toHaveLength(0);
});

test('yesterday is not replayed', async () => {
  const f = await fixture();
  recordMissed(join(f.root, 'state'), 'check', `${kstDay(Date.now() - 864e5)}T12:00`, 'no_available_model');
  await f.replay();
  expect(await f.calls()).toHaveLength(0);
});

test('a gate that fails offline does not spend the replay', async () => {
  const f = await fixture();
  await writeFile(join(f.root, 'jobs/check/gate'), '#!/bin/sh\n[ -z "$FAKE_OFFLINE" ] || exit 1\necho go\n', {mode: 0o755});
  recordMissed(join(f.root, 'state'), 'check', `${kstDay()}T00:00`, 'no_available_model');
  await f.replay({FAKE_OFFLINE: '1'});
  expect(f.round().status).toBe('missed');
  await f.restore();
  await f.replay();
  expect(await f.calls()).toHaveLength(1);
  expect(f.round().status).toBe('done');
});

for (const [status, after] of [['pending', 'failed'], ['failed', 'failed'], ['posted', 'done'], ['publishing', 'done'], [null, 'done']]) {
  test(`a replay whose agent says NO_REPLY with ${status ?? 'no'} item in the queue ends ${after}`, async () => {
    const f = await fixture(), date = kstDay(), queue = join(f.root, 'queue.json');
    await writeFile(queue, JSON.stringify({items: status ? [{date, time: '00:00', status}] : []}));
    await writeFile(join(f.root, 'jobs/check/job.env'), `REPLAY_QUEUE=${queue}\n`, {flag: 'a'});
    recordMissed(join(f.root, 'state'), 'check', `${date}T00:00`, 'no_available_model');
    await f.replay();
    expect(f.round().status).toBe(after);
  });
}

test('the next run closes a replay that died and reports it', async () => {
  const f = await fixture(), state = join(f.root, 'state');
  recordMissed(state, 'check', `${kstDay()}T00:00`, 'no_available_model');
  setStatus(state, 'check', `${kstDay()}T00:00`, 'attempted');
  expect(await f.run()).toBe(0);
  expect(f.round().status).toBe('failed');
  const [log] = (await readdir(join(f.root, 'logs/check'))).filter(n => n === 'run.log');
  expect(await readFile(join(f.root, 'logs/check', log), 'utf8')).toContain('replay_interrupted');
});

for (const flags of [[], ['--force']]) {
  test(`a successful manual run ${flags[0] ?? 'without flags'} closes today's missed round, so it is not replayed`, async () => {
    const f = await fixture(), state = join(f.root, 'state'), yesterday = `${kstDay(Date.now() - 864e5)}T00:00`;
    recordMissed(state, 'check', yesterday, 'no_available_model');
    recordMissed(state, 'other', `${kstDay()}T00:00`, 'no_available_model');
    await f.run([], {FAKE_OFFLINE: '1'});
    await f.restore();
    expect(await f.run(flags)).toBe(0);
    await f.replay();
    expect(await f.calls()).toHaveLength(1);
    const status = (job, keep) => listRounds(state).filter(r => r.job === job && keep(r.round)).map(r => r.status);
    expect(status('check', r => r !== yesterday)).toEqual(['done']);
    expect(status('check', r => r === yesterday)).toEqual(['missed']);
    expect(status('other', () => true)).toEqual(['missed']);
  });
}

test('a failed manual run leaves the round to be replayed', async () => {
  const f = await fixture();
  await f.run([], {FAKE_OFFLINE: '1'});
  await f.restore();
  expect(await f.run(['--force'], {FAKE_AGENT_FAIL: '1'})).toBe(1);
  expect(f.round().status).toBe('missed');
  await f.replay();
  expect(await f.calls()).toHaveLength(2);
  expect(f.round().status).toBe('done');
});

test('a successful run of a queued job does not close another slot', async () => {
  const f = await fixture();
  await writeFile(join(f.root, 'jobs/check/job.env'), `REPLAY_QUEUE=${join(f.root, 'queue.json')}\n`, {flag: 'a'});
  recordMissed(join(f.root, 'state'), 'check', `${kstDay()}T00:00`, 'no_available_model');
  expect(await f.run()).toBe(0);
  expect(f.round().status).toBe('missed');
});

// slack_send reaches fixed macOS paths, so these run a copy of the runner with a fake sender.
for (const [name, out, extra, after] of [
  ['a delivered body', 'JOB_PARTIAL: one source\nbody', {}, 'done'],
  ['NO_REPLY', 'JOB_PARTIAL: one source\nNO_REPLY', {}, 'missed'],
  ['an empty body', 'JOB_PARTIAL: one source', {}, 'missed'],
  ['no target', 'JOB_PARTIAL: one source\nbody', {TARGET: ''}, 'missed'],
  ['a failed delivery', 'JOB_PARTIAL: one source\nbody', {FAKE_SEND_FAIL: '1'}, 'missed'],
  ['a queued job', 'JOB_PARTIAL: one source\nbody', {REPLAY_QUEUE: 'queue.json'}, 'missed'],
]) {
  test(`a manual JOB_PARTIAL run with ${name} leaves today's round ${after}`, async () => {
    const f = await fixture(), {TARGET = 'C1', REPLAY_QUEUE = '', ...env} = extra;
    await writeFile(join(f.root, 'jobs/check/job.env'), `TARGET=${TARGET}\nREPLAY_QUEUE=${REPLAY_QUEUE}\n`, {flag: 'a'});
    const runner = (await readFile(join(cron, 'bin/run-job'), 'utf8'))
      .replace('$(cd "$(dirname "$0")/../lib" && pwd)', join(cron, 'lib'))
      .replace(/^slack_send\(\) \{.*?^\}$/ms, 'slack_send() { [ -z "${FAKE_SEND_FAIL:-}" ] && echo 111.222; }');
    await writeFile(join(f.root, 'runner'), runner);
    recordMissed(join(f.root, 'state'), 'check', `${kstDay()}T00:00`, 'no_available_model');
    expect(await f.spawn(['/bin/bash', join(f.root, 'runner'), 'check'], {FAKE_AGENT_OUT: out, ...env})).toBe(1);
    expect(f.round().status).toBe(after);
  });
}

// --- the actual publisher: how often it calls the publish API during a replay
const R2 = {IG_R2_ACCOUNT_ID: 'test-account', IG_R2_BUCKET: 'test-bucket', IG_R2_PUBLIC_URL: 'https://r2.example.com'};
async function publish(status, listed, settings = R2) {
  const home = await temp(), date = kstDay(), slot = `${date}T00:00`;
  for (const d of ['.dori/state', '.config/op-claw', '.config/secrets', 'bin']) await mkdir(join(home, d), {recursive: true});
  const queue = join(home, '.dori/state/fomodang-ig-queue.json');
  await writeFile(join(home, 'v.mp4'), 'x');
  await writeFile(queue, JSON.stringify({items: [{date, time: '00:00', status, title: 't', caption: 'c', youtubeId: 'y', file: join(home, 'v.mp4')}]}));
  await writeFile(join(home, '.config/op-claw/1password.env'), 'OP_SERVICE_ACCOUNT_TOKEN=x\n');
  for (const f of ['cloudflare-email', 'cloudflare-api-key']) await writeFile(join(home, '.config/secrets', f), 'x');
  const fields = [['access_token', 'a'], ['ig_user_id', 'u'], ['token_expires_at', 'never']].map(([label, value]) => ({label, value}));
  await writeFile(join(home, 'bin/ssh'), `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify({fields})}'\n`);
  await chmod(join(home, 'bin/ssh'), 0o755);
  const media = listed ? [{id: 'm1', caption: 'c', permalink: 'https://ig/p', timestamp: new Date().toISOString()}] : [];
  await writeFile(join(home, 'fetch.mjs'), `import {appendFileSync} from 'node:fs';
globalThis.fetch = async (u, o) => { appendFileSync(${JSON.stringify(join(home, 'requests'))}, (o?.method ?? 'GET') + ' ' + String(u).split('?')[0] + '\\n');
  const stop = o?.method === 'POST';
  return {ok: !stop, status: stop ? 500 : 200, json: async () => (${JSON.stringify({data: media})})}; };
`);
  const cronRoot = join(home, '.dori/cron');
  recordMissed(join(cronRoot, 'state'), 'fomodang-ig-reels', slot, 'no_available_model');
  setStatus(join(cronRoot, 'state'), 'fomodang-ig-reels', slot, 'attempted');
  const child = Bun.spawn([node, '--import', join(home, 'fetch.mjs'), join(cron, 'lib/ig-post-reel.mjs'), 'post'],
    {env: {...process.env, ...settings, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, DORI_CRON_ROOT: cronRoot}, stdout: 'pipe', stderr: 'pipe'});
  const out = JSON.parse(await new Response(child.stdout).text());
  const requests = await readFile(join(home, 'requests'), 'utf8').catch(() => '');
  return {out, requests, item: JSON.parse(await readFile(queue, 'utf8')).items[0]};
}

for (const [status, listed, after] of [
  ['posted', false, 'posted'], ['publishing', false, 'publishing'], ['publishing', true, 'posted'],
  ['pending', true, 'posted'], ['failed', true, 'posted'],
]) {
  test(`replaying a ${status} item (${listed ? '' : 'not '}on the account) publishes nothing`, async () => {
    const {out, requests, item} = await publish(status, listed);
    expect(out).toMatchObject({ok: true, skip: true, interrupted: []});
    expect(requests).not.toContain('POST');
    expect(item.status).toBe(after);
  });
}

test('replaying a pending item that is not on the account goes on to publish it', async () => {
  const {requests} = await publish('pending', false);
  expect(requests).toContain('/u/media\n');
  expect(requests).toContain('PUT ');
});

test('without the bucket settings nothing is uploaded, the item stays pending and the error names them', async () => {
  const {out, requests, item} = await publish('pending', false, {IG_R2_ACCOUNT_ID: '', IG_R2_BUCKET: 'b', IG_R2_PUBLIC_URL: ''});
  expect(out.ok).toBe(false);
  expect(out.error).toContain('setting missing: IG_R2_ACCOUNT_ID, IG_R2_PUBLIC_URL');
  expect(requests).not.toMatch(/POST|PUT/);
  expect(item.status).toBe('pending');
});
