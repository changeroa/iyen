import {readFile, writeFile} from 'node:fs/promises';

const OVERLAP = 5 * 60_000;
const KEEP_MS = 7 * 86400_000;
const CLOSE = new Set(['Done', 'Canceled']);
const LANE_CLOSE = new Set(['verified-done', 'closed']);

async function* pages(readPage) {
  const cursors = new Set();
  let after = null;
  for (;;) {
    const {nodes, pageInfo} = await readPage(after);
    if (!Array.isArray(nodes) || typeof pageInfo?.hasNextPage !== 'boolean') throw new Error('incomplete_policy_page');
    yield nodes;
    if (!pageInfo.hasNextPage) return;
    after = pageInfo.endCursor;
    if (!after || cursors.has(after)) throw new Error('invalid_policy_cursor');
    cursors.add(after);
  }
}

// updatedAt locates candidates; their current status and completedAt/canceledAt are not a transition log.
const ISSUES = `query($after:String,$from:DateTimeOrDuration!){
  issues(first:50,after:$after,includeArchived:true,filter:{team:{key:{eq:"IYEN"}},updatedAt:{gte:$from}}){
    pageInfo{hasNextPage endCursor} nodes{id identifier title url}
  }
}`;
const HISTORY = `query($after:String,$id:String!){
  issue(id:$id){history(first:50,after:$after,orderBy:createdAt){
    pageInfo{hasNextPage endCursor} nodes{id createdAt fromStateId toStateId toState{name}}
  }}
}`;

export async function runGate({readGql, readLanes, statePath, pendingPath, now = Date.now()}) {
  const prev = await readFile(statePath, 'utf8').then(JSON.parse, e => {
    if (e.code === 'ENOENT') return {};
    throw e;
  });
  const since = prev.since === undefined ? now - 3600_000 : Date.parse(prev.since);
  if (!Number.isFinite(since)) throw new Error('invalid_policy_since');
  const floor = since - OVERLAP;
  const from = new Date(floor).toISOString();
  const keep = (entries, asDate) => Object.fromEntries(Object.entries(entries ?? {})
    .filter(([, value]) => Date.parse(asDate(value)) >= Math.min(now - KEEP_MS, floor)));
  const seen = keep(prev.seen, at => at);
  const posted = prev.posted ?? {}; // A confirmed item stays deduplicated after the event lookback expires.
  const events = [];
  function add(key, at, target, description, doneTicket) {
    if (!(at >= floor) || Object.hasOwn(seen, key)) return;
    seen[key] = new Date(now).toISOString();
    events.push({key, target, description, ...(doneTicket ? {doneTicket} : {})});
  }
  const issues = new Set();
  for await (const nodes of pages(async after => (await readGql(ISSUES, {after, from})).issues)) {
    for (const issue of nodes) {
      if (issues.has(issue.id)) continue;
      issues.add(issue.id);
      for await (const history of pages(async after => (await readGql(HISTORY, {after, id: issue.id})).issue.history)) {
        for (const h of history) {
          const status = h.toState?.name;
          if (!h.fromStateId || !h.toStateId || h.fromStateId === h.toStateId || !CLOSE.has(status)) continue;
          // Legacy ticket keys recorded scan time, not which history entry was handled.
          add(`linear:${h.id}`, Date.parse(h.createdAt), issue.identifier, `티켓 ${issue.identifier} [${status}] ${issue.title} ${issue.url}`,
            status === 'Done' ? {id: issue.id, identifier: issue.identifier} : undefined);
        }
      }
    }
  }
  for (const lane of await readLanes()) {
    let previous;
    for (const [index, h] of (lane.history ?? []).entries()) {
      const at = Date.parse(h.at);
      if (LANE_CLOSE.has(h.status) && h.status !== previous) {
        // The append-only history index distinguishes same-time entries.
        // A legacy timestamp key cannot identify the handled entry; replay rather than drop one.
        add(`lane:${lane.key}:${lane.openedAt}:${index}:${at}`, at, lane.key,
          `레인 ${lane.key} [${h.status}] (${lane.title ?? ''}) 스레드 ${lane.thread ?? '-'} 브리프 ${lane.brief ?? '-'}`);
      }
      if (h.status) previous = h.status;
    }
  }
  await writeFile(pendingPath, JSON.stringify({since: new Date(Math.max(now, since)).toISOString(), seen, posted}) + '\n');
  return events;
}
