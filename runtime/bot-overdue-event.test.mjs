import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cappedFindings, deliverFindings, enqueueFindings, policySyncFindings, standingFindings} from './bot-overdue-event.mjs';
import {activeContext, list, readEvent, save} from './inbox.mjs';
import {instructions} from './inbox-prompts.mjs';
import {enqueueWake} from './pi-lead/wake-store.ts';
import {recordOld} from './work-watch/old-watch.mjs';

const late = {key: 'Rdev1', line: 'NORESULT dev C1/1.0 예상 10분 지남'};
const unacked = {key: 'MU2', line: 'MENTION_UNACKED po C1/2.0 답 없음'};

function inbox(t) {
 const dir = mkdtempSync(join(tmpdir(), 'overdue-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 return dir;
}

test('one run puts all its findings in one event the lead must handle', t => {
 const dir = inbox(t);
 enqueueFindings([late, unacked], {dir});
 const [event, ...rest] = list(dir);
 assert.deepEqual(rest, []);
 assert.equal(event.class, 'needed');
 assert.ok(event.text.includes(late.line) && event.text.includes(unacked.line));
});

test('the same findings again add nothing, new ones do', t => {
 const dir = inbox(t);
 enqueueFindings([late, unacked], {dir});
 enqueueFindings([unacked, late], {dir});
 assert.equal(list(dir).length, 1);
 enqueueFindings([{...late, key: 'Rdev9'}], {dir});
 assert.equal(list(dir).length, 2);
});

test('a run without findings adds nothing', t => {
 const dir = inbox(t);
 assert.equal(enqueueFindings([], {dir}), null);
 assert.deepEqual(list(dir), []);
});

test('the lead may read and answer in Slack on an overdue notice and on its own reminder', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'overdue-slack-')), config = '/x/slack-runtime.json';
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 for (const [key, value] of Object.entries({DORI_INBOX_DIR: dir, DORI_SLACK_CONFIG: config})) {
  const before = process.env[key];
  process.env[key] = value;
  t.after(() => before === undefined ? delete process.env[key] : (process.env[key] = before));
 }
 const ids = ['overdue-' + enqueueFindings([{key: 'k', line: 'NORESULT dev'}], {config})];
 enqueueWake({id: 'w1', text: 'check'}, dir);
 ids.push('wake-w1');
 for (const id of ids) {
  save(dir, {...readEvent(dir, id), status: 'processing'});
  writeFileSync(join(dir, 'active-event.json'), JSON.stringify({eventId: id}));
  assert.equal(activeContext('slack', config, id).owner, true, id);
  assert.match(instructions(readEvent(dir, id), '/item'), new RegExp('For Slack use .*--event ' + id), id);
 }
});

test('each policy sync line of the last six hours is its own finding', () => {
 const now = 1e12;
 const line = (id, ts, kind = 'policy_sync') => JSON.stringify({ts, to: 'iyen', kind, id, reason: `밀림 ${id}`});
 const text = [line('a', now - 7 * 3600e3), line('b', now - 3 * 3600e3), 'broken', line('c', now), line('d', now, 'capped')].join('\n');
 assert.deepEqual(policySyncFindings(text, now), [{key: 'Pb', line: 'POLICY_SYNC 밀림 b'}, {key: 'Pc', line: 'POLICY_SYNC 밀림 c'}]);
});

test('each standing alert written since the first read becomes one line, and older ones stay', () => {
 const since = 1e12;
 const row = (id, code, extra = {}) => JSON.stringify({ts: since, to: 'iyen', kind: 'standing_alert', role: 'dev', code, id, reason: `까닭\n ${id}`, ...extra});
 const text = [row('a', 'caller_rejected', {key: 'C1/1.0'}), 'broken', row('b', 'caller_config'), row('c', 'window_failed'),
  row('old', 'worker_failed', {ts: since - 1}), row('other', 'x', {kind: 'capped'})].join('\n');
 assert.deepEqual(standingFindings(text, since), [
  {key: 'Aa', line: 'STANDING_ALERT caller_rejected dev C1/1.0 까닭 a'},
  {key: 'Ab', line: 'STANDING_ALERT caller_config dev 까닭 b'},
  {key: 'Ac', line: 'STANDING_ALERT window_failed dev 까닭 c'},
 ]);
});

test('every kind of alerts.jsonl line reaches the inbox while the new watch is on, and the other findings do not', t => {
 const dir = inbox(t), now = Date.now();
 const stateFile = join(dir, 'state.json'), oldFile = join(dir, 'old.jsonl');
 writeFileSync(stateFile, JSON.stringify({lastOkAt: new Date(now).toISOString()}));
 const record = list => recordOld('bot-overdue', list, {now, load: () => ({mode: 'on', stateFile, oldFile})});
 const row = extra => JSON.stringify({ts: now, to: 'iyen', role: 'dev', ...extra});
 const text = [row({kind: 'standing_alert', code: 'caller_rejected', id: 'a', reason: '거절'}), row({kind: 'capped', key: 'C1/1.0'}), row({kind: 'policy_sync', id: 'p', reason: '밀림'})].join('\n');
 const always = [...cappedFindings(text, now), ...policySyncFindings(text, now), ...standingFindings(text, now)];
 assert.equal(always.length, 3);
 deliverFindings({always, findings: [late]}, {record, dir: join(dir, 'in')});
 const [event, ...rest] = list(join(dir, 'in'));
 assert.deepEqual(rest, []);
 assert.ok(always.every(({line}) => event.text.includes(line)) && !event.text.includes(late.line));
});
