import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
const exec = promisify(execFile);

test('real pi with an empty login directory delivers auth before rejecting its first prompt',
  { skip: !process.env.IYEN_TEST_PI_BIN }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'pi-no-login-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, '.config/iyen'), { recursive: true });
    await writeFile(join(home, '.config/iyen/subscription-events.json'), '{"local":true}');
    const inbox = join(home, 'inbox');
    const started = Date.now();
    try {
      const child = exec(process.env.IYEN_TEST_PI_BIN, ['--offline', '--agent-dir', join(home, 'empty-agent'), '--no-extensions',
        '-e', fileURLToPath(new URL('./monitor.mjs', import.meta.url)), '--no-session', '--provider', 'openai-codex',
        '--model', 'gpt-6.1-sol', '-p', 'Do not use tools. Reply OK.'], {
        cwd: home, timeout: 15000, maxBuffer: 100000,
        // execFile keeps stdin open by default; pi otherwise waits for piped prompt input forever.
        // No inherited OAuth/API overrides, no real login directory, and no external call is possible.
        env: { HOME: home, PATH: process.env.PATH, DORI_INBOX_DIR: inbox },
      });
      child.child.stdin.end();
      await child;
    } catch (error) {
      assert.ok(!error.killed, 'pi must reject the prompt rather than hang');
    }
    const items = await Promise.all((await readdir(inbox)).filter(name => name.endsWith('.json'))
      .map(async name => JSON.parse(await readFile(join(inbox, name), 'utf8'))));
    const failures = items.filter(item => item.subscription?.errorKind === 'auth');
    assert.equal(failures.length, 1);
    const event = failures[0];
    assert.ok(Date.parse(event.receivedAt) - Date.parse(event.subscription.observedAt) < 10000);
    assert.ok(Date.parse(event.receivedAt) - started < 10000);
    assert.equal(event.subscription.responseAt, null);
    assert.equal(event.subscription.resumedAt, null);
  });
