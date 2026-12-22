import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/iyen', import.meta.url));
for (const [mode, code] of Object.entries({ denied: 'POLICY_DENIED', low: 'RESOURCE_DENIED', offline: 'NETDATA_UNAVAILABLE', dry: null })) {
  test(`iyen launch reports ${mode} without calling hc run or writing the lane`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'iyen-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const hc = join(dir, 'hc');
    const calls = join(dir, 'calls');
    const policy = join(dir, 'policy.json');
    const brief = join(dir, 'brief.md');
    const state = join(dir, 'state');
    writeFileSync(brief, 'original brief\n');
    writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { 'oracle-1': ['omo'] } }, machines: {
      'oracle-1': { minMemoryBytes: mode === 'dry' ? 1 : 2 ** 30, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4,
        memoryMetric: 'linux-available', diskChart: 'disk_space./' },
    } }));
    writeFileSync(hc, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'ls') console.log(JSON.stringify({terminals: [], machines: []}));
else if (args[0] === 'exec' && process.env.MODE !== 'offline') {
  const chart = args.find(s => s.startsWith('chart='));
  console.log(JSON.stringify({labels: ['time', chart === 'chart=system.load' ? 'load1' : 'avail'], data: [[Math.floor(Date.now() / 1000), 1]]}));
} else process.exit(1);
`, { mode: 0o700 });
    const launchArgs = mode === 'dry' ? ['--dry-run'] : ['--title', 'Check', '--brief', brief, '--done', 'merged o/r#1'];
    const result = spawnSync(cli, ['launch', 'check', '--task', mode === 'denied' ? 'unlisted' : 'coding', '--machine', 'oracle-1',
      '--agent', 'omo', ...launchArgs], {
      encoding: 'utf8', timeout: 12000,
      env: { ...process.env, CALLS: calls, MODE: mode, DORI_STATE_DIR: state, DORI_CONFIG: join(dir, 'absent.json'),
        IYEN_HC_BIN: hc, IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy },
    });
    assert.equal(result.status, mode === 'dry' ? 0 : 1, result.stderr || String(result.error));
    if (mode === 'dry') {
      const response = JSON.parse(result.stdout);
      assert.equal(response.dryRun, true);
      assert.equal(response.admitted, true);
      assert.ok(response.evidence);
      assert.equal(response.session, undefined);
    } else {
      const response = JSON.parse(result.stderr);
      assert.equal(response.code, code);
      assert.ok(response.reason);
    }
    const commands = mode === 'denied' ? [] : readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
    if (mode === 'denied') assert.throws(() => readFileSync(calls), { code: 'ENOENT' });
    assert.equal(commands.length, mode === 'low' || mode === 'dry' ? 4 : mode === 'offline' ? 3 : 0);
    assert.ok(commands.every(([command]) => command === 'exec' || command === 'ls'));
    if (mode === 'dry') assert.throws(() => readdirSync(state), { code: 'ENOENT' });
    else assert.deepEqual(readdirSync(state), ['iyen-worker-launch']);
    assert.equal(readFileSync(brief, 'utf8'), 'original brief\n');
  });
}
