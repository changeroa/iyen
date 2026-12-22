import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitWorker } from './admission.mjs';

const now = 1_800_000_000;
const request = { task: 'development', machine: 'macmini', agent: 'pi' };
const policy = {
  version: 1,
  tasks: { development: { macmini: ['pi'] } },
  machines: { macmini: {
    minMemoryBytes: 2 ** 30, minDiskBytes: 8 * 2 ** 30, maxLoad1: 2, maxSessions: 3,
    memoryMetric: 'macos-free', diskChart: 'disk_space./',
  } },
};

function probes({ memory = 1024, disk = 8, load = 2, sessions = 2, seconds = now } = {}) {
  // macOS system.ram in MiB like the real chart: free is tiny, active/wired are not reclaimable.
  const ram = { active: 5000, wired: 2000, free: memory - 924, inactive: 880, speculative: 40, purgeable: 4 };
  const readings = {
    'system.ram': ram, 'mem.available': { avail: memory },
    'disk_space./': { avail: disk }, 'system.load': { load1: load },
  };
  return {
    readChart: async (machine, chart) => {
      assert.equal(machine, 'macmini');
      const dimensions = Object.keys(readings[chart]);
      return {
        labels: ['time', ...dimensions],
        data: [[seconds - 1, ...dimensions.map(() => 0)], [seconds, ...Object.values(readings[chart])]],
      };
    },
    countSessions: async () => sessions,
    clock: () => now * 1000,
  };
}

test('accepts exact resource boundaries and reports the latest measurements in policy units', async () => {
  const { metrics } = await admitWorker(request, policy, probes());
  assert.deepEqual(metrics, {
    memoryBytes: 2 ** 30, diskBytes: 8 * 2 ** 30, load1: 2, sessions: 2,
    sampledAt: Object.fromEntries(['system.ram', 'disk_space./', 'system.load'].map(chart => [chart, new Date(now * 1000).toISOString()])),
  });
});

test('macOS memory is free + inactive + speculative + purgeable, not free RAM alone', async () => {
  const { metrics } = await admitWorker(request, policy, probes({ memory: 5784 }));
  assert.equal(metrics.memoryBytes, 5784 * 2 ** 20);
});

test('Linux uses the MemAvailable chart', async () => {
  const linux = structuredClone(policy);
  linux.machines.macmini.memoryMetric = 'linux-available';
  const { metrics } = await admitWorker(request, linux, probes());
  assert.ok(Object.hasOwn(metrics.sampledAt, 'mem.available'));
});

for (const change of [{ agent: 'unknown' }, { machine: 'unknown' }, { task: 'constructor' }]) {
  test(`rejects ${JSON.stringify(change)} before probing the host`, async () => {
    const unreachable = () => assert.fail('Resource probe must not run');
    await assert.rejects(admitWorker({ ...request, ...change }, policy, {
      readChart: unreachable, countSessions: unreachable,
    }), { code: 'POLICY_DENIED' });
  });
}

for (const [field, value] of Object.entries({ memory: 1023, disk: 7, load: 3, sessions: 3 })) {
  test(`denies when ${field} fails its criterion`, async () => {
    await assert.rejects(admitWorker(request, policy, probes({ [field]: value })), {
      code: 'RESOURCE_DENIED', message: `Resource limits: ${field}`,
    });
  });
}

test('rejects a stale sample rather than launching on old data', async () => {
  await assert.rejects(admitWorker(request, policy, probes({ seconds: now - 61 })), { code: 'NETDATA_UNAVAILABLE' });
});

test('distinguishes a Netdata timeout from a session inventory failure', async () => {
  const reject = async () => { throw new Error('timeout'); };
  await assert.rejects(admitWorker(request, policy, { ...probes(), readChart: reject }), { code: 'NETDATA_UNAVAILABLE' });
  await assert.rejects(admitWorker(request, policy, { ...probes(), countSessions: reject }), { code: 'SESSION_COUNT_UNAVAILABLE' });
});

test('rejects an incomplete policy', async () => {
  await assert.rejects(admitWorker(request, { ...policy, machines: {} }, probes()), { code: 'POLICY_UNAVAILABLE' });
});
