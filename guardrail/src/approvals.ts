import type { Approval, Level, Resource } from "./model.ts";
import { inChannel, principal } from "./principals.ts";
import { matchResource } from "./select.ts";

const PERMALINK = /^https:\/\/iyen\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?thread_ts=(\d+\.\d+)(?:&cid=[A-Z0-9]+)?)?$/;
export const ISSUER = "iyen";
// Records written before the rename stay valid until they expire (IYEN-307); removed once every machine has changed.
const FORMER_ISSUER = "iyeon";
const DEFAULT_APPROVERS: Level[] = ["owner", "owner-equivalent"];

export function parsePermalink(url: string): { channel: string; ts: string; thread?: string } | null {
  const m = PERMALINK.exec(url ?? "");
  return m ? { channel: m[1], ts: `${m[2]}.${m[3]}`, thread: m[4] } : null;
}

export function approvalProblem(a: Approval, now: string, approvers: Level[] = DEFAULT_APPROVERS): string | null {
  if (!a.permalink) return "missing permalink";
  const link = parsePermalink(a.permalink);
  if (!link) return "permalink is not an iyen.slack.com message link";
  if (a.issued_by !== ISSUER && a.issued_by !== FORMER_ISSUER) return `issued by ${a.issued_by}, only ${ISSUER} issues approvals`;
  // The approver counts at their level in the channel the approval message was posted in.
  const who = inChannel(principal(a.approver), link.channel);
  if (!approvers.includes(who.level)) return `${a.approver} cannot approve (${who.level} in ${link.channel})`;
  if (!a.verified_author || !who.slack?.includes(a.verified_author)) return "permalink author was not verified as the approver";
  if (!(a.issued_at <= now)) return "issued in the future";
  if (!a.expires_at || !(now < a.expires_at)) return "expired";
  if (a.one_shot && a.used_at) return "one-shot approval already used";
  return null;
}

export function findApproval(list: Approval[], action: string, resource: Resource, now: string, approvers?: Level[]): Approval | undefined {
  return list.find((a) => a.action === action && matchResource([a.resource], resource) && approvalProblem(a, now, approvers) === null);
}

// Approvals are append-only: a later line with the same id and used_at marks a one-shot record as consumed.
export function foldApprovals(lines: Approval[]): Approval[] {
  const byId = new Map<string, Approval>();
  for (const a of lines) byId.set(a.id, { ...byId.get(a.id), ...a });
  return [...byId.values()];
}

type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ json(): Promise<any> }>;

export async function slackAuthor(permalink: string, token: string, fetcher: Fetch): Promise<string | null> {
  const p = parsePermalink(permalink);
  if (!p) return null;
  const headers = { Authorization: `Bearer ${token}` };
  const q = p.thread
    ? `conversations.replies?channel=${p.channel}&ts=${p.thread}&latest=${p.ts}&oldest=${p.ts}&inclusive=true&limit=1`
    : `conversations.history?channel=${p.channel}&latest=${p.ts}&oldest=${p.ts}&inclusive=true&limit=1`;
  const j = await (await fetcher(`https://slack.com/api/${q}`, { headers })).json();
  if (!j.ok) throw new Error(`slack ${j.error}`);
  return j.messages?.find((m: any) => m.ts === p.ts)?.user ?? null;
}
