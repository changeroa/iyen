import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./setup.mjs', import.meta.url));
const as = (home) => ({ env: { PATH: process.env.PATH, HOME: home } });
const run = (home, host = 'oracle-1') => exec(process.execPath, [script, host], as(home));

async function account(t) {
  const home = await mkdtemp(join(tmpdir(), 'iyen-lane-pi-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.config/iyen'), { recursive: true });
  return home;
}

async function file(path, text, mode = 0o600) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text, { mode });
}

test('the installed lane-pi starts pi with the agent folder setup wrote, MCP as the only built-in', async (t) => {
  const home = await account(t);
  // oracle-1's settings name this pi; it prints what it was started with.
  await file(join(home, 'roles/claude-sdk/node_modules/.bin/pi'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', 0o755);
  await file(join(home, 'roles/agents/pm/pi-claude/models.json'), '{}');
  await run(home);
  const started = (await exec(join(home, '.local/bin/lane-pi'), [home, 'brief'], as(home))).stdout.split('\n');
  const agentDir = started[started.indexOf('--agent-dir') + 1];
  const { mcpServers } = JSON.parse(await readFile(join(agentDir, 'mcp.json'), 'utf8'));
  assert.equal(mcpServers.skillar.url, 'https://skillar.sh/mcp');
  assert.equal(mcpServers.skillar.exposure, 'direct');
  assert.ok(started.includes('--no-extensions'));
  assert.deepEqual(started.filter((arg) => arg.startsWith('builtin:')), ['builtin:mcp']);
});

test('keeps the first wrapper as the backup, other servers, and no token in what it writes', async (t) => {
  const home = await account(t);
  const wrapper = join(home, '.local/bin/lane-pi');
  const mcp = join(home, '.local/share/iyen-lane-agent/mcp.json');
  await file(wrapper, 'original\n', 0o755);
  await file(join(home, '.config/iyen/pi-worker-skillar.token'), 'test-token-value\n');
  await file(mcp, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  await run(home);
  const { stdout } = await run(home);
  assert.equal(await readFile(`${wrapper}.before-iyen290`, 'utf8'), 'original\n');
  const written = await readFile(mcp, 'utf8');
  const { mcpServers } = JSON.parse(written);
  assert.deepEqual(mcpServers.other, { command: 'x' });
  assert.ok(!`${written}${stdout}`.includes('test-token-value'));
  assert.equal((await stat(mcp)).mode & 0o777, 0o600);
  const header = mcpServers.skillar.headers.Authorization.slice(1);
  assert.equal((await exec('sh', ['-c', header], as(home))).stdout.trim(), 'Bearer test-token-value');
});

test('leaves MCP settings it cannot parse as they are', async (t) => {
  const home = await account(t);
  const mcp = join(home, '.local/share/iyen-lane-agent/mcp.json');
  await file(mcp, '{broken');
  await assert.rejects(run(home), /left unchanged/);
  assert.equal(await readFile(mcp, 'utf8'), '{broken');
});
