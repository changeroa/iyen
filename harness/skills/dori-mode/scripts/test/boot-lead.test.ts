import { afterEach, beforeEach, expect, test } from "bun:test";
import { bootCheck } from "../src/boot.ts";
import type { DoriConfig } from "../src/config.ts";
import { Reports } from "../src/reports.ts";
import { Worklog } from "../src/worklog.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

let state: ReturnType<typeof withState>;

beforeEach(() => {
  state = withState();
});

afterEach(() => state.done());

const boot = async (world: World, config: Partial<DoriConfig>) => {
  const deps = depsFor(world, fakeClock(0), state.dir, config);
  return bootCheck({
    ...deps,
    reports: new Reports(state.dir),
    worklog: new Worklog(state.dir),
    slack: async () => null,
  });
};

const leadLine = (lines: readonly string[]) => lines.find((line) => line.startsWith("PANES lead="));

const reads = (world: World) => world.calls.filter((c) => !["ls", "get", "list", "read"].some((v) => c.includes(v)));

// The pi lead is found by its terminal name, whatever `leadPane` says and whichever runtime the lanes use.
for (const [runtime, leadPane] of [
  ["hc", "lead"],
  ["hc", "hc:lead"],
  ["herdr", "w2:p1"],
] as const) {
  test(`boot sees the running pi lead with runtime ${runtime} and leadPane ${leadPane}, until its terminal is gone`, async () => {
    const world = newWorld();
    world.terminals["t7"] = hcTerm({ name: "lead" });
    const config = { runtime, leadPane, leadTransport: "pi" };

    const running = await boot(world, config);
    delete world.terminals["t7"];
    const gone = await boot(world, config);

    expect(leadLine(running.lines)).toContain("leadState=live");
    expect(leadLine(gone.lines)).toContain("leadState=missing");
    expect(reads(world)).toEqual([]);
  });
}

for (const leadPane of ["t7", "hc:t7", "hc:lead"]) {
  test(`boot finds a lead that is not pi by leadPane ${leadPane}`, async () => {
    const world = newWorld();
    world.terminals["t7"] = hcTerm({ name: "lead" });

    const result = await boot(world, { runtime: "hc", leadPane });

    expect(leadLine(result.lines)).toContain("leadState=live");
  });
}
