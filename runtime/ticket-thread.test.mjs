import {test} from 'node:test';
import assert from 'node:assert/strict';
import {holdDeadline,threadOf} from './ticket-thread.mjs';

const HOLD='stall-hold-until: 2026-12-23T10:00:00+09:00';

test('hold deadlines accept one standalone timestamp with a timezone',()=>{
 assert.equal(holdDeadline(`Context\r\n  ${HOLD}\r\n`),Date.parse('2026-12-23T01:00:00Z'));
 assert.equal(holdDeadline('stall-hold-until: 2028-02-29T00:00:00.125Z'),Date.parse('2028-02-29T00:00:00.125Z'));
});

test('missing, invalid, or duplicate hold fields do not postpone monitoring',()=>{
 for(const description of [undefined,'Just a note','stall-hold-until:',
  'stall-hold-until: 2026-12-23T10:00:00','stall-hold-until: 2026-12-23',
  'stall-hold-until: 2027-02-29T10:00:00+09:00','stall-hold-until: 2026-12-23T24:00:00+09:00',
  'stall-hold-until: 2026-12-23T10:00:00+09:60',`${HOLD}\n${HOLD}`,`${HOLD}\n  stall-hold-until:`,
  `Example: ${HOLD}`])assert.equal(holdDeadline(description),null,description);
});

test('Slack thread attachments take precedence over the description',()=>{
 const url='https://iyen.slack.com/archives/C0XXXXXXX11/p1797391018153389';
 const attachment={channel:'C0XXXXXXX11',ts:'1797391018.153389',url};
 const description='See https://iyen.slack.com/archives/C0XXXXXXX22/p1797391018211111';
 const other={url:'https://github.com/x/y/pull/1'};
 assert.deepEqual(threadOf({attachments:{nodes:[other,{url}]},description}),attachment);
 assert.deepEqual(threadOf({attachments:{nodes:[other]},description}),{
  channel:'C0XXXXXXX22',ts:'1797391018.211111',url:description.slice(4),
 });
 assert.equal(threadOf({attachments:{nodes:[]},description:'none'}),null);
});
