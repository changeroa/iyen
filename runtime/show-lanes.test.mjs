import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';

const repo = join(import.meta.dirname, '..');
const channel = JSON.parse(readFileSync(join(repo, 'private.example/identity/people.json'), 'utf8')).roles['skillar-channel'].slack;
const OTHER = '회장님 요청';

// Spaces go in and come out as {name: [terminals]}; the owner is looking at `shown`.
function show(t, spaces, {shown = 'DUI', fails = ''} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'show-lanes-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  copyFileSync(join(import.meta.dirname, 'fixtures/herdr-app-ssh.mjs'), join(dir, 'ssh'));
  chmodSync(join(dir, 'ssh'), 0o755);
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({pending: [], spaces: Object.entries(spaces).map(([name, terminals]) => ({
    id: `space-${name}`, name, machine: 'macmini', active: name === shown, tabs: terminals.map(terminal => ({id: `tab-${terminal}`, terminals: [{terminal}]})),
  }))}));
  const env = {...process.env, PATH: [dir, process.env.PATH].join(delimiter), IYEN_PRIVATE_DIR: join(repo, 'private.example'), APP_STATE: state, APP_FAILS: fails};
  const {status, stdout} = spawnSync('bun', [join(repo, 'bin/show-lanes'), 't9', `slack:${channel}/1.2`], {env, encoding: 'utf8'});
  const after = JSON.parse(readFileSync(state, 'utf8')).spaces;
  return {status, stdout: stdout.trim(), shown: after.find(space => space.active).name,
    spaces: Object.fromEntries(after.map(space => [space.name, space.tabs.flatMap(tab => tab.terminals.map(x => x.terminal))]))};
}
const lane = 'macmini/t9';
const placed = {status: 0, stdout: `SHOWN ${lane} skillar`, shown: 'DUI'};

test('a lane gets a tab in its channel\'s space and the owner keeps the space he was looking at', t => {
  assert.deepEqual(show(t, {DUI: ['a'], skillar: ['b']}), {...placed, spaces: {DUI: ['a'], skillar: ['b', lane]}});
});
test('a missing space is created and loses its placeholder shell', t => {
  assert.deepEqual(show(t, {DUI: ['a']}), {...placed, spaces: {DUI: ['a'], skillar: [lane]}});
});
test('a lane already in the right space is left alone', t => {
  assert.deepEqual(show(t, {DUI: ['a'], skillar: [lane]}), {status: 0, stdout: '', shown: 'DUI', spaces: {DUI: ['a'], skillar: [lane]}});
});
test('a lane in another space is moved, also into a space made for it', t => {
  assert.deepEqual(show(t, {DUI: ['a'], [OTHER]: ['b', lane]}), {...placed, spaces: {DUI: ['a'], [OTHER]: ['b'], skillar: [lane]}});
});
test('moving the last lane out of the space the owner sees still succeeds', t => {
  const {status, spaces} = show(t, {[OTHER]: [lane], skillar: ['b']}, {shown: OTHER});
  assert.deepEqual([status, spaces], [0, {skillar: ['b', lane]}]);
});
for (const fails of ['space.select --id space-skillar', 'terminal.keep'])
  test(`a refused "${fails}" is reported, and the owner gets his space back`, t => {
    assert.deepEqual(show(t, {DUI: ['a']}, {fails}), {status: 1, stdout: '', shown: 'DUI', spaces: {DUI: ['a']}});
  });
test('a lane that cannot be moved goes back, also when its old space disappeared with it', t => {
  const {status, shown, spaces} = show(t, {DUI: ['a'], [OTHER]: [lane], skillar: ['b']}, {fails: 'space.select --id space-skillar'});
  assert.deepEqual([status, shown, spaces], [1, 'DUI', {DUI: ['a'], skillar: ['b'], [OTHER]: [lane]}]);
});
