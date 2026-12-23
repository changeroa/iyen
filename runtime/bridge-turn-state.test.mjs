import test from 'node:test';
import assert from 'node:assert/strict';
import {canCheckHandoff, parseTurnStates} from './bridge-turn-state.mjs';

const now = 1797818400000;
const a = {channel:'CTEST', thread:'1797817000.000001', receivedAt:now-3000, mention:'msg-a'};
const b = {...a, thread:'1797817001.000002', startedAt:now-1000};
const key = t => `${t.channel}/${t.thread}`;
const row = {version:1, role:'dev', updatedAt:now, active:b, pending:[a]};
const parse = (...rows) => parseTurnStates(rows.map(x=>`${x.role}\t${JSON.stringify(x)}`).join('\n'),now);

test('checks the finished thread while a different thread runs, independent of the queue', () => {
 const states = parse(row);
 assert.equal(canCheckHandoff(states,key(a),'dev'),true);
 assert.equal(canCheckHandoff(states,key(b),'dev'),false);
 assert.equal(canCheckHandoff(parse({...row, role:'plan'}, {...row, active:null}),key(b),'dev'),false);
 assert.equal(canCheckHandoff(parse({...row, active:null}),key(b),'dev'),true);
});

test('unknown does not mean idle; fresh signals restore eligibility per role', () => {
 for (const states of [parse(), parse(row,row), parse({...row, version:2}),
  parse({...row, active:undefined}), parse({...row, active:{}}), parse({...row, pending:null}),
  parse({...row, active:null, updatedAt:now-30_000}), parse({...row, updatedAt:now+1}),
  parseTurnStates('dev\t{', now), parseTurnStates(`dev\t${JSON.stringify({...row, role:'plan'})}`, now), parse({...row, role:'plan', active:null})]) {
  assert.equal(canCheckHandoff(states,key(a),'dev'),false);
 }
 assert.equal(canCheckHandoff(parse({...row, updatedAt:now-29_999}),key(a),'dev'),true);
});
