// The real merge.sh, guarded-gh, dori merge and work-gate, with a gh that keeps one pull request and a `work` that keeps
// leases and effects the way docs/WORK-GATE.md says the command answers.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {deployTarget, mergeTarget} from './gate.mjs';
import {explain} from './work.mjs';

const repo = join(import.meta.dirname, '../..');
const SHA = 'c'.repeat(40), OID = 'e'.repeat(40), PR = 'example/app#12', EFFECT = `eff:merge:${PR}:${SHA}`;
const GH = `#!/usr/bin/env node
const fs = require('node:fs'), [a, b, ...rest] = process.argv.slice(2), at = n => process.env.WORLD + '/' + n;
const has = n => fs.existsSync(at(n)), HEAD = '${SHA}';
if (a === 'api') { const runs = {total_count:1,workflow_runs:[{id:1,workflow_id:1,run_number:1,run_attempt:1,head_sha:HEAD,head_branch:'fix/x',event:has('ci-running')||has('ci-failed')?'push':'pull_request',status:has('ci-running')?'in_progress':'completed',conclusion:has('ci-failed')?'failure':'success'}]}; console.log(JSON.stringify(rest.includes('--slurp') ? [runs] : runs)); }
else if (b === 'checks') console.log('[{"name":"ci","bucket":"pass"}]');
else if (b === 'view') {
  if (has('gh-down')) process.exit(1);
  const merged = has('merged'), pr = {number:12, baseRefName:'main', baseRefOid:HEAD, state: merged ? 'MERGED' : 'OPEN', headRefOid: HEAD, mergeable: 'MERGEABLE',
    mergeCommit: merged ? {oid: '${OID}'} : null, statusCheckRollup: [{name: 'ci', status:'COMPLETED', conclusion: 'SUCCESS'}]};
  console.log(rest.includes('-q') ? pr.state + ' ' + (pr.mergeCommit?.oid ?? '') : JSON.stringify(pr));
} else if (b === 'merge') {
  fs.appendFileSync(at('merges'), 'gh ' + process.argv.slice(2).join(' ') + '\\n');
  const how = has('gh-merge') ? fs.readFileSync(at('gh-merge'), 'utf8') : 'ok';
  setTimeout(() => {
    if (how === 'ok' || how === 'lost') fs.writeFileSync(at('merged'), '');
    if (how === 'lost') fs.writeFileSync(at('gh-down'), '');
    console.log('gh says ' + how);
    process.exit(how === 'refused' || how === 'lost' ? 1 : 0);
  }, Number(process.env.GH_SLOW || 0));
}`;
const WORK = `#!/usr/bin/env node
const fs = require('node:fs'), [verb, subject, ...rest] = process.argv.slice(2), at = n => process.env.WORLD + '/' + n;
fs.appendFileSync(at('work'), [verb, subject, ...rest].join(' ') + '\\n');
const file = n => at(n + '-' + encodeURIComponent(subject)), opt = n => rest[rest.indexOf(n) + 1];
const say = o => { console.log(JSON.stringify(o)); process.exit(o.error ? 1 : 0); };
const script = fs.existsSync(at('answers')) ? JSON.parse(fs.readFileSync(at('answers'), 'utf8')) : {};
if (script[verb]) say(script[verb]);
if (verb === 'changes') say({no_ci:[],repos:[],open:[]});
if (verb === 'gate') say({ok: true, blockers: []});
if (verb === 'lease') { try { fs.mkdirSync(file('lease')); say({token: 7, until: 'later'}); } catch { say({error: 'BUSY', detail: 'run:other until later'}); } }
if (verb === 'check') say({ok: true, blockers: []});
if (verb === 'free') { fs.rmdirSync(file('lease')); say({ok: true}); }
const effect = verb === 'record' ? at('effect-' + encodeURIComponent(rest[0])) : file('effect');
if (verb === 'record') {
  if (subject !== 'effect.intended') say({queued: true, key: 'k', result: 'applied'});
  const key = opt('--key');
  let first; try { first = JSON.parse(fs.readFileSync(effect, 'utf8')); } catch { /* not written yet */ }
  // Like the database: a failed effect that is meant again is open again.
  if (!first || (first.result === 'failed' && first.key !== key)) { fs.writeFileSync(effect, JSON.stringify({result: null, key})); say({queued: true, key, result: 'applied'}); }
  if (first.key === key) say({queued: true, key, result: 'applied'});
  say({queued: true, key, result: 'conflict:already_intended', error: 'REFUSED'});
}
if (verb === 'show') { if (!fs.existsSync(effect)) say({error: 'NOT_FOUND', detail: subject}); const {key, ...row} = JSON.parse(fs.readFileSync(effect, 'utf8')); say(row); }
const place = t => at('last-' + encodeURIComponent(t));
if (verb === 'deployed') say({sha: fs.existsSync(place(subject)) ? fs.readFileSync(place(subject), 'utf8') : null});
if (verb === 'settle') { if (rest[0].startsWith('--confirmed=')) rest.splice(0,1,'--confirmed',rest[0].slice(12)); fs.writeFileSync(effect, JSON.stringify({result: rest[0].slice(2), ref: rest[1] ?? null}));
  const [, target, sha] = /^eff:(deploy:.+?):([0-9a-f]{40})/.exec(subject) ?? []; if (target && rest[0] === '--confirmed') fs.writeFileSync(place(target), sha);
  say({queued: true}); }
say({error: 'REFUSED'});`;

