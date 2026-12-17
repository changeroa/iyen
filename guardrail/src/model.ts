// Data model of the rules/violations guardrail (design.md §5). Shaped like Cedar: principal, action, resource, context.

// guest-worker: a non-owner human in a channel where guests may request work. guest: any other unknown human.
export type Level = "owner" | "owner-equivalent" | "trusted" | "guest-worker" | "guest" | "agent";
export type PrincipalKind = "human" | "lead" | "lane" | "role-bot";

export interface Principal {
  id: string;
  kind: PrincipalKind;
  level: Level;
  role?: string;
  slack?: string[];
  // Level by Slack channel id. A channel not listed here uses `level`; channels only override, they never stack.
  channels?: Record<string, Level>;
}

export interface Resource {
  type: string; // repo | branch | cloud | billing | data | pane | config | ticket | slack | ...
  id: string;
  project?: string;
  attrs?: Record<string, string | boolean>;
}

// What a rule does when it matches. "record" and "prompt" never change the outcome.
export type Effect = "deny" | "require-approval" | "warn" | "record" | "prompt";
// How strongly a rule is enforced today (decision 4): record → warn → enforce.
export type Stage = "record" | "warn" | "enforce";
export type Decision = "allow" | "warn" | "require-approval" | "deny";

export interface Rule {
  id: string;
  kind: "permanent" | "timeboxed" | "one-shot";
  scope: "global" | "project";
  actions: string[]; // exact names or prefix wildcards ("repo.*")
  subjects: string[]; // selectors (any positive matches, no negative matches; "&" joins parts, each part may start with "!"): *, id:x, kind:x, role:x, level:x, channel:x
  resources: string[]; // selectors, "!" negates, "&" joins: *, type:x, id:x, project:x, repo:o/n, attr:k
  effect: Effect;
  approvers?: Level[];
  check: "pre-action" | "launch" | "post-hoc" | "ci";
  source: string; // Slack event id or permalink plus the owner's words
  since: string;
  expires?: string;
  supersedes?: string[];
  severity: "high" | "medium" | "low";
  stage: Stage;
  stage_review?: string;
  message?: string;
}

// Written only by Iyeon through `guardrail approve`, after the permalink author is checked against Slack.
export interface Approval {
  id: string;
  action: string;
  resource: string; // resource selector, e.g. "repo:IYENTeam/skillar" or "*"
  approver: string; // principal id
  permalink: string;
  issued_by: string;
  issued_at: string;
  expires_at: string;
  one_shot: boolean;
  verified_author?: string; // Slack user id returned by the API for the permalink
  used_at?: string;
}

export interface Violation {
  rule: string;
  subject: string;
  action: string;
  resource: string;
  at: string;
  intended: Decision;
  applied: Decision;
  origin: "auto" | "owner-flagged" | "self-reported";
  flagged_by?: string;
  link?: string;
  command?: string;
  cwd?: string; // set when the repo could not be resolved, so the record can still be traced
  false_positive?: boolean;
}

// Phase 2 (overdue directives) uses this; the shape is fixed now so the schema does not change later.
export interface Obligation {
  id: string;
  owner: string;
  directive: string; // permalink of the owner's instruction
  action: string;
  due: string;
  status: "open" | "done" | "cancelled";
}

export interface Request {
  subject: Principal;
  action: string;
  resource: Resource;
  context: {
    now: string;
    // Slack channel id (C…, G…, D… for DMs) the request came from. Absent or unknown → the principal's global level.
    channel?: string;
    approvals?: Approval[];
    // Anything an agent asserts about approval. Deliberately ignored by decide().
    claimedApproval?: unknown;
  };
}

export interface Result {
  effect: Decision; // what the enforcement point does now
  intended: Decision; // what it would do with every rule at "enforce"
  rules: string[]; // rules that produced a non-allow intended outcome
  recorded: string[]; // rules whose outcome was lowered by their stage
  prompts: string[]; // prompt-only rules that apply (for brief injection)
  approval?: string; // approval id that turned require-approval into allow
  message: string;
}
