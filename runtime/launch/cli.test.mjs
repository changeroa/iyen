import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  console.log(JSON.stringify({update_every: 1, result: {labels: ['time', chart === 'chart=system.load' ? 'load1' : 'avail'], data: [[Math.floor(Date.now() / 1000), 1]]}}));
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

// A core with terminals and a herdr-app document (doc.get/doc.set over `hc connect`, with version checks). `send` fails:
// the fake agent never starts, so a launch returns at once after placing its terminal and copying its brief.
const fakeCore = `#!/usr/bin/env node
const fs = require('node:fs');
const env = process.env;
const args = process.argv.slice(2).filter(arg => arg !== '--json');
const stdin = ['connect', 'file'].includes(args[0]) ? fs.readFileSync(0, 'utf8') : '';
const log = entry => fs.appendFileSync(env.CALLS, JSON.stringify(entry) + '\\n');
const load = (file, empty) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : empty;
const out = value => console.log(JSON.stringify(value));
const terms = load(env.TERMS, []);
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
// MACHINES: what each machine reports, { sessions, load, offline, folders }; the hub is oracle-1.
const machines = JSON.parse(env.MACHINES || '{}');
const target = machines[option('--on') ?? 'oracle-1'] ?? {};
const lanes = () => Object.entries(machines).flatMap(([name, { sessions = 0 }]) => Array.from({ length: sessions },
  (_, i) => ({ address: (name === 'oracle-1' ? '' : name + '/') + 't9' + i, state: 'live' })));
log(args);
if (args[0] === 'connect') {
  for (const line of stdin.split('\\n').filter(Boolean)) {
    const { id, method, params } = JSON.parse(line);
    log(['rpc', method, params]);
    const doc = load(env.DOC, { value: null, version: 0 });
    if (method === 'doc.get') out({ jsonrpc: '2.0', id, result: doc });
    else if (method !== 'doc.set') out({ jsonrpc: '2.0', id, result: {} });
    else if (env.RACE && !fs.existsSync(env.RACE)) {
      fs.writeFileSync(env.RACE, '');
      fs.writeFileSync(env.DOC, JSON.stringify({ ...doc, version: doc.version + 1 }));
      out({ jsonrpc: '2.0', id, error: { code: -32000, message: 'conflict', data: { kind: 'conflict' } } });
    } else if (params.version !== doc.version) out({ jsonrpc: '2.0', id, error: { code: -32000, message: 'conflict', data: { kind: 'conflict' } } });
    else {
      fs.writeFileSync(env.DOC, JSON.stringify({ value: params.value, version: doc.version + 1 }));
      out({ jsonrpc: '2.0', id, result: { version: doc.version + 1 } });
    }
  }
} else if (args[0] === 'ls') out({ machines: [{ name: 'jomarchy', state: 'connected' }], terminals: args.includes('--label') ? lanes() : terms });
else if (args[0] === 'run') {
  const address = (option('--on') ? option('--on') + '/' : '') + 't' + (terms.length + 1);
  const labels = Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : []));
  terms.push({ address, name: option('--name'), state: 'live', labels });
  fs.writeFileSync(env.TERMS, JSON.stringify(terms));
  out({ address, state: 'live' });
} else if (args[0] === 'get') out(terms.find(t => t.address === args[1] || t.name === args[1]) ?? {});
else if (args[0] === 'label') out({});
else if (args[0] === 'exec' && args.includes('printenv')) console.log('/home/tester');
else if (args[0] === 'exec' && args.includes('test')) process.exit((target.folders ?? ['/tmp']).includes(args.at(-1)) ? 0 : 1);
else if (args[0] === 'exec' && target.offline) process.exit(4);
else if (args[0] === 'exec') {
  const load = args.includes('chart=system.load');
  out({ update_every: 1, result: { labels: ['time', load ? 'load1' : 'avail'], data: [[Math.floor(Date.now() / 1000), load ? target.load ?? 1 : 1]] } });
} else if (args[0] === 'file') {
  fs.writeFileSync(env.COPY, stdin);
  out({ path: args.at(-1) });
} else process.exit(1);
`;

