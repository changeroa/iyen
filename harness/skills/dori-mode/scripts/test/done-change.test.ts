import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { changeDone } from "../src/done-change.ts";
import { type Lane, StaleLaneError, withStatus } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";
import { FAR, farLane } from "./remote-world.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");

let state: ReturnType<typeof withState>;
let world: World;
let lane: Lane;
const deps = () => depsFor(world, fakeClock(T0), state.dir);
const stored = async () => (await deps().registry.read("demo-lane")) as Lane;

beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.issueState = "OPEN";
  writeFileSync(join(state.dir, "old.md"), "x");
  lane = {
    key: "demo-lane",
    title: "demo",
    thread: "none",
    brief: "/briefs/demo.md",
    done: `file ${join(state.dir, "old.md")}`,
    cwd: state.dir,
    openedAt: new Date(T0).toISOString(),
  };
  await deps().registry.write(lane);
});
afterEach(() => state.done());

test("the Done line is replaced or extended, and what is printed is what the registry holds", async () => {
  const old = lane.done;
  expect(await changeDone(deps(), lane, { add: ["file next.md"] })).toBe(`DONE_CHANGED demo-lane ${old}; file next.md`);
  expect((await stored()).done).toBe(`${old}; file next.md`);
  expect(await changeDone(deps(), await stored(), { done: "closed acme/app#2" })).toBe(
    "DONE_CHANGED demo-lane closed acme/app#2",
  );
  expect((await stored()).done).toBe("closed acme/app#2");
});

test("a new signal that already passes is refused, even when the whole line would not pass", async () => {
  writeFileSync(join(state.dir, "there.md"), "x");
  const before = await stored();
  for (const change of [{ add: ["file there.md", "file next.md"] }, { done: "file there.md; file next.md" }])
    await expect(changeDone(deps(), lane, change)).rejects.toThrow("already passes: file there.md");
  await expect(changeDone(deps(), lane, { done: lane.done })).rejects.toThrow("no new signal");
  expect(await stored()).toEqual(before);
});

test("a syntax error or a closed lane changes nothing", async () => {
  const before = await stored();
  await expect(changeDone(deps(), lane, { add: ["merged nonsense"] })).rejects.toThrow("not checkable");
  await expect(changeDone(deps(), lane, { done: " ; " })).rejects.toThrow("not checkable");
  expect(await stored()).toEqual(before);
  for (const status of ["verified-done", "closed"] as const) {
    await deps().registry.write(withStatus(await stored(), status, "x", lane.openedAt));
    const ended = await stored();
    await expect(changeDone(deps(), lane, { add: ["file next.md"] })).rejects.toThrow(/being closed|already closed/);
    await expect(changeDone(deps(), ended, { add: ["file next.md"] })).rejects.toThrow(/being closed|already closed/);
    expect(await stored()).toEqual(ended);
  }
});

test("the change is in the history, keeps the reason first, and an older record cannot undo it", async () => {
  await deps().registry.write(withStatus(lane, "not-done", "tests fail", lane.openedAt));
  const read = await stored();
  await changeDone(deps(), read, { add: ["file next.md"] });
  const after = await stored();
  expect(after.history?.at(-1)).toMatchObject({ status: "not-done" });
  expect(after.history?.at(-1)?.note).toStartWith("tests fail\nDone changed from ");
  await expect(deps().registry.write({ ...read, lastNudgeAt: T0 })).rejects.toBeInstanceOf(StaleLaneError);
  expect((await stored()).done).toBe(after.done);
});

test("a lane on a machine that does not answer keeps its Done line", async () => {
  const s = await farLane("file out.txt");
  try {
    const before = await s.lane(FAR);
    s.hub.fail("--timeout");
    await expect(changeDone(s.deps, before, { add: ["file next.txt"] })).rejects.toThrow(
      "could not be checked: file next.txt",
    );
    expect(await s.lane(FAR)).toEqual(before);
    s.hub.up();
    writeFileSync(join(s.work, "there.txt"), "x");
    await expect(changeDone(s.deps, before, { add: ["file there.txt"] })).rejects.toThrow("already passes");
    expect(await changeDone(s.deps, before, { add: ["file next.txt"] })).toBe(
      `DONE_CHANGED ${FAR} file out.txt; file next.txt`,
    );
  } finally {
    s.state.done();
  }
});

test("a new signal whose lookup fails is refused, and one that was answered as not live is taken", async () => {
  const before = await stored();
  const answer = (code: number, out: string, err: string) => ({ ...deps(), run: async () => ({ code, out, err }) });
  const served = (status: number) => ({
    ...deps(),
    signalIo: { http: async () => ({ status, headers: {}, body: "" }) },
  });
  const down = {
    ...deps(),
    signalIo: {
      http: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  };
  for (const [failing, signal] of [
    [answer(1, "", "error connecting to api.github.com"), "merged acme/app#2"],
    [answer(1, "", "error connecting to api.github.com"), "closed acme/app#2"],
    [answer(1, "", "npm error code ECONNREFUSED"), "published pkg@1.2.3"],
    [down, "url https://example.test/health"],
    [served(503), "url https://example.test/health"],
    [served(429), "url https://example.test/health"],
  ] as const)
    await expect(changeDone(failing, lane, { add: [signal] })).rejects.toThrow(`could not be checked: ${signal}`);
  expect(await stored()).toEqual(before);
  await changeDone(answer(1, "", "npm error code E404"), lane, { add: ["published pkg@1.2.3"] });
  await changeDone(served(404), await stored(), { add: ["url https://example.test/health"] });
  expect((await stored()).done).toBe(`${before.done}; published pkg@1.2.3; url https://example.test/health`);
});

test("the command refuses an unknown lane and needs exactly one of --done and --add", async () => {
  const config = join(state.dir, "config.json");
  writeFileSync(config, JSON.stringify({ stateDir: state.dir }));
  const dori = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), "set-done", ...args], {
      env: { ...process.env, DORI_CONFIG: config, DORI_STATE_DIR: state.dir },
    });
    return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
  };
  expect(dori("no-lane", "--add", "file next.md")).toMatchObject({ code: 1 });
  expect(dori("demo-lane")).toMatchObject({ code: 1 });
  expect(dori("demo-lane", "--done", "file a", "--add", "file b")).toMatchObject({ code: 1 });
  expect(dori("demo-lane", "--add", "file next.md", "--add", "file more.md")).toMatchObject({
    code: 0,
    out: `DONE_CHANGED demo-lane ${lane.done}; file next.md; file more.md`,
  });
});
