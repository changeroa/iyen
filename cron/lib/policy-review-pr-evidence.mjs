import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const PROJECT_REPOS = new Map(Object.entries({
  skillar: 'IYENTeam/skillar', healine: 'IYENTeam/healine',
  dui: 'changeroa/agent-dashboard', iyen: 'changeroa/iyen',
}));
const REPOS = new Map([...PROJECT_REPOS.values()].map(repo => [repo.toLowerCase(), repo]));
const PAGE = 'pageInfo{hasNextPage endCursor}';
const PR = 'url state mergedAt title body';
const exec = promisify(execFile);
const LINEAR = `query($id:String!,$after:String){issue(id:$id){identifier description project{name}
  attachments(first:100,after:$after){${PAGE} nodes{url}}}}`;
const LIST = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  pullRequests(first:50,after:$after,states:[MERGED]){${PAGE} nodes{${PR}}}}}`;
const DIRECT = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${PR}}}}`;
const CLOSING = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){
  closedByPullRequestsReferences(first:50,after:$after,includeClosedPrs:true){${PAGE} nodes{url}}}}}`;
const TIMELINE = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){
  timelineItems(first:50,after:$after,itemTypes:[CONNECTED_EVENT,DISCONNECTED_EVENT,CROSS_REFERENCED_EVENT]){${PAGE} nodes{
    __typename
    ... on ConnectedEvent {source{... on PullRequest{url}} subject{... on PullRequest{url}}}
    ... on DisconnectedEvent {source{... on PullRequest{url}} subject{... on PullRequest{url}}}
    ... on CrossReferencedEvent {source{... on PullRequest{url}} willCloseTarget}
  }}}}}`;

function lookupError(code) {
  return Object.assign(new Error(code), {lookupCode: code});
}

async function* pages(load) {
  let after = null;
  const cursors = new Set();
  for (;;) {
    const page = await load(after);
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw lookupError('invalid_page');
    }
    yield* page.nodes;
    if (!page.pageInfo.hasNextPage) return;
    after = page.pageInfo.endCursor;
    if (typeof after !== 'string' || !after || cursors.has(after)) throw lookupError('invalid_cursor');
    cursors.add(after);
  }
}

