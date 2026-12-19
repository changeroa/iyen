import {afterEach, expect, test} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {publish} from '../lib/policy-review-post.mjs';
import {atomic, json} from '../../runtime/slack-common.mjs';

const roots = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true}); });
const channel = 'C0TEST';
const ts = '1797672882.904879';
const result = {text: 'Review', gate: {since: 'next', posted: {item: 'date'}}};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'policy-review-post-')); roots.push(root);
  const file = join(root, 'outbox.json'), status = join(root, 'status.json');
  const messages = [];
  const call = async (method, args) => {
    if (method === 'conversations.history') return {messages};
    expect(await json(file, null)).toMatchObject({status: 'uncertain'});
    messages.push({ts, metadata: args.metadata});
    return {channel, ts};
  };
  const commit = async attempt => {
    expect(await json(file, null)).toMatchObject({status: 'confirmed', ts});
    await atomic(status, {ts: attempt.ts, gate: attempt.gate});
  };
  return {messages, call, commit, run: overrides => publish({file, result, channel, call, commit, ...overrides}),
    state: () => json(status, null), outbox: () => json(file, null)};
}

test('only an explicit rejection allows retry; success stores ts and recovery does not post again', async () => {
  const f = await fixture();
  await expect(f.run({call: async () => { throw Object.assign(new Error('rejected'), {slackRejected: true, slackError: 'not_in_channel'}); }})).rejects.toThrow('policy_slack_rejected');
  expect(await f.state()).toBeNull();
  expect(await f.outbox()).toMatchObject({status: 'retryable'});
  expect(await f.run({result: null})).toBe(ts);
  expect(await f.state()).toEqual({ts, gate: result.gate});
  expect(await f.run({result: null})).toBeUndefined();
  await expect(f.run({readPosted: async () => result.gate.posted})).rejects.toThrow('policy_report_has_no_new_item_ids');
  expect(f.messages).toHaveLength(1);
});

test('a lost reply never reposts; only positive history evidence can recover', async () => {
  const f = await fixture();
  await expect(f.run({call: async (...args) => { await f.call(...args); throw new Error('timeout'); }})).rejects.toThrow('policy_post_unconfirmed');
  expect(await f.state()).toBeNull();
  const methods = [];
  await expect(f.run({call: async method => { methods.push(method); return {messages: []}; }})).rejects.toThrow('policy_post_unconfirmed');
  expect(methods).toEqual(['conversations.history']);
  expect(await f.state()).toBeNull();
  expect(await f.run()).toBe(ts);
  expect(await f.state()).toEqual({ts, gate: result.gate});
  expect(f.messages).toHaveLength(1);
});

test('failed ts persistence is recoverable by history; failed final commit reuses saved ts', async () => {
  const f = await fixture();
  await expect(f.run({save: (file, attempt) => {
    if (attempt.ts) throw new Error('disk unavailable');
    return atomic(file, attempt);
  }})).rejects.toThrow('policy_post_unconfirmed');
  expect(await f.state()).toBeNull();
  expect(await f.outbox()).not.toHaveProperty('ts');
  await expect(f.run({commit: () => { throw new Error('last.json unavailable'); }})).rejects.toThrow('last.json unavailable');
  expect(await f.outbox()).toMatchObject({status: 'confirmed', ts});
  expect(await f.run({call: () => { throw new Error('unexpected network'); }})).toBe(ts);
  expect(f.messages).toHaveLength(1);
});
