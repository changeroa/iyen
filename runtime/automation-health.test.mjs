import {test} from 'node:test';
import assert from 'node:assert/strict';
import {awakeSeconds, detect, diff, eventText, orphans, parseRunLog, periodSeconds, signature, sleepSpans} from './automation-health.mjs';

const kst = s => Date.parse(s + '+09:00') / 1000;

test('period comes from the interval or the calendar shape', () => {
  assert.equal(periodSeconds({StartInterval: 600}), 600);
  assert.equal(periodSeconds({StartCalendarInterval: {Hour: 7, Minute: 58}}), 86400);
  assert.equal(periodSeconds({StartCalendarInterval: [{Hour: 10, Minute: 0, Weekday: 1}]}), 7 * 86400);
  assert.equal(periodSeconds({StartCalendarInterval: [{Minute: 0}, {Minute: 30}]}), 1800);
  assert.equal(periodSeconds({KeepAlive: true}), null);
});

test('several runs a day take the longest gap between run times, midnight included', () => {
  const at = (...times) => ({StartCalendarInterval: times.map(([Hour, Minute]) => ({Hour, Minute}))});
  assert.equal(periodSeconds(at([17, 55], [11, 55], [14, 55])), 18 * 3600);
  assert.equal(periodSeconds(at([0, 0], [1, 0], [23, 0])), 22 * 3600);
  assert.equal(periodSeconds(at([9, 0], [21, 0])), 12 * 3600);
  assert.equal(periodSeconds({StartCalendarInterval: Array.from({length: 24}, (_, Hour) => ({Hour, Minute: 5}))}), 3600);
  assert.equal(periodSeconds({StartCalendarInterval: {Day: 1, Hour: 9}}), 31 * 86400);
});

test('an uneven schedule is stale only after twice its longest gap plus the grace', () => {
  const period = periodSeconds({StartCalendarInterval: [{Hour: 11, Minute: 55}, {Hour: 14, Minute: 55}, {Hour: 17, Minute: 55}]});
  const job = {name: 'reels', label: 'x', loaded: true, period, lastRunAt: kst('2026-12-24T17:55:00')};
  const kinds = now => detect(job, kst(now), []).map(p => p.kind);
  assert.deepEqual(kinds('2026-12-25T11:54:00'), []);
  assert.deepEqual(kinds('2026-12-26T06:00:00'), []);
  assert.deepEqual(kinds('2026-12-26T06:00:01'), ['stale']);
});

const runLog = [
  '2026-12-18 06:30:03 [job] start (kind=agent force=no)',
  '2026-12-18 06:31:03 [job] FAIL: no_available_model: anthropic-subscription: probe_timeout until 2026-12-17T21:35:00.000Z (log /x/20261218T063003.log)',
  '2026-12-18 07:30:03 [job] start (kind=agent force=no)',
  '2026-12-18 07:30:05 [job] gate: skip',
  '2026-12-19 06:30:03 [job] start (kind=agent force=no)',
  '2026-12-19 06:31:03 [job] FAIL: no_available_model: anthropic-subscription: probe_timeout until 2026-12-18T21:35:00.000Z (log /x/20261219T063003.log)',
].join('\n');

test('run.log becomes runs with outcomes and the failing line', () => {
  const runs = parseRunLog(runLog);
  assert.deepEqual(runs.map(r => r.outcome), ['fail', 'skip', 'fail']);
  assert.equal(runs[2].at, kst('2026-12-19T06:30:03'));
  assert.match(runs[2].error, /^no_available_model/);
});

test('signature ignores times, log paths and numbers but keeps the cause', () => {
  const [a, , b] = parseRunLog(runLog);
  assert.equal(signature(a.error), signature(b.error));
  assert.notEqual(signature(a.error), signature('command exit 127'));
});

test('a failed last run, a stopped schedule and a repeated error are each reported', () => {
  const now = kst('2026-12-22T12:00:00');
  const runs = parseRunLog(runLog + '\n2026-12-20 06:30:03 [job] start\n2026-12-20 06:31:00 [job] FAIL: no_available_model: anthropic-subscription: probe_timeout until 2026-12-19T21:35:00.000Z');
  const kinds = detect({name: 'job', period: 86400, loaded: true, runs, lastRunAt: runs.at(-1).at, label: 'x'}, now, []).map(p => p.kind);
  assert.deepEqual(kinds.sort(), ['failed', 'repeated', 'stale']);
});

test('a healthy job reports nothing; a sleeping Mac does not count as stale', () => {
  const runs = parseRunLog('2026-12-19 06:30:03 [job] start\n2026-12-19 06:31:00 [job] ok');
  const now = kst('2026-12-21T12:00:00');
  const asleep = sleepSpans('2026-12-19 08:00:00 +0900 Sleep               \tEntering Sleep\n2026-12-21 11:00:00 +0900 Wake                \tWake from Normal Sleep');
  assert.equal(awakeSeconds(kst('2026-12-19T06:30:03'), now, asleep), kst('2026-12-19T08:00:00') - kst('2026-12-19T06:30:03') + 3600);
  assert.deepEqual(detect({name: 'job', label: 'x', loaded: true, period: 86400, runs, lastRunAt: runs[0].at}, now, asleep), []);
  assert.equal(detect({name: 'job', label: 'x', loaded: true, period: 86400, runs, lastRunAt: runs[0].at}, now, []).length, 1);
});

test('daemons that are down and plists that are not loaded are reported', () => {
  assert.equal(detect({name: 'd', label: 'd', loaded: true, keepAlive: true, pid: null, exitCode: 78}, 0, [])[0].kind, 'down');
  assert.deepEqual(detect({name: 'd', label: 'd', loaded: true, keepAlive: true, pid: 42, exitCode: -9}, 0, []), []);
  assert.equal(detect({name: 'd', label: 'd', loaded: false}, 0, [])[0].kind, 'not-loaded');
  assert.equal(detect({name: 'c', label: 'c', loaded: true, period: 600, exitCode: 127, errorLine: 'No such file'}, 0, [])[0].kind, 'failed');
});

test('an output whose reader is disabled is an orphan; external readers are not checked', () => {
  const links = [
    {producer: 'policy-review-daily', output: 'f', consumer: {type: 'cron', name: 'hyeonhwangpan-daily'}},
    {producer: 'dui-now', output: 'u', consumer: {type: 'external', name: 'dui'}},
  ];
  const on = new Set(['policy-review-daily', 'dui-now']);
  assert.deepEqual(orphans(links, n => on.has(n)).map(o => o.job), ['policy-review-daily']);
  on.add('hyeonhwangpan-daily');
  assert.deepEqual(orphans(links, n => on.has(n)), []);
});

test('only new problems are announced, and a cleared job is announced once as RECOVERED', () => {
  const p = {job: 'job', kind: 'failed', signature: 'failed x', detail: 'd', lastError: 'token xoxb-1234567890-abcdefghij leaked', log: '/l'};
  const first = diff({}, [p], 1);
  assert.equal(first.fresh.length, 1);
  assert.doesNotMatch(eventText(first.fresh, first.recovered), /xoxb-/);
  const again = diff(first.open, [p], 2);
  assert.equal(eventText(again.fresh, again.recovered), null);
  const cleared = diff(again.open, [], 3);
  assert.deepEqual(cleared.recovered, ['job']);
  assert.match(eventText(cleared.fresh, cleared.recovered), /RECOVERED job/);
  const quiet = diff(cleared.open, [], 4);
  assert.equal(eventText(quiet.fresh, quiet.recovered), null);
});
