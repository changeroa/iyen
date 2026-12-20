import {isWaiting, readGql} from './linear-decisions.mjs';
import {holdDeadline, threadOf} from './stall-sweep.mjs';

const ACTIVE = new Set(['To Do', 'In Progress', 'In Review']);
// An open ticket alone does not make an informational reply a handoff. Require explicit next work.
const NEXT_WORK = /(?:^|[\s.!?])(?:다음\s+(?:작업|검수|단계|조치)|남은\s+(?:작업|검수|단계|조치))\s*(?:은|는|이|가|:)/u;
const PARKED = /할 일\s*:\s*없음|(?:^|[\s/])종료\s*$|(?:보류|대기)(?:합니다|합니다\.|\s*중|하고|로\s*유지)/u;

export function unresolvedHandoff({key, messages, turns, runningKeys, nowMs, users, owners}) {
 if (runningKeys.has(key)) return null;
 const reply = messages.at(-1);
 if (!reply || +reply.ts * 1000 > nowMs) return null;
 const text = reply.text ?? '';
 if (!NEXT_WORK.test(text) || PARKED.test(text)) return null;
 if ([...text.matchAll(/<@([A-Z0-9]+)>/g)].some(([, id]) => owners.has(id))) return null;
 const replyAt = +reply.ts * 1000;
 const turn = turns.filter(t => t.key === key && t.endedAt <= nowMs)
  .reduce((latest, t) => !latest || t.endedAt > latest.endedAt ? t : latest, null);
 // The turn log has no reply ID. Bound the match by the latest turn's start/end and author.
 if (turn?.outcome !== 'replied' || !reply.user || users[turn.role] !== reply.user ||
     !(replyAt >= (turn.startedAt ?? turn.receivedAt) && replyAt <= turn.endedAt)) return null;
 return {role: turn.role, ts: reply.ts};
}

export async function loadOpenIssues(read = readGql) {
 const issues = [];
 let after = null;
 do {
  const {issues: page} = await read(`query($after:String){issues(first:100,after:$after,filter:{team:{key:{eq:"IYEN"}},state:{type:{nin:["completed","canceled"]}}}){pageInfo{hasNextPage endCursor} nodes{identifier state{name} labels{nodes{id}} attachments{nodes{url}} description}}}`, {after});
  issues.push(...page.nodes);
  if (!page.pageInfo.hasNextPage) return issues;
  if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after) throw new Error('linear_lookup_incomplete:handoff');
  after = page.pageInfo.endCursor;
 } while (after);
}

export async function reportHandoffs(candidates, nowMs, say, loadIssues = loadOpenIssues) {
 if (!candidates.size) return;
 const issues = await loadIssues();
 for (const issue of issues) {
  if (!ACTIVE.has(issue.state?.name) || isWaiting(issue)) continue;
  const deadline = holdDeadline(issue.description);
  if (deadline !== null && nowMs < deadline) continue;
  const thread = threadOf(issue);
  if (!thread) continue;
  const key = `${thread.channel}/${thread.ts}`;
  const hit = candidates.get(key);
  if (hit) say(`H${key}/${hit.ts}`, `MENTION_MISSING_HANDOFF ${hit.role} ${key} ${hit.ts} ${issue.identifier} 다음 작업에 인계 멘션 없음`);
 }
}
