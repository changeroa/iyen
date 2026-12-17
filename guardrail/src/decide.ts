import type { Decision, Request, Result, Rule } from "./model.ts";
import { findApproval } from "./approvals.ts";
import { inChannel } from "./principals.ts";
import { matchAction, matchResource, matchSubject } from "./select.ts";

const RANK: Record<Decision, number> = { allow: 0, warn: 1, "require-approval": 2, deny: 3 };
const strictest = (ds: Decision[]): Decision => ds.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "allow" as Decision);

export function activeRules(rules: Rule[], now: string): Rule[] {
  const live = rules.filter((r) => r.since <= now && (!r.expires || now < r.expires));
  const superseded = new Set(live.flatMap((r) => r.supersedes ?? []));
  return live.filter((r) => !superseded.has(r.id));
}

function lower(intended: Decision, stage: Rule["stage"]): Decision {
  if (stage === "enforce") return intended;
  if (stage === "warn") return intended === "allow" ? "allow" : "warn";
  return "allow";
}

export function decide(rules: Rule[], req: Request): Result {
  const { action, resource, context } = req;
  const subject = inChannel(req.subject, context.channel);
  const now = context.now;
  const hits = activeRules(rules, now).filter((r) => matchAction(r.actions, action) && matchSubject(r.subjects, subject, context.channel) && matchResource(r.resources, resource));

  const intended: Decision[] = [];
  const applied: Decision[] = [];
  const out: Result = { effect: "allow", intended: "allow", rules: [], recorded: [], prompts: [], message: "" };
  const reasons: string[] = [];

  for (const r of hits) {
    if (r.effect === "prompt") { out.prompts.push(r.id); continue; }
    let d: Decision = r.effect === "deny" ? "deny" : r.effect === "require-approval" ? "require-approval" : r.effect === "warn" ? "warn" : "allow";
    if (d === "require-approval") {
      const a = findApproval(context.approvals ?? [], action, resource, now, r.approvers);
      if (a) { out.approval = a.id; d = "allow"; }
    }
    if (r.effect === "record" || d !== "allow") out.rules.push(r.id);
    const eff = lower(d, r.stage);
    if (eff !== d) out.recorded.push(r.id);
    intended.push(d);
    applied.push(eff);
    if (d !== "allow") reasons.push(`${r.id} (${r.stage}): ${r.message ?? r.source}`);
  }
  out.intended = strictest(intended);
  out.effect = strictest(applied);
  out.message = reasons.length
    ? `${out.effect}${out.effect !== out.intended ? ` (would ${out.intended})` : ""} — ${reasons.join("; ")}`
    : out.approval ? `allow — approval ${out.approval}` : "allow";
  return out;
}
