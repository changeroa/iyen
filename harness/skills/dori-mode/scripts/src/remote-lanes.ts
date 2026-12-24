/** Lanes on another machine (`machine/t7`): this machine's hc neither lists them nor sends their events, so the hub is asked. */
import type { Exec } from "../../../../src/runtime/exec.ts";
import { hcCall, isKind } from "../../../../src/runtime/hc/exec.ts";
import { HUB_LIMIT_MS } from "../../../../src/runtime/hc/index.ts";
import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { fetchOutbox } from "./outbox.ts";
import { type Lane, sessionOf, statusOf } from "./registry.ts";
import { oneLine } from "./reports.ts";
import { isRemote } from "./sessions.ts";

type Hub = NonNullable<SessionRef["hub"]>;
type HubDeps = Pick<FlowDeps, "run" | "env">;

/** Where to ask for a lane's terminal; undefined when it is closed or on this machine. */
const hubOf = (deps: HubDeps, lane: Lane): { readonly hub: Hub; readonly machine: string } | undefined => {
  const ref = sessionOf(lane);
  if (statusOf(lane) === "closed" || !ref || !isRemote(ref)) return undefined;
  return {
    hub: ref.hub ?? { hc: (deps.env ?? process.env)["IYEN_HC_BIN"] || "hc", id: ref.id },
    machine: ref.id.slice(0, ref.id.lastIndexOf("/")),
  };
};

/** Whether the hub says the terminal ended. Any other failure (hub down, machine unreachable) throws: it proves nothing. */
const ended = async (deps: HubDeps, terminal: Hub, timeoutMs = HUB_LIMIT_MS): Promise<boolean> => {
  const exec: Exec = async (_cmd, argv) => {
    const r = await deps.run([terminal.hc, ...argv], { timeoutMs });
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
const noAnswer = async (deps: HubDeps, { hc, id }: Hub, timeoutMs = HUB_LIMIT_MS): Promise<string | undefined> => {
  const on = id.includes("/") ? ["--on", id.slice(0, id.lastIndexOf("/"))] : [];
  const r = await deps.run([hc, "exec", ...on, "--", "true"], { timeoutMs });
  return r.code === 0 ? undefined : r.err || `exited ${r.code}`;
};

/** `unchecked` is why the hub or the machine could not be asked: the terminal may be running or not. */
export type RemoteState = "live" | "ended" | { readonly unchecked: string };

/**
 * One look at the open lanes on other machines, by lane key, for a command that must not wait long: machines are asked
 * side by side, each once, and `limitMs` holds for the whole look. It changes no record.
 */
export const remoteStates = async (
  deps: HubDeps,
  lanes: readonly Lane[],
  limitMs = HUB_LIMIT_MS,
): Promise<ReadonlyMap<string, RemoteState>> => {
  const deadline = performance.now() + limitMs;
  // Never 0, which would be no limit at all.
  const left = (): number => Math.max(1, Math.ceil(deadline - performance.now()));
  const machines = new Map<string, Promise<string | undefined>>();
  const look = async ({ hub, machine }: NonNullable<ReturnType<typeof hubOf>>): Promise<RemoteState> => {
    const asked = machines.get(machine) ?? noAnswer(deps, hub, left());
    machines.set(machine, asked);
    try {
      const away = await asked;
      if (away === undefined) return (await ended(deps, hub, left())) ? "ended" : "live";
      return { unchecked: oneLine(away).slice(0, 200) };
    } catch (error) {
      return { unchecked: oneLine(String(error)).slice(0, 200) };
    }
  };
  const states = new Map<string, RemoteState>();
  await Promise.all(
    lanes.map(async (lane) => {
      const at = hubOf(deps, lane);
      if (at) states.set(lane.key, await look(at));
    }),
  );
  return states;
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
    const at = hubOf(deps, lane);
    if (!at) continue;
    const { hub, machine } = at;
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
