// Lanes on other machines behind a fake hub, and the watch loop's passes over them.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { DoriConfig } from "../src/config.ts";
import { footer } from "../src/launch-footer.ts";
import { installOutbox, outboxPaths } from "../src/outbox.ts";
import type { Lane } from "../src/registry.ts";
import { Reports } from "../src/reports.ts";
import { run } from "../src/run.ts";
import { watchPass } from "../src/watch-pass.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import { fakeHub } from "./hub.ts";

export const T0 = Date.now();
export const MIN = 60_000;
export const MACHINES = {
  mini: ["mac-mini/t1vf", "mac-mini/t1vf"],
  jom: ["jomarchy/t54", "jomarchy/t54"],
  hub: ["oracle-1/t48", "t48"],
} as const;

export const remoteWorld = async (config: Partial<DoriConfig> = {}) => {
  const state = withState();
  const hub = fakeHub(
    state.dir,
    Object.values(MACHINES).map(([, id]) => id),
  );
  const w = newWorld();
  const clock = fakeClock(T0);
  const base = depsFor(w, clock, state.dir, {
    runtime: "hc",
    hooks: { threadReply: ["notify", "{thread}", "{text}"] },
    ...config,
  });
  // Programs of this machine are fakes; only the hub's command runs for real.
  const deps = {
    ...base,
    run: ((argv, opts) => {
      if (argv[0] !== hub.hc) return base.run(argv, opts);
      // A call that will hang has a shorter limit here, if it has one at all.
      return run(argv, opts?.timeoutMs && hub.hangsOn(argv) ? { ...opts, timeoutMs: 500 } : opts);
    }) as typeof run,
  };
  const open = (key: string, [id, there]: readonly [string, string], more: Partial<Lane> = {}): Lane => ({
    ...{ key, title: key, thread: `slack:C0/${key}`, brief: "/b.md", done: "merged acme/app#1", status: "working" },
    ...{ openedAt: new Date(T0).toISOString(), reportProtocol: "jsonl-v1", pane: id, hcTerminal: id },
    ...{ sessionRef: { runtime: "hc", id, hub: { hc: hub.hc, id: there } } },
    ...more,
  });
  const lines: string[] = [];
  let pass = watchPass(deps, (line) => lines.push(line));
  return {
    ...{ state, hub, deps, clock, open, reports: new Reports(state.dir) },
    notified: () => w.calls.filter(([cmd]) => cmd === "notify"),
    localHc: () => w.calls.filter(([cmd]) => cmd === "hc"),
    lane: async (key: string) => (await deps.registry.read(key)) as Lane,
    /** A watch started again: it knows only what is on disk. */
    restart: () => {
      pass = watchPass(deps, (line) => lines.push(line));
    },
    /** One pass of the watch loop. */
    tick: async (minutes = 0) => {
      clock.at = T0 + minutes * MIN;
      await pass();
      return lines.splice(0);
    },
    /** A lane on jomarchy with its script there; `lane` runs it as the agent would, from the command in its footer. */
    remote: async (key: string) => {
      const home = join(state.dir, "far home");
      mkdirSync(home, { recursive: true });
      const outbox = { hc: hub.hc, on: "jomarchy", ...outboxPaths(`${home}/.dori/briefs`, key) };
      const lane = open(key, MACHINES.jom, { outbox, cwd: home });
      await installOutbox(outbox, key, deps.config.closeAfterMin);
      await deps.registry.write(lane);
      const text = footer(lane, "hc:lead");
      return {
        ...{ home, outbox, text },
        say: async (command: "report" | "claim-done", rest: string) => {
          const prefix = text
            .split("\n")
            .find((l) => l.includes(` ${command} ${key} `))
            ?.match(/sh '[^']+'/)?.[0];
          return await run(["sh", "-c", `${prefix} ${command} ${key} ${rest}`]);
        },
      };
    },
  };
};

export const FAR = "far-lane";
/** A lane on jomarchy that works in `<its home>/work`, with this Done line. */
export const farLane = async (done: string) => {
  const s = await remoteWorld();
  const far = await s.remote(FAR);
  const work = join(far.home, "work");
  mkdirSync(join(work, "qa"), { recursive: true });
  await s.deps.registry.write({ ...(await s.lane(FAR)), cwd: work, done });
  return { ...s, far, work };
};