function core(t, doc) {
  const dir = mkdtempSync(join(tmpdir(), 'iyen-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { CALLS: join(dir, 'calls'), TERMS: join(dir, 'terms.json'), DOC: join(dir, 'doc.json'), COPY: join(dir, 'copy.md') };
  writeFileSync(join(dir, 'hc'), fakeCore, { mode: 0o700 });
  if (doc) writeFileSync(files.DOC, JSON.stringify(doc));
  const env = { ...process.env, ...files, DORI_STATE_DIR: join(dir, 'state'), DORI_CONFIG: join(dir, 'absent.json') };
  return {
    dir,
    env,
    calls: () => readFileSync(files.CALLS, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    spaces: () => JSON.parse(readFileSync(files.DOC, 'utf8')).value.spaces,
    copy: () => readFileSync(files.COPY, 'utf8'),
    lane: key => JSON.parse(readFileSync(join(dir, 'state/lanes', `${key}.json`), 'utf8')),
  };
}

// The machine's lead script, with the pi of pi-lead's own tests as the lead: the real lease and socket, on the fake core.
const leadCtl = `#!/bin/bash
lease=$HOME/.dori/state/unified-inbox/lead-lease.json
pid=$(node -p 'require(process.argv[1]).pid' "$lease" 2>/dev/null)
case $1 in
stop) [ -z "$pid" ] || kill "$pid" 2>/dev/null; echo '[]' > "$TERMS";;
start)
  hc run --name lead --label role=lead -- pi
  node "$FAKE_PI" --session-dir "$HOME/sessions" >/dev/null 2>&1 &
  for _ in $(seq 100); do [ -S "$(dirname "$lease")/lead.sock" ] && exit 0; sleep 0.1; done; exit 1;;
esac
`;

test('iyen with no lead starts the pi lead by the machine\'s script, not agentCommand, in a new iyen space; then it attaches', t => {
  const c = core(t);
  const config = join(c.dir, 'config.json');
  writeFileSync(config, JSON.stringify({ leadTransport: 'pi', agentCommand: ['omo', '{prompt}'], telegramAlertDryRun: true }));
  writeFileSync(join(c.dir, 'ctl.sh'), leadCtl);
  writeFileSync(join(c.dir, 'launchctl'), '#!/bin/sh\n', { mode: 0o700 });
  const inbox = join(c.dir, '.dori/state/unified-inbox');
  const lease = () => JSON.parse(readFileSync(join(inbox, 'lead-lease.json'), 'utf8'));
  const env = { ...c.env, HOME: c.dir, PATH: `${c.dir}:${process.env.PATH}`, DORI_CONFIG: config, IYEN_LEAD_CTL: join(c.dir, 'ctl.sh'),
    FAKE_PI: fileURLToPath(new URL('../pi-lead/fixtures/fake-pi.ts', import.meta.url)), DORI_INBOX_DIR: inbox };
  const first = spawnSync(cli, [], { encoding: 'utf8', timeout: 30000, env });
  if (existsSync(join(inbox, 'lead-lease.json'))) {
    const { pid } = lease();
    t.after(() => process.kill(pid));
  }
  assert.equal(first.status, 0, first.stderr);
  const started = JSON.parse(first.stdout);
  assert.deepEqual([started.started, started.spaceCreated], [true, false]);
  assert.deepEqual(c.spaces(), [{ folder: '', id: started.space, name: 'iyen', tabs: [] }]);
  const runs = () => c.calls().filter(([command]) => command === 'run');
  assert.deepEqual(runs(), [['run', '--name', 'lead', '--label', 'role=lead', '--', 'pi']]);
  assert.deepEqual(c.calls().find(([command]) => command === 'label'), ['label', started.lead, `herdr.space=${started.space}`]);

  const again = spawnSync(cli, ['lead'], { encoding: 'utf8', timeout: 12000, env });
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { lead: started.lead, started: false, space: started.space, spaceCreated: false });
  assert.equal(runs().length, 1);
  assert.equal(lease().epoch, 1);

  const bareAgain = spawnSync(cli, [], { encoding: 'utf8', timeout: 12000, env });
  assert.equal(bareAgain.status, 0, bareAgain.stderr);
  assert.deepEqual(JSON.parse(bareAgain.stdout), JSON.parse(again.stdout));
  assert.equal(runs().length, 1);
  assert.equal(lease().epoch, 1);
});

for (const action of ['restart', 'start']) {
  test(`iyen lead ${action} puts the lead it starts in the app's iyen space`, async t => {
    const c = core(t);
    const config = join(c.dir, 'config.json');
    writeFileSync(config, JSON.stringify({ leadTransport: 'pi', telegramAlertDryRun: true }));
    writeFileSync(join(c.dir, 'ctl.sh'), leadCtl);
    writeFileSync(join(c.dir, 'launchctl'), '#!/bin/sh\n', { mode: 0o700 });
    const inbox = join(c.dir, '.dori/state/unified-inbox');
    const env = { ...c.env, HOME: c.dir, PATH: `${c.dir}:${process.env.PATH}`, DORI_CONFIG: config, IYEN_LEAD_CTL: join(c.dir, 'ctl.sh'),
      FAKE_PI: fileURLToPath(new URL('../pi-lead/fixtures/fake-pi.ts', import.meta.url)), DORI_INBOX_DIR: inbox };
    t.after(() => {
      const path = join(inbox, 'lead-lease.json');
      if (existsSync(path)) try { process.kill(JSON.parse(readFileSync(path, 'utf8')).pid); } catch {}
    });
    const result = spawnSync(cli, ['lead', action], { encoding: 'utf8', timeout: 30000, env });
    assert.equal(result.status, 0, result.stderr);
    const labelled = () => existsSync(c.env.CALLS) ? c.calls().find(([command]) => command === 'label') : undefined;
    for (const end = Date.now() + 20000; !labelled() && Date.now() < end;) await new Promise(done => setTimeout(done, 100));
    const [space] = c.spaces();
    assert.equal(space.name, 'iyen');
    assert.deepEqual(labelled()?.slice(0, 3), ['label', 't1', `herdr.space=${space.id}`]);
  });
}

test('iyen starts nothing when the config does not name the pi lead', t => {
  const c = core(t);
  const result = spawnSync(cli, [], { encoding: 'utf8', timeout: 12000, env: { ...c.env, PATH: `${c.dir}:${process.env.PATH}` } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /leadTransport/);
  assert.ok(!c.calls().some(([command]) => command === 'run'));
});

test('bare iyen on the host opens the registered custom terminal rather than a terminal named lead', t => {
  const c = core(t, { value: { spaces: [{ folder: '', id: 'sp1', name: 'iyen', tabs: [] }] }, version: 1 });
  const config = join(c.dir, 'config.json');
  writeFileSync(config, JSON.stringify({ leadPane: 'hc:t42', telegramAlertDryRun: true }));
  writeFileSync(c.env.TERMS, JSON.stringify([
    { address: 't1', name: 'lead', state: 'live', labels: {} },
    { address: 't42', name: 'custom-lead', state: 'live', labels: { 'herdr.space': 'sp1' } },
  ]));
  const result = spawnSync(cli, [], { encoding: 'utf8', timeout: 12000,
    env: { ...c.env, HOME: c.dir, PATH: `${c.dir}:${process.env.PATH}`, DORI_CONFIG: config } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { lead: 't42', started: false, space: 'sp1', spaceCreated: false });
  assert.ok(!c.calls().some(([command]) => ['run', 'label', 'kill', 'send'].includes(command)));
});

test('iyen names and reuses an unnamed space shown as iyen, re-reading after a raced write', t => {
  const shown = { folder: '/Users/someone/iyen', id: 'sp1', name: '', tabs: [] };
  const c = core(t, { value: { spaces: [shown] }, version: 9 });
  writeFileSync(c.env.TERMS, JSON.stringify([{ address: 't1', name: 'lead', state: 'live', labels: {} }]));
  const result = spawnSync(cli, ['lead'], { encoding: 'utf8', timeout: 12000,
    env: { ...c.env, PATH: `${c.dir}:${process.env.PATH}`, RACE: join(c.dir, 'raced') } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).space, 'sp1');
  assert.deepEqual(c.spaces(), [{ ...shown, name: 'iyen' }]);
  assert.equal(c.calls().filter(([kind, method]) => kind === 'rpc' && method === 'doc.set').length, 2);
});

test('iyen launch places a remote lane in that machine\'s iyen space and gives it a brief under its home', t => {
  // An unnamed space in /tmp is what the app shows as "tmp": never the iyen space.
  const tmpSpace = { folder: '/tmp', id: 'sp0', name: '', tabs: [] };
  const c = core(t, { value: { spaces: [tmpSpace] }, version: 4 });
  const policy = join(c.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { jomarchy: ['omo'] } }, machines: {
    jomarchy: { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available',
      diskChart: 'disk_space./' } } }));
  const env = { ...c.env, IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy };
  delete env.IYEN_HERDR_SPACE;
  const launch = key => {
    const brief = join(c.dir, `${key}.md`);
    writeFileSync(brief, `brief of ${key}\n`);
    const result = spawnSync(cli, ['launch', key, '--task', 'coding', '--machine', 'jomarchy', '--agent', 'omo',
      '--title', 'Check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp'], { encoding: 'utf8', timeout: 12000, env });
    assert.equal(result.status, 3, result.stderr);
    return { brief, session: JSON.parse(result.stdout).session };
  };

  const a = launch('remote-a');
  const [space] = c.spaces().filter(s => s.name === 'iyen');
  assert.match(space.id, /^sp[0-9a-f]{32}$/);
  assert.deepEqual(c.spaces()[0], tmpSpace);
  const rpcs = c.calls().filter(([kind, method]) => kind === 'rpc' && method.startsWith('doc.'));
  assert.ok(rpcs.length > 0 && rpcs.every(([, , params]) => params.on === 'jomarchy'));
  const run = c.calls().find(([command]) => command === 'run');
  assert.equal(run[run.indexOf('--on') + 1], 'jomarchy');
  assert.ok(run.includes(`herdr.space=${space.id}`));
  assert.equal(a.session, 'jomarchy/t1');
  assert.deepEqual(c.calls().find(([command]) => command === 'file'), ['file', 'write', '--on', 'jomarchy', '/home/tester/.dori/briefs/remote-a.md']);
  assert.ok(c.copy().includes('brief of remote-a'));
  // The footer's commands are a script on that machine; nothing there names a path of this one.
  const tool = '/home/tester/.dori/briefs/remote-a.sh';
  const outbox = '/home/tester/.dori/briefs/remote-a.outbox';
  const install = c.calls().find(args => args[0] === 'exec' && args.includes(tool));
  assert.deepEqual(install.slice(0, 5), ['exec', '-i', '--on', 'jomarchy', '--']);
  assert.ok(c.copy().includes(`sh ${tool} report remote-a `) && c.copy().includes(`sh ${tool} claim-done remote-a `));
  assert.ok(!c.copy().includes(fileURLToPath(new URL('../../', import.meta.url))));
  const lane = c.lane('remote-a');
  assert.deepEqual(lane.outbox, { hc: join(c.dir, 'hc'), on: 'jomarchy', tool, path: outbox });
  assert.deepEqual([lane.sessionRef.id, lane.sessionRef.hub], ['jomarchy/t1', { hc: join(c.dir, 'hc'), id: 'jomarchy/t1' }]);
  const send = JSON.stringify(c.calls().find(([command]) => command === 'send'));
  assert.ok(send.includes('/home/tester/.dori/briefs/remote-a.md'));
  assert.ok(!send.includes(a.brief));

  launch('remote-b');
  assert.equal(c.spaces().filter(s => s.name === 'iyen').length, 1);
  assert.ok(c.calls().filter(([command]) => command === 'run')[1].includes(`herdr.space=${space.id}`));
  assert.ok(existsSync(join(c.dir, 'state', 'lanes')));
});

test('iyen launch on the hub itself (oracle-1) runs a login bash there and gives it a brief under the hub home', t => {
  const c = core(t, { value: { spaces: [] }, version: 1 });
  const policy = join(c.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { light: { 'oracle-1': ['omo'] } }, machines: {
    'oracle-1': { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available',
      diskChart: 'disk_space./' } } }));
  const brief = join(c.dir, 'hub-a.md');
  writeFileSync(brief, 'brief of hub-a\n');
  const result = spawnSync(cli, ['launch', 'hub-a', '--task', 'light', '--machine', 'oracle-1', '--agent', 'omo',
    '--title', 'Check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp'], { encoding: 'utf8', timeout: 12000,
    env: { ...c.env, SHELL: '/bin/zsh', IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy } });
  assert.equal(result.status, 3, result.stderr);
  const run = c.calls().find(([command]) => command === 'run');
  assert.ok(!run.includes('--on'));
  assert.deepEqual(run.slice(-2), ['bash', '-l']);
  assert.ok(!run.includes('/bin/zsh'));
  assert.deepEqual(c.calls().find(([command]) => command === 'file'), ['file', 'write', '/home/tester/.dori/briefs/hub-a.md']);
  assert.ok(c.copy().includes('brief of hub-a'));
  // Its terminal has a bare number on the hub, so the record says whose number it is.
  const lane = c.lane('hub-a');
  assert.deepEqual([lane.hcTerminal, lane.sessionRef.hub], ['oracle-1/t1', { hc: join(c.dir, 'hc'), id: 't1' }]);
  assert.deepEqual(lane.outbox, { hc: join(c.dir, 'hc'), tool: '/home/tester/.dori/briefs/hub-a.sh', path: '/home/tester/.dori/briefs/hub-a.outbox' });
  const send = JSON.stringify(c.calls().find(([command]) => command === 'send'));
  assert.ok(send.includes('/home/tester/.dori/briefs/hub-a.md'));
  assert.ok(!send.includes(brief));
});

