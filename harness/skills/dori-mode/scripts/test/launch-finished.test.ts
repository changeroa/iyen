import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { HcRuntime } from "../../../../src/runtime/hc/index.ts";
import { launchStatus } from "../src/launch-finished.ts";
import { launchLane } from "../src/launch.ts";
import { ChosenRuntimes } from "../src/run.ts";
import { Reports } from "../src/reports.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

for (const check of [1, 2]) {
  for (const disappearance of ["missing", "read", "list"] as const) {
    for (const done of ["verified", "journal", "none"] as const) {
      test(`startup check ${check}: ${disappearance} with ${done} completion`, async () => {
        const state = withState();
        try {
          const brief = join(state.dir, "brief.md");
          writeFileSync(brief, "brief");
          const world = newWorld();
          let waits = 0;
          const clock = {
            ...fakeClock(Date.parse("2026-01-01T00:00:00Z")),
            sleep: async () => {
              waits++;
              if (waits !== check || done === "none") return;
              const lane = await base.registry.read("fast");
              if (!lane) throw new Error("lane not registered");
              if (done === "verified") await base.registry.write({ ...lane, status: "verified-done" });
              else new Reports(state.dir).report("fast", "done", "finished", clock.now());
            },
          };
          const base = depsFor(world, clock, state.dir, { runtime: "hc" });
          const run = async (argv: readonly string[]) => {
            if (waits === check && argv[0] === "hc" && argv[1] === "--json") {
              if (disappearance === "read" && argv[2] === "read") return { code: 3, out: "", err: "not found" };
              if (argv[2] === "ls" && disappearance === "list") return { code: 3, out: "", err: "not found" };
              if (argv[2] === "ls" && disappearance === "missing")
                return { code: 0, out: JSON.stringify({ terminals: [] }), err: "" };
            }
            const result = await base.run(argv);
            const term = world.terminals["t1"];
            if (argv[0] === "hc" && argv[2] === "send" && term) {
              term.foreground = { name: "omo", argv: ["omo"], pid: 1 };
              term.status = { state: "working", app: "omo" };
            }
            return result;
          };
          const result = await launchLane({ ...base, run }, { key: "fast", title: "t", brief, done: "closed a/b#1" })
            .then((value) => value.startup)
            .catch((error: unknown) => `THREW ${String(error)}`);
          if (done !== "none") expect(result).toBe("STARTUP_DONE fast");
          else if (disappearance === "read") expect(result).toStartWith("THREW HcError");
          else expect(result).toStartWith("STARTUP_UNCONFIRMED fast t1:");
        } finally {
          state.done();
        }
      });
    }
  }
}

test("launchStatus reads a remote hc session through the hub: live is its status, unknown or finished is gone", async () => {
  const terms: Record<string, Record<string, unknown>> = {
    "jomarchy/t4r": {
      address: "jomarchy/t4r",
      state: "live",
      status: { state: "working", app: "pi" },
      foreground: { name: "pi", argv: ["pi"], pid: 7 },
    },
    "jomarchy/t4s": { address: "jomarchy/t4s", state: "finished", exit_code: 0 },
  };
  const runtime = new HcRuntime(async (_cmd, argv) => {
    const [command, id] = argv.filter((a) => a !== "--json");
    // This core's list mirrors the remote rows; the runtime's list keeps only local ones.
    if (command === "ls") return { code: 0, stdout: JSON.stringify({ terminals: Object.values(terms) }), stderr: "" };
    const term = command === "get" && id !== undefined ? terms[id] : undefined;
    if (term) return { code: 0, stdout: JSON.stringify(term), stderr: "" };
    return { code: 3, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found", message: "no terminal" } }) };
  });
  const rts = new ChosenRuntimes(
    () => ({ kind: "hc", source: "config" }),
    () => runtime,
  );
  const status = (id: string) => launchStatus(rts, { runtime: "hc", id });
  expect(await status("jomarchy/t4r")).toEqual({ status: "working" });
  expect(await status("jomarchy/t4s")).toEqual({ status: "gone" });
  expect(await status("jomarchy/t9")).toEqual({ status: "gone" });
});

test("on hc, an agent that already ended its first turn (`done`) has started; blocked and error have not, and omo still needs its goal", async () => {
  const state = withState();
  try {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "brief");
    const launch = async (key: string, app: string, word: string) => {
      const world = newWorld();
      const base = depsFor(world, { ...fakeClock(0), sleep: async () => {} }, state.dir, { runtime: "hc" });
      const run = async (argv: readonly string[]) => {
        const result = await base.run(argv);
        const term = world.terminals["t1"];
        if (argv[2] === "send" && term)
          Object.assign(term, { foreground: { name: app, argv: [app], pid: 1 }, status: { state: word, app } });
        return result;
      };
      return (await launchLane({ ...base, run }, { key, title: "t", brief, done: "closed a/b#1" })).startup;
    };
    expect(await launch("pi-done", "pi", "done")).toBe("STARTUP_OK pi-done t1");
    expect(await launch("omo-done", "omo", "done")).toStartWith("STARTUP_NO_GOAL omo-done t1");
    for (const word of ["blocked", "error"])
      expect(await launch(`pi-${word}`, "pi", word)).toStartWith(
        `STARTUP_UNCONFIRMED pi-${word} t1: no ready agent status (${word})`,
      );
  } finally {
    state.done();
  }
});

test("on hc, agy (`antigravity`) shows no goal: its first ready report is STARTUP_OK, and its failures still count", async () => {
  const state = withState();
  try {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "brief");
    // `states[n]` is the status after the n-th wait (the last one stays); undefined has not reported.
    const launch = async (key: string, app: string, states: readonly (string | undefined)[], screen = "") => {
      const world = newWorld();
      let waits = 0;
      const show = () => {
        const term = world.terminals["t1"];
        const word = states[Math.min(Math.max(waits - 1, 0), states.length - 1)];
        if (!term) return;
        const report = word === undefined ? {} : { status: { state: word, app } };
        Object.assign(term, { foreground: { name: app, argv: [app], pid: 1 }, ...report });
      };
      const sleep = async () => {
        waits++;
        show();
      };
      const base = depsFor(world, { ...fakeClock(0), sleep }, state.dir, { runtime: "hc" });
      const run = async (argv: readonly string[]) => {
        if (argv[2] === "read" && screen && waits > 0)
          return { code: 0, out: JSON.stringify({ text: screen }), err: "" };
        const result = await base.run(argv);
        if (argv[2] === "send") show();
        return result;
      };
      const { startup } = await launchLane({ ...base, run }, { key, title: "t", brief, done: "closed a/b#1" });
      return { startup, waits };
    };
    for (const word of ["idle", "working"])
      expect(await launch(`agy-${word}`, "antigravity", [word])).toEqual({
        startup: `STARTUP_OK agy-${word} t1`,
        waits: 1,
      });
    expect(await launch("agy-late", "antigravity", [undefined, undefined, "idle"])).toEqual({
      startup: "STARTUP_OK agy-late t1",
      waits: 3,
    });
    expect((await launch("agy-bad", "antigravity", ["idle"], "No API key")).startup).toStartWith(
      "STARTUP_ERROR agy-bad t1",
    );
    expect((await launch("agy-bad-late", "antigravity", [undefined, "idle"], "No API key")).startup).toStartWith(
      "STARTUP_ERROR agy-bad-late t1",
    );
    expect((await launch("agy-silent", "antigravity", [undefined])).startup).toStartWith(
      "STARTUP_UNCONFIRMED agy-silent t1: no ready agent status",
    );
  } finally {
    state.done();
  }
});
