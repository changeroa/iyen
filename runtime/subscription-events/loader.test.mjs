import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile, mkdir, copyFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadObserver } from './loader.mjs';
import { notification, safeEvent, sameAccount } from './events.mjs';
const exec = promisify(execFile);

test('a bundled pi virtual argv entry does not prevent the real observer from loading', async () => {
  const url = new URL('./monitor.mjs', import.meta.url).href;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
    process.argv[1] = '/$bunfs/root/pi';
    const observer = await import(${JSON.stringify(url)});
    const hooks = [];
    await observer.default({on: (name) => hooks.push(name), registerCommand() {}});
    if (!hooks.includes('session_start')) throw new Error('observer did not initialize');
    console.log('observer loaded');
  `]);
  assert.equal(stdout.trim(), 'observer loaded');
});

test('observer import and initialization errors are contained, reported, and do not reject the lane', async () => {
  for (const load of [async () => { throw new Error('private import detail'); },
    async () => ({default() { throw new Error('private initialization detail'); }})]) {
    const warnings = []; let notices = 0;
    assert.equal(await loadObserver({}, {load, notify: async () => { notices++; }, warn: (s) => warnings.push(s)}), false);
    assert.equal(notices, 1);
    assert.match(warnings.join('\n'), /관찰 안 됨/);
    assert.doesNotMatch(warnings.join('\n'), /private/);
  }
  await assert.doesNotReject(loadObserver({}, {load: async () => { throw new Error(); },
    notify: async () => { throw new Error(); }, warn() {}}));
});

test('the installed pi extension uses the safe loader; an unavailable observer is not a startup failure', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'observer-loader-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  await exec(process.execPath, [new URL('./setup.mjs', import.meta.url).pathname, '--local'], {env: {...process.env, HOME: home}});
  const source = await readFile(join(home, '.local/share/iyen-subscription/monitor.mjs'), 'utf8');
  assert.match(source, /loader\.mjs/);
  const warnings = [];
  const installed = await import(new URL(`file://${home}/.local/share/iyen-subscription/monitor.mjs`));
  assert.equal(typeof installed.default, 'function');
  const event = safeEvent({runId: '00000000-0000-0000-0000-000000000001', sequence: 1,
    type: 'failure', observedAt: new Date().toISOString(), errorKind: 'observer_unavailable'});
  await loadObserver({}, {load: async () => { throw new Error(); }, notify: async () => warnings.push(notification(event)), warn() {}});
  assert.equal(sameAccount([{...event, account: 'public-login'}],
    {...event, runId: '00000000-0000-0000-0000-000000000002', account: 'public-login'})[0].failed, false);
  assert.match(warnings[0], /관찰 안 됨/);
  assert.doesNotMatch(warnings[0], /구독 실행 오류|STARTUP_OK/);
});

test('a missing monitor module reports observation-unavailable to an isolated final inbox and lets execution continue', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'missing-observer-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  await mkdir(join(home, '.config/iyen'), {recursive: true});
  await writeFile(join(home, '.config/iyen/subscription-events.json'), '{"local":true}');
  const loader = join(home, 'loader.mjs'), inbox = join(home, 'inbox');
  await copyFile(new URL('./loader.mjs', import.meta.url), loader);
  await writeFile(join(home, 'emit.mjs'), `export {emitFailure} from ${JSON.stringify(new URL('./emit.mjs', import.meta.url).href)};`);
  const {stdout, stderr} = await exec(process.execPath, ['--input-type=module', '-e',
    `const {default: extension} = await import(${JSON.stringify(new URL('file://' + loader).href)});
     await extension({}); console.log('lane execution continued');`], {
    env: {HOME: home, PATH: process.env.PATH, NODE_ENV: 'test', IYEN_HOME: home, DORI_INBOX_DIR: inbox,
      IYEN_SUBSCRIPTION_RUN_ID: '00000000-0000-0000-0000-000000000003'},
  });
  assert.equal(stdout.trim(), 'lane execution continued');
  assert.match(stderr, /관찰 안 됨/);
  const items = (await readdir(inbox)).filter(name => name.endsWith('.json'));
  assert.equal(items.length, 1);
  const saved = JSON.parse(await readFile(join(inbox, items[0]), 'utf8'));
  assert.equal(saved.subscription.errorKind, 'observer_unavailable');
  assert.match(saved.text, /관찰 안 됨/);
});