test('iyen launch starts an admitted pi with pi itself when the config names the lead\'s omo', t => {
  const c = core(t, { value: { spaces: [] }, version: 1 });
  const policy = join(c.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { jomarchy: ['pi'] } }, machines: {
    jomarchy: { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available',
      diskChart: 'disk_space./' } } }));
  const config = join(c.dir, 'config.json');
  writeFileSync(config, JSON.stringify({ agentCommand: ['/Users/someone/.local/bin/omo', '--model', '{model}', '{prompt}'] }));
  const brief = join(c.dir, 'pi-a.md');
  writeFileSync(brief, 'brief of pi-a\n');
  const result = spawnSync(cli, ['launch', 'pi-a', '--task', 'coding', '--machine', 'jomarchy', '--agent', 'pi', '--model', 'openai-codex/gpt-6.1-sol',
    '--title', 'Check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp'], { encoding: 'utf8', timeout: 12000,
    env: { ...c.env, DORI_CONFIG: config, IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy } });
  assert.equal(result.status, 3, result.stderr);
  const send = c.calls().find(([command]) => command === 'send');
  assert.equal(send.at(-1).split(" '")[0], 'exec pi -e /home/tester/.local/share/iyen-subscription/monitor.mjs --model openai-codex/gpt-6.1-sol');
  assert.ok(!send.at(-1).includes('omo'));
});

