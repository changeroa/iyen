import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile), wrapper = fileURLToPath(new URL('./lane-pi', import.meta.url));
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'lane-model-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.config/iyen'), { recursive: true });
  await writeFile(join(home, 'pi'), '#!/usr/bin/env node\nif (process.env.PI_CODING_AGENT_DIR !== process.argv[process.argv.indexOf("--agent-dir") + 1]) process.exit(90);\nconsole.log(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o755 });
  await writeFile(join(home, '.config/iyen/lane-pi.env'), `LANE_PI_PATH=${process.env.PATH}\nLANE_PI_BIN=$HOME/pi\nLANE_PI_SUBSCRIPTION_EXT=$HOME/subscription.ts\n`);
  return (args) => exec('bash', [wrapper, home, ...args], { env: { HOME: home, PATH: process.env.PATH } }).then(({ stdout }) => JSON.parse(stdout));
}
test('lane-pi honors GPT and explicit Claude selectors rather than prepending a fixed Claude model', async (t) => {
  const run = await setup(t);
  for (const [selector, provider, model] of [['openai-codex/gpt-6.1-sol', 'openai-codex', 'gpt-6.1-sol'],
    ['anthropic-subscription/claude-sonnet-5-6', 'claude-sdk', 'claude-sonnet-5-6']]) {
    const args = await run(['--model', selector, 'the task']);
    assert.equal(args[args.indexOf('--provider') + 1], provider);
    assert.equal(args[args.indexOf('--model') + 1], model);
    assert.equal(args.filter((arg) => arg === '--model').length, 1);
    assert.equal(args.at(-1), 'the task');
  }
});
test('lane-pi refuses conflicting, repeated, empty and paid selectors', async (t) => {
  const run = await setup(t);
  for (const args of [ ['--model', 'openai/gpt-paid'], ['--model', 'openai-codex/gpt', '--provider=claude-sdk'],
    ['--model=a', '--model=b'], ['--model='], ['--model=openai-codex/'] ]) await assert.rejects(run(args), { code: 64 });
  assert.deepEqual((await run(['--model=openai-codex/gpt', '--', '--model'])).slice(-2), ['--', '--model']);
});
