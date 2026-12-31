import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observe } from './monitor.mjs';
import { receive } from './receive.mjs';
import { notification } from './events.mjs';
import { missingAuth, resetTime } from './provider-status.mjs';

async function fixture(t, auth = { auth: { apiKey: 'test-only' } }) {
  const home = await mkdtemp(join(tmpdir(), 'subscription-followup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const handlers = {}, commands = {}, events = [], inboxes = [];
  let available = true;
  const pi = { on: (key, fn) => handlers[key] = fn, registerCommand: (key, fn) => commands[key] = fn,
    setModel: async () => available, sendUserMessage: () => {} };
  const ctx = { model: { provider: 'openai-codex', id: 'gpt-6.1-sol' },
    sessionManager: { getSessionId: () => 'original-session' }, isIdle: () => true,
    modelRegistry: { find: (provider, id) => ({ provider, id }), getProviderAuth: async () => auth } };
  const observer = observe(pi, { home, env: {}, argv: [], now: () => Date.parse('2026-12-31T12:00:00Z'),
    route: async () => ({}), persist: async () => {}, deliver: async event => {
      events.push(event);
      const ack = await receive(event, join(home, 'inbox'));
      if (event.type === 'failure') inboxes.push(JSON.parse(await readFile(join(home, 'inbox', ack.eventId + '.json'), 'utf8')));
      return ack;
    } });
  t.after(() => handlers.session_shutdown());
  await handlers.session_start({}, ctx);
  return { handlers, commands, ctx, observer, events, inboxes, availability: value => available = value };
}
const error = text => ({ message: { role: 'assistant', stopReason: 'error', errorMessage: text } });
const response = { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } };

test('no login reaches the final inbox during session_start without any agent event or timeout', async t => {
  const f = await fixture(t, null);
  assert.equal(f.inboxes.length, 1);
  assert.equal(f.observer.getState().errorKind, 'auth');
  assert.equal(f.events.at(-1).type, 'failure');
  assert.ok(f.inboxes[0].text.includes('hc keys'));
  assert.ok(f.inboxes[0].text.includes('hc send 대신'));
});

test('unknown auth lookup is not labelled missing, while an old registry confirms absence', async () => {
  assert.equal(await missingAuth({ model: { provider: 'x' }, modelRegistry: { getProviderAuth: async () => { throw Error('private'); } } }), false);
  assert.equal(await missingAuth({ model: { provider: 'x' }, modelRegistry: { getApiKeyForProvider: async () => undefined } }), true);
});

test('a new request and a failed resume attempt each reopen identical-error delivery', async t => {
  const f = await fixture(t);
  await f.handlers.before_agent_start();
  await f.handlers.message_end(error('usage limit reached, resets 4:07pm'));
  await f.handlers.message_end(error('usage limit reached, resets 4:07pm'));
  assert.equal(f.inboxes.length, 1, 'same request is deduplicated');
  await f.handlers.before_agent_start();
  await f.handlers.message_end(error('usage limit reached, resets 4:07pm'));
  assert.equal(f.inboxes.length, 2, 'a plain hc send causes a new request, and its failure is not hidden');
  f.availability(false);
  await assert.rejects(f.commands['subscription-resume'].handler('openai-codex/gpt-6.1-sol', f.ctx));
  assert.equal(f.inboxes.length, 3);
  assert.equal(f.observer.getState().resumeReason, 'allowed_model_unavailable');
  await assert.rejects(f.commands['subscription-resume'].handler('openai-codex/gpt-6.1-sol', f.ctx));
  assert.equal(f.inboxes.length, 4, 'another unavailable-model attempt must also notify');
  f.availability(true);
  await f.commands['subscription-resume'].handler('openai-codex/gpt-6.1-sol', f.ctx);
  await f.handlers.before_agent_start();
  await f.handlers.message_end(error('usage limit reached, resets 4:07pm'));
  assert.equal(f.inboxes.length, 5, 'same quota after actual resume is a fresh failure');
  await f.commands['subscription-resume'].handler('openai-codex/gpt-6.1-sol', f.ctx);
  await f.handlers.provider_stream_event({ provider: 'openai-codex', data: { response: { model: 'gpt-6.1-sol' } } });
  await f.handlers.message_end(response);
  const state = f.observer.getState();
  assert.equal(state.type, 'resumed');
  assert.equal(state.resumeReason, null);
  assert.equal(state.errorKind, null);
  assert.equal(state.resetAt, null);
  assert.ok(state.resumedAt);
  assert.equal(state.sessionId, 'original-session');
  await f.observer.flush();
});

test('reset extraction is timestamp-only and keeps Retry-After when the error has no reset', async t => {
  const f = await fixture(t);
  await f.handlers.before_agent_start();
  await f.handlers.after_provider_response({ status: 429, headers: { 'retry-after': '120' } });
  await f.handlers.message_end(error('usage limit reached; private=value'));
  assert.equal(f.observer.getState().resetAt, '2026-12-31T12:02:00.000Z');
  await f.handlers.before_agent_start();
  await f.handlers.message_end(error('usage limit reached; resets 4:07pm; private=value'));
  const expected = new Date('2026-12-31T12:00:00Z');
  expected.setHours(16, 7, 0, 0);
  if (+expected < Date.parse('2026-12-31T12:00:00Z')) expected.setDate(expected.getDate() + 1);
  assert.equal(f.observer.getState().resetAt, expected.toISOString());
  assert.ok(f.inboxes.at(-1).text.includes(expected.toISOString()));
  assert.ok(!JSON.stringify(f.events).includes('private=value'));
  assert.ok(!notification(f.observer.getState()).includes('private=value'));
  await f.handlers.before_agent_start();
  await f.handlers.after_provider_response({ status: 429, headers: {} });
  assert.equal(f.observer.getState().resetAt, null, 'a fresh request does not inherit an old estimate');
  await f.handlers.message_end(error('usage limit reached; resets 2027-01-01T06:00:00Z'));
  assert.equal(f.observer.getState().resetAt, '2027-01-01T06:00:00.000Z', 'later provider text enriches the same quota episode');
  assert.ok(f.inboxes.at(-1).text.includes('2027-01-01T06:00:00.000Z'));
});

test('image reset estimates use an independent event without exposing tool error text', async t => {
  const f = await fixture(t);
  await f.handlers.tool_execution_end({ toolCallId: 'image-1', toolName: 'image_generate', isError: true,
    result: { content: [{ type: 'text', text: 'image quota limit, resets 2027-01-01T06:00:00Z; private=value' }] } });
  const event = f.events.at(-1);
  assert.equal(event.errorKind, 'image_quota');
  assert.equal(event.resetAt, '2027-01-01T06:00:00.000Z');
  assert.notEqual(event.runId, f.observer.runId);
  assert.ok(!JSON.stringify(event).includes('private=value'));
});

test('reset parsing handles local clock rollover and explicit UTC/ISO, rejecting unknown formats', () => {
  const at = Date.parse('2026-12-31T23:59:00Z');
  assert.equal(resetTime('limit resets 12:07am (UTC)', at), '2027-01-01T00:07:00.000Z');
  assert.equal(resetTime('limit resets 2027-01-01T06:00:00Z', at), '2027-01-01T06:00:00.000Z');
  assert.equal(resetTime('weekly limit, resets Jan 1 6pm (UTC)', at), '2027-01-01T18:00:00.000Z');
  assert.equal(resetTime('weekly limit, resets Jan 1, 2027 6:07pm (UTC)', at), '2027-01-01T18:07:00.000Z');
  for (const input of ['resets later', 'resets 0:07pm', 'resets 4:77pm', 'resets 4:07pm (Mystery)', 'private=value'])
    assert.equal(resetTime(input, at), null);
});
