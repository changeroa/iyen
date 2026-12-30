import { noteLane } from "../../../../../runtime/work/hooks.mjs";
import { fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import { Reports } from "./reports.ts";
import { iso } from "./run.ts";

/** bin/show-lanes divides this time between its steps. */
const HOOK_TIMEOUT_MS = 180_000;

/** Registers a lane whose session exists and shows it to the owner. Returns a note for the startup line, or "". */
export const recordLaunch = async (deps: FlowDeps, lane: Lane, pane: string): Promise<string> => {
  await deps.registry.write(lane);
  // The launch is an activity record, not a report: it starts the journal (so the screen is watched for a stall) but is
  // never posted to the thread as if the agent had reported.
  new Reports(deps.config.stateDir).append({
    type: "activity",
    key: lane.key,
    at: iso(deps.clock),
    state: "running",
    text: `lane launched in ${pane}`,
  });
  await noteLane(lane);
  const hook = deps.config.hooks.laneLaunched;
  if (!hook) return "";
  // The agent starts after this, so a hook that hangs must not hold the lane.
  const r = await deps.run(fill(hook, { key: lane.key, terminal: pane, thread: lane.thread }), {
    timeoutMs: HOOK_TIMEOUT_MS,
  });
  return r.code === 0 ? "" : ` (laneLaunched hook failed: ${(r.err || r.out).slice(0, 160)})`;
};
