import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
const exec = promisify(execFile), setup = fileURLToPath(new URL('./setup.mjs', import.meta.url));

for (const present of [false, true]) test(`optional OAuth file ${present ? 'present' : 'absent'} survives setup and reinstall without disclosure`, async t => {
  const home = await mkdtemp(join(tmpdir(), 'lane-oauth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH }, token = join(home, '.config/iyen/claude-oauth-token');
  await mkdir(join(home, '.config/iyen'), { recursive: true });
  const dummy = 'test-only-not-a-real-credential';
  if (present) await writeFile(token, dummy + '\n', { mode: 0o600 });
  const pi = join(home, 'roles/claude-sdk/node_modules/.bin/pi');
  await mkdir(join(pi, '..'), { recursive: true });
  // Assert inside the stub, never print a credential even when the wrapper is wrong.
  await writeFile(pi, `#!${process.execPath}\nconst value = process.env.CLAUDE_CODE_OAUTH_TOKEN;
if (${present ? `value !== ${JSON.stringify(dummy)}` : 'value !== undefined'}) process.exit(9);
console.log('auth-branch-ok');\n`, { mode: 0o755 });
  for (let install = 0; install < 2; install++) {
    const installed = await exec(process.execPath, [setup, 'oracle-1'], { env });
    const launched = await exec(join(home, '.local/bin/lane-pi'), [home, 'brief'], { env });
    assert.equal(launched.stdout.trim(), 'auth-branch-ok');
    const outputs = installed.stdout + installed.stderr + launched.stdout + launched.stderr;
    assert.ok(!outputs.includes(dummy));
    assert.ok(!(await readFile(join(home, '.local/bin/lane-pi'), 'utf8')).includes(dummy));
    if (present) assert.ok((await readFile(token, 'utf8')) === dummy + '\n');
    else await assert.rejects(readFile(token), { code: 'ENOENT' });
  }
});
