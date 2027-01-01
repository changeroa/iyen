import {expect, test} from 'bun:test';
import {mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cron = fileURLToPath(new URL('../', import.meta.url));
const job = 'policy-review-daily';
const model = 'chatgpt-subscription/gpt-6.1-sol';
const item = {id: 'B-fixture', kind: 'B', title: 'Fixture', proposal: 'Change', evidence: ['https://example.com/1']};
const first = 'IYEN-1 레인 a를 멈춰야 함 https://example.com/a';
const second = 'IYEN-2 레인 b 확인 https://example.com/b';
// A Linux without a working bwrap refuses a dry run before the agent starts; macOS always has its sandbox.
const probe = await mkdtemp(join(tmpdir(), 'policy-urgent-sandbox-'));
const canSandbox = spawnSync(join(cron, 'lib/dry-run/sandbox'), [probe, probe, '/bin/sh', '-c', ':'], {cwd: probe}).status === 0;
await rm(probe, {recursive: true, force: true});

async function harness(fn) {
  const root = await mkdtemp(join(tmpdir(), 'policy-urgent-'));
  const dir = join(root, 'jobs', job);
  const state = join(root, 'state');
  const inbox = join(state, 'unified-inbox');
  const duty = join(root, 'duty');
  const reports = join(root, 'reports');
  const posts = join(root, 'posts');
  const draft = join(root, 'draft.json');
  const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
  const list = async d => (await readdir(d).catch(() => [])).filter(n => n.endsWith('.json')).sort();
  try {
    await Promise.all([dir, state, join(root, 'bin')].map(d => mkdir(d, {recursive: true})));
    await symlink(join(cron, 'lib'), join(root, 'lib'));
    await writeFile(join(root, 'bin/node'), `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} --bun "$@"\n`, {mode: 0o755});
    await writeFile(join(dir, 'job.env'), `TARGET=C0TEST\nCONFIRM_SLACK=1\nMODEL=${model}\nPOLICY_REVIEW_PO=U0TEST\n`);
    await writeFile(join(dir, 'prompt.md'), 'review');
    await writeFile(join(root, 'omo'), `#!/bin/bash\ncp ${JSON.stringify(draft)} "$POLICY_REVIEW_DRAFT"\nprintf 'NO_REPLY\\n'\n`, {mode: 0o755});
    await writeFile(join(state, 'model-selection.json'), JSON.stringify({verified: {[model]: Date.now()}, blocks: {}}));
    await writeFile(join(state, `${job}.alert`), '9999999999\n');
    await writeFile(join(root, 'token'), 'fake-token');
    await writeFile(join(root, 'config.json'), JSON.stringify({userSecret: 't', tokenFiles: {t: join(root, 'token')}, dutyInbox: duty}));
    await writeFile(join(root, 'slack.mjs'), `
import {appendFile} from 'node:fs/promises';
globalThis.fetch = async (url, opts) => {
  if (new URL(url).pathname !== '/api/chat.postMessage') return Response.json({ok: true, messages: []});
  await appendFile(${JSON.stringify(posts)}, opts.body + '\\n');
  if (process.env.TEST_SLACK === 'lost') return new Response('', {status: 502});
  return Response.json({ok: true, channel: 'C0TEST', ts: '123.456789'});
};`);
    const gate = async ({skip, evidence = [], doneTickets = []} = {}) => writeFile(join(dir, 'gate'), skip ? '#!/bin/bash\nexit 10\n' : `#!/bin/bash
printf '%s\\n' '${JSON.stringify({targets: ['IYEN-1'], doneTickets, prEvidence: evidence})}' > "$POLICY_REVIEW_INPUT"
printf '%s\\n' '{"posted":{}}' > "$GATE_PENDING"
`, {mode: 0o755});
    await gate();
    const run = async ({value, slack, args = []} = {}) => {
      if (value) await writeFile(draft, JSON.stringify({items: [], notes: [], ...value}));
      const env = {...process.env, IYEN_HOME: root, DORI_CONFIG: join(root, 'config.json'), DORI_INBOX_DIR: '', TEST_SLACK: slack ?? '',
        DORI_CRON_ROOT: root, DORI_OMO_BIN: join(root, 'omo'), DORI_PI_AGENT_BIN: join(root, 'omo'), POLICY_REVIEW_REPORT_DIR: reports,
        DORI_SLACK_CONFIG: join(root, 'config.json'), IYEN_PRIVATE_DIR: join(root, 'absent'), BUN_OPTIONS: `--preload ${join(root, 'slack.mjs')}`};
      const child = Bun.spawn(['/bin/bash', join(cron, 'bin/run-job'), job, ...args], {env, stdout: 'ignore', stderr: 'ignore'});
      return {code: await child.exited, last: await readJson(join(state, `${job}.last.json`)).catch(() => null)};
    };
    const items = async () => Promise.all((await list(inbox)).map(n => readJson(join(inbox, n))));
    const sent = async () => (await readFile(posts, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    await fn({root, state, inbox, duty, reports, run, gate, items, sent, list, readJson});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

test.each([
  {name: 'zero items', options: {}},
  {name: 'incomplete PR lookup', options: {evidence: [{ticket: 'IYEN-1', complete: false, scope: [], mergedPrs: [], unverified: [{range: 'x', reason: 'y'}]}]}},
  {name: 'missing Done evidence', options: {doneTickets: ['IYEN-1']}},
])('urgent lines reach the lead inbox as needed: $name', ({options}) => harness(async h => {
  await h.gate(options);
  expect(await h.run({value: {urgent: [first, second], notes: ['private note']}})).toMatchObject({code: 0, last: {status: 'ok'}});
  const items = await h.items();
  expect(items.map(i => i.line).sort()).toEqual([first, second]);
  const [report] = await h.list(h.reports);
  for (const entry of items) {
    expect(entry).toMatchObject({source: 'policy-review', class: 'needed', status: 'pending', targets: ['IYEN-1'], report: join(h.reports, report)});
    expect(entry.text).toContain(entry.line);
    expect(entry.text).not.toContain('private note');
  }
  expect((await h.readJson(join(h.reports, report))).urgent).toEqual([first, second]);
  expect(await h.list(h.duty)).toEqual([]);
  expect(await h.sent()).toEqual([]);
}));

test('a delivered item lets the lead send and read Slack with --event', () => harness(async h => {
  await h.run({value: {urgent: [first]}});
  const [entry] = await h.items();
  const config = join(h.root, 'config.json');
  await writeFile(config, JSON.stringify({...await h.readJson(config), enabled: true, dispatch: 'external', stateDir: h.state, allowedChannels: ['C0TEST']}));
  await writeFile(join(h.inbox, `${entry.eventId}.json`), JSON.stringify({...entry, status: 'processing'}));
  await writeFile(join(h.inbox, 'active-event.json'), JSON.stringify({eventId: entry.eventId}));
  const command = fileURLToPath(new URL('../../runtime/slack-command.mjs', import.meta.url));
  for (const args of [['send', '--text', 'hi'], ['read']]) {
    const done = spawnSync(process.execPath, ['--preload', join(h.root, 'slack.mjs'), command, ...args, '--to', 'C0TEST', '--event', entry.eventId],
      {env: {...process.env, DORI_SLACK_CONFIG: config, DORI_INBOX_DIR: h.inbox, IYEN_PRIVATE_DIR: join(h.root, 'absent')}, encoding: 'utf8'});
    expect(done.status, done.stderr).toBe(0);
  }
  expect(await h.sent()).toHaveLength(1);
}));

test('a failed Slack post does not hold urgent lines back', () => harness(async h => {
  const failed = await h.run({value: {items: [item], urgent: [first, second]}, slack: 'lost'});
  expect(failed).toMatchObject({code: 1, last: {status: 'fail', reason: 'delivery_unknown'}});
  expect(await h.items()).toHaveLength(2);
  expect((await h.sent())[0]).not.toContain(first);
}));

test('the same line goes in once, ignoring whitespace, also after it was handled', () => harness(async h => {
  await h.run({value: {urgent: [first, `  ${first.replaceAll(' ', '  ')} `]}});
  expect(await h.items()).toHaveLength(1);
  await h.run({value: {urgent: [first]}});
  const [name] = await h.list(h.inbox);
  await rm(join(h.inbox, name));
  await h.run({value: {urgent: [first]}});
  expect(await h.items()).toEqual([]);
  await h.run({value: {urgent: [first, second]}});
  expect((await h.items()).map(i => i.line)).toEqual([second]);
}));

test.each(['gate skip', 'unresolved outbox'])('lines that could not be written fail the run and go in once later: %s', later => harness(async h => {
  await writeFile(h.inbox, 'not a folder');
  await rm(join(h.state, `${job}.alert`));
  const failed = await h.run({value: {items: later === 'unresolved outbox' ? [item] : [], urgent: [first, second]},
    slack: later === 'unresolved outbox' ? 'lost' : ''});
  expect(failed).toMatchObject({code: 1, last: {status: 'fail'}});
  if (later === 'gate skip') expect(failed.last.detail).toBe('JOB_FAILED: urgent_inbox_write_failed');
  expect(await readFile(failed.last.log.replace(/log$/, 'alert'), 'utf8')).toContain('[정기 작업 실패]');
  expect((await h.readJson(join(h.state, `${job}.urgent.json`))).pending).toHaveLength(2);
  await rm(h.inbox);
  await h.gate({skip: true});
  await h.run();
  expect(await h.items()).toHaveLength(2);
  await h.run();
  expect(await h.items()).toHaveLength(2);
  expect((await h.readJson(join(h.state, `${job}.urgent.json`))).pending).toEqual([]);
}));

test('only the lines that failed are retried', () => harness(async h => {
  const {createHash} = await import('node:crypto');
  const key = createHash('sha256').update(second).digest('hex').slice(0, 32);
  const {flush, queue} = await import('../lib/policy-review-urgent.mjs');
  const file = join(h.state, 'queue.json');
  await queue(file, {lines: [first, second], targets: ['IYEN-1'], report: '/r.json'});
  const put = [];
  await expect(flush(file, entry => {
    if (entry.id === `urgent-${key}`) throw new Error('disk');
    put.push(entry.line);
  })).rejects.toThrow('disk');
  await flush(file, entry => put.push(entry.line));
  expect(put).toEqual([first, second]);
}));

test.each([{}, {urgent: []}])('a draft without urgent lines passes: %o', value => harness(async h => {
  expect(await h.run({value})).toMatchObject({code: 0, last: {status: 'ok'}});
  expect(await h.items()).toEqual([]);
}));

test.each([{urgent: 'x'}, {urgent: [1]}, {urgent: null}])('a malformed urgent field fails the job: %o', value => harness(async h => {
  expect(await h.run({value})).toMatchObject({code: 1, last: {status: 'fail', detail: 'JOB_FAILED: policy report finalization failed'}});
  expect(await h.items()).toEqual([]);
}));

test.skipIf(process.platform !== 'darwin' && !canSandbox)('a dry run puts nothing in the inbox', () => harness(async h => {
  await writeFile(join(h.state, `${job}.urgent.json`), JSON.stringify({pending: [{key: 'a', line: first, targets: [], report: '/r'}]}));
  expect((await h.run({value: {urgent: [second]}, args: ['--dry-run']})).code).toBe(0);
  const [dry] = await readdir(join(h.root, 'dry-runs'));
  expect(await h.readJson(join(h.root, 'dry-runs', dry, 'summary.json'))).toMatchObject({status: 'ok', sent: false});
  expect(await h.items()).toEqual([]);
}));
