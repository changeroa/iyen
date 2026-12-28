import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const script = fileURLToPath(new URL('./setup.mjs', import.meta.url));
const run = (home) => promisify(execFile)(process.execPath, [script], { env: { ...process.env, HOME: home } });

async function account(t) {
  const home = await mkdtemp(join(tmpdir(), 'iyen-pi-skillar-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.pi/agent'), { recursive: true });
  await mkdir(join(home, '.config/iyen'), { recursive: true });
  return { home, path: join(home, '.pi/agent/mcp.json') };
}

test('registers skillar beside the other servers without writing the token', async (t) => {
  const { home, path } = await account(t);
  await writeFile(join(home, '.config/iyen/pi-worker-skillar.token'), 'test-token-value\n', { mode: 0o600 });
  await writeFile(path, JSON.stringify({ mcpServers: { other: { command: 'x' }, skillar: { url: 'old' } } }));
  const { stdout } = await run(home);
  const written = await readFile(path, 'utf8');
  const { mcpServers } = JSON.parse(written);
  assert.deepEqual(mcpServers.other, { command: 'x' });
  assert.equal(mcpServers.skillar.url, 'https://skillar.sh/mcp');
  assert.ok(!`${written}${stdout}`.includes('test-token-value'));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const header = mcpServers.skillar.headers.Authorization.slice(1);
  const resolved = await promisify(execFile)('sh', ['-c', header], { env: { ...process.env, HOME: home } });
  assert.equal(resolved.stdout.trim(), 'Bearer test-token-value');
});

test('leaves a settings file it cannot parse as it is', async (t) => {
  const { home, path } = await account(t);
  await writeFile(path, '{broken');
  await assert.rejects(run(home), /left unchanged/);
  assert.equal(await readFile(path, 'utf8'), '{broken');
});
