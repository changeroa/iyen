import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const source = (await readFile(new URL('./request.mjs', import.meta.url), 'utf8')) + '\n' +
  await readFile(new URL('./worker.mjs', import.meta.url), 'utf8');
const id = '146c24b0-ce57-43ff-a49a-433500ed24cc';
const skillUri = 'skill://public/example/SKILL.md';
const task = { goal: 'Read the sample', rules: 'Stay read-only', done: 'Cite the answer', files: ['example.txt'] };
const completion = { summary: 'A sample', evidence: [{ file: 'example.txt', line: 2, text: '  Exact source line.' }] };

async function fixture(t, { files = { 'example.txt': 'Sample\r\n  Exact source line.\r\n' }, result = completion, fenced = false, subscription = false, piError } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'iyen-pi-worker-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.config', 'iyen');
  const tokenPath = join(config, 'pi-worker-skillar.token');
  const preload = join(home, 'fetch.mjs');
  await mkdir(config, { recursive: true });
  for (const [file, content] of Object.entries(files)) await writeFile(join(home, file), content);
  const mockFetch = (expected, sse) => `
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
globalThis.fetch = async (url, options) => {
  await writeFile(join(process.env.HOME, 'fetch-called'), 'yes');
  assert.equal(url, 'https://skillar.sh/mcp');
  assert.equal(options.headers.authorization, ${JSON.stringify('Bearer ' + expected)});
  const rpc = { jsonrpc: '2.0', id: 1, result: { contents: [{ uri: ${JSON.stringify(skillUri)}, text: 'Read only.' }] } };
  if (!${sse}) return Response.json(rpc);
  return new Response(new ReadableStream({ start(c) {
    const encode = (text) => c.enqueue(new TextEncoder().encode(text));
    encode('data: {"jsonrpc":"2.0","method":"heartbeat"}\\r\\n\\r\\n');
    encode('data: ' + JSON.stringify(rpc) + '\\r');
    encode('\\n\\r\\n');
    // Keep the stream open; the worker should use the matched reply without waiting for EOF.
  } }), { headers: { 'content-type': 'text/event-stream' } });
};
`;
  await writeFile(join(home, 'pi'), `#!${process.execPath}
if (Object.values(process.env).concat(process.argv).some((value) => /file-fixture|env-fixture/.test(value))) process.exit(1);
if (process.env.IYEN_PI_SKILLAR_READ_TOKEN !== undefined) process.exit(1);
if (process.argv[2] === '--version') { console.log('1.10.0'); process.exit(0); }
if (!process.argv.includes('--no-tools') || !process.argv.includes('--no-mcp') || !process.argv.includes('--no-extensions')) process.exit(1);
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (${subscription}) {
  assert.equal(args[args.indexOf('--provider') + 1], 'anthropic-subscription');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.ok(args.includes('--extension') && args.includes('--agent-dir') && args.includes('--no-session'));
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
  if (${piError !== undefined}) { console.error(${JSON.stringify(piError ?? '')}); process.exit(1); }
  console.error('IYEN_CLAUDE_SESSION 2.1.337 ${id}');
} else {
  assert.ok(!args.includes('--extension') && !args.includes('--model') && !args.includes('--provider'));
}
require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, 'pi-prompt'), process.argv.at(-1));
process.stdin.resume();
process.stdin.on('end', () => console.log(${JSON.stringify(fenced ? "```json\n" + JSON.stringify(result) + "\n```" : JSON.stringify(result))}));
`, { mode: 0o700 });
  return {
    home, tokenPath,
    async invoke({ token, expected = 'file-fixture', sse = false, checkout = home, request = task } = {}) {
      await writeFile(preload, mockFetch(expected, sse));
      const env = { HOME: home, PATH: home, ANTHROPIC_API_KEY: 'fake' };
      if (token !== undefined) env.IYEN_PI_SKILLAR_READ_TOKEN = token;
      const { stdout, stderr } = await exec(process.execPath, [
        '--import', preload, '--input-type=module', '-e', source, '--', JSON.stringify({ id, checkout, skillUri, task: request, ...(subscription ? { provider: 'anthropic-subscription' } : {}) }),
      ], { env, timeout: 5000 });
      assert.doesNotMatch(stdout + stderr, /file-fixture|env-fixture/);
      if (subscription) assert.equal(stdout.includes(`IYEN_CLAUDE_RECEIPT ${id} 2.1.337 ${id}`), piError === undefined);
      const line = stdout.split('\n').find((entry) => entry.startsWith('IYEN_PI_RESULT '));
      return JSON.parse(line.slice('IYEN_PI_RESULT '.length));
    },
  };
}