/** One world (GitHub and the database) and one machine in it; machine('b') is another machine in the same world. */
function world(t, mode = 'on', config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'work-gate-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'world')); mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/gh'), GH, {mode: 0o755});
  writeFileSync(join(root, 'bin/work'), WORK, {mode: 0o755});
  writeFileSync(join(root, 'bin/sleep'), '#!/bin/sh\n', {mode: 0o755}); // merge.sh waits three seconds for GitHub
  const at = name => join(root, 'world', name), lines = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  const machine = (name, m = mode) => {
    const home = join(root, name), cfg = join(home, '.work/gate.json');
    mkdirSync(join(home, '.work'), {recursive: true});
    if (m) writeFileSync(cfg, JSON.stringify({mode: m, waitMs: 5, ...config}));
    const env = {PATH: [join(root, 'bin'), process.env.PATH].join(delimiter), HOME: home, WORLD: join(root, 'world'), GUARDRAIL_STATE: join(home, 'guardrail'),
      WORK_BIN: join(root, 'bin/work'), IYEN_PRIVATE_DIR: join(repo, 'private.example'), DORI_HOME: join(home, 'dori'), DORI_TELEMETRY: '0', IYEN_MERGE_AUTHOR_EMAIL: 'author@example.com'};
    const start = (cmd, args, extra = {}) => new Promise(resolve => {
      const child = spawn(cmd, args, {env: {...env, ...extra}, cwd: home});
      let out = '';
      child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
      child.on('close', status => resolve({status, out}));
    });
    const tool = (path, args) => extra => start('/bin/bash', [join(repo, path), ...args], extra);
    return {
      home, env, start, set: value => writeFileSync(cfg, value),
      merge: tool('bin/merge.sh', ['example/app', '12', SHA.slice(0, 8)]),
      gate: (args, extra) => tool('bin/work-gate', args)(extra),
      log: () => lines(join(home, '.work/gate.jsonl')).map(line => JSON.parse(line)),
    };
  };
  return {
    at, machine, ...machine('a'), merges: () => lines(at('merges')), calls: () => lines(at('work')),
    answers: value => writeFileSync(at('answers'), JSON.stringify(value)),
    gh: how => writeFileSync(at('gh-merge'), how), touch: name => writeFileSync(at(name), ''),
    effect: (id = EFFECT) => JSON.parse(readFileSync(at(`effect-${encodeURIComponent(id)}`), 'utf8')),
  };
}

test('on: a merge the database agrees with goes out once, in the order the design sets', async t => {
  const w = world(t), result = await w.merge();
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, new RegExp(`MERGED ${OID}`));
  assert.equal(w.merges().length, 1);
  assert.deepEqual(w.calls().map(line => line.split(' ').slice(0, 2).join(' ')),
    [`gate ${PR}`, 'lease merge:example/app', `show ${EFFECT}`, 'record effect.intended', 'check merge:example/app', 'changes ', 'check merge:example/app', `settle ${EFFECT}`, `show ${EFFECT}`, 'record change.merged', 'free merge:example/app']);
  assert.match(w.calls().find(line => line.startsWith('record effect.intended')), / --key effect\.intended:\S+:\d+\.\d+$/);
  assert.ok(w.calls().includes(`gate ${PR} ${SHA}`));
  assert.ok(w.calls().includes(`check merge:example/app 7 --pr ${PR} --sha ${SHA}`));
  assert.ok(w.calls().includes(`record change.merged pr:${PR} --body {"sha":"${OID}"}`));
  assert.deepEqual(w.effect(), {result: 'confirmed', ref: OID});
});

