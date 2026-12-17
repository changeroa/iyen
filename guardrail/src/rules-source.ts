import type { Rule } from "./model.ts";

const REQUIRED = ["id", "kind", "scope", "actions", "subjects", "resources", "effect", "check", "source", "since", "severity", "stage"] as const;
const ENUMS: Record<string, string[]> = {
  kind: ["permanent", "timeboxed", "one-shot"],
  scope: ["global", "project"],
  effect: ["deny", "require-approval", "warn", "record", "prompt"],
  check: ["pre-action", "launch", "post-hoc", "ci"],
  severity: ["high", "medium", "low"],
  stage: ["record", "warn", "enforce"],
};

export function validateRule(r: any, where: string): Rule {
  for (const k of REQUIRED) if (r?.[k] === undefined || r[k] === "") throw new Error(`${where}: rule ${r?.id ?? "?"} missing ${k}`);
  for (const [k, allowed] of Object.entries(ENUMS)) if (!allowed.includes(r[k])) throw new Error(`${where}: rule ${r.id} ${k}=${r[k]} not in ${allowed.join("|")}`);
  for (const k of ["actions", "subjects", "resources"]) if (!Array.isArray(r[k]) || !r[k].length) throw new Error(`${where}: rule ${r.id} ${k} must be a non-empty list`);
  if (r.effect === "require-approval" && !r.approvers?.length) throw new Error(`${where}: rule ${r.id} require-approval needs approvers`);
  if (r.kind === "timeboxed" && !r.expires) throw new Error(`${where}: rule ${r.id} timeboxed needs expires`);
  for (const k of ["since", "expires", "stage_review"]) if (r[k] !== undefined) r[k] = String(r[k]);
  return r as Rule;
}

export function parseRuleBlocks(md: string, file: string, parseYaml: (s: string) => unknown): Rule[] {
  const rules: Rule[] = [];
  const re = /<!--\s*rule:\s*([\s\S]*?)-->/g;
  for (let m; (m = re.exec(md)); ) {
    const line = md.slice(0, m.index).split("\n").length;
    rules.push(validateRule(parseYaml(m[1].trim()), `${file}:${line}`));
  }
  const ids = new Set<string>();
  for (const r of rules) {
    if (ids.has(r.id)) throw new Error(`${file}: duplicate rule id ${r.id}`);
    ids.add(r.id);
  }
  return rules;
}