test('iyen launch starts an admitted omo by name when the config gives the lead\'s own path to it', t => {
  const c = core(t, { value: { spaces: [] }, version: 1 });
  const policy = join(c.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { jomarchy: ['omo', 'agy'] } }, machines: {
    jomarchy: { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available',
      diskChart: 'disk_space./' } } }));
  const config = join(c.dir, 'config.json');
  const placed = join(c.dir, 'placed-by-hook');
  writeFileSync(config, JSON.stringify({ agentCommand: ['/Users/someone/.local/bin/omo', '--model', '{model}', '{prompt}'],
    hooks: { laneLaunched: ['touch', placed] } }));
  const brief = join(c.dir, 'omo-a.md');
  writeFileSync(brief, 'brief of omo-a\n');
  const launch = agent => spawnSync(cli, ['launch', `${agent}-a`, '--task', 'coding', '--machine', 'jomarchy', '--agent', agent,
    '--title', 'Check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp'], { encoding: 'utf8', timeout: 12000,
    env: { ...c.env, DORI_CONFIG: config, IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy } });

  const other = launch('agy');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /does not match the admitted agent/);
  assert.ok(!c.calls().some(([command]) => command === 'run'));

  const result = launch('omo');
  assert.equal(result.status, 3, result.stderr);
  const send = c.calls().find(([command]) => command === 'send');
  assert.match(send.at(-1), /^exec omo '?--model'? /);
  assert.ok(!send.at(-1).includes('/Users/someone'));
  // The launch already chose the iyen space; the lead's hook places only lanes of its own machine.
  assert.ok(!existsSync(placed));
});

