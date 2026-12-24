/** Lanes on another machine (`machine/t7`): this machine's hc sends no events for them, so each tick asks the hub. */
import type { Exec } from "../../../../src/runtime/exec.ts";
import { hcCall, isKind } from "../../../../src/runtime/hc/exec.ts";
import { HUB_LIMIT_MS } from "../../../../src/runtime/hc/index.ts";
import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { fetchOutbox } from "./outbox.ts";
import { sessionOf, statusOf } from "./registry.ts";
import { isRemote } from "./sessions.ts";

type Hub = NonNullable<SessionRef["hub"]>;

/** Whether the hub says the terminal ended. Any other failure (hub down, machine unreachable) throws: it proves nothing. */
const ended = async (deps: FlowDeps, terminal: Hub): Promise<boolean> => {
  const exec: Exec = async (_cmd, argv) => {
    const r = await deps.run([terminal.hc, ...argv], { timeoutMs: HUB_LIMIT_MS });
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

/** Why the terminal's machine cannot be asked; undefined when it answers. */
const noAnswer = async (deps: FlowDeps, { hc, id }: Hub): Promise<string | undefined> => {
  const on = id.includes("/") ? ["--on", id.slice(0, id.lastIndexOf("/"))] : [];
  const r = await deps.run([hc, "exec", ...on, "--", "true"], { timeoutMs: HUB_LIMIT_MS });
  return r.code === 0 ? undefined : r.err || `exited ${r.code}`;
};

/**
 * One pass over the open lanes on other machines. Each machine is asked first whether it answers, so one that does not
 * costs a pass one wait and not one per lane; a call that fails later asks it again. `unheard` holds the lanes that may
 * have reported or claimed something not recorded yet, so nobody may call them silent or settle their claim. `named`
 * keeps a problem that lasts from being printed on every pass.
 */
export const remoteTick = async (
  deps: FlowDeps,
  unheard: Set<string>,
  named = new Map<string, string>(),
): Promise<string[]> => {
  const out: string[] = [];
  const machines = new Map<string, string | undefined>();
  for (const lane of (await deps.registry.scan()).lanes) {
    unheard.delete(lane.key);
    const ref = sessionOf(lane);
    if (statusOf(lane) === "closed" || !ref || !isRemote(ref)) continue;
    const hub = ref.hub ?? { hc: (deps.env ?? process.env)["IYEN_HC_BIN"] || "hc", id: ref.id };
    const machine = ref.id.slice(0, ref.id.lastIndexOf("/"));
    const away = async (again = false): Promise<string | undefined> => {
      if (again || !machines.has(machine)) machines.set(machine, await noAnswer(deps, hub));
      return machines.get(machine);
    };
    const problems = new Map<string, string>();
    try {
      let gone = await away();
      // The reports first: a lane that reported and then ended is heard before it is called dead.
      if (gone === undefined && lane.outbox) {
        const fetched = await fetchOutbox(deps, lane, lane.outbox, out);
        if (fetched.state === "unread") gone = await away(true);
        if (fetched.state !== "heard" && gone === undefined) problems.set("LANE_REMOTE_WARN", fetched.why);
        if (fetched.state === "pending") unheard.add(lane.key);
      }
      // An unreadable file says nothing about the terminal, so its end is still looked for.
      if (gone === undefined && lane.hcTerminal) {
        const dead = await ended(deps, hub).catch(async (error: unknown) => {
          gone = (await away(true)) ?? String(error);
          return false;
        });
        if (dead) out.push(...(await reportDeath(deps, lane.key, lane.hcTerminal)));
      }
      if (gone !== undefined) {
        unheard.add(lane.key);
        problems.set("LANE_UNREACHABLE", gone);
      }
    } catch (error) {
      unheard.add(lane.key);
      problems.set("LANE_REMOTE_WARN", String(error));
    }
    for (const [kind, why] of problems)
      if (!named.get(lane.key)?.includes(kind)) out.push(`${kind} ${lane.key} ${why.slice(0, 200)}`);
    named.set(lane.key, [...problems.keys()].join(" "));
  }
  return out;
};
