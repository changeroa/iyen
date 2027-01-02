// private.example/ and its README against the settings the code reads, and the code with settings left out.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {missingSettings} from './private-check.mjs';
import {ROLES} from './roles.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const example = join(repo, 'private.example');
const roles = JSON.parse(readFileSync(join(example, 'identity/people.json'), 'utf8')).roles;
const readme = readFileSync(join(example, 'README.md'), 'utf8');

/** Every `role platform` that code, prompts and job files name. */
function named() {
  const files = execFileSync('git', ['-C', repo, 'ls-files', '--cached', '--others', '--exclude-standard', 'bin', 'cron', 'guardrail', 'runtime'], {encoding: 'utf8'}).split('\n')
    .filter(file => file && !/\.test\.|\/(test|fixtures)\/|runtime\/aspects\/|private-check/.test(file) && existsSync(join(repo, file)));
  const out = new Set();
  const PLATFORM = {'mac-mini': 'tailnet', 'guest-room-channel': 'discord'};
  for (const file of files) {
    const text = readFileSync(join(repo, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const [, role, platform] of text.matchAll(/ids?Of\(\s*['"]([\w-]+)['"],\s*['"](\w+)['"]/g)) out.add(`${role} ${platform}`);
    for (const [, role, platform] of text.matchAll(/\{\{@([\w-]+):([\w-]+)\}\}/g)) out.add(`${role} ${platform}`);
    for (const [, role] of text.matchAll(/(?:['"]|TARGET=|OWNER_DM=)@([a-z][\w-]*)(?=['"\s])/g)) out.add(`${role} ${PLATFORM[role] ?? 'slack'}`);
    // bin/show-lanes lists its channels as keys.
    if (file === 'bin/show-lanes') for (const [, role] of text.matchAll(/"([\w-]+-channel)":/g)) out.add(`${role} slack`);
  }
  for (const role of ROLES) out.add(`bot-${role} slack`);
  out.add('owner telegram'); // TELEGRAM_ALERT_CHAT
  return out;
}

test('the example holds exactly the roles the code reads, and the README explains each', () => {
  const given = Object.entries(roles).flatMap(([role, platforms]) => Object.keys(platforms).map(platform => `${role} ${platform}`));
  const extra = ['partner slack', 'guest-work-channel slack']; // named by guardrail/principals.json of the example
  assert.deepEqual(given.filter(name => !extra.includes(name)).sort(), [...named()].sort());
  const table = new Set();
  for (const [, names, platform] of readme.matchAll(/^\| (`[^|]+`) \| (\w+) \|/gm)) for (const [, role] of names.matchAll(/`([\w-]+)`/g)) table.add(`${role} ${platform}`);
  assert.deepEqual(given.filter(name => !table.has(name)), []);
  assert.deepEqual([...table].filter(name => !given.includes(name)), []);
});

test('the example values are made up', () => {
  for (const id of Object.values(roles).flatMap(platforms => Object.values(platforms).flat()))
    assert.match(id, /^(?:[UCD]0TEST\w+|1000000\d+|(?:\w+@)?[\w-]+\.tailnet\.example)$/);
});

test('private-check names what is missing, without any value, and knows a copied example', t => {
  assert.deepEqual(missingSettings(example), []);
  const dir = mkdtempSync(join(tmpdir(), 'private-check-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  assert.ok(missingSettings(dir).includes('missing identity/people.json roles.owner-dm.slack'));
  assert.ok(missingSettings(dir).includes('missing guardrail/principals.json'));
  assert.ok(missingSettings(dir).includes('missing jobs/fomodang-ig-reels/job.env IG_R2_ACCOUNT_ID'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [join(repo, 'runtime/private-check.mjs'), dir], {encoding: 'utf8'});
  assert.equal(r.status, 1);
  assert.match(r.stdout, /example value in identity\/people\.json roles\.owner\.slack/);
  assert.doesNotMatch(r.stdout, /TEST|tailnet\.example/);
});

const netdata = (t, dir) => {
  const home = mkdtempSync(join(tmpdir(), 'netdata-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  mkdirSync(join(home, 'inbox'));
  const r = spawnSync(process.execPath, [join(repo, 'runtime/netdata-notify.mjs'), 'CRITICAL', 'disk', 'disk.x', '99', 'info', 'u1'],
    {encoding: 'utf8', env: {PATH: process.env.PATH, HOME: home, DORI_INBOX_DIR: join(home, 'inbox'), IYEN_PRIVATE_DIR: dir}});
  assert.equal(r.status, 0, r.stderr);
  return {stderr: r.stderr, text: JSON.parse(readFileSync(join(home, 'inbox/dori-watch-netdata-u1.json'), 'utf8')).text};
};
test('a monitoring notice links the host of the settings, and without one still arrives and says so', t => {
  assert.match(netdata(t, example).text, /\nhttp:\/\/netdata\.tailnet\.example:19999$/);
  const without = netdata(t, join(tmpdir(), 'no-such-private-folder'));
  assert.match(without.text, /disk\.x · 99[\s\S]*roles\.netdata-host\.tailnet/);
  assert.doesNotMatch(without.text, /http/);
  assert.match(without.stderr, /setting missing: identity\/people\.json roles\.netdata-host\.tailnet/);
});

test('a role added for one machine only does not stand in the way', t => {
  const dir = mkdtempSync(join(tmpdir(), 'private-own-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'identity'));
  writeFileSync(join(dir, 'identity/people.json'), JSON.stringify({roles: {...Object.fromEntries(Object.entries(roles).map(([role, platforms]) => [role, Object.fromEntries(Object.keys(platforms).map(p => [p, 'x1']))])), mine: {slack: 'x2'}}}));
  assert.deepEqual(missingSettings(dir).filter(line => line.includes('people.json')), []);
});