test('iyen launch starts the command configured for the agent on that machine, and refuses one set to false', t => {
  const c = core(t, { value: { spaces: [] }, version: 1 });
  const policy = join(c.dir, 'policy.json');
  const limits = { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available',
    diskChart: 'disk_space./' };
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { jomarchy: ['pi', 'agy'], 'oracle-1': ['pi'] } },
    machines: { jomarchy: limits, 'oracle-1': limits } }));
  const config = join(c.dir, 'config.json');
  const configure = workerCommands => writeFileSync(config, JSON.stringify({ workerCommands }));
  const brief = join(c.dir, 'wrapped.md');
  writeFileSync(brief, 'brief of wrapped\n');
  const launch = (key, machine, agent, ...extra) => spawnSync(cli, ['launch', key, '--task', 'coding', '--machine', machine,
    ...(extra.includes('--model') ? [] : ['--model', 'openai-codex/gpt-6.1-sol']), '--agent', agent, '--title', 'Check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp', ...extra], { encoding: 'utf8',
    timeout: 12000, env: { ...c.env, DORI_CONFIG: config, IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1',
      IYEN_SPAWN_POLICY: policy } });
  const sent = () => c.calls().filter(([command]) => command === 'send').at(-1).at(-1);
  configure({ jomarchy: { pi: ['~/.local/bin/lane-pi', '.', '{prompt}'], agy: ['agy', '--model', '{model}', '{prompt}'] },
    'oracle-1': { pi: false } });

  for (const extra of [[], ['--dry-run']]) {
    const refused = launch('no-command', 'oracle-1', 'pi', ...extra);
    assert.equal(refused.status, 1, refused.stdout);
    const { code, reason, evidence } = JSON.parse(refused.stderr);
    assert.equal(code, 'PLACEMENT_UNAVAILABLE');
    assert.match(reason, /workerCommands forbids pi on oracle-1/);
    assert.ok(evidence.metrics.sampledAt);
  }
  assert.ok(!c.calls().some(([command]) => command === 'run'));

  // `~` is the target's home (/home/tester in the fake), not the lead's.
  assert.equal(launch('wrapped', 'jomarchy', 'pi').status, 3);
  assert.equal(sent().split(" '")[0], 'exec /home/tester/.local/bin/lane-pi . --model openai-codex/gpt-6.1-sol');
  assert.ok(sent().includes('wrapped.md in full'));
  // lane-pi is not named pi: the skill lines follow the agent the launch asked for.
  assert.match(readFileSync(brief, 'utf8'), /search_skills/);
  assert.equal(launch('other', 'jomarchy', 'agy', '--model', 'some-model').status, 3);
  assert.match(sent(), /^exec agy --model some-model '/);
  assert.doesNotMatch(readFileSync(brief, 'utf8').split('footer start').at(-1), /search_skills/);

  // No entry for the machine keeps the default; a misspelt machine is refused rather than started with it.
  configure({ jomarchy: {} });
  assert.equal(launch('default', 'oracle-1', 'pi').status, 3);
  assert.equal(sent().split(" '")[0], 'exec pi -e /home/tester/.local/share/iyen-subscription/monitor.mjs --model openai-codex/gpt-6.1-sol');
  configure({ jomarchi: { pi: false } });
  const misspelt = launch('misspelt', 'jomarchy', 'pi');
  assert.equal(misspelt.status, 1);
  assert.match(misspelt.stderr, /invalid workerCommands\.jomarchi: unknown worker machine/);

  // So is an agent the policy does not name for that machine: pi would start with the default login.
  for (const [machine, name] of [['jomarchy', 'Pi'], ['jomarchy', 'pi '], ['oracle-1', 'agy']]) {
    configure({ [machine]: { [name]: false } });
    for (const extra of [[], ['--dry-run']]) {
      const refused = launch('misspelt', 'jomarchy', 'pi', ...extra);
      assert.equal(refused.status, 1, refused.stdout);
      const { reason } = JSON.parse(refused.stderr);
      assert.ok(reason.startsWith(`invalid workerCommands.${machine}: the spawn policy names no agent "${name}" there`), reason);
    }
  }

  // A dry run names the command, without the prompt.
  const shown = (...args) => JSON.parse(launch('shown', ...args, '--dry-run').stdout).command;
  configure({ jomarchy: { pi: ['~/.local/bin/lane-pi', '.', '{prompt}'], agy: ['agy', '--model', '{model}', '--prompt={prompt}'] } });
  assert.deepEqual(shown('jomarchy', 'pi'), ['~/.local/bin/lane-pi', '.', '--model', 'openai-codex/gpt-6.1-sol']);
  assert.deepEqual(shown('jomarchy', 'agy', '--model', 'some-model'), ['agy', '--model', 'some-model', '--prompt=']);
  assert.deepEqual(shown('oracle-1', 'pi'), ['pi', '--model', 'openai-codex/gpt-6.1-sol']);
});

