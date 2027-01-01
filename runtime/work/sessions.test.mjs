import test from 'node:test';
import assert from 'node:assert/strict';
import {table} from './sessions.mjs';

test('work sessions writes Seoul times month first', () => {
  // 1/12 12:00 and, across midnight, 2/1 00:05 in Seoul: both read differently day first.
  const row = {watched: true, ob_id: 'ob', title: 't', run_live: false, due_at: '2027-01-12T03:00:00Z', window_state: 'stopped', observed_at: '2027-01-31T15:05:09Z'};
  const text = table({judged_at: '2027-01-12T03:00:00Z', rows: [row], replies: [], unwatched: []});
  assert.match(text, /^판정 01-12 12:00:00 \(서울\)/);
  assert.match(text, /\| 01-12 12:00:00 \|/);
  assert.match(text, /멈춤 · 02-01 00:05:09/);
});
