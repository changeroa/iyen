import {isWaiting, readGql} from './linear-decisions.mjs';
import {holdDeadline, threadOf} from './ticket-thread.mjs';
import {withoutSessionLine} from './bot-overdue-eta.mjs';

const ACTIVE = new Set(['To Do', 'In Progress', 'In Review']);
// An open ticket alone does not make an informational reply a handoff. Require explicit next work.
const NEXT_WORK = /(?:^|[\s.!?])(?:다음\s+(?:작업|검수|단계|조치)|남은\s+(?:작업|검수|단계|조치))\s*(?:은|는|이|가|:)/u;
// The transition notice is a separate Slack line, sometimes appended to the plan result.
const READY_NOTICE = /^(IYEN-\d+) Ready <https:\/\/linear\.app\/iyen-team\/issue\/\1(?:\/[^\s>|]+)?(?:\|[^>\n]+)?>[\t ]*$/m;
const PARKED = /할 일\s*:\s*없음|(?:^|[\s/])종료\s*$|(?:보류|대기)(?:합니다|합니다\.|\s*중|하고|로\s*유지)/u;

function handoffEvidence(reply, role, nowMs, owners) {
 if (!reply || !(+reply.ts * 1000 <= nowMs)) return null;
 const text = withoutSessionLine(reply.text ?? '');
 if (PARKED.test(text) || [...text.matchAll(/<@([A-Z0-9]+)>/g)].some(([, id]) => owners.has(id))) return null;
 const readyIssue = role === 'plan' ? READY_NOTICE.exec(text)?.[1] : null;
 if (readyIssue) return {readyIssue};
 return NEXT_WORK.test(text) ? {} : null;
}

export function unresolvedHandoff({key, messages, turns, nowMs, users, owners}) {
 const reply = messages.at(-1);
 if (!reply) return null;
 const replyAt = +reply.ts * 1000;
 const turn = turns.filter(t => t.key === key && t.endedAt <= nowMs)
  .reduce((latest, t) => !latest || t.endedAt > latest.endedAt ? t : latest, null);
 // The turn log has no reply ID. Bound the match by the latest turn's start/end and author.
 if (!turn || !reply.user || users[turn.role] !== reply.user ||
     !(replyAt >= (turn.startedAt ?? turn.receivedAt) && replyAt <= turn.endedAt)) return null;
 const evidence = handoffEvidence(reply, turn.role, nowMs, owners);
 if (!evidence || !(turn.outcome === 'replied' || (turn.outcome === 'silent' && evidence.readyIssue))) return null;
 return {role: turn.role, ts: reply.ts, endedAt: turn.endedAt, ...evidence};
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

export async function reportHandoffs({candidates, held, nowMs, say, recheck, loadIssues = loadOpenIssues}) {
 if (!candidates.size && !Object.keys(held).length) return held;
 const issues = await loadIssues();
 const nextHeld = {};
 for (const issue of issues) {
  const ready = issue.state?.name === 'Ready';
  if ((!ready && !ACTIVE.has(issue.state?.name)) || isWaiting(issue)) continue;
  const deadline = holdDeadline(issue.description);
  const thread = threadOf(issue);
  if (!thread) continue;
  const key = `${thread.channel}/${thread.ts}`;
  const saved = held[issue.identifier];
  const matches = hit => hit && (hit.readyIssue ? ready && hit.readyIssue === issue.identifier : !ready);
  const pending = saved?.key === key && matches(saved) ? saved : null;
  let hit = candidates.get(key);
  if (!matches(hit)) hit = null;
  if (deadline !== null && nowMs < deadline) {
   if (hit || pending) nextHeld[issue.identifier] = hit ? {key, ...hit} : pending;
   continue;
  }
  if (!hit && pending) {
   const verdict = await recheck(key, pending);
   if (verdict === 'retry') nextHeld[issue.identifier] = pending;
   if (verdict === 'alert') hit = pending;
  }
  if (hit) say(`H${key}/${hit.ts}`, `MENTION_MISSING_HANDOFF ${hit.role} ${key} ${hit.ts} ${issue.identifier} 다음 작업에 인계 멘션 없음`);
 }
 return nextHeld;
}

export async function recheckHeldHandoff({key, pending, turns, readReplies, nowMs, users, owners}) {
 if (turns.some(t => t.endedAt > pending.endedAt && t.endedAt <= nowMs)) return 'discard';
 const thread = await readReplies(key);
 if (thread.has_more || thread.response_metadata?.next_cursor || !thread.messages?.length) return 'retry';
 // The persisted turn match is only valid while that same reply is still last.
 const reply = thread.messages.at(-1);
 const evidence = handoffEvidence(reply, pending.role, nowMs, owners);
 return reply.ts === pending.ts && reply.user === users[pending.role] && evidence && evidence.readyIssue === pending.readyIssue
  ? 'alert' : 'discard';
}
