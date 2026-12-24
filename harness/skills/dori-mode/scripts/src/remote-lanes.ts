/** Lanes on another machine (`machine/t7`): this machine's hc sends no events for them, so each tick asks the hub. */
import type { Exec } from "../../../../src/runtime/exec.ts";
import { hcCall, isKind } from "../../../../src/runtime/hc/exec.ts";
import type { FlowDeps } from "./done-flow.ts";
import { fetchOutbox } from "./outbox.ts";
import { type Lane, sessionOf, statusOf } from "./registry.ts";
import { isRemote } from "./sessions.ts";

const HUB_TIMEOUT_MS = 20_000;

/** Whether the hub says the terminal ended. Any other failure (hub down, machine unreachable) throws: it proves nothing. */
const ended = async (deps: FlowDeps, terminal: { readonly hc: string; readonly id: string }): Promise<boolean> => {
  const exec: Exec = async (_cmd, argv) => {
    const r = await deps.run([terminal.hc, ...argv], { timeoutMs: HUB_TIMEOUT_MS });
    return { code: r.code, stdout: r.out, stderr: r.err };
  };
  try {
    return (await hcCall(exec, ["get", terminal.id]))["state"] === "finished";
  } catch (error) {
    if (isKind(error, "not_found")) return true;
    throw error;
  }
};

/** Clears the binding and says so once; a lane that was closed or bound again meanwhile is left alone. */
const reportDeath = async (deps: FlowDeps, key: string, terminal: string): Promise<string[]> => {
  let dead = false;
  await deps.registry.update(key, (lane) => {
    dead = lane.hcTerminal === terminal && statusOf(lane) !== "closed";
    return dead ? { ...lane, hcTerminal: undefined } : lane;
  });
  return dead ? [`DEAD_PANE ${key} ${terminal}`] : [];
};

const check = async (deps: FlowDeps, lane: Lane): Promise<string[]> => {
  const ref = sessionOf(lane);
  if (!ref || !isRemote(ref)) return [];
  // The reports first: a lane that reported and then ended is heard before it is called dead.
  const out = lane.outbox ? await fetchOutbox(deps, lane, lane.outbox) : [];
  const hub = ref.hub ?? { hc: (deps.env ?? process.env)["IYEN_HC_BIN"] || "hc", id: ref.id };
  if (lane.hcTerminal && (await ended(deps, hub))) out.push(...(await reportDeath(deps, lane.key, lane.hcTerminal)));
  return out;
};

/**
 * One pass over the open lanes on other machines. `unheard` holds the lanes that could not be asked: whether they
 * reported is unknown, so nobody may call them silent. Each is named once until it can be asked again.
 */
export const remoteTick = async (deps: FlowDeps, unheard: Set<string>): Promise<string[]> => {
  const out: string[] = [];
  for (const lane of await deps.registry.open()) {
    try {
      out.push(...(await check(deps, lane)));
      unheard.delete(lane.key);
    } catch (error) {
      if (!unheard.has(lane.key)) out.push(`LANE_UNREACHABLE ${lane.key} ${String(error).slice(0, 200)}`);
      unheard.add(lane.key);
    }
  }
  return out;
};
