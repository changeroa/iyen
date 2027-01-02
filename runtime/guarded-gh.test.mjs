// bin/guarded-gh and `dori merge` with the real guardrail and rules, a gh that only writes down its calls, and a home of its own.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';

const repo = join(import.meta.dirname, '..');
const HOMEBREW_NODE = '/opt/homebrew/opt/node@24/bin/node';
const HEAD = 'c'.repeat(40);
const MERGE = ['pr', 'merge', '12', '--repo', 'changeroa/iyen', '--squash', '--match-head-commit', HEAD];
const COMMAND = `gh ${MERGE.join(' ')}`;
const GH = `#!/bin/sh
case "$1 $2" in
"pr view") if [ -n "$GH_VIEW" ]; then printf '%s' "$GH_VIEW"; else printf '{"headRefOid":"%s"}' "$GH_HEAD"; fi ;;
"pr checks") printf '[{"name":"ci","bucket":"%s"}]' "$GH_CI" ;;
"pr merge") echo "gh $*" >> "$HOME/merges"; wc -l < "$GUARDRAIL_STATE/violations.jsonl" > "$HOME/recorded-before" 2>/dev/null; exit "\${GH_EXIT:-0}" ;;
"api "*) printf '{"total_count":0,"workflow_runs":[]}' ;;
esac
`;
const DENY = {rules: [{id: 'no-merge', actions: ['repo.merge'], subjects: ['*'], resources: ['*'], effect: 'deny', source: 'test',
  since: '2026-01-01', stage: 'enforce', message: 'merges are closed'}]};

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'guarded-gh-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const at = name => join(home, name);
  mkdirSync(at('bin'));
  writeFileSync(at('bin/gh'), GH, {mode: 0o755});
  writeFileSync(at('deny.json'), JSON.stringify(DENY));
  const env = {PATH: [at('bin'), process.env.PATH].join(delimiter), HOME: home, GUARDRAIL_STATE: at('guardrail'), IYEN_PRIVATE_DIR: join(repo, 'private.example'),
    DORI_HOME: at('dori'), DORI_TELEMETRY: '0', GH_HEAD: HEAD, GH_CI: 'pass'};
  const lines = file => existsSync(at(file)) ? readFileSync(at(file), 'utf8').split('\n').filter(Boolean) : [];
  return {
    at, env,
    run: (cmd, args, extra = {}) => spawnSync(cmd, args, {env: {...env, ...extra}, cwd: home, encoding: 'utf8'}),
    merges: () => lines('merges'),
    records: (dir = 'guardrail') => lines(`${dir}/violations.jsonl`).map(line => { const {at: _, ...row} = JSON.parse(line); return row; }),
  };
}
const TOOL = join(repo, 'bin/guarded-gh');

test('a merge is recorded once, before gh runs, with the same row as when the lead types it', t => {
  const h = setup(t);
  assert.equal(h.run(TOOL, MERGE).status, 0);
  assert.deepEqual(h.merges(), [COMMAND]);
  assert.equal(readFileSync(h.at('recorded-before'), 'utf8').trim(), '1');
  const typed = `import {checkCommand} from ${JSON.stringify(join(repo, 'runtime/pi-lead/guardrail.ts'))}; checkCommand(process.argv[1], process.cwd());`;
  const direct = h.run(process.execPath, ['--input-type=module', '-e', typed, COMMAND], {GUARDRAIL_STATE: h.at('typed')});
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(h.records(), h.records('typed'));
  assert.deepEqual(h.records(), [{rule: 'merge-owner-default', subject: 'iyen', action: 'repo.merge', resource: 'changeroa/iyen',
    intended: 'require-approval', applied: 'allow', origin: 'auto', command: COMMAND}]);
});

test('without GUARDRAIL_STATE the record goes where the lead\'s command check writes', t => {
  const h = setup(t);
  assert.equal(h.run(TOOL, MERGE, {GUARDRAIL_STATE: '', GUARDRAIL_SUBJECT: 'role:dev'}).status, 0);
  assert.deepEqual(h.records('.dori/state/guardrail').map(row => row.subject), ['role:dev']);
});

