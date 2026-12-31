import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { failureKind, safeEvent } from './events.mjs';
import { receive } from './receive.mjs';
import { observe, wireModel } from './monitor.mjs';

const at = '2026-12-31T10:00:00.000Z';
const event = (extra = {}) => ({ runId: randomUUID(), sequence: 1, type: 'failure', observedAt: at, device: 'test', scope: 'lane',
  specifiedModel: 'openai-codex/gpt-6.1-sol', selectedModel: 'openai-codex/gpt-6.1-sol', account: 'account-a', errorKind: 'auth', ...extra });
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'subscription-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function piStub() {
  const handlers = new Map(), commands = new Map();
  return { handlers, commands, on: (name, fn) => handlers.set(name, fn), registerCommand: (name, cmd) => commands.set(name, cmd),
    sendUserMessage: () => {}, setModel: async () => true,
    async emit(name, data, ctx) { return handlers.get(name)?.(data, ctx); } };
}
const context = (model = 'gpt-6.1-sol') => ({ model: { provider: 'openai-codex', id: model },
  sessionManager: { getSessionId: () => randomUUID() }, isIdle: () => true,
  modelRegistry: { find: (provider, id) => ({ provider, id }) } });
const reply = { role: 'assistant', content: [{ type: 'text', text: 'OK' }], stopReason: 'stop' };

test('auth, text quota, image quota and startup are separate; raw secrets never enter the safe envelope', () => {
  assert.equal(failureKind('invalid_grant token-secret'), 'auth');
  assert.equal(failureKind('usage limit'), 'text_quota');
  assert.equal(failureKind('image generation quota exhausted'), 'image_quota');
  assert.equal(failureKind('spawn failed'), 'startup');
  const safe = safeEvent(event({ errorMessage: 'Bearer secret-value', headers: { Authorization: 'secret-value' } }));
  assert.doesNotMatch(JSON.stringify(safe), /secret-value|headers|errorMessage/);
  assert.equal(safe.actualModel, '확인 불가');
});

test('final lead inbox arrival <=10s, idempotent failure delivery, shared-account status is not inferred failure', async (t) => {
  const dir = await temporary(t), now = Date.parse(at);
  const first = event({ type: 'started', errorKind: null });
  const other = event({ type: 'started', errorKind: null, account: 'other-account' });
  await receive(first, dir, now);
  await receive(other, dir, now);
  const failure = event({ errorKind: 'image_quota' });
  const ack = await receive(failure, dir, now + 9999);
  const saved = JSON.parse(await readFile(join(dir, ack.eventId + '.json'), 'utf8'));
  assert.equal(saved.class, 'needed');
  assert.equal(ack.latencyMs, 9999);
  assert.ok(saved.text.includes(first.runId));
  assert.ok(saved.text.includes('"failed":false'));
  assert.ok(!saved.text.includes(other.runId));
  assert.equal(saved.subscription.quotaKind, 'image');
  assert.equal((await receive(failure, dir, now + 11000)).receivedAt, ack.receivedAt);
});

test('old run metadata and ready window do not confirm this run; first response without wire model stays unknown', async (t) => {
  const pi = piStub(), dir = await temporary(t), writes = [];
  const monitor = observe(pi, { home: dir, env: {}, route: async () => ({}), persist: async (_path, state) => writes.push(state),
    deliver: async (state) => ({ runId: state.runId, receivedAt: at }) });
  await pi.emit('session_start', {}, context());
  assert.equal(monitor.getState().responseAt, null);
  assert.equal(monitor.getState().actualModel, '확인 불가');
  await pi.emit('message_update', { message: reply });
  await monitor.flush();
  assert.ok(monitor.getState().responseAt);
  assert.equal(monitor.getState().actualModel, '확인 불가');
  assert.equal(wireModel({ model: 'configured-not-wire' }), undefined);
  await pi.emit('session_shutdown', {});
});

test('wire metadata mismatch is received even when an older normal status delivery is blocked', async (t) => {
  const pi = piStub(), dir = await temporary(t), deliveries = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const monitor = observe(pi, { home: dir, env: { IYEN_SUBSCRIPTION_MODEL: 'openai-codex/gpt-6.1-sol' },
    route: async () => ({}), persist: async () => {}, deliver: async (state) => {
      deliveries.push(state);
      if (state.type === 'started') await blocked;
      return { runId: state.runId, receivedAt: at };
    } });
  // The session notification is held, but its error must not wait for that network call.
  const starting = pi.emit('session_start', {}, context());
  await t.waitFor(() => assert.equal(deliveries.length, 1));
  await pi.emit('provider_stream_event', { provider: 'openai-codex', data: { response: { model: 'gpt-6.2-sol' } } });
  assert.equal(deliveries.at(-1).errorKind, 'model_mismatch');
  assert.equal(deliveries.at(-1).actualModelSource, 'provider_stream_event');
  release(); await starting; await monitor.flush();
});

