import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { closeLane, objectDone } from "../src/done-flow.ts";
import { FAR as LANE, farLane, MACHINES, MIN, T0 } from "./remote-world.ts";

const claimed = async (s: Awaited<ReturnType<typeof farLane>>): Promise<void> => {
  expect((await s.far.say("claim-done", "--evidence built")).code).toBe(0);
  expect(await s.tick(1)).toEqual([`LANE_DONE_CLAIMED ${LANE} jomarchy/t54 built`]);
};
const verbs = (lines: readonly string[]): string[] => lines.map((l) => l.split(" ").slice(0, 2).join(" ")).sort();
const due = { at: new Date(T0 - 10 * MIN).toISOString(), evidence: "e", emitted: true };

test("a remote lane's files and commands are checked in its folder on its machine, and the lane is closed", async () => {
  const s = await farLane(
    'file qa/report.json json:.passed=true; file ~/proof.txt; command ["cat","qa/report.json"] stdout~"passed"',
  );
  try {
    writeFileSync(join(s.work, "qa/report.json"), '{"passed":true}');
    writeFileSync(join(s.far.home, "proof.txt"), "x");
    await claimed(s);
    const [line, ...more] = await s.tick(7);
    expect(line).toStartWith(`LANE_CLOSED ${LANE}`);
    expect(more).toEqual([]);
    const { checks } = (await s.lane(LANE)).receipt as { checks: { detail: string }[] };
    expect(checks.map((c) => c.detail)).toEqual([
      "present, .passed matches",
      "present",
      "exit 0, stdout matches /passed/",
    ]);
    // Each signal was asked once, on the lane's machine.
    expect(s.hub.calls("--timeout").map((args) => args.slice(0, 3))).toEqual(
      Array(3).fill(["exec", "--on", "jomarchy"]),
    );
  } finally {
    s.state.done();
  }
});

test("a command over the limit is a failed signal, not a machine that cannot be reached", async () => {
  const s = await farLane('command ["sleep","20"]');
  try {
    await claimed(s);
    s.hub.limit(1_500);
    expect(await s.tick(7)).toEqual([
      `LANE_NOT_DONE ${LANE} command ["sleep","20"] -> exit 124: killed after 120000 ms (timeout)`,
    ]);
  } finally {
    s.state.done();
  }
});

test("a machine lost during the check holds the claim, is named once, and stops no other lane", async () => {
  const s = await farLane("file out.txt; closed acme/app#1");
  try {
    writeFileSync(join(s.work, "out.txt"), "x");
    // A signal that fails for certain changes nothing: the lane could not be told while its machine is away.
    const { run: inner } = s.deps;
    let issue = "OPEN";
    s.deps.run = (argv, opts) =>
      argv[0] === "gh"
        ? Promise.resolve({ code: 0, out: JSON.stringify({ state: issue }), err: "" })
        : inner(argv, opts);
    await claimed(s);
    const other = { status: "done-claimed", claim: due, done: "url http://x.invalid/" } as const;
    Object.assign(s.deps, { signalIo: { http: async () => ({ status: 200, headers: {}, body: "" }) } });
    for (const key of ["a-lane", "z-lane"]) await s.deps.registry.write(s.open(key, MACHINES.hub, other));
    s.hub.fail("--timeout");
    const before = await s.lane(LANE);
    const lines = await s.tick(7);
    expect(verbs(lines)).toEqual(["LANE_CLOSED a-lane", "LANE_CLOSED z-lane", `LANE_UNCHECKED ${LANE}`]);
    expect(lines.join("\n")).toContain("file out.txt -> not checkable now: unavailable");
    s.hub.up();
    s.hub.hang("--timeout");
    expect(await s.tick(8)).toEqual([]);
    expect(await s.lane(LANE)).toEqual(before);
    issue = "CLOSED";
    s.hub.up();
    expect(verbs(await s.tick(9))).toEqual([`LANE_CLOSED ${LANE}`]);
  } finally {
    s.state.done();
  }
});

test("dori close neither passes nor refuses the work of a lane whose machine is away, and records nothing", async () => {
  const s = await farLane("file out.txt");
  try {
    await claimed(s);
    const path = s.deps.registry.path(LANE);
    const before = readFileSync(path, "utf8");
    s.hub.down();
    const away = await closeLane(s.deps, await s.lane(LANE), "by hand");
    expect(away.closed).toBe(false);
    expect(away.lines).toEqual([
      "SIGNAL ??? file out.txt -> not checkable now: unavailable",
      `UNCHECKED ${LANE}: a Done signal could not be checked on the lane's machine; nothing was changed, close it again when the machine answers`,
    ]);
    expect(readFileSync(path, "utf8")).toBe(before);
    s.hub.up();
    expect((await closeLane(s.deps, await s.lane(LANE), "by hand")).lines.at(-1)).toStartWith("REFUSED ");
    writeFileSync(join(s.work, "out.txt"), "x");
    expect((await closeLane(s.deps, await s.lane(LANE), "by hand")).closed).toBe(true);
  } finally {
    s.state.done();
  }
});

test("the lead's objection to a claim that waits stands when the machine is back, and says the lane was not told", async () => {
  const s = await farLane("file out.txt");
  try {
    writeFileSync(join(s.work, "out.txt"), "x");
    await claimed(s);
    s.hub.fail("--timeout", "get");
    await s.tick(7);
    const line = await objectDone(s.deps, await s.lane(LANE), ["no changelog"]);
    expect(line).toStartWith(`LANE_NOT_DONE ${LANE} no changelog (the lane was not told: `);
    s.hub.up();
    expect(await s.tick(8)).toEqual([]);
    expect((await s.lane(LANE)).status).toBe("not-done");
    expect(await objectDone(s.deps, await s.lane(LANE), ["no changelog"])).toBe(`LANE_NOT_DONE ${LANE} no changelog`);
  } finally {
    s.state.done();
  }
});

test("an objection made while the machine is still checking is kept, and nothing is closed", async () => {
  const s = await farLane('command ["sh","-c","touch started; while [ ! -e go ]; do sleep 0.02; done"]');
  try {
    await claimed(s);
    const pass = s.tick(7);
    while (!existsSync(join(s.work, "started"))) await Bun.sleep(10);
    await objectDone(s.deps, await s.lane(LANE), ["wrong branch"]);
    writeFileSync(join(s.work, "go"), "");
    expect(verbs(await pass)).toEqual([`LANE_CHANGED ${LANE}`]);
    const after = await s.lane(LANE);
    expect([after.status, after.objection?.reasons]).toEqual(["not-done", ["wrong branch"]]);
    expect(s.hub.calls("kill")).toEqual([]);
  } finally {
    s.state.done();
  }
});
