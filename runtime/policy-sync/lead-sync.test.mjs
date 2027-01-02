// lead-sync.sh with a stand-in for gh: what it does to an installed LEAD.md.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {PUBLIC_BASE} from '../lead-prompt.mjs';

const SCRIPT = readFileSync(new URL('./lead-sync.sh', import.meta.url), 'utf8');
const BASE = readFileSync(new URL('../LEAD.md', import.meta.url), 'utf8');
const PRIVATE = '# Lead\n\nprivate rules\n';

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'lead-sync-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const put = (path, text, mode) => { mkdirSync(dirname(join(home, path)), {recursive: true}); writeFileSync(join(home, path), text, {mode}); };
  put('bin/gh', `#!/bin/sh
case "$*" in
*commits/main*) echo abc123 ;;
*iyen-operations.md*) cat '${home}/ops.md' ;;
*spawn-policy.json*) echo '{"version":1,"machines":{"m":1},"tasks":{"t":1}}' ;;
esac
`, 0o755);
  // The script sets its own PATH for launchd; the stand-in has to come before it.
  put('lead-sync.sh', SCRIPT.replace('export PATH=', `export PATH=${home}/bin:`));
  put('ops.md', '# Ops\n\n## Watch\nrule one\n');
  mkdirSync(join(home, 'd/state'), {recursive: true});
  mkdirSync(join(home, 'd/runtime'), {recursive: true});
  return {
    put,
    lead: () => existsSync(join(home, 'd/runtime/LEAD.md')) ? readFileSync(join(home, 'd/runtime/LEAD.md'), 'utf8') : null,
    sync: () => spawnSync('/bin/bash', [join(home, 'lead-sync.sh')], {encoding: 'utf8', env: {HOME: home, IYEN_HOME: join(home, 'd')}}),
  };
}

test('the public LEAD.md begins with the mark the script and the lead look for', () => {
  assert.ok(BASE.startsWith(PUBLIC_BASE));
  assert.ok(SCRIPT.includes(`"${PUBLIC_BASE}"`));
});

test('an installed private LEAD.md keeps its text, and only the generated block follows the policy', t => {
  const h = setup(t);
  h.put('d/runtime/LEAD.md', `${PRIVATE}edited on the machine\n`);
  h.put('d/private/prompts/LEAD.md', PRIVATE);
  assert.equal(h.sync().status, 0);
  const first = h.lead();
  assert.ok(first.startsWith(`${PRIVATE}edited on the machine\n`));
  assert.match(first, /BEGIN agent-team[\s\S]*#### Watch\nrule one\n<!-- END agent-team/);
  h.put('ops.md', '# Ops\n\n## Watch\nrule two\n');
  assert.equal(h.sync().status, 0);
  assert.equal(h.lead(), first.replace('rule one', 'rule two'));
  assert.equal(h.sync().stdout, '');
});

for (const [name, installed] of [['the public base', BASE], ['the public base with a block', `${BASE}\n## x\n<!-- BEGIN agent-team policies/iyen-operations.md -->\nold\n<!-- END agent-team policies/iyen-operations.md -->\n`], ['no file', null]])
  test(`${name} in the place of LEAD.md is replaced by the private one, with the policy`, t => {
    const h = setup(t);
    if (installed) h.put('d/runtime/LEAD.md', installed);
    h.put('d/private/prompts/LEAD.md', PRIVATE);
    const r = h.sync();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /put back from/);
    assert.ok(h.lead().startsWith(PRIVATE));
    assert.match(h.lead(), /rule one/);
    assert.ok(!h.lead().includes(PUBLIC_BASE));
  });

test('without a private LEAD.md the public base gets the policy, and with no LEAD.md at all the sync fails', t => {
  const h = setup(t);
  h.put('d/runtime/LEAD.md', BASE);
  assert.equal(h.sync().status, 0);
  assert.ok(h.lead().startsWith(BASE.trimEnd()));
  assert.match(h.lead(), /rule one/);
  const empty = setup(t);
  assert.notEqual(empty.sync().status, 0);
  assert.equal(empty.lead(), null);
});
