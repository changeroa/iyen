import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Approval, Principal, Result, Rule, Violation } from "./model.ts";
import { classifyArgv, classifyShell, type Classified } from "./classify.ts";
import { decide } from "./decide.ts";
import { foldApprovals } from "./approvals.ts";
import { privateFile, warn } from "../../runtime/aspects/personal.mjs";
import { validateRule } from "./rules-source.ts";

export const RULES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "rules.json");

export function stateDir(): string {
  return process.env.GUARDRAIL_STATE || path.join(process.env.HOME ?? ".", ".guardrail");
}

export function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
}

export function appendJsonl(file: string, row: object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
}

const readRules = (file: string): Rule[] => JSON.parse(fs.readFileSync(file, "utf8")).rules as Rule[];

// GUARDRAIL_RULES, else the private layer's guardrail/rules.json, else the rules of this repository. Those exempt no one
// but the owner, so a private file that is missing or broken never lets more through.
export function loadRules(file = process.env.GUARDRAIL_RULES): Rule[] {
  if (file) return readRules(file);
  const own = privateFile("guardrail/rules.json");
  if (own) {
    try {
      const rules = readRules(own).map((rule) => validateRule(rule, own));
      if (rules.length) return rules;
      warn(`${own} has no rules; using the rules of this repository`);
    } catch (error) {
      warn(`${own} cannot be used (${(error as Error).message}); using the rules of this repository`);
    }
  }
  return readRules(RULES_FILE);
}

// GitHub "owner/name" of the git checkout at dir, or undefined outside one.
export function repoAt(dir: string): string | undefined {
  try {
    const url = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return url.replace(/^(git@github\.com:|https:\/\/github\.com\/)/, "").replace(/\.git$/, "") || undefined;
  } catch {
    return undefined;
  }
}

// The same command logged for the same rule within this window is one record (hooks can fire twice per call).
const DEDUPE_MS = 60_000;
function recentlyLogged(file: string, row: Violation): boolean {
  if (row.resource === "unknown") return false;
  const since = Date.parse(row.at) - DEDUPE_MS;
  return readJsonl<Violation>(file).slice(-50).some((v) =>
    v.rule === row.rule && v.subject === row.subject && v.resource === row.resource && v.command === row.command && Date.parse(v.at) >= since);
}

export interface Verdict extends Classified {
  result: Result;
}

export interface GateOptions {
  subject: Principal;
  channel?: string;
  argv?: string[];
  shell?: string;
  repo?: string;
  // Working directory of the command; resolves the repo when repo is not given and follows `cd` in shell text.
  cwd?: string;
  now?: string;
  rules?: Rule[];
  state?: string;
}

// Decides every guarded action in a command, logs non-allow intents and consumes one-shot approvals.
export function gate(o: GateOptions): Verdict[] {
  const dir = o.state ?? stateDir();
  const now = o.now ?? new Date().toISOString();
  const repo = o.repo ?? (o.cwd ? repoAt(o.cwd) : undefined);
  const found = o.argv ? classifyArgv(o.argv, repo) : classifyShell(o.shell ?? "", repo, o.cwd, repoAt);
  if (!found.length) return [];
  const rules = o.rules ?? loadRules();
  const approvals = foldApprovals(readJsonl<Approval>(path.join(dir, "approvals.jsonl")));
  const verdicts = found.map((c) => ({ ...c, result: decide(rules, { subject: o.subject, action: c.action, resource: c.resource, context: { now, approvals, channel: o.channel } }) }));
  for (const v of verdicts) {
    for (const rule of v.result.rules) {
      const row: Violation = {
          rule, subject: o.subject.id, action: v.action, resource: v.resource.id, at: now,
          intended: v.result.intended, applied: v.result.effect, origin: "auto", command: v.command.slice(0, 300),
        };
      if (o.cwd && v.resource.id === "unknown") row.cwd = o.cwd;
      const file = path.join(dir, "violations.jsonl");
      if (!recentlyLogged(file, row)) appendJsonl(file, row);
    }
    const used = approvals.find((a) => a.id === v.result.approval);
    if (used?.one_shot && v.result.effect !== "deny") appendJsonl(path.join(dir, "approvals.jsonl"), { id: used.id, used_at: now });
  }
  return verdicts;
}

export function blocking(vs: Verdict[]): Verdict[] {
  return vs.filter((v) => v.result.effect === "deny" || v.result.effect === "require-approval");
}

export function explain(vs: Verdict[]): string {
  return vs
    .filter((v) => v.result.effect !== "allow" || v.result.intended !== "allow")
    .map((v) => {
      const head = `guardrail: ${v.action} ${v.resource.id} → ${v.result.message}`;
      return v.result.effect === "require-approval"
        ? `${head}\n  소유자(또는 규칙이 정한 승인자) 승인이 필요합니다. Slack 스레드에서 결정을 요청하고, 이연이가 \`guardrail approve\`로 그 메시지 링크를 기록한 뒤 다시 실행하세요.`
        : head;
    })
    .join("\n");
}
