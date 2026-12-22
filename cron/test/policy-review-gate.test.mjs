import {afterEach, expect, test} from 'bun:test';
import {mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runGate} from '../lib/policy-review-gate.mjs';

const since = '2026-12-19T10:00:00Z';
const floor = '2026-12-19T09:55:00.000Z';
const transition = (id, extra = {}) => ({id, createdAt: floor, fromStateId: 'working', toStateId: 'done', toState: {name: 'Done'}, ...extra});
const issue = id => ({id, identifier: `IYEN-${id}`, title: 'Sample', url: 'https://example.test/issue'});
const page = (nodes, next = null) => ({nodes, pageInfo: {hasNextPage: !!next, endCursor: next}});
const roots = [];
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, {recursive: true, force: true}); });

async function setup({readGql, readLanes = async () => [], checkpoint = {since}}) {
  const dir = await mkdtemp(join(tmpdir(), 'policy-review-gate-')); roots.push(dir);
  const statePath = join(dir, 'state.json'), pendingPath = join(dir, 'pending.json');
  await writeFile(statePath, JSON.stringify(checkpoint));
  return {run: (now = since) => runGate({readGql, readLanes, statePath, pendingPath, now: Date.parse(now)}),
    current: () => readFile(statePath, 'utf8').then(JSON.parse), pending: () => readFile(pendingPath, 'utf8').then(JSON.parse),
    commit: () => rename(pendingPath, statePath)};
}

test.each([49, 50, 51])('paginates %i candidates and deduplicates pages and subsequent runs', async count => {
  const issues = Array.from({length: count}, (_, i) => issue(i + 1));
  const cursors = [];
  const f = await setup({readGql: async (query, {id, after, from}) => {
    if (id !== undefined) return {issue: {history: page([transition(id)])}};
    expect(query).toContain('updatedAt:{gte:$from}');
    expect(from).toBe(floor);
    cursors.push(after);
    return {issues: after ? page([issues[49], ...issues.slice(50)]) : page(issues.slice(0, 50), count > 50 ? 'next' : null)};
  }});
  const events = await f.run();
  expect(events).toHaveLength(count);
  expect(events.at(-1).key).toBe(`linear:${count}`);
  expect(cursors).toEqual(count > 50 ? [null, 'next'] : [null]);
  await f.commit();
  expect(await f.run()).toEqual([]);
});

test('failed later page produces no checkpoint; next run re-queries and completes', async () => {
  let failed = false;
  const f = await setup({readGql: async (_, {id, after}) => {
    if (id !== undefined) return {issue: {history: page([transition(id)])}};
    if (!after) return {issues: page([issue('first')], 'more')};
    if (!failed) { failed = true; throw new Error('network_down'); }
    return {issues: page([issue('last')])};
  }});
  await expect(f.run()).rejects.toThrow('network_down');
  await expect(f.pending()).rejects.toThrow();
  expect(await f.current()).toEqual({since});
  expect((await f.run()).map(e => e.key)).toEqual(['linear:first', 'linear:last']);
});

test('includes delayed events at the inclusive time boundary and ignores non-transitions', async () => {
  let indexed = false;
  const f = await setup({readGql: async (_, {id, after}) => ({...(id ? {issue: {history:
    !indexed ? page([]) : after ? page([
      transition('exact'),
      transition('offset', {createdAt: '2026-12-19T18:55:00.000+09:00', toStateId: 'c', toState: {name: 'Canceled'}}),
      transition('too-old', {createdAt: '2026-12-19T09:54:59.999Z'}),
      transition('title-change', {fromStateId: null}),
      transition('same-state', {fromStateId: 'done'}),
      transition('no-state', {toState: null}),
      transition('other', {toState: {name: 'Rejected'}}),
    ]) : page([transition('exact')], 'more')}} : {issues: page([issue('a')])})})});
  expect(await f.run()).toEqual([]);
  await f.commit(); indexed = true;
  expect((await f.run('2026-12-19T10:01:00Z')).map(e => e.key)).toEqual(['linear:exact', 'linear:offset']);
  await f.commit();
  expect(await f.run('2026-12-19T10:02:00Z')).toEqual([]);
});