for (const [name, options] of [
  ['uses the streaming reply and closes Pi stdin', { sse: true }],
  ['uses the credential file when the environment variable is unset', undefined],
  ['prefers the environment credential and strips it from Pi', { token: 'env-fixture', expected: 'env-fixture' }],
]) {
  test(name, async (t) => {
    const { tokenPath, invoke } = await fixture(t);
    await writeFile(tokenPath, 'file-fixture\n', { mode: 0o600 });
    assert.deepEqual(await invoke(options), {
      id, status: 'completed', ...completion,
    });
  });
}

test('isolates the opt-in worker and preserves citation validation and the Claude session receipt', async (t) => {
  const { invoke } = await fixture(t, { subscription: true });
  assert.deepEqual(await invoke({ token: 'env-fixture', expected: 'env-fixture' }), { id, status: 'completed', ...completion });
});

const checkLogin = 'Check the pinned CLI, local subscription login and Claude Usage before delegating again with a new ID.';
const refreshGate = 'Confirm in Claude Usage that the subscription is active and extra usage is off. Only then, on the worker, create or refresh the owner-only confirmation file with `cfg="$HOME/.config/iyen/claude-subscription"; (umask 077; touch "$cfg/extra-usage-off")` and delegate again with a new ID.';
for (const [name, piError, reason, resume = checkLogin] of [
  ['an expired login', 'Claude subscription login expired. Sign in again on this device.', 'Claude subscription login expired.'],
  ['an unverified login', 'Sign in to an active Claude subscription on this device with claude auth login.', 'Claude subscription login was not verified.'],
  ['a used-up allowance', 'Claude subscription allowance exhausted or extra usage requested. Check Claude Usage before trying again.', 'Claude subscription allowance exhausted or extra usage requested.'],
  ['a missing or stale gate', 'Confirm the active plan and turn off extra usage before enabling the local Claude subscription gate.', 'Local confirmation that extra usage is off is missing or stale.', refreshGate],
  ['any other provider failure', 'Claude subscription request stopped. Check local Claude status and Usage before trying again.', 'Pi could not verify completion through Claude subscription.'],
]) {
  test(`blocks a subscription task on ${name} with its reason and next action`, async (t) => {
    // The messages must stay the ones the provider really sends.
    assert.ok((await readFile(new URL('../pi-subscription/provider.mjs', import.meta.url), 'utf8')).includes(piError));
    const { invoke } = await fixture(t, { subscription: true, piError });
    assert.deepEqual(await invoke({ token: 'env-fixture', expected: 'env-fixture' }), { id, status: 'blocked', reason, resume });
  });
}

