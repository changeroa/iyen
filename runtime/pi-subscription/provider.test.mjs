import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const extension = fileURLToPath(new URL('./provider.mjs', import.meta.url));
const pi = process.env.IYEN_TEST_PI_BIN;

for (const [scenario, calls, outcome] of [
  ['success', ['version', 'auth', 'print'], /fixture answer/],
  ['missing gate', [], /subscription gate/],
  ['stale gate', [], /subscription gate/],
  ['wrong version', ['version'], /Install Claude Code/],
  ['signed out', ['version', 'auth'], /Sign in to an active Claude subscription/],
  ['api login', ['version', 'auth'], /Sign in to an active Claude subscription/],
  ['expired', ['version', 'auth'], /login expired/],
  ['quota', ['version', 'auth', 'print'], /allowance exhausted/],
  ['extra usage warning', ['version', 'auth', 'print'], /allowance exhausted/],
  ['transient error', ['version', 'auth', 'print'], /request stopped/],
]) {
  test(`Pi 1.10 subscription: ${scenario}`, { skip: !pi }, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'iyen-provider-test-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const dir = join(home, '.config', 'iyen', 'claude-subscription');
    const bin = join(dir, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    const gate = join(dir, 'extra-usage-off');
    if (scenario !== 'missing gate') await writeFile(gate, '', { mode: 0o600 });
    if (scenario === 'stale gate') await utimes(gate, new Date(0), new Date(0));
    await writeFile(join(bin, 'claude'), `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
const name = args.includes('--version') ? 'version' : args.includes('auth') ? 'auth' : 'print';
fs.appendFileSync(${JSON.stringify(join(home, 'calls'))}, name + '\\n');
const scenario = ${JSON.stringify(scenario)};
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY']) assert.equal(process.env[key], undefined);
assert.equal(process.env.CLAUDE_CONFIG_DIR, ${JSON.stringify(join(dir, 'login'))});
assert.equal(process.env.CLAUDE_CODE_MAX_RETRIES, '0');
if (name === 'version') { console.log(scenario === 'wrong version' ? '2.1.355 (Claude Code)' : '2.1.337 (Claude Code)'); process.exit(); }
assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'));
assert.equal(args[args.indexOf('--setting-sources') + 1], '');
if (name === 'auth') {
  console.log(JSON.stringify({ loggedIn: scenario !== 'signed out', authMethod: scenario === 'api login' ? 'api_key' : 'claude.ai',
    apiProvider: 'firstParty', subscriptionType: 'max', loginExpiresAt: scenario === 'expired' ? new Date(0).toISOString() : null }));
  process.exit();
}
assert.equal(args[args.indexOf('--tools') + 1], '');
assert.ok(!args.includes('--fallback-model'));
assert.match(fs.readFileSync(0, 'utf8'), /fixture prompt/);
if (scenario === 'transient error') { console.error('503 upstream error: private fixture'); process.exit(1); }
if (scenario === 'extra usage warning') console.error('Extra usage enabled');
const success = scenario !== 'quota';
console.log(JSON.stringify({ type: 'result', subtype: success ? 'success' : 'error_during_execution', is_error: !success,
  session_id: '146c24b0-ce57-43ff-a49a-433500ed24cc', result: success ? 'fixture answer' : 'You hit your limit' }));
`, { mode: 0o700 });
    const run = exec(pi, ['--agent-dir', join(home, 'pi'), '--no-extensions', '--no-tools', '--no-mcp', '--no-skills',
      '--no-context-files', '--no-session', '-e', extension, '--provider', 'anthropic-subscription', '--model', 'sonnet',
      '--print', '--', 'fixture prompt'], { cwd: home, timeout: 15000,
      env: { HOME: home, PATH: process.env.PATH, ANTHROPIC_API_KEY: 'fake', ANTHROPIC_BASE_URL: 'https://invalid.invalid',
        CLAUDE_CODE_OAUTH_TOKEN: 'fake', HTTPS_PROXY: 'https://invalid.invalid' } });
    run.child.stdin.end();
    if (scenario === 'success') {
      const { stdout, stderr } = await run;
      assert.match(stdout, outcome);
      assert.match(stderr, /IYEN_CLAUDE_SESSION 2\.1\.337 146c24b0-ce57-43ff-a49a-433500ed24cc/);
    } else {
      await assert.rejects(run, (error) => {
        assert.match(error.stderr, outcome);
        assert.doesNotMatch(error.stderr, /private fixture|IYEN_CLAUDE_SESSION/);
        return error.code === 1;
      });
    }
    const observed = await readFile(join(home, 'calls'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    assert.deepEqual(observed.trim().split('\n').filter(Boolean), calls);
  });
}
