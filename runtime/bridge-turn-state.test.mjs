import test from 'node:test';
import assert from 'node:assert/strict';
import {canCheckHandoff, parseTurnStates, threadStatus} from './bridge-turn-state.mjs';

const now = 1797818400000;
const a = {channel:'CTEST', thread:'1797817000.000001', receivedAt:now-3000, mention:'msg-a'};
const b = {...a, thread:'1797817001.000002', startedAt:now-1000};
const key = t => `${t.channel}/${t.thread}`;
const row = {version:1, role:'dev', updatedAt:now, active:b, pending:[a]};
const parse = (...rows) => parseTurnStates(rows.map(x=>`${x.role}\t${JSON.stringify(x)}`).join('\n'),now);

const idle = role => ({...row, role, active:null, pending:[]});
const otherRoles = ['po', 'pm', 'design', 'bd'].map(idle);
const complete = (...rows) => parse(...otherRoles, ...rows);

test('a fresh candidate cannot rule out another role running the same thread', () => {
 const plan = idle('plan');
 for (const states of [complete(plan), complete(plan, {...row, updatedAt:now-30_000}),
  complete(plan, {...row, active:{}}), complete(plan, row, row), complete(plan, row)]) {
  assert.equal(canCheckHandoff(states,key(b)),false);
 }
 assert.equal(canCheckHandoff(complete(plan,idle('dev')),key(b)),true);
});

test('checks the finished thread while a different thread runs, independent of the queue', () => {
 const states = complete(idle('plan'), row);
 assert.equal(canCheckHandoff(states,key(a)),true);
 assert.equal(canCheckHandoff(states,key(b)),false);
 assert.equal(canCheckHandoff(complete({...row, role:'plan'}, idle('dev')),key(b)),false);
 assert.equal(canCheckHandoff(complete(idle('plan'), idle('dev')),key(b)),true);
});

test('unknown does not mean idle; a complete fresh snapshot restores eligibility', () => {
 for (const states of [parse(), parse(row,row), parse({...row, version:2}),
  parse({...row, active:undefined}), parse({...row, active:{}}), parse({...row, pending:null}),
  parse({...row, active:null, updatedAt:now-30_000}), parse({...row, updatedAt:now+1}),
  parseTurnStates('dev\t{', now), parseTurnStates(`dev\t${JSON.stringify({...row, role:'plan'})}`, now), parse({...row, role:'plan', active:null})]) {
  assert.equal(canCheckHandoff(states,key(a)),false);
 }
 assert.equal(canCheckHandoff(complete(idle('plan'), {...row, updatedAt:now-29_999}),key(a)),true);
});

test('a thread is busy while a turn runs or waits there, idle only when every role reports', () => {
 const status = (key, ...rows) => threadStatus(rows.map(x=>`${x.role}\t${JSON.stringify(x)}`).join('\n'), key, now);
 const plan = idle('plan'), other = 'CTEST/1797817002.000003';
 assert.equal(status(key(a), ...otherRoles, plan, row), 'busy');
 assert.equal(status(key(b), ...otherRoles, plan, row), 'busy');
 assert.equal(status(other, ...otherRoles, plan, row), 'idle');
 assert.equal(status(key(b), row), 'busy');
 assert.equal(status(other, row), 'unknown');
 assert.equal(status(key(b), ...otherRoles, plan, {...row, updatedAt:now-30_000}), 'unknown');
});

test('a thread a standing window holds, or waits on a worker for, is not at rest', () => {
 const held = {...idle('dev'), pending:[{...a, working:true}]};
 assert.equal(canCheckHandoff(complete(idle('plan'), held), key(a)), false);
 assert.equal(canCheckHandoff(complete(idle('plan'), held), key(b)), true);
 assert.equal(canCheckHandoff(complete(idle('plan'), idle('dev')), key(a)), true);
});