test('iyen launch sends the documented agy-worker command for agy', t => {
  const c = core(t, { value: { spaces: [] }, version: 1 });
  const docs = readFileSync(new URL('../../harness/skills/dori-mode/references/scripts.md', import.meta.url), 'utf8');
  const example = docs.match(/```json\n(\{ "workerCommands".*)\n```/)[1];
  const policy = join(c.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { jomarchy: ['agy'] } }, machines: {
    jomarchy: { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available',
      diskChart: 'disk_space./' } } }));
  const config = join(c.dir, 'config.json');
  writeFileSync(config, example);
  const brief = join(c.dir, 'agy-a.md');
  writeFileSync(brief, 'brief of agy-a\n');
  const result = spawnSync(cli, ['launch', 'agy-a', '--task', 'coding', '--machine', 'jomarchy', '--agent', 'agy',
    '--title', 'Check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp'], { encoding: 'utf8', timeout: 12000,
    env: { ...c.env, DORI_CONFIG: config, IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy } });
  assert.equal(result.status, 3, result.stderr);
  const send = c.calls().find(([command]) => command === 'send');
  assert.match(send.at(-1), /^exec \/home\/tester\/\.local\/bin\/agy-worker \/home\/tester\/work\/my-repo '[^']*agy-a\.md in full/);
});

// The policy and the reports of both machines for a launch that may leave out --machine.
function twoMachines(t, machines, { tasks, max = { jomarchy: 6, 'oracle-1': 2 }, config = {} } = {}) {
  const c = core(t, { value: { spaces: [] }, version: 1 });
  const limits = machine => ({ minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: max[machine],
    memoryMetric: 'linux-available', diskChart: 'disk_space./' });
  const policy = join(c.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: tasks ?? { default: { jomarchy: ['pi'], 'oracle-1': ['pi'] } },
    machines: { jomarchy: limits('jomarchy'), 'oracle-1': limits('oracle-1'), macmini: { ...limits('jomarchy'), maxSessions: 99 } } }));
  const brief = join(c.dir, 'brief.md');
  writeFileSync(brief, 'the brief\n');
  writeFileSync(join(c.dir, 'config.json'), JSON.stringify(config));
  const env = { ...c.env, DORI_CONFIG: join(c.dir, 'config.json'), IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1',
    IYEN_SPAWN_POLICY: policy, MACHINES: JSON.stringify(machines) };
  const launch = (...extra) => spawnSync(cli, ['launch', 'lane-a', '--task', 'default', '--agent', 'pi', '--title', 'Check', '--brief', brief,
    '--done', 'merged o/r#1', ...extra], { encoding: 'utf8', timeout: 20000, env });
  const runs = () => existsSync(c.env.CALLS) ? c.calls().filter(([command]) => command === 'run') : [];
  return { ...c, launch, runs, brief: () => readFileSync(brief, 'utf8') };
}
const cwd = ['--cwd', '/tmp'];

