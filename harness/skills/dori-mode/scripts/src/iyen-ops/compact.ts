import { applyToBoth, readState, START_PATHS, type CompactState } from "./start-ts.ts";

export const name = "compact";
export const summary = "Read/change the compaction override (get | set <n> | unset)";

function fmtState(s: CompactState): string {
  return s.kind === "default"
    ? "senpi default (no override)"
    : `override COMPACT_AT=${s.value} → hard valve at contextWindow − ${s.value}`;
}

async function cmdGet(): Promise<number> {
  for (const path of START_PATHS) {
    const r = await readState(path);
    const label = path.includes("backups") ? "stage" : "live ";
    if (!r) {
      console.log(`${label}  ${path}: (missing)`);
      continue;
    }
    console.log(`${label}  ${fmtState(r.state)}  (${path})`);
  }
  return 0;
}

async function apply(target: CompactState): Promise<number> {
  const result = await applyToBoth(target);
  for (const p of result.changed) console.log(`changed ${p}`);
  for (const p of result.skipped) console.log(`skipped ${p} (already in target state)`);
  for (const p of result.failed) console.error(`failed  ${p}`);
  if (result.failed.length > 0) return 1;
  if (result.changed.length > 0) {
    console.log("\nFiles edited. To apply, run:  iyen lead restart");
  }
  return 0;
}

export async function run(args: string[]): Promise<number> {
  const action = args[0] ?? "get";
  if (action === "get") return cmdGet();
  if (action === "unset") return apply({ kind: "default" });
  if (action === "set") {
    const raw = args[1];
    if (!raw) {
      console.error("iyen compact set <positive integer, e.g. 500000 or 500_000>");
      return 2;
    }
    const n = Number(raw.replace(/_/g, ""));
    if (!Number.isSafeInteger(n) || n <= 0) {
      console.error(`invalid number: ${raw}`);
      return 2;
    }
    return apply({ kind: "override", value: n });
  }
  console.error("iyen compact <get | set <n> | unset>");
  return 2;
}
