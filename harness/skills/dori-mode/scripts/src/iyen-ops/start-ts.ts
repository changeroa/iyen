// Edits the pi-lead start.ts between two shapes:
//   - default: no compaction override; senpi defaults apply
//   - override: const COMPACT_AT = N; and settings.json gets compaction:{reserveTokens: LIMITS.contextWindow - COMPACT_AT}
// Operates on both the installed copy and the stage mirror, so a re-install from the stage will not undo the change.
import { readText, writeText } from "./io.ts";
import { START_TS_LIVE, START_TS_STAGE } from "./config.ts";

const DEFAULT_COMMENT = `/** Compaction defers to senpi defaults (reserveTokens=16384, scaled to ~40K on a 1M window
 *  via reserveScalingEnabled, soft adaptive threshold at ~80%, speculative/idle/warm-anchor/grace-band
 *  machinery around that). Earlier we set reserveTokens to ContextWindow - 200_000, which forced the
 *  hard valve at 20% and structurally disabled every softer trigger above it. */`;

const OVERRIDE_COMMENT_HEAD = `/** Every reply reads the whole conversation again, so it is summarized long before the model's limit. */`;

const DEFAULT_ATOMIC = `  await atomic(join(BASE, "agent/settings.json"), {
    retry: { enabled: false },
  });`;

const OVERRIDE_ATOMIC = `  await atomic(join(BASE, "agent/settings.json"), {
    retry: { enabled: false },
    compaction: { reserveTokens: LIMITS.contextWindow - COMPACT_AT },
  });`;

const RE_COMPACT_CONST = /const\s+COMPACT_AT\s*=\s*([\d_]+)\s*;/;

export type CompactState = { kind: "default" } | { kind: "override"; value: number };

export function detectState(text: string): CompactState {
  const m = text.match(RE_COMPACT_CONST);
  if (m && text.includes("compaction: { reserveTokens: LIMITS.contextWindow - COMPACT_AT }")) {
    return { kind: "override", value: Number(m[1]!.replace(/_/g, "")) };
  }
  return { kind: "default" };
}

function withUnderscores(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, "_");
}

export async function readState(path: string): Promise<{ text: string; state: CompactState } | null> {
  const text = await readText(path);
  if (text === null) return null;
  return { text, state: detectState(text) };
}

// Returns null when the file does not match either shape we know; the caller reports that as a manual-edit mismatch.
export function transform(text: string, target: CompactState): string | null {
  const current = detectState(text);

  if (target.kind === "default") {
    if (current.kind === "default") return text;
    const overrideBlock = `${OVERRIDE_COMMENT_HEAD}\nconst COMPACT_AT = ${withUnderscores(current.value)};`;
    if (!text.includes(overrideBlock) || !text.includes(OVERRIDE_ATOMIC)) return null;
    return text.replace(overrideBlock, DEFAULT_COMMENT).replace(OVERRIDE_ATOMIC, DEFAULT_ATOMIC);
  }

  const nextBlock = `${OVERRIDE_COMMENT_HEAD}\nconst COMPACT_AT = ${withUnderscores(target.value)};`;
  if (current.kind === "default") {
    if (!text.includes(DEFAULT_COMMENT) || !text.includes(DEFAULT_ATOMIC)) return null;
    return text.replace(DEFAULT_COMMENT, nextBlock).replace(DEFAULT_ATOMIC, OVERRIDE_ATOMIC);
  }
  const currentBlock = `${OVERRIDE_COMMENT_HEAD}\nconst COMPACT_AT = ${withUnderscores(current.value)};`;
  if (!text.includes(currentBlock)) return null;
  return text.replace(currentBlock, nextBlock);
}

export const START_PATHS = [START_TS_LIVE, START_TS_STAGE] as const;

export async function applyToBoth(
  target: CompactState,
): Promise<{ changed: string[]; skipped: string[]; failed: string[] }> {
  const changed: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const path of START_PATHS) {
    const r = await readState(path);
    if (!r) {
      failed.push(`${path}: not found`);
      continue;
    }
    if (sameState(r.state, target)) {
      skipped.push(path);
      continue;
    }
    const next = transform(r.text, target);
    if (next === null) {
      failed.push(`${path}: transform mismatch (manual edit?)`);
      continue;
    }
    await writeText(path, next);
    changed.push(path);
  }
  return { changed, skipped, failed };
}

function sameState(a: CompactState, b: CompactState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "override" && b.kind === "override") return a.value === b.value;
  return true;
}
