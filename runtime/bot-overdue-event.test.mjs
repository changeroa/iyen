import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enqueueFindings} from './bot-overdue-event.mjs';
import {list} from './inbox.mjs';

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
