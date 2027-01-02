// Who the guardrail takes for whom, with the rights of private.example and with settings left out or broken.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const src = name => JSON.stringify(join(repo, 'guardrail/src', name));
const OWNER = 'U0TESTOWNER', PARTNER = 'U0TEST00047', ROOM = 'C0TEST00005', OTHER = 'C0TESTBOARD';

/** Levels, approvals and decisions in a process of its own, which reads the settings once. */
function ask(t, change) {
  const dir = mkdtempSync(join(tmpdir(), 'guardrail-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  if (change !== null) { cpSync(join(repo, 'private.example'), dir, {recursive: true}); change?.(dir); }
  const code = `
import {principal, inChannel} from ${src('principals.ts')};
import {approvalProblem} from ${src('approvals.ts')};
import {loadRules} from ${src('gate.ts')};
import {decide} from ${src('decide.ts')};
const level = (id, channel) => inChannel(principal(id), channel).level;
const now = '2027-01-01T00:00:00Z';
const problem = approver => approvalProblem({id: 'a', action: 'data.delete', resource: '*', approver, permalink: 'https://iyen.slack.com/archives/${ROOM}/p1700000000000100',
  issued_by: 'iyen', issued_at: '2026-12-31T00:00:00Z', expires_at: '2027-01-02T00:00:00Z', one_shot: false, verified_author: '@' + approver}, now);
const effect = (id, action, resource, channel) => { const r = decide(loadRules(), {subject: principal(id), action, resource, context: {now, channel}}); return r.effect + '/' + r.intended; };
console.log(JSON.stringify({
  levels: [['slack:${OWNER}'], ['slack:${PARTNER}'], ['slack:${PARTNER}', '${ROOM}'], ['slack:${PARTNER}', '${OTHER}'], ['slack:U0STRANGER', '${ROOM}'], ['slack:U0STRANGER'], ['slack:'], ['iyen'], ['role:dev']].map(a => level(...a)),
  problems: ['owner', 'partner'].map(problem),
  rules: loadRules().map(r => r.id),
  money: effect('iyen', 'pay', {type: 'billing', id: 'x'}),
  ownerPays: effect('slack:${OWNER}', 'pay', {type: 'billing', id: 'x'}),
  merge: effect('role:dev', 'repo.merge', {type: 'repo', id: 'a/b', project: 'b'}),
}));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {encoding: 'utf8', env: {PATH: process.env.PATH, HOME: dir, IYEN_PRIVATE_DIR: change === null ? join(dir, 'none') : dir}});
  assert.equal(r.status, 0, r.stderr);
  return {...JSON.parse(r.stdout), said: r.stderr};
}

test('the configured people and channels get their levels, and only there', t => {
  const r = ask(t);
  assert.deepEqual(r.levels, ['owner', 'trusted', 'owner-equivalent', 'trusted', 'guest-worker', 'guest', 'guest', 'agent', 'agent']);
  assert.deepEqual(r.problems, [null, null]);
  assert.deepEqual([r.money, r.ownerPays, r.merge], ['require-approval/require-approval', 'allow/allow', 'allow/require-approval']);
});

const NOBODY = ['guest', 'guest', 'guest', 'guest', 'guest', 'guest', 'guest', 'agent', 'agent'];
const ONLY_OWNER = ['owner', ...NOBODY.slice(1)];
const write = (path, text) => dir => { mkdirSync(join(dir, path, '..'), {recursive: true}); writeFileSync(join(dir, path), text); };
const PRINCIPALS = 'guardrail/principals.json';
for (const [name, change, levels, said] of [
  ['no private folder', null, NOBODY, /roles\.owner\.slack[\s\S]*guardrail\/principals\.json/],
  ['no principals.json', dir => rmSync(join(dir, PRINCIPALS)), ONLY_OWNER, /setting missing: guardrail\/principals\.json/],
  ['a principals.json that is not JSON', write(PRINCIPALS, '{'), ONLY_OWNER, /principals\.json cannot be used/],
  ['a person given the level owner', write(PRINCIPALS, JSON.stringify({principals: [{id: 'partner', level: 'owner', slack: ['@partner']}]})), ONLY_OWNER, /level other than/],
  ['a person with an empty name', write(PRINCIPALS, JSON.stringify({principals: [{id: 'partner', level: 'trusted', slack: ['']}], guestWorkChannels: ['']})), ONLY_OWNER, /not an @role/],
  ['an entry that takes the owner\'s id', write(PRINCIPALS, JSON.stringify({principals: [{id: 'owner', level: 'trusted', slack: ['@partner']}]})), ONLY_OWNER, /cannot be used/],
]) test(`with ${name} no one gains rights and the setting is named`, t => {
  const r = ask(t, change);
  assert.deepEqual(r.levels, levels);
  assert.notEqual(r.problems[1], null);
  assert.match(r.said, said);
  assert.equal(r.money, 'require-approval/require-approval');
});

test('private rules are used when they are whole; else the rules of this repository', t => {
  const rule = {id: 'mine', kind: 'permanent', scope: 'global', actions: ['pay'], subjects: ['*'], resources: ['*'], effect: 'deny', check: 'pre-action', source: 'x', since: '2026-01-01', severity: 'high', stage: 'enforce'};
  const RULES = 'guardrail/rules.json', publicRules = ask(t).rules;
  assert.deepEqual(ask(t, write(RULES, JSON.stringify({rules: [rule]}))).rules, ['mine']);
  for (const broken of ['{', '{}', '{"rules":[]}', JSON.stringify({rules: [{...rule, stage: 'off'}]})]) {
    const r = ask(t, write(RULES, broken));
    assert.deepEqual(r.rules, publicRules);
    assert.match(r.said, /rules\.json (cannot be used|has no rules)/);
  }
});