test('a merge the rules do not record leaves no row', t => {
  const h = setup(t);
  writeFileSync(h.at('other.json'), JSON.stringify({rules: [{...DENY.rules[0], resources: ['project:other']}]}));
  assert.equal(h.run(TOOL, ['pr', 'merge', '3', '--repo', 'example-org/app'], {GUARDRAIL_RULES: h.at('other.json')}).status, 0);
  assert.equal(h.merges().length, 1);
  assert.deepEqual(h.records(), []);
});

test('a blocked merge does not reach gh and says why', t => {
  const h = setup(t);
  const result = h.run(TOOL, MERGE, {GUARDRAIL_RULES: h.at('deny.json')});
  assert.equal(result.status, 3);
  assert.match(result.stderr, /merges are closed/);
  assert.deepEqual(h.merges(), []);
});

test('gh keeps its own exit code', t => {
  assert.equal(setup(t).run(TOOL, MERGE, {GH_EXIT: '4'}).status, 4);
});

test('a gate that cannot run stops the merge and says so', async t => {
  const stopped = (h, result) => {
    assert.equal(result.status, 70);
    assert.match(result.stderr, /guardrail gate could not run/);
    assert.deepEqual(h.merges(), []);
  };
  await t.test('no guardrail files', t => {
    const h = setup(t);
    cpSync(TOOL, h.at('bin/guarded-gh'));
    stopped(h, h.run(h.at('bin/guarded-gh'), MERGE));
  });
  await t.test('unreadable rules', t => {
    const h = setup(t);
    stopped(h, h.run(TOOL, MERGE, {GUARDRAIL_RULES: h.at('missing.json')}));
  });
  await t.test('no node', {skip: existsSync(HOMEBREW_NODE)}, t => {
    const h = setup(t);
    for (const name of ['dirname', 'cat']) symlinkSync(join('/usr/bin', name), h.at(`bin/${name}`));
    stopped(h, h.run('/bin/bash', [TOOL, ...MERGE], {PATH: h.at('bin')}));
  });
});

test('it finds the guardrail in the installed layout, next to bin', t => {
  const h = setup(t);
  for (const dir of ['guardrail', 'runtime/aspects']) cpSync(join(repo, dir), h.at(`.dori/${dir}`), {recursive: true});
  mkdirSync(h.at('.dori/bin'));
  cpSync(TOOL, h.at('.dori/bin/guarded-gh'));
  assert.equal(h.run(h.at('.dori/bin/guarded-gh'), MERGE).status, 0);
  assert.equal(h.records().length, 1);
});

test('dori merge asks the gate only after its own checks pass', async t => {
  const reviewed = t => {
    const h = setup(t);
    mkdirSync(h.at('dori'));
    writeFileSync(h.at('dori/config.json'), JSON.stringify({hooks: {reviewCommand: ['/bin/echo', 'VERDICT: CLEAR']}}));
    const dori = (args, extra) => h.run('bun', [join(repo, 'harness/src/cli.ts'), ...args], extra);
    const review = dori(['review', 'changeroa/iyen#12']);
    assert.equal(review.status, 0, review.stderr);
    return {...h, merge: extra => dori(['merge', 'changeroa/iyen#12'], extra)};
  };
  await t.test('checks pass: one record, then the merge', t => {
    const h = reviewed(t);
    const result = h.merge();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(h.merges(), [COMMAND]);
    assert.deepEqual(h.records().map(row => [row.subject, row.resource, row.command]), [['iyen', 'changeroa/iyen', COMMAND]]);
  });
  await t.test('blocked: no merge, with the reason', t => {
    const h = reviewed(t);
    const result = h.merge({GUARDRAIL_RULES: h.at('deny.json')});
    assert.equal(result.status, 2);
    assert.match(result.stderr, /MERGE_REFUSED[^]*merges are closed/);
    assert.deepEqual(h.merges(), []);
  });
  await t.test('the gate cannot run: no merge, and it says so', t => {
    const h = reviewed(t);
    const result = h.merge({GUARDRAIL_RULES: h.at('missing.json')});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /guardrail gate could not run/);
    assert.deepEqual(h.merges(), []);
  });
  for (const [why, extra] of [['red CI', {GH_CI: 'fail'}], ['another head', {GH_HEAD: 'd'.repeat(40)}]])
    await t.test(`${why}: refused before the gate, so nothing is recorded`, t => {
      const h = reviewed(t);
      const result = h.merge(extra);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /MERGE_REFUSED/);
      assert.deepEqual([h.merges(), h.records()], [[], []]);
    });
});

