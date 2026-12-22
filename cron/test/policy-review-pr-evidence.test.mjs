import {expect, test} from 'bun:test';
import {collectDonePrEvidence, createPolicyPrLookup, formatPolicyPrEvidence} from '../lib/policy-review-pr-evidence.mjs';

const root = 'https://github.com/IYENTeam/skillar';
const issueUrl = `${root}/issues/247`;
const prUrl = `${root}/pull/248`;
const mergedAt = '2026-12-22T09:04:42Z';
const page = (nodes, endCursor = null) => ({nodes, pageInfo: {hasNextPage: endCursor !== null, endCursor}});
const pr = (extra = {}) => ({url: prUrl, title: 'Reopen guidance', body: '', state: 'MERGED', mergedAt, ...extra});

function fixture({description = '', project = 'skillar', attachments = () => page([]),
  direct = () => pr(), closing = () => page([]), timeline = () => page([]), list = () => page([])} = {}) {
  const calls = [];
  const lookup = createPolicyPrLookup({
    readLinear: async (_, {after}) => ({issue: {identifier: 'IYEN-128', project: {name: project}, description, attachments: attachments(after)}}),
    readGithub: async (query, args) => {
      calls.push(args);
      if (query.includes('closedByPullRequestsReferences')) return {repository: {issue: {closedByPullRequestsReferences: closing(args)}}};
      if (query.includes('timelineItems')) return {repository: {issue: {timelineItems: timeline(args)}}};
      if (query.includes('pullRequest(')) return {repository: {pullRequest: direct(args)}};
      if (query.includes('pullRequests(')) return {repository: {pullRequests: list(args)}};
      throw new Error('unexpected query');
    },
  });
  return {run: () => lookup({id: 'fixture-128', identifier: 'IYEN-128'}), calls};
}

test('IYEN-128 regression: keeps the real PR URL, merge time, and unique provenance from all three paths', async () => {
  const {run} = fixture({description: `[tech spec](<${issueUrl}>)`,
    attachments: after => after ? page([{url: prUrl}]) : page([], 'next'),
    closing: () => page([{url: prUrl}]), list: () => page([pr({body: '[IYEN-128](https://linear.app/iyen-team/issue/IYEN-128)\n\nCloses #247'})]),
  });
  const result = await run();
  expect(result.complete).toBe(true);
  expect(result.mergedPrs).toEqual([{url: prUrl, mergedAt, evidence: [
    'Linear links directly to PR', `GitHub links PR to ${issueUrl}`, 'PR names IYEN-128',
  ]}]);
  expect(formatPolicyPrEvidence(result)).toContain('조회 완료 · 병합 PR 1건');
});

test('follows a GitHub issue to a cross-repo PR without a ticket key or direct PR attachment', async () => {
  const crossUrl = 'https://github.com/IYENTeam/healine/pull/19';
  const {run, calls} = fixture({project: 'agent-team', attachments: () => page([{url: issueUrl}]),
    closing: ({after}) => after ? page([{url: crossUrl}]) : page([], 'next'),
    direct: () => pr({url: crossUrl, body: 'Closes IYENTeam/skillar#247'}),
  });
  const result = await run();
  expect(result.complete).toBe(true);
  expect(result.mergedPrs).toEqual([{url: crossUrl, mergedAt, evidence: [`GitHub links PR to ${issueUrl}`]}]);
  expect(calls.filter(call => !call.number).map(call => call.name)).toEqual(['skillar', 'healine']);
});

test('checks cross-repo timeline references against the PR body', async () => {
  const url = 'https://github.com/changeroa/agent-dashboard/pull/8';
  const other = `${root}/pull/9`;
  const {run} = fixture({description: issueUrl,
    timeline: ({after}) => after
      ? page([{__typename: 'CrossReferencedEvent', source: {url}}])
      : page([{__typename: 'CrossReferencedEvent', source: {url: other}}], 'next'),
    direct: ({number}) => number === 8 ? pr({url, body: `See ${issueUrl}`}) : pr({url: other}),
  });
  expect(await run()).toMatchObject({complete: true, mergedPrs: [{url, mergedAt, evidence: [`PR body links to ${issueUrl}`]}]});
});

test('collects each newly Done ticket once and ignores lane and Canceled events', async () => {
  const doneTicket = {id: 'id', identifier: 'IYEN-128'};
  const seen = [];
  const evidence = await collectDonePrEvidence([{key: 'lane'}, {key: 'canceled'}, {doneTicket}, {doneTicket}], async ticket => {
    seen.push(ticket);
    return ticket.identifier;
  });
  expect(seen).toEqual([doneTicket]);
  expect(evidence).toEqual(['IYEN-128']);
});

test('matches full issue URLs in PR bodies and exact ticket keys on later pages', async () => {
  const second = `${root}/pull/249`;
  const {run} = fixture({description: issueUrl, list: ({after}) => after
    ? page([pr({body: `See ${issueUrl}`}), pr({url: second, title: 'Fix (iyen-128)'})])
    : page([pr({url: `${root}/pull/17`, title: 'IYEN-1289 IYEN-128-test'})], 'next')});
  const result = await run();
  expect(result.complete).toBe(true);
  expect(result.mergedPrs.map(({url, evidence}) => [url, evidence])).toEqual([
    [prUrl, [`PR body links to ${issueUrl}`]], [second, ['PR names IYEN-128']],
  ]);
});

test('completed zero excludes open and closed unmerged PRs and records the scanned scope', async () => {
  const closed = `${root}/pull/249`;
  const {run} = fixture({description: `${prUrl} ${closed}`,
    direct: ({number}) => number === 248 ? pr({state: 'OPEN', mergedAt: null}) : pr({url: closed, state: 'CLOSED', mergedAt: null}),
  });
  const result = await run();
  expect(result.mergedPrs).toEqual([]);
  expect(result.scope).toContain('IYENTeam/skillar merged PRs');
  expect(formatPolicyPrEvidence(result)).toContain('조회 완료 · 병합 PR 0건');
});

test.each(['permission', 'api', 'cursor'])('incomplete %s preserves a PR found before later-page failure', async failure => {
  const reason = {permission: 'github_access_denied_or_missing', api: 'github_api_failed', cursor: 'invalid_cursor'}[failure];
  const {run} = fixture({list: ({after}) => {
    if (!after) return page([pr({body: 'IYEN-128'})], 'next');
    if (failure === 'cursor') return page([], 'next');
    throw Object.assign(new Error('private backend message'), {lookupCode: reason});
  }});
  const result = await run();
  expect(result.complete).toBe(false);
  expect(result.mergedPrs.map(p => p.url)).toEqual([prUrl]);
  expect(result.unverified).toEqual([{range: 'IYENTeam/skillar merged PRs', reason}]);
  expect(formatPolicyPrEvidence(result)).toContain('조회 불완전');
  expect(formatPolicyPrEvidence(result)).not.toContain('병합 PR 0건');
  expect(formatPolicyPrEvidence(result)).not.toContain('private backend message');
});

test('out-of-scope links and unmapped tickets without links never yield a confirmed zero', async () => {
  const outside = 'https://github.com/other/project/issues/5';
  const {run, calls} = fixture({project: 'agent-team', description: outside});
  const result = await run();
  expect(result.complete).toBe(false);
  expect(result.unverified.map(item => item.reason)).toEqual(['repository_out_of_scope', 'no_mapped_or_linked_repository']);
  expect(result.mergedPrs).toEqual([]);
  expect(formatPolicyPrEvidence(result)).not.toContain('병합 PR 0건');
  expect(calls).toEqual([]);
});
