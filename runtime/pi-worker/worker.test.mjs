import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const source = await readFile(new URL('./worker.mjs', import.meta.url), 'utf8');
const id = '146c24b0-ce57-43ff-a49a-433500ed24cc';
const skillUri = 'skill://public/example/SKILL.md';

const repoReadme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
const supportedRuntimes = [
  { name: 'OmO', line: 7, text: '- **OmO**: Oh My OpenAgent runs the messenger lead and general-purpose work lanes in the [Dori harness](harness/README.md).' },
  { name: 'upstream Pi', line: 8, text: '- **upstream Pi**: Pi 1.10.0 runs only as an opt-in, read-only remote worker. It does not run the messenger lead or receive Slack or Telegram messages.' },
];

async function fixture(t, { readme = '## Supported runtimes\n\n- **Pi**: Read-only worker.\n', runtimes = [{ name: 'Pi', line: 3 }] } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'iyen-pi-worker-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.config', 'iyen');
  const tokenPath = join(config, 'pi-worker-skillar.token');
  const preload = join(home, 'fetch.mjs');
  await mkdir(config, { recursive: true });
  await writeFile(join(home, 'README.md'), readme);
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
process.stdin.resume();
process.stdin.on('end', () => console.log(${JSON.stringify(JSON.stringify({ runtimes }))}));
`, { mode: 0o700 });
  return {
    home, tokenPath,
    async invoke({ token, expected = 'file-fixture', sse = false } = {}) {
      await writeFile(preload, mockFetch(expected, sse));
      const env = { HOME: home, PATH: home };
      if (token !== undefined) env.IYEN_PI_SKILLAR_READ_TOKEN = token;
      const { stdout, stderr } = await exec(process.execPath, [
        '--import', preload, '--input-type=module', '-e', source, '--', JSON.stringify({ id, checkout: home, skillUri }),
      ], { env, timeout: 5000 });
      assert.doesNotMatch(stdout + stderr, /file-fixture|env-fixture/);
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
      id, status: 'completed', summary: 'Pi', evidence: [{ name: 'Pi', line: 3, text: '- **Pi**: Read-only worker.' }],
    });
  });
}

test('reports both runtimes with exact evidence from the repository README', async (t) => {
  const runtimes = supportedRuntimes.map(({ name, line }) => ({ name, line })).reverse();
  const { invoke } = await fixture(t, { readme: repoReadme, runtimes });
  assert.deepEqual(await invoke({ token: 'env-fixture', expected: 'env-fixture' }), {
    id, status: 'completed', summary: 'OmO, upstream Pi', evidence: supportedRuntimes,
  });
});

for (const [name, runtimes] of [
  ['an omitted runtime', [{ name: 'OmO', line: 7 }]],
  ['a duplicate citation', [{ name: 'OmO', line: 7 }, { name: 'OmO', line: 7 }]],
  ['a historical citation', [{ name: 'OmO', line: 7 }, { name: 'Pi', line: 12 }]],
]) {
  test(`blocks a result with ${name}`, async (t) => {
    const { invoke } = await fixture(t, { readme: repoReadme, runtimes });
    const result = await invoke({ token: 'env-fixture', expected: 'env-fixture' });
    assert.equal(result.id, id);
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /verifiable README result/);
  });
}

test('blocks a legacy README without a supported runtimes section', async (t) => {
  const { invoke } = await fixture(t, { readme: '# Supports Pi\n', runtimes: [{ name: 'Pi', line: 1 }] });
  const result = await invoke({ token: 'env-fixture', expected: 'env-fixture' });
  assert.equal(result.id, id);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /Supported runtimes/);
});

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
