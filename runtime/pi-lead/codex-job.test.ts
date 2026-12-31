import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { codexSubscriptionProblem, jobArgs } from './agent.ts';
const exec = promisify(execFile), runner = fileURLToPath(new URL('./agent.ts', import.meta.url));

test('only explicit GPT OAuth subscription is allowed; API key and missing login are refused', () => {
  assert.equal(codexSubscriptionProblem({ 'openai-codex': { type: 'oauth' } }), null);
  assert.match(codexSubscriptionProblem({ 'openai-codex': { type: 'api_key' } })!, /no API fallback/);
  assert.match(codexSubscriptionProblem(null)!, /unavailable/);
  assert.throws(() => jobArgs(['-p', '--model', 'openai/gpt-paid', 'hello']), /allowed subscription/);
  assert.throws(() => jobArgs(['-p', '--model', 'openai-codex/gpt', '--model=paid', 'hello']), /second --model/);
  const prompt = 'anthropic-subscription/claude-opus-5-6';
  assert.equal(jobArgs(['-p', '--model', prompt, prompt]).at(-1), prompt);
});

test('GPT runner retains the supplied session and prompt, loads the observer and does not call Claude', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-job-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.pi/agent'), { recursive: true });
  await writeFile(join(home, '.pi/agent/auth.json'), JSON.stringify({ 'openai-codex': { type: 'oauth' } }));
  await writeFile(join(home, 'pi'), `#!/bin/sh\n[ "$1" = --version ] && exec echo 1.11.0\nprintf '%s\\n' "$@" > "$HOME/args"\nprintf '%s\\n' "$IYEN_SUBSCRIPTION_RUN_ID" "$IYEN_SUBSCRIPTION_RESUMING" > "$HOME/identity"\n`);
  await chmod(join(home, 'pi'), 0o755);
  // There is deliberately no claude binary: the GPT route must use its own subscription check.
  const session = join(home, 'task.jsonl');
  await writeFile(session, [ { type: 'session', id: 'saved-task' }, { type: 'message', message: { role: 'user', content: 'Original task and progress.' } } ].map(value => JSON.stringify(value)).join('\n') + '\n');
  await exec(process.execPath, [runner, '-p', '--model', 'openai-codex/gpt-6.1-sol', '--session', session, '--resume-checked',
    'Continue saved work; verify uncertain external effects first.'], { env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, IYEN_SUBSCRIPTION_RUN_ID: '00000000-0000-0000-0000-000000000001' } });
  const identity = (await readFile(join(home, 'identity'), 'utf8')).split('\n');
  assert.match(identity[0], /^[a-f0-9-]{36}$/);
  assert.notEqual(identity[0], '00000000-0000-0000-0000-000000000001');
  assert.equal(identity[1], '1');
  const args = (await readFile(join(home, 'args'), 'utf8')).split('\n');
  assert.equal(args[args.indexOf('--model') + 1], 'openai-codex/gpt-6.1-sol');
  assert.equal(args[args.indexOf('--session') + 1], session);
  assert.ok(!args.includes('--resume-checked'));
  assert.throws(() => jobArgs(['-p', '--model', 'openai-codex/gpt', '--session', session, 'continue']), /reconciled/);
  assert.ok(args.some((value) => value.endsWith('subscription-events/monitor.mjs')));
  assert.ok(!args.some((value) => value.includes('pi-claude-subscription')));
});
