import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';

const repo = join(import.meta.dirname, '..');
const channel = JSON.parse(readFileSync(join(repo, 'private.example/identity/people.json'), 'utf8')).roles['skillar-channel'].slack;

// The owner's app answers through a stand-in ssh that logs each herdr-app command.
function show(t, spaces) {
  const dir = mkdtempSync(join(tmpdir(), 'show-lanes-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const log = join(dir, 'log');
  writeFileSync(join(dir, 'spaces.json'), JSON.stringify({spaces}));
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
for last; do :; done
echo "$last" >> '${log}'
case "$last" in
  *"'ls'"*) cat '${join(dir, 'spaces.json')}';;
  *space.new*) echo '{"space":"new","tab":"shell"}';;
esac
`);
  chmodSync(join(dir, 'ssh'), 0o755);
  const env = {...process.env, PATH: [dir, process.env.PATH].join(delimiter), IYEN_PRIVATE_DIR: join(repo, 'private.example')};
  const stdout = execFileSync('bun', [join(repo, 'bin/show-lanes'), 't9', `slack:${[channel].flat()[0]}/1.2`], {env, encoding: 'utf8'});
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => line.replace(/^\S+ /, '').replaceAll("'", ''));
  return {stdout: stdout.trim(), calls};
}
const space = (id, name, terminals = [], active = false) => ({id, name, machine: 'macmini', active, tabs: [{terminals: terminals.map(terminal => ({terminal}))}]});

test('a lane gets a tab in its channel\'s space and the owner keeps the space he was looking at', t => {
  const {stdout, calls} = show(t, [space('mine', 'DUI', [], true), space('s1', 'skillar')]);
  assert.equal(stdout, 'SHOWN macmini/t9 skillar');
  assert.deepEqual(calls, ['ls', 'do space.select --id s1', 'do terminal.keep --terminal macmini/t9', 'do space.select --id mine']);
});

test('a missing space is created without taking the focus and loses its placeholder shell', t => {
  const {calls} = show(t, [space('mine', 'DUI', [], true)]);
  assert.deepEqual(calls.slice(1), ['do space.new --name skillar --machine macmini --focus false', 'do space.select --id new',
    'do terminal.keep --terminal macmini/t9', 'do tab.close --id shell --confirmed true', 'do space.select --id mine']);
});

test('a lane already in the right space is left alone', t => {
  assert.deepEqual(show(t, [space('s1', 'skillar', ['macmini/t9'], true)]).calls, ['ls']);
});
