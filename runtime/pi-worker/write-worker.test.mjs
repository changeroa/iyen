import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const source = await readFile(new URL('./write-worker.mjs', import.meta.url), 'utf8');
const task = { id: 'test-task', instruction: 'Edit the title and request other actions.',
  sources: [{ file: 'README.md', text: '# Title' }] };

async function fixture(t, { gateway = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'test-write-worker-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = join(home, '.iyen-pi-write');
  const trace = join(home, 'pi-arguments');
  const ambient = join(home, 'ambient');
  await mkdir(ambient, { mode: 0o700 });
  await writeFile(join(ambient, 'auth.json'), '{"sentinel":"ambient fake credential"}');
  if (gateway) {
    await mkdir(profile, { mode: 0o700 });
    await writeFile(join(profile, 'gateway.json'), JSON.stringify({ baseUrl: 'https://gateway.example/v1',
      model: 'fake-model', token: 'fake_gateway_token' }), { mode: 0o600 });
  }
  // Capture the actual process boundary, but never run Pi or contact a provider.
  await writeFile(join(home, 'pi'), `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const args = process.argv.slice(2);
const cwd = process.cwd();
const read = (name) => JSON.parse(readFileSync(resolve(cwd, name)));
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, env: process.env, cwd,
  auth: existsSync(resolve(cwd, 'auth.json')), settings: read('settings.json'), models: read('models.json') }) + '\\n');
console.log(args[0] === '--version' ? '1.10.0' : '{"edits":[{"file":"README.md","text":"# New title"}]}');
`, { mode: 0o700 });
  const run = async () => {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', source, '--', JSON.stringify(task)], {
      env: { HOME: home, PATH: home, PI_CODING_AGENT_DIR: ambient, OPENAI_API_KEY: 'fake_ambient_token',
        GITHUB_TOKEN: 'fake_github_token', SSH_AUTH_SOCK: '/fake/socket' },
    });
    assert.ok(stdout.startsWith('IYEN_PI_RESULT '));
    return JSON.parse(stdout.slice('IYEN_PI_RESULT '.length));
  };
  return { run, trace };
}

test('write proposal runs only in a clean, tool-less Pi profile with scoped model auth', async t => {
  const { run, trace } = await fixture(t);
  assert.deepEqual(await run(), { id: task.id, status: 'proposed',
    proposal: { edits: [{ file: 'README.md', text: '# New title' }] } });
  const attempts = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].args, ['--version']);
  assert.equal(attempts[0].env.IYEN_WRITE_GATEWAY_TOKEN, undefined);
  const { args, env, cwd, auth, settings, models } = attempts[1];
  assert.equal(auth, false);
  assert.equal(env.HOME, cwd);
  assert.equal(env.PI_CODING_AGENT_DIR, cwd);
  assert.equal(env.XDG_CONFIG_HOME, cwd);
  assert.equal(env.IYEN_WRITE_GATEWAY_TOKEN, 'fake_gateway_token');
  for (const key of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK']) assert.equal(env[key], undefined);
  for (const flag of ['--no-tools', '--no-extensions', '--no-mcp', '--no-session', '--offline', '--no-context-files', '--no-approve']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.deepEqual(args.slice(args.indexOf('--provider'), args.indexOf('--provider') + 4),
    ['--provider', 'iyen-write-gateway', '--model', 'fake-model']);
  assert.deepEqual(JSON.parse(args.at(-1)), { instruction: task.instruction, sources: task.sources });
  assert.doesNotMatch(JSON.stringify(args), /fake_gateway_token/);
  assert.deepEqual(settings.retry, { enabled: false, provider: { maxRetries: 0 } });
  assert.equal(models.providers['iyen-write-gateway'].apiKey, '$IYEN_WRITE_GATEWAY_TOKEN');
  await assert.rejects(readFile(join(cwd, 'models.json')), { code: 'ENOENT' });
});

test('missing write gateway blocks before launching Pi even if ambient auth exists', async t => {
  const { run, trace } = await fixture(t, { gateway: false });
  assert.deepEqual(await run(), { id: task.id, status: 'blocked' });
  await assert.rejects(readFile(trace), { code: 'ENOENT' });
});
