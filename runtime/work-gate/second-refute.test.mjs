// Second refutation: real isolated PostgreSQL, including actual deployed old schema; never production configuration.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {database, PG} from '../work/fixtures.mjs';
import {checked} from './github-sync.mjs';
const repo = join(import.meta.dirname, '../..'), A = 'a'.repeat(40), B = 'b'.repeat(40);
const sqlFile = name => readFileSync(join(repo, 'work-db/server/sql', name), 'utf8');
const upgrade = 'upgrade/005-gate-refute2.sql';
const migration = () => existsSync(join(repo, 'work-db/server/sql', upgrade)) ? sqlFile(upgrade) : '';
const skip = PG ? false : 'WORK_DB_PG is not set';

test('C1: queued zero-date check cannot disappear behind an identically named success', () => {
  assert.equal(checked([
    {name: 'unit', workflowName: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-01-01T00:00:00Z'},
    {name: 'unit', workflowName: 'ci', status: 'QUEUED', conclusion: '', startedAt: '0001-01-01T00:00:00Z'},
  ]), 'pending');
});

test('C1/H4/H5: run identity, needs gaps, reruns, failure, and scoped no-CI evidence', async () => {
  const mod = await import('./github-sync.mjs');
  // The pre-fix sync has no shared run validator; report that as a failed regression, not a skipped test.
  const ci = await import('./ci.mjs').catch(() => mod);
  assert.equal(typeof ci.ciOf, 'function', 'shared whole-run validation is required');
  const pr = {number: 1, headRefOid: A, baseRefName: 'main', baseRefOid: B, mergeable: 'MERGEABLE', statusCheckRollup: [{status: 'COMPLETED', conclusion: 'SUCCESS'}]};
  const run = {id: 1, workflow_id: 10, head_sha: A, head_branch: 'fix/x', event: 'pull_request', run_number: 1, run_attempt: 1, status: 'in_progress', conclusion: null};
  const check = (runs, p = pr, ack = []) => ci.ciOf('o/r', p, ack, () => [{total_count: runs.length, workflow_runs: runs}]);
  assert.equal(check([run]), 'pending', 'needs gap');
  assert.equal(check([{...run, status: 'completed', conclusion: 'success'}]), 'success');
  assert.equal(check([{...run, status: 'completed', conclusion: 'failure'}]), 'failure');
  assert.equal(check([{...run, status: 'completed', conclusion: 'success'}, {...run, run_attempt: 2, status: 'queued'}]), 'pending');
  for (const other of [{workflow_id: 11}, {event: 'push'}]) assert.equal(check([{...run, status: 'completed', conclusion: 'success'}, {...run, ...other, status: 'queued'}]), 'pending', 'names do not collapse workflows/events');
  const none = {...pr, statusCheckRollup: []}, ack = [{change_id: 'pr:o/r#1', head_sha: A, gate: `no-ci:main:${B}`}];
  assert.equal(check([], none), 'pending', 'elapsed time is not evidence');
  const policy = {repo:'o/r',ci_required:false};
  const withPolicy = (p, registered=policy) => ci.ciOf('o/r',p,[],() => [{total_count:0,workflow_runs:[]}],registered);
  assert.equal(withPolicy(none),'none','registered false policy is explicit no-CI evidence');
  assert.equal(withPolicy(none,{...policy,ci_required:true}),'pending','true policy needs scoped acknowledgement');
  assert.equal(withPolicy(none,{...policy,repo:'other/repo'}),'pending','another repo policy cannot authorize no-CI');
  assert.equal(withPolicy({...none,statusCheckRollup:undefined}),'pending','missing check evidence is not an empty list');

  assert.equal(check([], none, ack), 'none', 'explicit independent acknowledgement');
  for (const changed of [{baseRefName: 'other'}, {baseRefOid: A}, {headRefOid: B}, {mergeable: 'CONFLICTING'}]) assert.equal(check([], {...none, ...changed}, ack), 'pending');
  assert.equal(check([run], none, ack), 'pending', 'ack cannot hide an existing run');
  const actions = {...pr, statusCheckRollup:[{status:'COMPLETED',conclusion:'SUCCESS',detailsUrl:'https://github.com/o/r/actions/runs/1/job/10'}]};
  assert.equal(check([], actions), 'pending', 'visible Actions run absent from API');
  assert.equal(check([{...run,status:'completed',conclusion:'success'}], actions), 'success');
  assert.equal(check([], {...pr,statusCheckRollup:[{context:'external-ci',state:'SUCCESS'}]}), 'success', 'external status contexts remain supported');
  assert.equal(ci.ciOf('o/r', actions, [], () => [{total_count:2,workflow_runs:[{...run,status:'completed',conclusion:'success'}]}]), 'pending', 'missing page');
  assert.equal(ci.ciOf('o/r', actions, [], () => [{workflow_runs:[]}]), 'pending', 'missing count');
  const newer = {...run,id:2,run_number:2,status:'completed',conclusion:'success'};
  const rerun = {...pr,statusCheckRollup:[{status:'COMPLETED',conclusion:'FAILURE',detailsUrl:'https://github.com/o/r/actions/runs/1/job/10'}, {status:'COMPLETED',conclusion:'SUCCESS',detailsUrl:'https://github.com/o/r/actions/runs/2/job/20'}]};
  assert.equal(check([{...run,status:'completed',conclusion:'failure'},newer],rerun), 'success', 'provably superseded failed run does not block forever');
  assert.equal(ci.ciOf('o/r', rerun, [], () => [{total_count:2,workflow_runs:[{...run,status:'completed',conclusion:'failure'}]},{total_count:2,workflow_runs:[newer]}]), 'success', 'all pages read');

});

test('C2: program passes, including existing verdicts, cannot satisfy independent review', {skip}, () => {
  const db = database();
  try {
    db.sql(`INSERT INTO work.change(change_id,repo,head_sha,head_at,seen_at,ci,ci_sha,author) VALUES ('pr:o/r#1','o/r','${A}',now(),now(),'success','${A}','dev');
      INSERT INTO work.verdict(change_id,head_sha,gate,result,by_actor,ref,at) VALUES ('pr:o/r#1','${A}','review','pass','ops','old',now());`);
    const blockers = () => db.sql(`SELECT work.merge_blockers('pr:o/r#1','${A}')`);
    assert.match(blockers(), /missing:review/, 'existing program pass must be ignored');
    let seq = 0;
    const verdict = (actor, gate = 'review') => db.sql(`SELECT work.sync('${actor === 'dev' ? 'bot-test' : 'mac-test'}', $J$${JSON.stringify([{seq: ++seq, key: `v:${seq}`, kind: 'change.verdict', subject: 'pr:o/r#1', actor, at: new Date().toISOString(), body: {head_sha: A, gate, result: 'pass', ref: 'evidence'}}])}$J$)`);
    assert.match(verdict('ops'), /program_verdict/);
    assert.match(verdict('dev'), /self_verdict/);
    assert.match(verdict('iyen'), /applied/);
    assert.equal(blockers(), '{}');
    db.sql(`UPDATE work.change SET author='iyen'; DELETE FROM work.verdict WHERE by_actor='iyen'`);
    assert.match(verdict('dev'), /applied/, 'independent role reviewer still passes');
    assert.equal(blockers(), '{}');
    db.sql(`UPDATE work.change SET author='dev'`);
    assert.match(verdict('iyen', `no-ci:main:${B}`), /applied/);
    assert.equal(db.sql(`SELECT work.review_pass('pr:o/r#1','${A}','no-ci:main:${B}')`), 't');
    db.sql(`UPDATE work.change SET author = NULL`);
    assert.equal(db.sql(`SELECT work.review_pass('pr:o/r#1','${A}','no-ci:main:${B}')`), 'f', 'unknown maker cannot grant no-CI');
  } finally { db.stop(); }
});

test('C3/C4: actual old schema through 001..005 repairs numbered targets and skewed deployment order without losing events', {skip}, () => {
  const db = database();
  try {
    db.sql('CREATE DATABASE legacy', 'postgres');
    db.sql(execFileSync('git', ['-C', repo, 'show', '7ba397c98937b7fa89d97fa58f161f24a5790869:work-db/server/sql/schema.sql'], {encoding: 'utf8'}), 'legacy');
    db.sql(readFileSync(join(repo, 'work-db/test/seed.sql'), 'utf8'), 'legacy');
    const q = text => db.sql(text, 'legacy');
    for (const name of ['001-wait-rules', '002-unknown-deploy']) q(sqlFile(`upgrade/${name}.sql`));
    q("INSERT INTO work.repo_policy VALUES ('o/r','{review}'); INSERT INTO work.deploy_target VALUES ('deploy:app','o/r')");
    let seq = 0;
    const event = (kind, subject, body, at = '2026-01-01T00:00:00Z') => q(`SELECT work.sync('node-a', $J$${JSON.stringify([{seq: ++seq, key: `old:${seq}`, kind, subject, actor: 'iyen', at, body}])}$J$)`);
    const effects = [A, B].map(sha => `eff:deploy:app:${sha}:2`);
    for (const [i, id] of effects.entries()) {
      event('effect.intended', id, {kind: 'deploy', target: 'app'}, '2026-01-01T00:00:00Z');
      event('effect.settled', id, {result: 'confirmed', ref: 'seen'}, i ? '2026-01-01T00:05:00Z' : '2026-01-01T00:10:00Z');
    }
    const unknown = `eff:deploy:app:${'c'.repeat(40)}:3`;
    event('effect.intended', unknown, {kind: 'deploy', target: 'app'});
    // A later rejected event must never determine the current settlement.
    event('effect.settled', effects[0], {result: 'failed', ref: 'rejected'}, '2026-01-01T00:20:00Z');
    const events = () => q("SELECT md5(string_agg(e::text,'|' ORDER BY event_id)) FROM work.event e");
    const hash = events();
    for (const name of ['003-gate-refute', '004-gate-sync']) q(sqlFile(`upgrade/${name}.sql`));
    q(migration());
    assert.equal(q('SELECT string_agg(DISTINCT target,\',\') FROM work.effect'), 'deploy:app');
    assert.equal(q("SELECT effect_id FROM work.effect WHERE result='confirmed' ORDER BY settled_no DESC NULLS LAST, settled_at DESC LIMIT 1"), effects[1]);
    assert.match(q(`SELECT work.final_check('deploy:app',work.lease_take('deploy:app','run:test','iyen'),NULL,'${A}')`), /deploy_unknown/);
    const state = q('SELECT string_agg(e::text,\'|\' ORDER BY effect_id) FROM work.effect e');
    q(migration());
    assert.equal(q('SELECT string_agg(e::text,\'|\' ORDER BY effect_id) FROM work.effect e'), state, '005 idempotent');
    assert.equal(events(), hash, 'immutable events preserved');
    // Apply order can differ from receipt order when an earlier received event was parked.
    q(`UPDATE work.effect SET settled_no=NULL WHERE effect_id IN ('${effects[0]}','${effects[1]}'); UPDATE work.event_result SET at=(SELECT at+interval '1 microsecond' FROM work.event_result WHERE event_id=4) WHERE event_id=2`);
    q(migration());
    assert.equal(q("SELECT effect_id FROM work.effect WHERE effect_id IN ('"+effects.join("','")+"') ORDER BY settled_no DESC LIMIT 1"), effects[0], 'application time beats receive ID and sender clock');
    // Modern settled numbers remain unchanged; the sequence must exceed all assigned values.
    event('effect.settled', unknown, {result: 'confirmed', ref: 'modern'});
    const modern = q(`SELECT settled_no FROM work.effect WHERE effect_id='${unknown}'`);
    q(migration());
    assert.equal(q(`SELECT settled_no FROM work.effect WHERE effect_id='${unknown}'`), modern);
    assert.equal(q('SELECT nextval(\'work.effect_settled\') > (SELECT max(settled_no) FROM work.effect)'), 't');
    // Lose evidence: applying 005 must fail atomically, never trust settled_at fallback.
    q(`UPDATE work.effect SET settled_no=NULL WHERE effect_id='${unknown}'; UPDATE work.event_result SET result='parked' WHERE subject='${unknown}' AND event_id=(SELECT max(event_id) FROM work.event WHERE subject='${unknown}')`);
    assert.throws(() => q(migration()), /unrecoverable settlement evidence/);
    q(`UPDATE work.event_result SET result='applied' WHERE subject='${unknown}'; UPDATE work.effect SET settled_no=${modern} WHERE effect_id='${unknown}'`);
    // Two real nodes' accepted events, with irrecoverably tied DB application timestamps in this fixture.
    q("INSERT INTO work.deploy_target VALUES ('deploy:tie','o/r')");
    for (const [i, node] of ['node-a','node-b'].entries()) {
      const id = `eff:deploy:tie:${(i ? 'e' : 'd').repeat(40)}`;
      const events = [
        {seq: node === 'node-a' ? ++seq : 1, key:`tie:${node}:1`, kind:'effect.intended', subject:id, actor:'iyen', at:'2026-01-01T00:00:00Z', body:{kind:'deploy',target:'deploy:tie'}},
        {seq: node === 'node-a' ? ++seq : 2, key:`tie:${node}:2`, kind:'effect.settled', subject:id, actor:'iyen', at:'2026-01-01T00:01:00Z', body:{result:'confirmed',ref:'seen'}},
      ];
      q(`SELECT work.sync('${node}', $J$${JSON.stringify(events)}$J$)`);
    }
    q("UPDATE work.effect SET settled_no=NULL WHERE target='deploy:tie'; UPDATE work.event_result SET at='2026-01-01T00:02:00Z' WHERE subject LIKE 'eff:deploy:tie:%'");
    assert.throws(() => q(migration()), /ambiguous cross-node application order/);
    // Preserve ambiguous rows for the failed-closed assertion; target preflight runs first below.
    q(`UPDATE work.effect SET target='mystery' WHERE effect_id='${unknown}'`);
    assert.throws(() => q(migration()), /unmappable\/ambiguous/);
  } finally { db.stop(); }
});
