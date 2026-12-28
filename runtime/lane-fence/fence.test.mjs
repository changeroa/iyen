import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { isLane, notice, parseSettings, scopeArgs, tell, tree, windowRoots } from './fence.mjs';

test('a lane and the windows opened from it are fenced, the owner\'s windows are not', () => {
  const parents = new Map([['t1', null], ['t2', 't1'], ['t3', 't2'], ['t4', null], ['t5', 't4'], ['t6', 't6']]);
  const lanes = new Set(['t1']);
  assert.deepEqual(['t1', 't2', 't3', 't4', 't5', 't6', undefined].map((t) => isLane(lanes, parents, t)),
    [true, true, true, false, false, false, false]);
});

test('window roots are the children of a holder, and a move takes all their descendants', () => {
  const processes = [
    { pid: 10, ppid: 1, argv: ['/home/a/.local/bin/herdr-core', 'hold', '--socket', 's'] },
    { pid: 11, ppid: 1, argv: ['/home/a/.local/bin/herdr-core', 'serve'] },
    { pid: 20, ppid: 10, argv: ['bash'] },
    { pid: 21, ppid: 20, argv: ['node'] },
    { pid: 22, ppid: 21, argv: ['sleep'] },
    { pid: 30, ppid: 11, argv: ['bash'] },
  ];
  assert.deepEqual(windowRoots(processes).map((p) => p.pid), [20]);
  assert.deepEqual(tree(processes, 20), [20, 21, 22]);
});

test('the scope limits memory, swap and tasks and ends as a whole', () => {
  const args = scopeArgs('iyen-lane-t1.scope', [20, 21], { memory: 5, swap: 2, tasks: 9 }).join(' ');
  for (const part of ['StartTransientUnit', 'PIDs au 2 20 21', 'MemoryMax t 5', 'MemorySwapMax t 2', 'TasksMax t 9', 'OOMPolicy s kill']) {
    assert.ok(args.includes(part), part);
  }
});

test('both machines have finite limits, and one window cannot bring jomarchy to the oomd threshold', async () => {
  const settings = async (host) => parseSettings(await readFile(new URL(`./hosts/${host}.env`, import.meta.url), 'utf8'));
  const [jomarchy, oracle] = await Promise.all([settings('jomarchy'), settings('oracle-1')]);
  const G = 1024 ** 3;
  assert.deepEqual(jomarchy.limits, { memory: 5 * G, swap: 2 * G, tasks: 4096 });
  assert.deepEqual(oracle.limits, { memory: 3 * G, swap: 0, tasks: 2048 });
  assert.ok(9 * G + jomarchy.limits.swap < 0.9 * 29.7 * G);
  assert.deepEqual([oracle.watch, oracle.lead, jomarchy.lead], [['local', 'jomarchy'], 'mac-mini', '']);
  assert.throws(() => parseSettings('MEMORY_MAX=max\nSWAP_MAX=0\nTASKS_MAX=1'));
});

test('each ended window is told once, and one that could not be sent is tried again', async () => {
  const record = { unit: 'iyen-lane-t1.scope', terminal: 't1', name: 'aa-oem', machine: 'jomarchy', at: '2026-12-29T00:00:00.000Z' };
  const sent = new Set(), delivered = [], remembered = [];
  let down = true;
  const pass = () => tell({
    records: [record, record], sent, remember: async (id) => remembered.push(id),
    send: async (item) => {
      if (down) throw new Error('unreachable');
      delivered.push(item);
    },
  });
  await pass();
  assert.deepEqual([delivered.length, remembered.length], [0, 0]);
  down = false;
  await pass();
  await pass();
  assert.deepEqual(delivered, [{ id: 'lane-fence-jomarchy-iyen-lane-t1.scope', text: notice(record) }]);
  assert.match(delivered[0].text, /aa-oem 메모리 한도로 꺼짐/);
  assert.equal(remembered.length, 1);
});