test('an auth failure before first response stays failed; explicit subscription resume preserves the session and checks effects', async (t) => {
  const pi = piStub(), dir = await temporary(t), delivered = [], prompts = [], selected = [];
  pi.sendUserMessage = (text) => prompts.push(text);
  pi.setModel = async (model) => { selected.push(model); return true; };
  const monitor = observe(pi, { home: dir, env: {}, route: async () => ({ accounts: { 'openai-codex': { [join(dir, '.pi/agent')]: 'account-a' } } }),
    persist: async () => {}, deliver: async (state) => { delivered.push(state); return { runId: state.runId, receivedAt: at }; } });
  await pi.emit('session_start', {}, context());
  const session = monitor.getState().sessionId;
  await pi.emit('tool_execution_start', { toolCallId: 'pending-effect' });
  await pi.emit('message_end', { message: { role: 'assistant', stopReason: 'error', errorMessage: 'invalid_grant secret-value' } });
  assert.equal(monitor.getState().responseAt, null);
  const resume = pi.commands.get('subscription-resume').handler;
  await assert.rejects(resume('openai-codex/gpt-6.1-sol', context()), /reconcile/);
  await assert.rejects(resume('openai/gpt-paid --effects-checked', context()), /subscription-resume/);
  await resume('openai-codex/gpt-6.1-sol --effects-checked', context());
  assert.equal(monitor.getState().resume, '재개 중');
  assert.equal(monitor.getState().resumedAt, null);
  await pi.emit('message_end', { message: reply });
  assert.equal(monitor.getState().sessionId, session);
  assert.equal(monitor.getState().resume, '재개');
  assert.ok(monitor.getState().resumedAt);
  assert.match(prompts[0], /이미 끝난 외부 효과는 반복하지/);
  assert.equal(selected.length, 1);
  assert.doesNotMatch(JSON.stringify(delivered), /secret-value/);
  await monitor.flush();
});

test('HTTP quota is reported before retry delays, with only the provided recovery estimate', async (t) => {
  const pi = piStub(), dir = await temporary(t), delivered = [];
  const monitor = observe(pi, { home: dir, env: {}, now: () => Date.parse(at), route: async () => ({}), persist: async () => {},
    deliver: async (state) => { delivered.push(state); return { runId: state.runId, eventId: 'receipt', receivedAt: at }; } });
  await pi.emit('session_start', {}, context());
  await pi.emit('after_provider_response', { status: 429, headers: { 'retry-after': '60', authorization: 'secret-value' } });
  assert.equal(monitor.getState().resetAt, '2026-12-31T10:01:00.000Z');
  assert.equal(monitor.getState().errorKind, 'text_quota');
  await pi.emit('message_end', { message: { role: 'assistant', stopReason: 'error', errorMessage: 'usage limit' } });
  assert.equal(delivered.filter(event => event.type === 'failure').length, 1);
  assert.doesNotMatch(JSON.stringify(delivered), /secret-value/);
  await monitor.flush();
});

test('image tool quota is an independent unknown-account event and does not declare text work failed', async (t) => {
  const pi = piStub(), dir = await temporary(t), delivered = [];
  const monitor = observe(pi, { home: dir, env: {}, route: async () => ({ accounts: { 'openai-codex': { [join(dir, '.pi/agent')]: 'text-account' } } }), persist: async () => {},
    deliver: async (event) => { delivered.push(event); return { runId: event.runId, receivedAt: at }; } });
  await pi.emit('session_start', {}, context());
  await pi.emit('tool_execution_end', { toolCallId: 'image', toolName: 'generate_image', isError: true,
    result: { content: [{ type: 'text', text: 'image generation quota exhausted' }] } });
  const image = delivered.at(-1);
  assert.equal(image.errorKind, 'image_quota');
  assert.equal(image.account, '확인 불가');
  assert.notEqual(image.runId, monitor.runId);
  assert.equal(monitor.getState().errorKind, null);
  await monitor.flush();
});

test('startup timeout never becomes success without a new response', async (t) => {
  const pi = piStub(), dir = await temporary(t);
  const monitor = observe(pi, { home: dir, env: { IYEN_SUBSCRIPTION_STARTUP_MS: '5' }, route: async () => ({}), persist: async () => {},
    deliver: async (state) => ({ runId: state.runId, receivedAt: at }) });
  await pi.emit('session_start', {}, context());
  await pi.emit('before_agent_start', {});
  await t.waitFor(() => assert.equal(monitor.getState().errorKind, 'startup'));
  assert.equal(monitor.getState().responseAt, null);
  await pi.emit('session_shutdown', {});
});
