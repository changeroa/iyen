// Which LEAD.md, DUTY.md and ONBOARDING.md the lead gets, and what the public ones look like to someone new.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {instructionFile, PUBLIC_BASE} from './lead-prompt.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = name => join(repo, 'runtime', name);
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-prompt-')), before = process.env.IYEN_PRIVATE_DIR;
  process.env.IYEN_PRIVATE_DIR = join(dir, 'private');
  t.after(() => {
    if (before === undefined) delete process.env.IYEN_PRIVATE_DIR;
    else process.env.IYEN_PRIVATE_DIR = before;
    rmSync(dir, {recursive: true, force: true});
  });
  const put = (path, text) => { mkdirSync(dirname(join(dir, path)), {recursive: true}); writeFileSync(join(dir, path), text); return join(dir, path); };
  return {put, installed: join(dir, 'runtime/LEAD.md')};
}

test('the installed LEAD.md comes first, and the public base copied over it does not hide the private one', t => {
  const h = setup(t);
  assert.equal(instructionFile('LEAD.md', h.installed), PUBLIC('LEAD.md'));
  h.put('runtime/LEAD.md', `${PUBLIC_BASE} -->\nbase and the synced block`);
  assert.equal(instructionFile('LEAD.md', h.installed), h.installed);
  const own = h.put('private/prompts/LEAD.md', 'private');
  assert.equal(instructionFile('LEAD.md', h.installed), own);
  h.put('runtime/LEAD.md', 'private and the synced block');
  assert.equal(instructionFile('LEAD.md', h.installed), h.installed);
});

test('DUTY.md and ONBOARDING.md come from the private layer, else from the repository', t => {
  const h = setup(t);
  for (const name of ['DUTY.md', 'ONBOARDING.md']) {
    assert.equal(instructionFile(name), PUBLIC(name));
    assert.equal(instructionFile(name), PUBLIC(name));
    const own = h.put(`private/prompts/${name}`, 'private');
    assert.equal(instructionFile(name), own);
  }
});

for (const [name, dir, local] of [['the example settings', join(repo, 'private.example'), true], ['no private folder', join(tmpdir(), 'no-such-private-folder'), false]])
  test(`with ${name} the public LEAD.md prints whole, with nothing left to fill in`, () => {
    const r = spawnSync(process.execPath, [join(repo, 'runtime/lead-prompt.mjs')], {encoding: 'utf8', env: {...process.env, IYEN_PRIVATE_DIR: dir}});
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^<!-- iyen-public-base[\s\S]*## 리드가 움직이는 방식/);
    assert.doesNotMatch(r.stdout, /private-include|\{\{|\}\}/);
    assert.equal(r.stdout.includes('C0TESTBOARD'), local);
    for (const [, file] of r.stdout.matchAll(/`((?:bin|runtime)\/[\w./-]+)[` ]/g)) assert.ok(existsSync(join(repo, file)), file);
  });

test('the public instructions name no person, channel, message or owner title', () => {
  for (const name of ['LEAD.md', 'DUTY.md', 'ONBOARDING.md'])
    assert.doesNotMatch(readFileSync(PUBLIC(name), 'utf8'), /회장님|\b[CDGUW]0[A-Z0-9]{7,}\b|\b1[67]\d{8}\.\d{6}\b|slack\.com\/archives|[A-Z]{2,}-\d+/, name);
});
