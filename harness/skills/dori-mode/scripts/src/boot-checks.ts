// The boot checks a fresh lead cannot make by itself (#188): a workspace filter that matches no lane, and lanes whose
// session is gone while the registry still calls them open. Each finding is one line and fails the boot.
import { refText } from "../../../../src/refs.ts";
import type { Runtimes } from "../../../../src/runtime/registry.ts";
import type { RuntimeKind, SessionInfo } from "../../../../src/runtime/types.ts";
import type { DoriConfig } from "./config.ts";
import { type BootLane, finished } from "./boot-monitors.ts";
import { DEFAULT_LEAD_NAME } from "./iyen-ops/config.ts";
import { sessionOf } from "./registry.ts";
import type { RemoteState } from "./remote-lanes.ts";
import { ALIVE_STATUSES } from "./sessions.ts";

/** Runtimes whose sessions sit in workspaces that `config.workspaces` filters on. hc has none: its group is a label. */
const WORKSPACE_RUNTIMES: ReadonlySet<RuntimeKind> = new Set(["herdr"]);

/**
 * `CONFIG_WARN` when the workspace filter (`dead-panes`, `sync`) would see none of the lanes: `config.workspaces` does
 * not include `laneWorkspace`, or live agent sessions exist (in `laneWorkspace` when set) and none is in
 * `config.workspaces`. Only on a selected runtime that has workspaces; an empty filter watches everything.
 */
export const workspaceCheck = (
  config: Pick<DoriConfig, "workspaces" | "laneWorkspace" | "leadPane" | "ignorePanes">,
  kind: RuntimeKind | undefined,
  sessions: readonly SessionInfo[] | null,
): string[] => {
  if (kind === undefined || !WORKSPACE_RUNTIMES.has(kind) || config.workspaces.length === 0) return [];
  const filter = `workspaces=[${config.workspaces.join(",")}]`;
  if (config.laneWorkspace && !config.workspaces.includes(config.laneWorkspace))
    return [`CONFIG_WARN ${filter} does not include laneWorkspace=${config.laneWorkspace}`];
  if (!sessions) return [];
  const skip = new Set([config.leadPane, ...config.ignorePanes].filter(Boolean));
  const agents = sessions.filter(
    (s) =>
      s.ref.runtime === kind &&
      !skip.has(s.ref.id) &&
      s.status !== undefined &&
      ALIVE_STATUSES.has(s.status) &&
      (!config.laneWorkspace || s.ref.group === config.laneWorkspace),
  );
  if (agents.length === 0 || agents.some((s) => config.workspaces.includes(s.ref.group ?? ""))) return [];
  const where = config.laneWorkspace ? `in laneWorkspace=${config.laneWorkspace}` : `on ${kind}`;
  return [`CONFIG_WARN ${filter} match none of the ${agents.length} live agent sessions ${where}`];
};

/**
 * `DRIFT n=<count>`: lanes not finished (closed, verified-done, or a done report, the lanes VANISHED skips too) whose session the runtime's own probe reports `gone`. Only lanes the session list
 * no longer shows are probed, so a live lane costs no extra call; a probe that fails is named. Any drift or failed probe fails the boot.
 * A lane in `remote` is on another machine and was asked for already.
 */
export const driftCheck = async (
  rts: Runtimes,
  lanes: readonly BootLane[],
  sessions: readonly SessionInfo[],
  remote: ReadonlyMap<string, RemoteState> = new Map(),
): Promise<{ readonly lines: string[]; readonly failed: boolean }> => {
  const live = new Set(sessions.map((s) => `${s.ref.runtime}:${s.ref.id}`));
  const gone: string[] = [];
  const lines: string[] = [];
  let failed = false;
  for (const lane of lanes) {
    const ref = sessionOf(lane);
    if (!ref || finished(lane) || live.has(`${ref.runtime}:${ref.id}`)) continue;
    const far = remote.get(lane.key);
    if (far !== undefined) {
      if (far === "ended") gone.push(lane.key);
      continue;
    }
    try {
      if ((await rts.for(ref).probe(ref)).status === "gone") gone.push(lane.key);
    } catch (e) {
      failed = true;
      lines.push(`DRIFT probe-failed ${lane.key} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return {
    lines: [`DRIFT n=${gone.length}${gone.length ? ` ${gone.join(" ")}` : ""}`, ...lines],
    failed: failed || gone.length > 0,
  };
};

/**
 * `lead restart` puts the pi lead in the hc terminal named `lead`, and `lead attach` registers any other terminal in
 * `leadPane`: hc addresses terminals as `tN`. So a lead is `leadPane` as an id, a ref (`hc:t7`) or an hc name
 * (`hc:lead`), and the pi lead may also be the terminal of that name.
 */
export const leadStateOf = async (
  config: Pick<DoriConfig, "leadPane" | "leadTransport">,
  rts: Runtimes,
  panes: readonly SessionInfo[],
): Promise<"live" | "missing" | "unknown"> => {
  const pi = config.leadTransport === "pi";
  // A failed hc list is not a missing lead.
  const sessions = pi
    ? await rts
        .for({ runtime: "hc", id: "" })
        .list()
        .catch(() => null)
    : panes;
  if (!sessions) return "unknown";
  const lead = config.leadPane;
  const found = sessions.some(
    (s) =>
      (pi && (s.name === DEFAULT_LEAD_NAME || `hc:${s.ref.id}` === lead)) ||
      s.ref.id === lead ||
      refText(s.ref) === lead ||
      (s.ref.runtime === "hc" && `hc:${s.name}` === lead),
  );
  return found ? "live" : "missing";
};