const STOPS = [
  ['no verdict', {gate: {ok: false, blockers: ['missing:review']}}, /통과 판정이 없음/],
  ['a verdict or CI for another commit', {gate: {ok: false, blockers: [`head_moved:${'d'.repeat(40)}`]}}, /커밋이 병합할 커밋과 다름/],
  ['CI of another commit', {gate: {ok: false, blockers: ['ci:success(다른 커밋)']}}, /CI가 다른 커밋의 것/],
  ['red CI', {gate: {ok: false, blockers: ['ci:failure']}}, /CI 실패/],
  ['a hold on the pull request', {gate: {ok: false, blockers: ['held:답 전에는 금지']}}, /보류 중 \(held:답 전에는 금지\)/],
  ['a hold on the place', {lease: {error: 'HELD', message: '답 전에는 금지'}}, /보류 중 \(HELD: 답 전에는 금지\)/],
  ['the place in use', {lease: {error: 'BUSY', message: 'run:other until 12:00'}}, /자리를 쓰는 중 \(BUSY: run:other/],
  ['the database away at the gate', {gate: {error: 'OFFLINE'}}, /DB에 닿지 않음/],
  ['the database away at the lease', {lease: {error: 'OFFLINE'}}, /DB에 닿지 않음/],
  ['the intention only queued', {record: {queued: true, key: 'k'}}, /DB에 닿지 않음/],
  ['a hold set after the place was taken', {check: {ok: false, blockers: ['held:방금 걸림']}}, /보류 중 \(held:방금 걸림\)/],
  ['the place lost', {check: {ok: false, blockers: ['lease_lost']}}, /자리를 잃음/],
  ['the database away at the last check', {check: {error: 'OFFLINE'}}, /DB에 닿지 않음/],
  ['an answer that is not a yes', {gate: {}}, /not_ok/],
];
test('on: each thing that must stop a merge stops it, with the reason', async t => {
  for (const [why, answers, said] of STOPS) await t.test(why, async t => {
    const w = world(t);
    w.answers(answers);
    const result = await w.merge();
    assert.equal(result.status, 75, result.out);
    assert.match(result.out, said);
    assert.deepEqual(w.merges(), []);
    // Being refused is a known result: once the cause is gone the same merge goes out.
    w.answers({});
    assert.equal((await w.merge()).status, 0);
    assert.equal(w.merges().length, 1);
  });
  await t.test('no work command at all', async t => {
    const w = world(t), result = await w.merge({WORK_BIN: '/nonexistent/work'});
    assert.equal(result.status, 75);
    assert.match(result.out, /DB에 닿지 않음 \(OFFLINE: .*명령이 없음/);
    assert.deepEqual(w.merges(), []);
  });
});

test('shadow: every one of them is written down and the merge goes out as before', async t => {
  for (const [why, answers, said] of STOPS) await t.test(why, async t => {
    const w = world(t, 'shadow'), plain = world(t, null);
    w.answers(answers);
    const result = await w.merge(), before = await plain.merge();
    assert.deepEqual(result, before);
    assert.deepEqual(w.merges(), plain.merges());
    const [row, ...more] = w.log();
    assert.deepEqual([more.length, row.mode, row.blocked, row.ran], [0, 'shadow', true, true]);
    assert.match(row.reasons.map(explain).join('\n'), said);
  });
  await t.test('nothing to stop', async t => {
    const w = world(t, 'shadow');
    assert.equal((await w.merge()).status, 0);
    assert.deepEqual(w.log().map(row => [row.blocked, row.reasons, row.outcome]), [[false, [], 'confirmed']]);
    assert.match((await w.gate(['report'])).out, /1번 가운데 막았을 것 0번/);
  });
  await t.test('gh fails: the same words and exit code as before', async t => {
    const w = world(t, 'shadow'), plain = world(t, null);
    w.gh('refused'); plain.gh('refused');
    assert.deepEqual(await w.merge(), await plain.merge());
  });
  await t.test('the record cannot be written', async t => {
    const w = world(t, 'shadow');
    mkdirSync(join(w.home, '.work/gate.db')); mkdirSync(join(w.home, '.work/gate.jsonl'));
    assert.equal((await w.merge()).status, 0);
    assert.equal(w.merges().length, 1);
  });
});

test('off: neither the database nor this gate is touched, and guardrail still judges', async t => {
  for (const mode of [null, 'off']) await t.test(String(mode), async t => {
    const w = world(t, mode);
    w.answers({gate: {error: 'OFFLINE'}, lease: {error: 'OFFLINE'}});
    const result = await w.merge();
    assert.equal(result.status, 0, result.out);
    assert.equal(w.merges().length, 1);
    assert.deepEqual([w.calls(), w.log()], [[], []]);
    assert.match(readFileSync(join(w.home, 'guardrail/violations.jsonl'), 'utf8'), /example\/app/);
  });
  await t.test('a guardrail that cannot run still stops it first, on or off', async t => {
    for (const mode of [null, 'on']) {
      const w = world(t, mode), result = await w.merge({GUARDRAIL_RULES: join(w.home, 'missing.json')});
      assert.equal(result.status, 70);
      assert.deepEqual([w.merges(), w.calls()], [[], []]);
    }
  });
});

test('a config that cannot be read stops nothing in shadow and everything otherwise', async t => {
  const w = world(t);
  w.set('{"mode": "shadow",');
  assert.equal((await w.merge()).status, 0);
  assert.equal(w.merges().length, 1);
  const v = world(t);
  v.set('{"mode": "on",');
  const result = await v.merge();
  assert.equal(result.status, 75);
  assert.match(result.out, /문지기를 실행하지 못함/);
  assert.deepEqual(v.merges(), []);
});

test('two at once: one goes out', async t => {
  for (const [why, second] of [['on one machine', w => w], ['on two machines', w => w.machine('b')]]) await t.test(why, async t => {
    const w = world(t), slow = {GH_SLOW: '1500'};
    const results = await Promise.all([w.merge(slow), second(w).merge(slow)]);
    assert.deepEqual(results.map(r => r.status).sort(), [0, 75], results.map(r => r.out).join('\n'));
    assert.match(results.find(r => r.status === 75).out, /자리를 쓰는 중/);
    assert.equal(w.merges().length, 1);
  });
  await t.test('two deploys', async t => {
    const w = world(t), args = ['deploy', 'app-prod', SHA, '--', 'bash', '-c', '/bin/sleep 1.5; echo ran >> "$WORLD/deploys"'];
    const results = await Promise.all([w.gate(args), w.machine('b').gate(args)]);
    assert.deepEqual(results.map(r => r.status).sort(), [0, 75], results.map(r => r.out).join('\n'));
    assert.equal(readFileSync(w.at('deploys'), 'utf8'), 'ran\n');
  });
});

test('a merge of unknown result is called unknown and is not run again until somebody looked', async t => {
  await t.test('the answer was lost, then GitHub shows it merged', async t => {
    const w = world(t);
    w.gh('lost');
    const result = await w.merge();
    assert.equal(result.status, 76);
    assert.match(result.out, /WORK_UNKNOWN eff:merge:.*결과를 모릅니다/);
    assert.equal(w.effect().result, null);
    assert.ok(!w.calls().some(line => line.startsWith('free')), 'the place is kept');
    assert.equal((await w.gate(['recheck'])).status, 76);
    rmSync(w.at('gh-down'));
    assert.equal((await w.gate(['recheck'])).status, 0);
    assert.deepEqual(w.effect(), {result: 'confirmed', ref: OID});
  });
  await t.test('gh said yes but the pull request is open: only a person can call it failed', async t => {
    const w = world(t, 'on', {recheckMs: -1});
    w.gh('queued');
    assert.equal((await w.merge()).status, 76);
    const other = w.machine('b'); // refused once before, which must not count as knowing how it ended
    assert.match((await other.merge()).out, /자리를 쓰는 중/);
    rmSync(w.at(`lease-${encodeURIComponent('merge:example/app')}`), {recursive: true}); // the lease ran out
    const again = await w.merge();
    assert.equal(again.status, 75);
    assert.match(again.out, /결과를 확인하기 전에는/);
    const elsewhere = await other.merge();
    assert.equal(elsewhere.status, 75);
    assert.match(elsewhere.out, /다른 곳에서 시작한/);
    assert.equal(w.merges().length, 1);
    assert.equal((await w.gate(['settle', EFFECT, '--failed', '대기열에서 빠짐'])).status, 0);
    assert.equal(w.effect().result, 'failed');
    w.gh('ok');
    assert.equal((await w.merge()).status, 0);
    assert.equal(w.merges().length, 2);
  });
  await t.test('gh refused and the pull request is still open: that is a known failure', async t => {
    const w = world(t);
    w.gh('refused');
    const result = await w.merge();
    assert.match(result.out, /gh says refused\nOPEN/);
    assert.equal(w.effect().result, 'failed');
    w.gh('ok');
    assert.equal((await w.merge()).status, 0);
    assert.equal(w.effect().result, 'confirmed');
  });
  await t.test('killed while the merge was running', async t => {
    const w = world(t);
    const child = spawn('/bin/bash', [join(repo, 'bin/merge.sh'), 'example/app', '12', SHA], {env: {...w.env, GH_SLOW: '60000'}, detached: true, stdio: 'ignore'});
    while (!w.merges().length) await new Promise(r => setTimeout(r, 50));
    const gate = Number(spawnSync('pgrep', ['-n', '-f', `gate.mjs merge -- gh pr merge 12 --repo example/app .*${SHA}`], {encoding: 'utf8'}).stdout);
    const gh = Number(spawnSync('pgrep', ['-P', String(gate)], {encoding: 'utf8'}).stdout);
    for (const pid of [gate, gh]) process.kill(pid, 'SIGKILL');
    await new Promise(r => child.on('close', r));
    const again = await w.merge();
    assert.equal(again.status, 75);
    assert.match(again.out, /결과를 확인하기 전에는/);
    assert.equal(w.merges().length, 1);
  });
});

test('deploy', async t => {
  const deploy = (w, command, ...options) => w.gate(['deploy', 'app-prod', SHA, ...options, '--', 'bash', '-c', command]);
  const effect = `eff:deploy:app-prod:${SHA}`;
  await t.test('asks for the place and the merged commit, not for a pull request', async t => {
    const w = world(t), result = await deploy(w, 'echo out; echo err >&2');
    assert.deepEqual(result, {status: 0, out: 'out\nerr\n'});
    assert.ok(w.calls().includes(`check deploy:app-prod 7 --effect eff:deploy:app-prod:${SHA} --sha ${SHA}`));
    assert.ok(!w.calls().some(line => line.startsWith('gate ')));
    assert.equal(w.effect(effect).result, 'confirmed');
  });
  await t.test('a commit that was not merged here', async t => {
    const w = world(t);
    w.answers({check: {ok: false, blockers: ['sha_not_merged_in_this_repo']}});
    const result = await deploy(w, 'touch "$WORLD/ran"');
    assert.equal(result.status, 75);
    assert.match(result.out, /병합된 커밋이 아님/);
    assert.ok(!existsSync(w.at('ran')));
  });
  await t.test('it failed half way: unknown, and no other commit goes to that target either', async t => {
    const w = world(t);
    assert.equal((await deploy(w, 'exit 5')).status, 76);
    const next = await w.gate(['deploy', 'app-prod', 'a'.repeat(40), '--', 'touch', w.at('ran')]);
    assert.equal(next.status, 75);
    assert.match(next.out, /앞선 실행의 결과를 아직/);
    assert.ok(!existsSync(w.at('ran')));
  });
  await t.test('--verify decides what really happened', async t => {
    // Not there before the run; what is seen afterwards decides.
    const after = found => `[ -e "$WORLD/ran" ] || exit 1; ${found}`;
    for (const [verify, code, state] of [['true', 5, 'confirmed'], ['false', 5, 'failed'], ['false', 0, null], ['exit 9', 5, null]]) {
      const w = world(t), result = await deploy(w, `touch "$WORLD/ran"; exit ${code}`, '--verify', after(verify));
      assert.equal(w.effect(effect).result, state, `${verify} after ${code}`);
      assert.equal(result.status, state ? code : 76);
    }
  });
  await t.test('the commit the target has does not go out again; going back to it after another one is a new effect', async t => {
    const w = world(t), run = 'echo ran >> "$WORLD/deploys"';
    assert.equal((await deploy(w, run)).status, 0);
    const again = await w.machine('b').gate(['deploy', 'app-prod', SHA, '--', 'bash', '-c', run]);
    assert.equal(again.status, 75, again.out);
    assert.match(again.out, /이미 배포된 커밋/);
    assert.equal((await w.gate(['deploy', 'app-prod', 'a'.repeat(40), '--', 'bash', '-c', run])).status, 0);
    assert.equal((await deploy(w, run)).status, 0);
    assert.equal(readFileSync(w.at('deploys'), 'utf8'), 'ran\nran\nran\n');
    assert.equal(w.effect(`${effect}:2`).result, 'confirmed');
  });
  await t.test('off and shadow run it untouched', async t => {
    for (const mode of [null, 'off', 'shadow']) {
      const w = world(t, mode);
      w.answers({lease: {error: 'HELD', message: 'x'}});
      assert.deepEqual(await deploy(w, 'echo out; exit 5'), {status: 5, out: 'out\n'});
    }
  });
  await t.test('a command longer than its lease is ended before the lease is, with what it started', async t => {
    const w = world(t, 'on', {marginMs: 58_000}), began = Date.now();
    const result = await deploy(w, '(/bin/sleep 6; touch "$WORLD/late") & wait', '--ttl', '1m');
    assert.equal(result.status, 76);
    assert.match(result.out, /시간 초과로 끊음/);
    assert.ok(Date.now() - began < 5500);
    await new Promise(r => setTimeout(r, 6500 - (Date.now() - began)));
    assert.ok(!existsSync(w.at('late')));
  });
  await t.test('too little of the lease left to start', async t => {
    const w = world(t, 'on', {marginMs: 60_000}), result = await deploy(w, 'touch "$WORLD/ran"', '--ttl', '1m');
    assert.equal(result.status, 75);
    assert.match(result.out, /LEASE_SHORT/);
    assert.ok(!existsSync(w.at('ran')));
  });
});

test('dori merge goes through the same gate after its own checks', async t => {
  const reviewed = async mode => {
    const w = world(t, mode);
    mkdirSync(join(w.home, 'dori'));
    writeFileSync(join(w.home, 'dori/config.json'), JSON.stringify({hooks: {reviewCommand: ['/bin/echo', 'VERDICT: CLEAR']}}));
    const dori = verb => w.start('bun', [join(repo, 'harness/src/cli.ts'), verb, PR]);
    assert.equal((await dori('review')).status, 0);
    return {...w, dori};
  };
  const held = {lease: {error: 'HELD', message: '답 전에는 금지'}};
  const on = await reviewed('on');
  on.answers(held);
  const stopped = await on.dori('merge');
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.out, /보류 중/);
  assert.deepEqual(on.merges(), []);
  on.answers({});
  assert.equal((await on.dori('merge')).status, 0);
  for (const state of ['ci-running','ci-failed']) {
    const w = await reviewed('on');
    w.touch(state);
    const refused = await w.dori('merge');
    assert.notEqual(refused.status, 0, refused.out);
    assert.match(refused.out, /CI: (pending|failure)/);
    assert.equal(w.merges().length, 0);
  }
  for (const mode of [null, 'shadow']) {
    const w = await reviewed(mode);
    w.answers(held);
    assert.equal((await w.dori('merge')).status, 0);
    assert.equal(w.merges().length, 1);
  }
});

test('the merge is judged by what the command itself says', () => {
  const at = (...args) => mergeTarget(['gh', 'pr', 'merge', ...args]);
  assert.equal(at('12', '--repo=example/app', '--squash', '--match-head-commit', SHA).effect, EFFECT);
  assert.equal(at('12', '-R', 'example/app', `--match-head-commit=${SHA}`).resource, 'merge:example/app');
  for (const args of [['12', '--repo', 'example/app'], ['12', '--match-head-commit', SHA], ['--repo', 'example/app', '--match-head-commit', SHA], ['12', '--repo', 'example/app', '--match-head-commit', 'ccccccc']]) assert.equal(at(...args), null);
  assert.equal(deployTarget('app-prod', SHA.slice(0, 7)), null);
});

// A stale DB success must never authorize these entry points after a rerun/needs gap.
for (const state of ['ci-running', 'ci-failed']) for (const entry of ['merge.sh', 'guarded-gh']) test(`second C1: ${entry} refuses ${state} even with cached DB success`, async t => {
  const w = world(t); w.touch(state);
  const result = entry === 'merge.sh' ? await w.merge() : await w.start('/bin/bash', [join(repo,'bin/guarded-gh'),'pr','merge','12','--repo','example/app','--squash','--match-head-commit',SHA]);
  assert.equal(result.status, 75, result.out);
  assert.equal(w.merges().length, 0);
});
