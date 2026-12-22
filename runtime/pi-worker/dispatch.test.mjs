import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDispatcher } from '../lead-dispatcher.mjs';
import { command } from '../inbox-command.mjs';

const exec = promisify(execFile);
const dispatch = fileURLToPath(new URL('./dispatch.mjs', import.meta.url));
const id = '146c24b0-ce57-43ff-a49a-433500ed24cc';
const uri = 'skill://public/example/SKILL.md';

const task = { goal: 'Read the README', rules: 'Stay read-only', done: 'Cite one line', files: ['README.md'] };

async function fixture(t, response, provider) {
  const state = await mkdtemp(join(tmpdir(), 'iyen-pi-test-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const hc = join(state, 'hc');
  const calls = join(state, 'calls');
  await writeFile(hc, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, 'start\\n');
setTimeout(() => console.log(${JSON.stringify(JSON.stringify(response))}), 100);
`, { mode: 0o700 });
  return {
    state, calls,
    invoke: (checkout = '/checkout', request = task) => exec(process.execPath, [dispatch, id, checkout, uri, JSON.stringify(request)], {
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'IYEN_PI_WORKER_PROVIDER')),
        IYEN_HC_BIN: hc, DORI_INBOX_DIR: state, IYEN_PI_WORKER_MACHINE: 'jomarchy',
        ...(provider ? { IYEN_PI_WORKER_PROVIDER: provider } : {}) },
    }).then(({ stdout }) => JSON.parse(stdout)),
  };
}

const exited = { address: 'jomarchy/t1', wait: { reason: 'exit', exit_code: 0 } };
const frame = (result) => `IYEN_PI_RESULT ${JSON.stringify({ id, ...result })}`;

test('concurrent duplicate launches once, and a later duplicate replays the completed receipt', async (t) => {
  const result = { status: 'completed', summary: 'Pi', evidence: [{ file: 'README.md', line: 1, text: '# Pi' }] };
  const { invoke, calls, state } = await fixture(t, { ...exited, output: `IYEN_PI_SKILL_READ ${id} ${uri}\n${frame(result)}` });
  const runs = await Promise.allSettled([invoke(), invoke()]);
  const winner = runs.find(({ status }) => status === 'fulfilled').value;
  const duplicate = runs.find(({ status }) => status === 'rejected').reason;
  assert.equal(duplicate.code, 2);
  assert.equal(JSON.parse(duplicate.stdout).duplicate, true);
  assert.equal(winner.status, 'completed');
  assert.deepEqual(winner.evidence, result.evidence);
  assert.deepEqual(await invoke(), winner);
  const event = JSON.parse(await readFile(join(state, `lane-pi-${id}.json`), 'utf8'));
  assert.equal(event.kind, 'done');
  assert.equal(event.class, 'needed');
  assert.equal(event.status, 'pending');
  assert.deepEqual(event.result, winner);
  await assert.rejects(invoke('/different'), /already belongs to another request/);
  await assert.rejects(invoke('/checkout', { ...task, goal: 'A different task' }), /already belongs to another request/);
  assert.equal(await readFile(calls, 'utf8'), 'start\n');
});

test('subscription completion requires a matching Claude session receipt', async (t) => {
  const provider = 'anthropic-subscription';
  const startedAt = '2026-12-22T00:00:00.000Z';
  const result = { status: 'completed', summary: 'Pi', evidence: [{ file: 'README.md', line: 1, text: '# Pi' }] };
  const output = `IYEN_PI_SKILL_READ ${id} ${uri}\nIYEN_PI_PROVIDER ${id} ${provider} ${startedAt}\n${frame(result)}`;
  const missing = await fixture(t, { ...exited, output }, provider);
  await assert.rejects(missing.invoke(), { code: 2 });
  const present = await fixture(t, { ...exited, output: `${output}\nIYEN_CLAUDE_RECEIPT ${id} 2.1.337 ${id}` }, provider);
  const receipt = await present.invoke();
  assert.equal(receipt.provider, provider);
  assert.equal(receipt.startedAt, startedAt);
  assert.deepEqual(receipt.claude, { version: '2.1.337', sessionId: id });
});

test('rejects invalid source paths before reserving a task or opening a terminal', async (t) => {
  const { invoke, calls, state } = await fixture(t, {});
  for (const file of ['../README.md', 'src/../README.md', '/README.md', '.git/config']) {
    await assert.rejects(invoke('/checkout', { ...task, files: [file] }), /checkout-relative files/);
  }
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
  await assert.rejects(readFile(join(state, `lane-pi-${id}.json`)), { code: 'ENOENT' });
});

test('blocked receipt preserves the cause and resume action', async (t) => {
  const result = { status: 'blocked', reason: 'Checkout path does not exist.', resume: 'Delegate with a valid path.' };
  const { invoke, state } = await fixture(t, { ...exited, output: frame(result) });
  const received = await invoke();
  const event = JSON.parse(await readFile(join(state, `lane-pi-${id}.json`), 'utf8'));
  assert.equal(event.kind, 'blocker');
  assert.equal(event.class, 'needed');
  assert.deepEqual(event.result, received);
  assert.equal(Number.isNaN(Date.parse(received.receivedAt)), false);
  assert.deepEqual(received, { id, ...result, terminal: 'jomarchy/t1', receivedAt: received.receivedAt });
});

for (const [label, response] of [
  ['idle alone', { ...exited, wait: { reason: 'idle' } }],
  ['exit alone', exited],
  ['mismatched task ID', { ...exited, output: frame({ status: 'blocked', reason: 'a', resume: 'b', id: 'wrong' }) }],
  ['completion without skill read', { ...exited, output: frame({ status: 'completed', summary: 'Pi', evidence: [{ file: 'README.md', line: 1, text: '# Pi' }] }) }],
]) {
  test(`${label} stays unconfirmed and cannot trigger a second launch`, async (t) => {
    const { invoke, calls } = await fixture(t, response);
    for (let i = 0; i < 2; i++) await assert.rejects(invoke(), (error) =>
      error.code === 2 && JSON.parse(error.stdout).status === 'pending_or_unconfirmed');
    assert.equal(await readFile(calls, 'utf8'), 'start\n');
  });
}


test('the existing dispatcher submits and acknowledges the worker report once', async (t) => {
  const result = { status: 'blocked', reason: 'Checkout path does not exist.', resume: 'Delegate with a valid path.' };
  const { invoke, state } = await fixture(t, { ...exited, output: frame(result) });
  const eventId = `lane-pi-${id}`;
  const prompts = [];
  const tick = createDispatcher({ dir: state, cfg: { alertsEnabled: false }, leadState: async () => 'idle',
    deliver: async (_pane, message) => { prompts.push(message); return 'delivered'; } });
  await invoke();
  await tick();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], new RegExp(eventId));
  const prompt = await readFile(join(state, `${eventId}.json.prompt.txt`), 'utf8');
  assert.match(prompt, /Match the Pi worker result to your delegated task ID/);
  assert.equal(await command('accept', eventId, state), `ACCEPTED ${eventId}`);
  assert.equal(await command('finish', eventId, state), `HANDLED ${eventId}`);
  await tick();
  await invoke();
  await tick();
  assert.equal(prompts.length, 1);
  assert.equal((await command('list', eventId, state))[0].status, 'handled');
});
