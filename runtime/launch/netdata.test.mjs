import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeResourceProbes } from './netdata.mjs';

const routes = { macmini: { hcName: 'mac-mini' }, 'oracle-1': {} };

test('reads the target Netdata API over hc without exposing a port', async () => {
  const fixture = { labels: ['time', 'avail'], data: [[1, 8]] };
  const probes = makeResourceProbes({ hc: 'hc', routes, run: async (command, args) => {
    assert.equal(command, 'hc');
    assert.deepEqual(args.slice(0, 6), ['exec', '--timeout', '6', '--on', 'mac-mini', '--']);
    assert.ok(args.includes('chart=disk_space./'));
    assert.equal(args.at(-1), 'http://127.0.0.1:19999/api/v1/data');
    return { stdout: JSON.stringify(fixture) };
  } });
  assert.deepEqual(await probes.readChart('macmini', 'disk_space./'), fixture);
});

test('counts live terminals for the requested hc machine and fails on disconnection', async () => {
  const inventory = {
    machines: [{ name: 'mac-mini', state: 'connected' }],
    terminals: ['t1', 'mac-mini/t2', 'mac-mini/t3', 'jomarchy/t5'].map(address => ({ address, state: 'live' })),
  };
  const probes = makeResourceProbes({ hc: 'hc', routes, run: async () => ({ stdout: JSON.stringify(inventory) }) });
  assert.equal(await probes.countSessions('macmini'), 2);
  assert.equal(await probes.countSessions('oracle-1'), 1);
  inventory.machines[0].state = 'disconnected';
  await assert.rejects(probes.countSessions('macmini'), /Incomplete hc session inventory/u);
});
