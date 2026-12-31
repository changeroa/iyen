import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
const exec = promisify(execFile), script = fileURLToPath(new URL('./emit.mjs', import.meta.url));
test('parent failures preserve run identity, require effect reconciliation and ACK the final inbox once', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'parent-subscription-')), runId = randomUUID();
  t.after(() => rm(home, { recursive: true, force: true }));
  const states = join(home, '.local/state/iyen-subscription'), inbox = join(home, 'inbox');
  await mkdir(states, { recursive: true });
  await mkdir(join(home, '.config/iyen'), { recursive: true });
  await writeFile(join(home, '.config/iyen/subscription-events.json'), '{"local":true}');
  await writeFile(join(states, runId + '.json'), JSON.stringify({ runId, sequence: 1, type: 'response',
    errorKind: null, uncertainEffects: false, sessionId: 'saved-session' }));
  const env = { HOME: home, PATH: process.env.PATH, NODE_ENV: 'test', IYEN_HOME: home,
    DORI_INBOX_DIR: inbox, IYEN_SUBSCRIPTION_RUN_ID: runId };
  const send = () => exec(process.execPath, [script, 'startup', 'openai-codex/gpt-6.1-sol', 'lane'], { env });
  const first = JSON.parse((await send()).stdout), duplicate = JSON.parse((await send()).stdout);
  assert.equal(first.eventId, duplicate.eventId);
  assert.equal(first.runId, runId);
  assert.ok(first.latencyMs >= 0 && first.latencyMs <= 10_000);
  const saved = JSON.parse(await readFile(join(inbox, first.eventId + '.json'), 'utf8'));
  assert.equal(saved.subscription.uncertainEffects, true);
  assert.equal(saved.subscription.sessionId, 'saved-session');
});

test('a delayed launcher timeout cannot overwrite an already observed response or notify failure', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'late-startup-')), runId = randomUUID();
  t.after(() => rm(home, { recursive: true, force: true }));
  const states = join(home, '.local/state/iyen-subscription');
  await mkdir(states, { recursive: true });
  await mkdir(join(home, '.config/iyen'), { recursive: true });
  await writeFile(join(home, '.config/iyen/subscription-events.json'), '{"local":true}');
  const file = join(states, runId + '.json'), response = JSON.stringify({runId, sequence: 2, type: 'response',
    responseAt: new Date().toISOString(), actualModel: 'openai-codex/gpt-6.1-sol', errorKind: null});
  await writeFile(file, response);
  const {stdout} = await exec(process.execPath, [script, 'startup', 'openai-codex/gpt-6.1-sol', 'lane'], {
    env: {HOME: home, PATH: process.env.PATH, NODE_ENV: 'test', IYEN_HOME: home,
      DORI_INBOX_DIR: join(home, 'inbox'), IYEN_SUBSCRIPTION_RUN_ID: runId},
  });
  assert.equal(JSON.parse(stdout).skipped, 'response_already_observed');
  assert.equal(await readFile(file, 'utf8'), response);
});
