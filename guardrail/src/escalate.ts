import type { Rule, Stage, Violation } from "./model.ts";

export interface Proposal {
  rule: string;
  count: number;
  from: Stage;
  to: Stage | "brief-first";
  violations: Violation[];
}

const NEXT: Record<Stage, Stage | undefined> = { record: "warn", warn: "enforce", enforce: undefined };

export function escalations(rules: Rule[], violations: Violation[], threshold = 3): Proposal[] {
  const out: Proposal[] = [];
  for (const r of rules) {
    const vs = violations.filter((v) => v.rule === r.id && !v.false_positive);
    if (vs.length < threshold) continue;
    const machineCheckable = r.effect !== "prompt" && r.check !== "post-hoc";
    const to = machineCheckable ? NEXT[r.stage] : "brief-first";
    if (to) out.push({ rule: r.id, count: vs.length, from: r.stage, to, violations: vs });
  }
  return out;
}