for (const [name, machines, max, session] of [
  ['jomarchy is full', { jomarchy: { sessions: 6 } }, undefined, 'oracle-1/t1'],
  ['jomarchy is overloaded', { jomarchy: { load: 5 } }, undefined, 'oracle-1/t1'],
  ['jomarchy cannot be measured', { jomarchy: { offline: true } }, undefined, 'oracle-1/t1'],
  ['oracle-1 is full', { 'oracle-1': { sessions: 2 }, jomarchy: { sessions: 5 } }, undefined, 'jomarchy/t1'],
  ['oracle-1 cannot be measured', { 'oracle-1': { offline: true }, jomarchy: { sessions: 5 } }, undefined, 'jomarchy/t1'],
  ['jomarchy has more free sessions', { jomarchy: { sessions: 3 } }, undefined, 'jomarchy/t1'],
  ['oracle-1 has more free sessions', { jomarchy: { sessions: 5 } }, undefined, 'oracle-1/t1'],
  ['both have as many free sessions', { jomarchy: { sessions: 4 } }, undefined, 'jomarchy/t1'],
  ['oracle-1 has fewer lanes but not more room', { jomarchy: { sessions: 2 }, 'oracle-1': { sessions: 1 } },
    { jomarchy: 4, 'oracle-1': 2 }, 'jomarchy/t1'],
]) {
  test(`iyen launch without --machine starts on ${session.split('/')[0]} when ${name}`, t => {
    const c = twoMachines(t, machines, { max });
    const result = c.launch(...cwd);
    assert.equal(result.status, 3, result.stderr);
    assert.equal(JSON.parse(result.stdout).session, session);
    assert.equal(c.runs().length, 1);
    assert.equal(c.runs()[0].includes('--on'), session.startsWith('jomarchy'));
  });
}

test('iyen launch without --machine starts nothing when neither machine passes, and gives both reasons', t => {
  const c = twoMachines(t, { jomarchy: { sessions: 6 }, 'oracle-1': { offline: true } });
  for (const extra of [[], ['--dry-run']]) {
    const result = c.launch(...cwd, ...extra);
    assert.equal(result.status, 1, result.stdout);
    const { code, reason, evidence } = JSON.parse(result.stderr);
    assert.equal(code, 'NO_MACHINE');
    assert.match(reason, /jomarchy: RESOURCE_DENIED Resource limits: sessions; oracle-1: NETDATA_UNAVAILABLE /);
    assert.deepEqual(evidence.machines.map(m => [m.machine, m.code]), [['jomarchy', 'RESOURCE_DENIED'], ['oracle-1', 'NETDATA_UNAVAILABLE']]);
    assert.equal(evidence.machines[0].evidence.metrics.sessions, 6);
  }
  assert.deepEqual(c.runs(), []);
});

test('iyen launch without --machine follows the policy table and never chooses macmini', t => {
  const c = twoMachines(t, { jomarchy: { sessions: 6 } }, { tasks: { 'computer-use': { jomarchy: ['pi'], macmini: ['pi'] } } });
  const result = c.launch(...cwd, '--task', 'computer-use');
  assert.equal(result.status, 1, result.stdout);
  const { evidence } = JSON.parse(result.stderr);
  assert.deepEqual(evidence.machines.map(m => [m.machine, m.code]), [['jomarchy', 'RESOURCE_DENIED'], ['oracle-1', 'POLICY_DENIED']]);
  assert.deepEqual(c.runs(), []);
});

test('iyen launch without --machine passes over a machine where workerCommands forbids the agent', t => {
  const c = twoMachines(t, { jomarchy: { sessions: 5 } }, { config: { workerCommands: { 'oracle-1': { pi: false } } } });
  const result = c.launch(...cwd);
  assert.equal(result.status, 3, result.stderr);
  assert.equal(JSON.parse(result.stdout).session, 'jomarchy/t1');
});

test('iyen launch --machine checks only that machine, whichever has more room', t => {
  const c = twoMachines(t, { jomarchy: { sessions: 5 } });
  const result = c.launch('--machine', 'jomarchy', ...cwd);
  assert.equal(result.status, 3, result.stderr);
  assert.equal(JSON.parse(result.stdout).session, 'jomarchy/t1');
  const charts = c.calls().filter(args => args.some(arg => String(arg).startsWith('chart=')));
  assert.ok(charts.length === 3 && charts.every(args => args.includes('--on')));
  assert.ok(!c.calls().some(args => args.includes('test')));
});

