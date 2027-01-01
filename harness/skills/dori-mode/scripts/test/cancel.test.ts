import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cancelLane } from "../src/cancel-flow.ts";
import { claimDone, closeLane, type FlowDeps, watchTick } from "../src/done-flow.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, WT, withState, type World } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const NOW = "2026-01-01T12:00:00.000Z";
const lane: Lane = {
  key: "k1",
  title: "demo",
  thread: "slack:C1/1.1",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "file /nowhere/result.md",
  cwd: "/repo",
  worktrees: [WT],
  openedAt: "2026-01-01T11:00:00.000Z",
};

let state: ReturnType<typeof withState>;
let world: World;
const deps = (): FlowDeps =>
  depsFor(world, fakeClock(Date.parse(NOW)), state.dir, { hooks: { threadDone: ["notify", "{thread}"] } });
const put = async (record: Lane = lane) => {
  await deps().registry.write(record);
  return record;
};
const stored = async () => (await deps().registry.read("k1")) as Lane & { receipt?: { cleanup: string[] } };
const closes = () => world.calls.filter((c) => c[0] === "herdr" && c[2] === "close");

beforeEach(() => {
  state = withState();
  world = newWorld();
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
});
afterEach(() => state.done());

test("a lane whose Done signal does not pass is closed as cancelled, never as done", async () => {
  const r = await cancelLane(deps(), await put(), "막힘");
  expect(r.cancelled).toBe(true);
  const record = await stored();
  expect(record.status).toBe("closed");
  expect(record.closedAt).toBe(NOW);
  expect(record.cancelled).toEqual({ at: NOW, reason: "막힘" });
  expect(record.done).toBe(lane.done);
  expect(record.history?.map((h) => h.status)).toEqual(["closed"]);
  expect(await Bun.file("/nowhere/result.md").exists()).toBe(false);
  expect(closes()).toHaveLength(1);
  expect(record.receipt?.cleanup).toContain("pane w:p1 closed");
});

test("the thread hook is not called and the worktree is kept and named", async () => {
  const r = await cancelLane(deps(), await put(), "중복");
  expect(world.calls.filter((c) => c[0] === "notify")).toEqual([]);
  expect(world.calls.filter((c) => c.includes("remove"))).toEqual([]);
  expect(r.lines.at(-1)).toContain(`worktree ${WT} kept`);
});

test("the successor is recorded; one that is unknown or the lane itself changes nothing", async () => {
  await put();
  for (const successor of ["nope", "k1", "../k1"]) {
    const r = await cancelLane(deps(), await stored(), "중복", successor);
    expect(r.cancelled).toBe(false);
  }
  expect((await stored()).closedAt).toBeUndefined();
  expect(closes()).toEqual([]);
  await put({ ...lane, key: "k2" });
  expect((await cancelLane(deps(), await stored(), "중복", "k2")).cancelled).toBe(true);
  expect((await stored()).cancelled?.successor).toBe("k2");
});

test("a verified-done lane and a closed lane are refused", async () => {
  for (const record of [
    { ...lane, status: "verified-done" as const },
    { ...lane, status: "closed" as const, closedAt: NOW },
  ]) {
    expect((await cancelLane(deps(), record, "막힘")).cancelled).toBe(false);
  }
  expect(closes()).toEqual([]);
});

test("a done claim can be cancelled, and neither the watch nor a late close turns it into done", async () => {
  await claimDone(deps(), await put(), "done");
  const claimed = await stored();
  expect((await cancelLane(deps(), claimed, "취소")).cancelled).toBe(true);
  const later = { ...deps(), clock: fakeClock(Date.parse(NOW) + 3_600_000) };
  expect(await watchTick(later)).toEqual([]);
  await expect(closeLane(deps(), { ...claimed, done: "merged acme/app#1" }, "late")).rejects.toThrow("changed since");
  expect((await stored()).cancelled?.reason).toBe("취소");
});

test("a session that cannot be closed is named in the output and the record", async () => {
  const run = deps().run;
  const failing: FlowDeps["run"] = (argv, opts) =>
    argv[0] === "herdr" && argv[2] === "close" ? Promise.resolve({ code: 1, out: "", err: "busy" }) : run(argv, opts);
  const r = await cancelLane({ ...deps(), run: failing }, await put(), "막힘");
  expect(r.lines.at(-1)).toContain("pane w:p1 not closed");
  expect((await stored()).receipt?.cleanup).toContain("pane w:p1 not closed");
});

test("another program's terminal is refused and left alone", async () => {
  world.terminals = { t48: hcTerm({ labels: { role: "lead" } }) };
  const old = await put({
    ...lane,
    pane: "t48",
    sessionRef: { runtime: "hc", id: "t48" },
    reportProtocol: "jsonl-v1",
  });
  const r = await cancelLane(deps(), old, "막힘");
  expect(r.cancelled).toBe(false);
  expect(r.lines[0]).toStartWith("REFUSED k1: terminal t48 on this machine belongs to ");
  expect((await stored()).closedAt).toBeUndefined();
  expect(world.calls.filter((c) => c[0] === "hc" && c[2] !== "get")).toEqual([]);
});

const dori = async (...args: string[]) => {
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { PATH: process.env["PATH"] ?? "", HOME: state.dir, DORI_CONFIG: join(state.dir, "config.json") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
};

test("the command needs a reason, and the cancelled lane then refuses claim-done, set-done and close", async () => {
  mkdirSync(state.dir, { recursive: true });
  writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir }));
  const { pane: _, worktrees: __, ...bare } = lane;
  await put({ ...bare, thread: "none", cwd: state.dir });
  for (const args of [[], ["--reason", "  "], ["--reason", "x", "--successor"]]) {
    expect((await dori("cancel", "k1", ...args)).code).not.toBe(0);
  }
  expect((await stored()).closedAt).toBeUndefined();
  expect((await dori("cancel", "missing", "--reason", "x")).code).toBe(1);
  const ok = await dori("cancel", "k1", "--reason", "막힘");
  expect([ok.code, ok.out.startsWith("CANCELLED k1 ")]).toEqual([0, true]);
  const record = await stored();
  for (const args of [
    ["cancel", "k1", "--reason", "again"],
    ["claim-done", "k1", "--evidence", "e"],
    ["set-done", "k1", "--done", "merged o/r#1"],
    ["close", "k1"],
  ]) {
    const r = await dori(...args);
    expect([r.code, r.err.trim()]).toEqual([1, "lane k1 is already closed"]);
  }
  expect(await stored()).toEqual(record);
  expect(await deps().registry.open()).toEqual([]);
});
