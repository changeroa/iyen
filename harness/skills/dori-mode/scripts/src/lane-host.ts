/** The machine a lane's files are on, and what git says there. */
import { existsSync } from "node:fs";

import { HUB_LIMIT_MS } from "../../../../src/runtime/hc/index.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";

const HOST_TIMEOUT_MS = 60_000;
/** Runs a program where the lane's files are: on its machine through the hub, or here. */
export const hostRunner = (deps: FlowDeps, lane: Lane): Runner => {
  const { outbox } = lane;
  if (!outbox) return deps.run;
  const prefix = [outbox.hc, "exec", ...(outbox.on ? ["--on", outbox.on] : []), "--"];
  return (argv, opts) => deps.run([...prefix, ...argv], { timeoutMs: HOST_TIMEOUT_MS, ...opts });
};

/** Whether the machine of a lane with an outbox can be asked right now; any other lane's files are here. */
export const hostAnswers = async (deps: FlowDeps, lane: Lane): Promise<boolean> =>
  !lane.outbox || (await hostRunner(deps, lane)(["true"], { timeoutMs: HUB_LIMIT_MS })).code === 0;

/** The worktrees named after the lane; `run` may see a call fail, which reads as no worktree here. */
export const discoverWorktrees = async (
  lane: Lane,
  run: Runner,
  extraRoots: readonly string[] = [],
): Promise<string[]> => {
  const found = new Set<string>(lane.worktrees ?? []);
  const ours = (name: string) => name === lane.key || name.startsWith(`${lane.key}-`);
  for (const root of new Set([lane.cwd ?? "", ...extraRoots].filter(Boolean))) {
    const r = await run(["git", "-C", root, "worktree", "list", "--porcelain"]);
    if (r.code !== 0) continue;
    let path = "";
    for (const line of r.out.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (
        line.startsWith("branch ") &&
        path !== root &&
        (ours(line.split("/").pop() ?? "") || ours(path.split("/").pop() ?? ""))
      )
        found.add(path);
    }
  }
  return [...found];
};

export const unpushedWork = async (deps: FlowDeps, lane: Lane): Promise<string[]> => {
  const run = hostRunner(deps, lane);
  const exists = lane.outbox ? () => true : (deps.exists ?? existsSync);
  const reasons: string[] = [];
  // Through the hub any code but git's own 128 is a failed call, not "no checkout" or "no worktree".
  const failed = (code: number): boolean => lane.outbox !== undefined && ![0, 128].includes(code);
  let unlisted = false;
  const list: Runner = async (argv, opts) => {
    const r = await run(argv, opts);
    unlisted ||= failed(r.code);
    return r;
  };
  // A lane that works directly in its cwd has no worktree of its own, and discoverWorktrees only
  // returns worktrees named after the lane key — so that lane used to be checked nowhere and its
  // uncommitted changes passed the close. When the lane does have its own worktree its work is
  // there, and cwd holds the human's checkout, which the lane must not be blocked on.
  const owned = await discoverWorktrees(lane, list, lane.outbox ? [] : [deps.config.defaultCwd]);
  if (unlisted) return [`unpushed work in ${lane.cwd ?? deps.config.defaultCwd} (git worktrees unreadable)`];
  const roots = owned.length ? owned : [lane.cwd ?? deps.config.defaultCwd];
  for (const wt of roots) {
    if (!exists(wt)) continue;
    // A fallback cwd that is not a git checkout has nothing to push; it must not be reported as unreadable
    // git state, which would hide the real objection underneath it. A worktree the lane owns is always
    // checked: if its git state cannot be read, that blocks the close (#42).
    if (!owned.length) {
      const inside = await run(["git", "-C", wt, "rev-parse", "--is-inside-work-tree"]);
      if (failed(inside.code)) {
        reasons.push(`unpushed work in ${wt} (git state unreadable)`);
        continue;
      }
      if (inside.code !== 0 || inside.out.trim() !== "true") continue;
    }
    const dirty = await run(["git", "-C", wt, "status", "--porcelain", "--untracked-files=no"]);
    const ahead = await run(["git", "-C", wt, "rev-list", "--count", "HEAD", "--not", "--remotes"]);
    if (dirty.code !== 0 || ahead.code !== 0) reasons.push(`unpushed work in ${wt} (git state unreadable)`);
    else if (dirty.out.trim() || Number(ahead.out.trim()) > 0) reasons.push(`unpushed work in ${wt}`);
  }
  return reasons;
};