test('iyen launch --jomarchy-only never goes to oracle-1, even when jomarchy is full', t => {
  const full = twoMachines(t, { jomarchy: { sessions: 6 } });
  const refused = full.launch('--jomarchy-only', ...cwd);
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(JSON.parse(refused.stderr).code, 'RESOURCE_DENIED');
  assert.deepEqual(full.runs(), []);
  const contradiction = full.launch('--jomarchy-only', '--machine', 'oracle-1', ...cwd);
  assert.equal(contradiction.status, 1);
  assert.match(contradiction.stderr, /contradicts --machine oracle-1/);

  const free = twoMachines(t, { jomarchy: { sessions: 5 } });
  const started = free.launch('--jomarchy-only', ...cwd);
  assert.equal(started.status, 3, started.stderr);
  assert.equal(JSON.parse(started.stdout).session, 'jomarchy/t1');
});

test('iyen launch without --machine starts nothing when the folder is not on the chosen machine', t => {
  const only = { jomarchy: { sessions: 6, folders: ['/work/app'] }, 'oracle-1': { folders: ['/home/tester/app'] } };
  const c = twoMachines(t, only);
  const missing = c.launch('--cwd', '/work/app');
  assert.equal(missing.status, 1, missing.stdout);
  assert.equal(JSON.parse(missing.stderr).code, 'PLACEMENT_UNAVAILABLE');
  assert.match(missing.stderr, /The folder \/work\/app does not exist on oracle-1/);
  assert.match(c.launch('--cwd', 'app').stderr, /must be absolute/);
  assert.deepEqual(c.runs(), []);
  // `~/` is the chosen machine's home.
  assert.equal(c.launch('--cwd', '~/app').status, 3);
  assert.equal(c.runs()[0][c.runs()[0].indexOf('--cwd') + 1], '/home/tester/app');

  const remote = twoMachines(t, {}).launch();
  assert.equal(remote.status, 1, remote.stdout);
  assert.match(remote.stderr, /needs --cwd on the target machine \(jomarchy\)/);
});

test('a lane on oracle-1 is told which tests and files to leave alone; one on jomarchy is not', t => {
  const rules = /Never run these tests here: t4, t4b, gate-regression[^]*역할 봇의 토큰, 열쇠 파일을 열지 않는다/;
  for (const extra of [[], ['--machine', 'oracle-1']]) {
    const c = twoMachines(t, { jomarchy: { sessions: 6 } });
    assert.equal(c.launch(...cwd, ...extra).status, 3);
    assert.match(c.copy(), rules);
  }
  const c = twoMachines(t, {});
  assert.equal(c.launch(...cwd).status, 3);
  assert.doesNotMatch(c.copy(), /gate-regression|열쇠 파일/);
});

test('iyen launch --help lists the work that must not go to oracle-1', () => {
  const { stdout, status } = spawnSync(cli, ['launch', '--help'], { encoding: 'utf8', timeout: 12000 });
  assert.equal(status, 0);
  for (const text of ['[--machine MACHINE | --jomarchy-only]', 'heavy tests', 'x86-only', 'large repositories', 'secret only one machine has',
    't4, t4b, gate-regression', 'code or documents that came from outside']) assert.ok(stdout.includes(text), text);
});

test('iyen launch keeps what the lane is for in its record, where workd reads it, and records nothing itself', t => {
  const c = core(t, { value: { spaces: [] }, version: 1 }), brief = join(c.dir, 'b.md'), policy = join(c.dir, 'policy.json'), work = join(c.dir, 'work');
  writeFileSync(brief, 'private brief\n');
  writeFileSync(policy, JSON.stringify({ version: 1, tasks: { coding: { jomarchy: ['pi'] } }, machines: {
    jomarchy: { minMemoryBytes: 1, minDiskBytes: 2 ** 30, maxLoad1: 4, maxSessions: 4, memoryMetric: 'linux-available', diskChart: 'disk_space./' } } }));
  mkdirSync(work);
  writeFileSync(join(work, 'config.json'), '{"node":"test-node"}');
  const result = spawnSync(cli, ['launch', 'on-a', '--task', 'coding', '--machine', 'jomarchy', '--agent', 'pi', '--title', 'IYEN-9 check', '--brief', brief, '--done', 'merged o/r#1', '--cwd', '/tmp'],
    { encoding: 'utf8', timeout: 12000, env: { ...c.env, IYEN_HC_BIN: join(c.dir, 'hc'), IYEN_LAUNCH_HUB: 'oracle-1', IYEN_SPAWN_POLICY: policy, WORK_DIR: work } });
  assert.equal(result.stderr, '');
  assert.deepEqual([c.lane('on-a').task, c.lane('on-a').sessionRef.runtime], ['coding', 'hc']);
  assert.deepEqual(readdirSync(work), ['config.json']);
});
