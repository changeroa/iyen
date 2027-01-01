/** `dori cancel`: closes a lane whose work was not done, without reading its Done signals or calling it done. */
import { existsSync } from "node:fs";

import { AGENT_SESSION_KINDS } from "../../../../src/runtime/types.ts";
import { closeSession, type FlowDeps, recordCost } from "./done-flow.ts";
import { discoverWorktrees, hostRunner } from "./lane-host.ts";
import { foreignRefusal, laneProcesses, stopLeftovers } from "./lane-processes.ts";
import { LANE_KEY, type Lane, sessionOf, statusOf, withStatus } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";

export type Cancelled = { readonly cancelled: boolean; readonly lines: string[] };

export const cancelLane = async (
  deps: FlowDeps,
  lane: Lane,
  reason: string,
  successor?: string,
): Promise<Cancelled> => {
  const refused = (line: string): Cancelled => ({ cancelled: false, lines: [line] });
  if (statusOf(lane) === "closed") return refused(`REFUSED ${lane.key}: the lane is already closed`);
  if (statusOf(lane) === "verified-done")
    return refused(`REFUSED ${lane.key}: its Done signals were verified and it is being closed`);
  if (successor === lane.key) return refused(`REFUSED ${lane.key}: a lane cannot be its own successor`);
  if (successor !== undefined && !(LANE_KEY.test(successor) && (await deps.registry.read(successor))))
    return refused(`REFUSED ${lane.key}: no registered successor lane "${successor}"`);
  const refusal = await foreignRefusal(deps.run, lane, deps.registry.path(lane.key), "cancel");
  if (refusal) return refused(refusal);

  // Written before anything is closed: a watch tick or a close that read the lane earlier is then refused as stale.
  const at = iso(deps.clock);
  const cancelled = { at, reason, ...(successor === undefined ? {} : { successor }) };
  await deps.registry.write(withStatus(lane, "closed", `cancelled: ${reason}`, at, { closedAt: at, cancelled }));

  const lines = await recordCost(deps, lane);
  const cleanup: string[] = [];
  const ref = sessionOf(lane);
  if (ref) {
    const procs = await laneProcesses(runtimesOf(deps), deps.run, ref);
    if (lane.hcTerminal) await deps.registry.update(lane.key, (current) => ({ ...current, hcTerminal: undefined }));
    const closed = await closeSession(deps, ref);
    cleanup.push(closed);
    if (!closed.endsWith("not closed")) cleanup.push(await stopLeftovers(deps.run, procs));
    // As in close: a host session read between its close and now may have been resumed.
    if (AGENT_SESSION_KINDS.has(ref.runtime)) await closeSession(deps, ref);
  }
  const exists = lane.outbox ? () => true : (deps.exists ?? existsSync);
  const roots = lane.outbox ? [] : [deps.config.defaultCwd];
  for (const wt of (await discoverWorktrees(lane, hostRunner(deps, lane), roots)).filter(exists))
    cleanup.push(`worktree ${wt} kept`);
  const receipt = { note: reason, cleanup };
  await deps.registry.update(lane.key, (stored) =>
    stored.openedAt === lane.openedAt ? { ...stored, receipt } : stored,
  );
  return {
    cancelled: true,
    lines: [...lines, `CANCELLED ${lane.key} ${JSON.stringify({ ...cancelled, cleanup })}`],
  };
};