test('hands off the requested goal, rules and completion criteria with multiple code sources', async (t) => {
  const files = { 'inbox.mjs': 'export function receive() {}\n', 'lead.mjs': 'export function deliver() {}\n' };
  const result = {
    summary: 'The inbox receives the event, then the lead delivers it. '.repeat(24).trim(),
    evidence: Object.entries(files).map(([file, text]) => ({ file, line: 1, text: text.trimEnd() })),
  };
  const request = { goal: 'Trace delivery', rules: 'Only use the code', done: 'Explain the order', files: Object.keys(files) };
  const { invoke, home } = await fixture(t, { files, result, fenced: true });
  assert.deepEqual(await invoke({ token: 'env-fixture', expected: 'env-fixture', request }), { id, status: 'completed', ...result });
  const prompt = JSON.parse(await readFile(join(home, 'pi-prompt'), 'utf8'));
  assert.deepEqual(prompt, { taskId: id, goal: request.goal, rules: request.rules, done: request.done, skill: 'Read only.',
    sources: Object.entries(files).map(([file, text]) => ({ file, lines: [{ line: 1, text: text.trimEnd() }, { line: 2, text: '' }] })) });
});

for (const [name, evidence] of [
  ['an altered quote', [{ ...completion.evidence[0], text: 'Exact source line.' }]],
  ['the wrong line', [{ ...completion.evidence[0], line: 1 }]],
  ['a duplicate citation', [completion.evidence[0], completion.evidence[0]]],
  ['an unrequested file', [{ ...completion.evidence[0], file: 'other.txt' }]],
]) {
  test(`blocks a result with ${name}`, async (t) => {
    const { invoke } = await fixture(t, { result: { ...completion, evidence } });
    const result = await invoke({ token: 'env-fixture', expected: 'env-fixture' });
    assert.equal(result.id, id);
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /verifiable source result/);
  });
}

test('missing checkout blocks before reading Skillar or running Pi', async (t) => {
  const { invoke, home } = await fixture(t);
  assert.deepEqual(await invoke({ checkout: join(home, 'missing') }), { id, status: 'blocked',
    reason: 'Checkout path does not exist.', resume: 'Delegate again with a valid checkout path and a new ID.' });
  await assert.rejects(readFile(join(home, 'fetch-called')), { code: 'ENOENT' });
});

for (const [name, file, prepare] of [
  ['a linked file', 'linked.txt', (home) => symlink('example.txt', join(home, 'linked.txt'))],
  ['a linked directory', 'linked/example.txt', (home) => symlink('.', join(home, 'linked'))],
  ['an oversized file', 'large.txt', (home) => writeFile(join(home, 'large.txt'), 'a'.repeat(48 * 1024 + 1))],
]) {
  test(`refuses to send ${name} to Pi`, async (t) => {
    const { invoke, home } = await fixture(t);
    await prepare(home);
    const result = await invoke({ token: 'env-fixture', expected: 'env-fixture', request: { ...task, files: [file] } });
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /Requested source files/);
    await assert.rejects(readFile(join(home, 'pi-prompt')), { code: 'ENOENT' });
  });
}

for (const [name, prepare] of [
  ['missing file', async () => {}],
  ['group/world-readable file', ({ tokenPath }) => writeFile(tokenPath, 'file-fixture', { mode: 0o644 })],
  ['symlink', async ({ home, tokenPath }) => {
    const target = join(home, 'target');
    await writeFile(target, 'file-fixture', { mode: 0o600 });
    await symlink(target, tokenPath);
  }],
  ['blank file', ({ tokenPath }) => writeFile(tokenPath, ' \n', { mode: 0o600 })],
  ['oversized file', ({ tokenPath }) => writeFile(tokenPath, 'a'.repeat(4097), { mode: 0o600 })],
  ['empty but explicitly set environment variable', ({ tokenPath }) => writeFile(tokenPath, 'file-fixture', { mode: 0o600 })],
]) {
  test(`reports blocked without contacting Skillar for ${name}`, async (t) => {
    const files = await fixture(t);
    await prepare(files);
    const result = await files.invoke(name.startsWith('empty but') ? { token: '' } : undefined);
    assert.equal(result.id, id);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'Skill could not be read from Skillar.');
    assert.match(result.resume, /read credential/);
    await assert.rejects(readFile(join(files.home, 'fetch-called')), { code: 'ENOENT' });
  });
}
