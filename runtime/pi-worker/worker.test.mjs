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

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'iyen-pi-worker-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.config', 'iyen');
  const tokenPath = join(config, 'pi-worker-skillar.token');
  const preload = join(home, 'fetch.mjs');
  await mkdir(config, { recursive: true });
  await writeFile(join(home, 'README.md'), '# Supports Pi\n');
  const mockFetch = (expected) => `
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
globalThis.fetch = async (url, options) => {
  await writeFile(join(process.env.HOME, 'fetch-called'), 'yes');
  assert.equal(url, 'https://skillar.sh/mcp');
  assert.equal(options.headers.authorization, ${JSON.stringify('Bearer ' + expected)});
  return { ok: true, json: async () => ({ result: { contents: [{ uri: ${JSON.stringify(skillUri)}, text: 'Read only.' }] } }) };
};
`;
  await writeFile(join(home, 'pi'), `#!${process.execPath}
if (Object.values(process.env).concat(process.argv).some((value) => /file-fixture|env-fixture/.test(value))) process.exit(1);
if (process.env.IYEN_PI_SKILLAR_READ_TOKEN !== undefined) process.exit(1);
console.log(JSON.stringify({ runtimes: [{ name: 'Pi', line: 1 }] }));
`, { mode: 0o700 });
  return {
    home, tokenPath,
    async invoke({ token, expected = 'file-fixture' } = {}) {
      await writeFile(preload, mockFetch(expected));
      const env = { HOME: home, PATH: home };
      if (token !== undefined) env.IYEN_PI_SKILLAR_READ_TOKEN = token;
      const { stdout, stderr } = await exec(process.execPath, [
        '--import', preload, '--input-type=module', '-e', source, '--', JSON.stringify({ id, checkout: home, skillUri }),
      ], { env });
      assert.doesNotMatch(stdout + stderr, /file-fixture|env-fixture/);
      const line = stdout.split('\n').find((entry) => entry.startsWith('IYEN_PI_RESULT '));
      return JSON.parse(line.slice('IYEN_PI_RESULT '.length));
    },
  };
}

for (const [name, options] of [
  ['uses the credential file when the environment variable is unset', undefined],
  ['prefers the environment credential and strips it from Pi', { token: 'env-fixture', expected: 'env-fixture' }],
]) {
  test(name, async (t) => {
    const { tokenPath, invoke } = await fixture(t);
    await writeFile(tokenPath, 'file-fixture\n', { mode: 0o600 });
    assert.deepEqual(await invoke(options), {
      id, status: 'completed', summary: 'Pi', evidence: [{ name: 'Pi', line: 1, text: '# Supports Pi' }],
    });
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
