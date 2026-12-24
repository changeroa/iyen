import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeResourceProbes } from './netdata.mjs';

const routes = { macmini: { hcName: 'mac-mini' }, 'oracle-1': {} };

test('reads the target Netdata API over hc without exposing a port', async () => {
  const fixture = { update_every: 125, result: { labels: ['time', 'avail'], data: [[1, 8]] } };
  const probes = makeResourceProbes({ hc: 'hc', routes, run: async (command, args) => {
    assert.equal(command, 'hc');
    assert.deepEqual(args.slice(0, 6), ['exec', '--timeout', '6', '--on', 'mac-mini', '--']);
    assert.ok(args.includes('chart=disk_space./'));
    assert.ok(args.at(-2).split('&').includes('options=jsonwrap'));
    assert.equal(args.at(-1), 'http://127.0.0.1:19999/api/v1/data');
    return { stdout: JSON.stringify(fixture) };
  } });
  assert.deepEqual(await probes.readChart('macmini', 'disk_space./'), fixture);
});

test('counts live worker lanes for the requested hc machine and fails on disconnection', async () => {
  const lane = { 'dori.role': 'lane' };
  const inventory = {
    machines: [{ name: 'mac-mini', state: 'connected' }],
    terminals: [
      ['t1', lane], ['t2', {}], ['t3', {}], ['mac-mini/t2', lane], ['mac-mini/t3', lane], ['mac-mini/t4', {}],
      ['jomarchy/t5', lane],
    ].map(([address, labels]) => ({ address, state: 'live', labels })),
  };
  // Fake hc applies `--label K=V` like the real `hc ls`: role bots (t2, t3) and owner shells carry no lane label.
  const probes = makeResourceProbes({ hc: 'hc', routes, run: async (_command, args) => {
    const filter = args[args.indexOf('--label') + 1];
    assert.equal(filter, 'dori.role=lane');
    const [key, value] = filter.split('=');
    const terminals = inventory.terminals.filter(t => t.labels[key] === value);
    return { stdout: JSON.stringify({ ...inventory, terminals }) };
  } });
  assert.equal(await probes.countSessions('macmini'), 2);
  assert.equal(await probes.countSessions('oracle-1'), 1);
  inventory.machines[0].state = 'disconnected';
  await assert.rejects(probes.countSessions('macmini'), /Incomplete hc session inventory/u);
});
