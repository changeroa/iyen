import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountAlias, agentDirectory, validAccounts } from './accounts.mjs';
import { observe } from './monitor.mjs';
import { receive } from './receive.mjs';

test('actual agent directory selects public account aliases, never a provider-wide fallback', () => {
  const home = '/home/tester', config = { accounts: { 'claude-sdk': {
    '/home/tester/.pi/agent': 'claude-a', '/home/tester/.local/share/iyen-lane-agent': 'claude-b' } } };
  const directory = agentDirectory({}, home, []);
  assert.equal(accountAlias(config, 'claude-sdk', directory), 'claude-a');
  const lane = agentDirectory({ PI_CODING_AGENT_DIR: directory }, home, ['--agent-dir', '/home/tester/.local/share/iyen-lane-agent']);
  assert.equal(accountAlias(config, 'claude-sdk', lane), 'claude-b');
  assert.equal(agentDirectory({}, home, ['--agent-dir=/chosen']), '/chosen');
  assert.equal(accountAlias(config, 'claude-sdk', '/unknown'), undefined);
  assert.equal(accountAlias({ accounts: { 'claude-sdk': 'old-provider-wide' } }, 'claude-sdk', directory), undefined);
  assert.ok(validAccounts(config.accounts));
  for (const accounts of [null, [], { 'claude-sdk': 'alias' }, { 'claude-sdk': { relative: 'alias' } },
    { 'openai-codex': { '/chosen': 'Bearer secret' } }]) assert.ok(!validAccounts(accounts));
});

test('two actual login selections and a shared login stay separate in the final inbox', async t => {
  const home = await mkdtemp(join(tmpdir(), 'login-identity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stores = [join(home, '.pi/agent'), join(home, '.local/share/iyen-lane-agent')];
  const config = { accounts: { 'claude-sdk': { [stores[0]]: 'login-a', [stores[1]]: 'login-b' } } };
  const events = [], observers = [];
  for (const store of [stores[0], stores[1], stores[0]]) {
    const handlers = {};
    const pi = { on: (name, fn) => handlers[name] = fn, registerCommand: () => {} };
    const observer = observe(pi, { home, env: {}, argv: ['--agent-dir', store], route: async () => config,
      persist: async () => {}, deliver: async event => { events.push(event); return receive(event, join(home, 'inbox')); } });
    await handlers.session_start({}, { model: { provider: 'claude-sdk', id: 'claude-opus-5-6' },
      sessionManager: { getSessionId: () => 'session-' + observers.length } });
    observers.push({ observer, handlers });
  }
  assert.deepEqual(events.map(event => event.account), ['login-a', 'login-b', 'login-a']);
  await observers[0].handlers.message_end({ message: { role: 'assistant', stopReason: 'error', errorMessage: 'invalid_grant' } });
  const { readFile } = await import('node:fs/promises');
  const failure = events.at(-1), ack = await receive(failure, join(home, 'inbox'));
  const inbox = JSON.parse(await readFile(join(home, 'inbox', ack.eventId + '.json'), 'utf8'));
  assert.ok(inbox.text.includes(observers[2].observer.runId));
  assert.ok(!inbox.text.includes(observers[1].observer.runId));
  assert.ok(inbox.text.includes('"failed":false'));
  await Promise.all(observers.map(({ observer }) => observer.flush()));
});

test('a mismatched first response during recovery remains failed, and an explicit retry can recover', async t => {
  const home = await mkdtemp(join(tmpdir(), 'resume-mismatch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const handlers = {}, commands = {}, delivered = [];
  const pi = { on: (name, fn) => handlers[name] = fn, registerCommand: (name, command) => commands[name] = command,
    setModel: async () => true, sendUserMessage: () => {} };
  const ctx = { model: { provider: 'openai-codex', id: 'gpt-6.1-sol' }, sessionManager: { getSessionId: () => 'same-session' },
    isIdle: () => true, modelRegistry: { find: (provider, id) => ({ provider, id }) } };
  const observer = observe(pi, { home, env: { IYEN_SUBSCRIPTION_RESUMING: '1' }, argv: [], route: async () => ({}),
    persist: async () => {}, deliver: async event => { delivered.push(event); return {}; } });
  await handlers.session_start({}, ctx);
  await handlers.provider_stream_event({ provider: 'openai-codex', data: { response: { model: 'wrong-model' } } });
  const message = { role: 'assistant', content: [{ type: 'text', text: 'OK' }], stopReason: 'stop' };
  await handlers.message_end({ message });
  assert.equal(observer.getState().errorKind, 'model_mismatch');
  assert.equal(observer.getState().type, 'failure');
  assert.equal(observer.getState().resume, '미재개');
  assert.equal(observer.getState().resumedAt, null);
  assert.ok(!delivered.some(event => event.type === 'resumed'));
  await commands['subscription-resume'].handler('openai-codex/gpt-6.1-sol', ctx);
  await handlers.provider_stream_event({ provider: 'openai-codex', data: { response: { model: 'gpt-6.1-sol' } } });
  await handlers.message_end({ message });
  assert.equal(observer.getState().resume, '재개');
  assert.ok(observer.getState().resumedAt);
  assert.equal(observer.getState().sessionId, 'same-session');
  await observer.flush();
});

test('a dated full name of the specified model is the same model; other names and other dates are not (IYEN-402)', async t => {
  const home = await mkdtemp(join(tmpdir(), 'model-date-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  async function run(specified, actual) {
    const handlers = {};
    const observer = observe({ on: (name, fn) => handlers[name] = fn, registerCommand: () => {} },
      { home, env: {}, argv: [], route: async () => ({}), persist: async () => {}, deliver: async () => ({}) });
    const [provider, id] = specified.split('/');
    await handlers.session_start({}, { model: { provider, id }, sessionManager: { getSessionId: () => 's' },
      modelRegistry: { find: () => ({}), getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'x' }) } });
    await handlers.provider_stream_event({ provider, data: { response: { model: actual } } });
    return observer.getState();
  }
  const same = await run('claude-sdk/claude-haiku-4-5', 'claude-haiku-4-5-20251001');
  assert.notEqual(same.errorKind, 'model_mismatch');
  assert.equal(same.actualModel, 'claude-sdk/claude-haiku-4-5-20251001');
  for (const [specified, actual] of [['claude-sdk/claude-haiku-4-5', 'claude-sonnet-4-5-20251001'],
    ['claude-sdk/claude-haiku-4-5-20250101', 'claude-haiku-4-5-20251001'], ['claude-sdk/claude-haiku-4-5-20251001', 'claude-haiku-4-5']]) {
    assert.equal((await run(specified, actual)).errorKind, 'model_mismatch', `${specified} ${actual}`);
  }
});