test('merge.sh: the same checks as before, then the gate, then gh', async t => {
  const TOOL_SH = join(repo, 'bin/merge.sh');
  const EMAIL = 'author@example.com';
  const view = ({head = HEAD, conclusion = 'SUCCESS', checks} = {}) => JSON.stringify({state: 'OPEN', headRefOid: head,
    mergeable: 'MERGEABLE', statusCheckRollup: checks ?? [{name: 'ci', conclusion}]});
  const call = (h, args = [], {env = {}, ...seen} = {}) => h.run('/bin/bash', [TOOL_SH, 'changeroa/iyen', '12', HEAD.slice(0, 8), ...args],
    {GH_VIEW: view(seen), IYEN_MERGE_AUTHOR_EMAIL: EMAIL, ...env});
  const sent = method => `${COMMAND.replace('--squash', method)} --author-email ${EMAIL}`;
  for (const [args, method] of [[[], '--squash'], [['--merge'], '--merge']]) await t.test(`passes with ${method}: one record`, t => {
    const h = setup(t);
    const result = call(h, args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(h.merges(), [sent(method)]);
    assert.deepEqual(h.records().map(row => [row.subject, row.resource, row.command]), [['iyen', 'changeroa/iyen', sent(method)]]);
  });
  await t.test('the email comes from the file when the variable is unset', t => {
    const h = setup(t);
    mkdirSync(h.at('.dori'));
    writeFileSync(h.at('.dori/merge-author-email'), `${EMAIL}\n`);
    assert.equal(call(h, [], {env: {IYEN_MERGE_AUTHOR_EMAIL: ''}}).status, 0);
    assert.deepEqual(h.merges(), [sent('--squash')]);
  });
  await t.test('blocked: exit 3 with the reason', t => {
    const h = setup(t);
    const result = call(h, [], {env: {GUARDRAIL_RULES: h.at('deny.json')}});
    assert.equal(result.status, 3);
    assert.match(result.stdout, /merges are closed/);
    assert.deepEqual(h.merges(), []);
  });
  await t.test('the gate cannot run: exit 70 and it says so', t => {
    const h = setup(t);
    const result = call(h, [], {env: {GUARDRAIL_RULES: h.at('missing.json')}});
    assert.equal(result.status, 70);
    assert.match(result.stdout, /guardrail gate could not run/);
    assert.deepEqual(h.merges(), []);
  });
  for (const [why, args, seen] of [['another head', [], {head: 'd'.repeat(40)}], ['red CI', [], {conclusion: 'FAILURE'}],
    ['no checks', [], {checks: []}], ['--no-ci with a check', ['--no-ci'], {conclusion: 'FAILURE'}],
    ['no email', [], {env: {IYEN_MERGE_AUTHOR_EMAIL: ''}}]])
    await t.test(`${why}: refused before the gate, so nothing is recorded`, t => {
      const h = setup(t);
      const result = call(h, args, seen);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /MERGE_REFUSED/);
      assert.deepEqual([h.merges(), h.records()], [[], []]);
    });
  await t.test('--no-ci merges when there is no check', t => {
    const h = setup(t);
    assert.equal(call(h, ['--no-ci'], {checks: []}).status, 0);
    assert.equal(h.merges().length, 1);
  });
});