test.each([['Done', 'completedAt'], ['Canceled', 'canceledAt']])(
  'includes a late second %s transition despite a legacy ticket key', async (status, field) => {
    let indexed = false;
    const close = {toStateId: 'terminal', toState: {name: status}};
    const posted = {existing: since};
    const f = await setup({checkpoint: {since, posted, seen: {'linear:first': since, [`ticket:IYEN-a:${field}`]: since}},
      readGql: async (_, {id}) => id ? {issue: {history: page([
        transition('first', {...close, createdAt: '2026-12-19T09:56:00Z'}),
        transition('reopened', {createdAt: '2026-12-19T09:57:00Z', fromStateId: 'terminal', toStateId: 'working', toState: {name: 'In Progress'}}),
        ...(indexed ? [transition('second', {...close, createdAt: '2026-12-19T09:58:00Z'})] : []),
      ])}} : {issues: page([issue('a')])},
    });
    expect(await f.run()).toEqual([]);
    await f.commit();
    indexed = true;
    const events = await f.run('2026-12-19T10:01:00Z');
    expect(events.map(e => e.key)).toEqual(['linear:second']);
    expect(events[0].doneTicket).toEqual(status === 'Done' ? {id: 'a', identifier: 'IYEN-a'} : undefined);
    expect((await f.pending()).posted).toEqual(posted);
    await f.commit();
    expect(await f.run('2026-12-19T10:02:00Z')).toEqual([]);
  },
);

test('replays a legacy-only ticket transition in the overlap once', async () => {
  const f = await setup({checkpoint: {since, seen: {'ticket:IYEN-a:completedAt': since}},
    readGql: async (_, {id}) => id ? {issue: {history: page([transition('old-without-id')])}} : {issues: page([issue('a')])},
  });
  expect((await f.run()).map(e => e.key)).toEqual(['linear:old-without-id']);
  await f.commit();
  expect(await f.run()).toEqual([]);
});

test('recognizes exact lane transitions, including multiple entries at the same time', async () => {
  const f = await setup({readGql: async () => ({issues: page([])}), readLanes: async () => [{key: 'one', openedAt: 'old', history: [
    {status: 'working', at: '2026-12-19T09:54:59.999Z'},
    {status: 'not-done', at: floor}, {status: 'done-claimed', at: floor},
    {status: 'verified-done', at: floor}, {status: 'verified-done', at: floor, note: 'updated'},
    {at: floor}, {status: 'closed', at: '2026-12-19T18:55:00+09:00'}, {status: 'reclosed', at: floor},
  ]}]});
  const events = await f.run();
  expect(events).toHaveLength(2);
  expect(new Set(events.map(e => e.key)).size).toBe(2);
  expect(events.map(e => e.description)).toEqual([expect.stringContaining('[verified-done]'), expect.stringContaining('[closed]')]);
  await f.commit();
  expect(await f.run()).toEqual([]);
});

test('migrates a legacy lane checkpoint without dropping a distinct same-time transition', async () => {
  const at = '2026-12-19T09:59:00Z';
  const posted = {existing: since};
  const f = await setup({
    // The old gate picked only the last matching entry (closed) and keyed it by timestamp.
    checkpoint: {since, posted, seen: {[`lane:one:${at}`]: since}},
    readGql: async () => ({issues: page([])}),
    readLanes: async () => [{key: 'one', openedAt: '2026-12-19T09:30:00Z', history: [
      {status: 'working', at: '2026-12-19T09:50:00Z'},
      {status: 'verified-done', at},
      {status: 'closed', at},
    ]}],
  });
  const events = await f.run('2026-12-19T10:01:00Z');
  expect(events.map(e => e.description)).toEqual([
    expect.stringContaining('[verified-done]'), expect.stringContaining('[closed]'),
  ]);
  const keys = events.map(e => e.key);
  expect(new Set(keys).size).toBe(2);
  const pending = await f.pending();
  expect(Object.keys(pending.seen)).toEqual(expect.arrayContaining(keys));
  expect(pending.posted).toEqual(posted);
  await f.commit();
  expect(await f.run('2026-12-19T10:02:00Z')).toEqual([]);
});