function* references(text = '') {
  const pattern = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/([1-9]\d*)(?=$|[\s?#/)>\]"'`,.;|])/gi;
  if (typeof text !== 'string') return;
  for (const [, name, kind, n] of text.matchAll(pattern)) {
    const number = Number(n);
    if (!Number.isInteger(number) || number > 2147483647) continue;
    const repo = REPOS.get(name.toLowerCase());
    const type = kind.toLowerCase();
    yield {repo, type, number, url: `https://github.com/${repo ?? name.toLowerCase()}/${type}/${number}`};
  }
}

const split = repo => {
  const [owner, name] = repo.split('/');
  return {owner, name};
};

export function githubEvidenceReader({deadline = Date.now() + 90_000} = {}) {
  return async (query, variables) => {
    const timeout = Math.min(8_000, deadline - Date.now());
    if (timeout <= 0) throw lookupError('github_lookup_budget_exhausted');
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [key, value] of Object.entries(variables)) {
      if (value != null) args.push(key === 'number' ? '-F' : '-f', `${key}=${value}`);
    }
    let result;
    try {
      const {stdout} = await exec('gh', args, {timeout, maxBuffer: 12 * 1024 * 1024});
      result = JSON.parse(stdout);
    } catch (err) {
      if (err.code === 'ENOENT') throw lookupError('github_cli_unavailable');
      if (err.killed) throw lookupError('github_lookup_timeout');
      // Do not carry CLI responses, request arguments, or authentication material into the report.
      if (/\b(?:401|403|404)\b|not logged|gh auth login|Resource not accessible|Could not resolve to a Repository/i.test(err.stderr ?? '')) {
        throw lookupError('github_access_denied_or_missing');
      }
      throw lookupError('github_api_failed');
    }
    if (result.errors?.length || !result.data) throw lookupError('github_api_failed');
    return result.data;
  };
}

export function createPolicyPrLookup({readLinear, readGithub, deadline = Infinity}) {
  const cache = new Map();
  const github = (query, args) => {
    const key = JSON.stringify([query, args]);
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(() => readGithub(query, args)));
    return cache.get(key);
  };

  return async ({id, identifier}) => {
    const scope = [], unverified = [], found = new Map(), repos = new Set();
    const links = new Map();
    const addLinks = text => { for (const ref of references(text)) links.set(ref.url, ref); };
    async function check(range, read) {
      scope.push(range);
      try { await read(); }
      catch (err) { unverified.push({range, reason: err.lookupCode ?? 'lookup_failed'}); }
    }
    const outside = ref => unverified.push({range: ref.url, reason: 'repository_out_of_scope'});
    function record(pr, ref, evidence) {
      if (!pr || pr.url?.toLowerCase() !== ref.url.toLowerCase() || !['MERGED', 'OPEN', 'CLOSED'].includes(pr.state)) {
        throw lookupError('invalid_pr');
      }
      if (pr.state !== 'MERGED') return;
      if (!Number.isFinite(Date.parse(pr.mergedAt))) throw lookupError('invalid_merge_timestamp');
      if (!found.has(ref.url)) found.set(ref.url, {url: ref.url, mergedAt: pr.mergedAt, evidence: []});
      const reasons = found.get(ref.url).evidence;
      if (!reasons.includes(evidence)) reasons.push(evidence);
    }
    const bodyLinksIssue = (pr, issue) => [...references(pr?.body)].some(ref => ref.url === issue.url);
    const prDetails = async ref => (await github(DIRECT, {...split(ref.repo), number: ref.number})).repository?.pullRequest;

    await check('Linear description and attachments', async () => {
      for await (const link of pages(async after => {
        if (Date.now() >= deadline) throw lookupError('linear_lookup_budget_exhausted');
        let data;
        try { data = await readLinear(LINEAR, {id, after}); }
        catch { throw lookupError('linear_api_failed'); }
        const issue = data?.issue;
        if (issue?.identifier !== identifier || (issue.project && typeof issue.project.name !== 'string')) {
          throw lookupError('linear_ticket_unavailable');
        }
        const mapped = PROJECT_REPOS.get(issue.project?.name.trim().toLowerCase());
        if (mapped) repos.add(mapped);
        addLinks(issue.description);
        return issue.attachments;
      })) {
        if (typeof link?.url !== 'string') throw lookupError('invalid_linear_attachment');
        addLinks(link.url);
      }
    });
    for (const ref of links.values()) {
      if (ref.repo) repos.add(ref.repo);
      else outside(ref);
    }
    if (!repos.size) unverified.push({range: 'project repository', reason: 'no_mapped_or_linked_repository'});

    for (const ref of links.values()) {
      if (ref.repo && ref.type === 'pull') {
        await check(ref.url, async () => record(await prDetails(ref), ref, 'Linear links directly to PR'));
      }
    }
    // The issue's GitHub links can discover other repositories without a global search.
    const issues = [...links.values()].filter(ref => ref.repo && ref.type === 'issues');
    for (const issue of issues) {
      const args = {...split(issue.repo), number: issue.number};
      const connected = new Map(), closing = new Map(), mentioned = new Map();
      const addPr = (index, url) => {
        const ref = [...references(url)][0];
        if (!ref || ref.type !== 'pull') throw lookupError('invalid_pr_reference');
        index.set(ref.url, ref);
      };
      await check(`${issue.url} closing PRs`, async () => {
        for await (const pr of pages(async after => (await github(CLOSING, {...args, after})).repository?.issue?.closedByPullRequestsReferences)) {
          addPr(closing, pr?.url);
        }
      });
      await check(`${issue.url} PR timeline`, async () => {
        for await (const event of pages(async after => (await github(TIMELINE, {...args, after})).repository?.issue?.timelineItems)) {
          if (!event) throw lookupError('invalid_timeline_event');
          if (event.__typename === 'CrossReferencedEvent' && event.source?.url) {
            addPr(event.willCloseTarget ? closing : mentioned, event.source.url);
          }
          if (event.__typename === 'ConnectedEvent' || event.__typename === 'DisconnectedEvent') {
            const url = event.source?.url ?? event.subject?.url;
            if (url && event.__typename === 'ConnectedEvent') addPr(connected, url);
            else if (url) connected.delete([...references(url)][0]?.url);
          }
        }
      });
      for (const ref of new Map([...mentioned, ...connected, ...closing]).values()) {
        if (!ref.repo) { outside(ref); continue; }
        const explicit = closing.has(ref.url) || connected.has(ref.url);
        await check(`${ref.url} via ${issue.url}`, async () => {
          const pr = await prDetails(ref);
          if (!pr) throw lookupError('invalid_pr');
          if (explicit || bodyLinksIssue(pr, issue)) {
            repos.add(ref.repo);
            record(pr, ref, explicit ? `GitHub links PR to ${issue.url}` : `PR body links to ${issue.url}`);
          }
        });
      }
    }

    const escapedKey = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const key = new RegExp(`(?:^|[^\\w-])${escapedKey}(?![\\w-])`, 'i');
    for (const repo of repos) {
      await check(`${repo} merged PRs`, async () => {
        for await (const pr of pages(async after => (await github(LIST, {...split(repo), after})).repository?.pullRequests)) {
          const ref = [...references(pr?.url)][0];
          if (!ref || ref.repo !== repo || ref.type !== 'pull' || typeof pr.body !== 'string' || typeof pr.title !== 'string') {
            throw lookupError('invalid_pr');
          }
          if (key.test(pr.title) || key.test(pr.body)) record(pr, ref, `PR names ${identifier}`);
          if (issues.length) {
            for (const link of references(pr.body)) {
              if (link.type === 'issues' && link.repo && links.has(link.url)) {
                record(pr, ref, `PR body links to ${link.url}`);
              }
            }
          }
        }
      });
    }
    return {ticket: identifier, complete: unverified.length === 0, scope, unverified, mergedPrs: [...found.values()]};
  };
}

export async function collectDonePrEvidence(events, lookup) {
  const done = new Map(events.filter(e => e.doneTicket).map(e => [e.doneTicket.id, e.doneTicket]));
  const prEvidence = [];
  for (const ticket of done.values()) prEvidence.push(await lookup(ticket));
  return prEvidence;
}

export function formatPolicyPrEvidence(result) {
  const label = !result.complete ? '조회 불완전' : `조회 완료 · 병합 PR ${result.mergedPrs.length}건`;
  return `${result.ticket}: ${label}\n${JSON.stringify(result)}`;
}
