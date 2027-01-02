#!/usr/bin/env node
// guardrail gate --subject ID [--channel SLACK_CHANNEL_ID] [--repo O/N] -- CMD ARGS...   exit 0 = run, 3 = blocked
// guardrail approve --action A --resource SEL --approver owner|<id in guardrail/principals.json> --permalink URL --expires ISO [--one-shot]
// guardrail escalations [--threshold 3]
// guardrail decide < request.json
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { Approval, Request, Violation } from "./model.ts";
import { appendJsonl, blocking, explain, gate, loadRules, readJsonl, stateDir } from "./gate.ts";
import { ISSUER, approvalProblem, slackAuthor } from "./approvals.ts";
import { decide } from "./decide.ts";
import { escalations } from "./escalate.ts";
import { principal } from "./principals.ts";

const [cmd, ...rest] = process.argv.slice(2);
const dash = rest.indexOf("--");
const own = dash >= 0 ? rest.slice(0, dash) : rest;
const { values: v } = parseArgs({
  args: own, options: {
    subject: { type: "string" }, channel: { type: "string" }, repo: { type: "string" }, action: { type: "string" }, resource: { type: "string" },
    approver: { type: "string" }, permalink: { type: "string" }, expires: { type: "string" }, "one-shot": { type: "boolean" },
    threshold: { type: "string" },
  },
});

if (cmd === "gate") {
  const argv = rest.slice(dash + 1);
  const verdicts = gate({ subject: principal(v.subject ?? process.env.GUARDRAIL_SUBJECT ?? "iyen"), argv, repo: v.repo, cwd: process.cwd(), channel: v.channel ?? process.env.GUARDRAIL_CHANNEL });
  const msg = explain(verdicts);
  if (msg) console.error(msg);
  if (process.env.GUARDRAIL_DRY_RUN) console.log(JSON.stringify(verdicts.map((x) => ({ action: x.action, resource: x.resource.id, ...x.result }))));
  process.exit(blocking(verdicts).length ? 3 : 0);
} else if (cmd === "approve") {
  if (!v.action || !v.resource || !v.approver || !v.permalink || !v.expires) {
    console.error("approve: --action --resource --approver --permalink --expires are required");
    process.exit(2);
  }
  const tokenFile = process.env.GUARDRAIL_SLACK_TOKEN_FILE || path.join(process.env.HOME ?? ".", fs.existsSync(path.join(process.env.HOME ?? ".", ".iyen/.home")) ? ".iyen" : ".dori", "slack-user.token");
  const author = await slackAuthor(v.permalink, fs.readFileSync(tokenFile, "utf8").trim(), fetch);
  const now = new Date().toISOString();
  const rec: Approval = {
    id: `ap-${Date.now().toString(36)}`, action: v.action, resource: v.resource, approver: v.approver, permalink: v.permalink,
    issued_by: ISSUER, issued_at: now, expires_at: new Date(v.expires).toISOString(), one_shot: Boolean(v["one-shot"]),
    verified_author: author ?? undefined,
  };
  const problem = approvalProblem(rec, now);
  if (problem) { console.error(`approve: refused — ${problem}`); process.exit(2); }
  appendJsonl(path.join(stateDir(), "approvals.jsonl"), rec);
  console.log(JSON.stringify(rec));
} else if (cmd === "escalations") {
  const vs = readJsonl<Violation>(path.join(stateDir(), "violations.jsonl"));
  console.log(JSON.stringify(escalations(loadRules(), vs, Number(v.threshold ?? 3)), null, 2));
} else if (cmd === "decide") {
  const req = JSON.parse(fs.readFileSync(0, "utf8")) as Request;
  console.log(JSON.stringify(decide(loadRules(), req)));
} else {
  console.error("usage: guardrail gate|approve|escalations|decide");
  process.exit(2);
}
