import { formatRef, type SessionInfo } from "../../../../src/runtime/types.ts";
import type { RemoteState } from "./remote-lanes.ts";
import { type Lane, sessionOf, statusOf } from "./registry.ts";

export type PaneState = "live" | "vanished" | "unassigned" | "unchecked";

/**
 * Each lane against the live sessions (live, vanished or never assigned), and the live sessions no open lane owns. The
 * list holds no terminal of another machine; for those lanes `remote` is what the hub said, or that it could not be asked.
 */
export const reconcilePanes = (
  lanes: readonly Lane[],
  sessions: readonly SessionInfo[],
  remote: ReadonlyMap<string, RemoteState> = new Map(),
): { lanes: { key: string; status: string; pane: string | null; paneState: PaneState }[]; unregistered: string[] } => {
  const live = new Set(sessions.map((s) => formatRef(s.ref)));
  const refOf = (lane: Lane) => sessionOf(lane);
  const stateOf = (lane: Lane): PaneState => {
    const ref = refOf(lane);
    if (!ref) return "unassigned";
    const far = remote.get(lane.key);
    if (typeof far === "object") return "unchecked";
    return far === "live" || live.has(formatRef(ref)) ? "live" : "vanished";
  };
  // A closed lane owns no pane: one left open by a failed close is unregistered, as in sync.
  const registered = new Set(
    lanes.flatMap((l) => (refOf(l) && statusOf(l) !== "closed" ? [formatRef(refOf(l)!)] : [])),
  );
  return {
    lanes: lanes.map((lane) => ({
      key: lane.key,
      status: statusOf(lane),
      pane: lane.pane ?? null,
      paneState: stateOf(lane),
    })),
    unregistered: sessions.filter((s) => !registered.has(formatRef(s.ref))).map((s) => s.ref.id),
  };
};
