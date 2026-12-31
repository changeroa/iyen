import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDispatcher } from './lead-dispatcher.mjs';
import { enqueue, readEvent } from './inbox.mjs';

for (const transport of ['pane', 'monitor']) for (const result of ['queued', 'busy', 'failed']) {
  test(`subscription error through ${transport}/${result} returns a usable entry and does not replay`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'subscription-delivery-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls = [];
    const tick = createDispatcher({ dir, cfg: { leadTransport: transport, leadPane: 'pane' }, link: null,
      leadState: async () => 'busy', alert: async () => {}, deliver: async (...args) => { calls.push(args); return result; } });
    enqueue({ id: 'quota', source: 'subscription', kind: 'error', text: 'quota exhausted' }, dir);
    await tick();
    assert.equal(readEvent(dir, 'subscription-quota').status,
      transport === 'monitor' || result === 'queued' ? 'submitted' : result === 'busy' ? 'pending' : 'blocked');
    if (transport === 'pane') {
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0][2], { queueWhileBusy: true, submitLeftover: false });
    }
    if (result !== 'busy' || transport === 'monitor') { await tick(); assert.equal(calls.length, transport === 'pane' ? 1 : 0); }
  });
}
