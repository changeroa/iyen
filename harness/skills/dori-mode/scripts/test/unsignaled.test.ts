import { afterEach, beforeEach, expect, test } from "bun:test";

import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import type { Lane } from "../src/registry.ts";
import { unsignaledFiles } from "../src/unsignaled.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const EVIDENCE = "out/her_v3.pptx, out/her_v2.pptx; out/REPORT.md, 규격 오류 0";
const lane: Lane = {
  key: "demo-lane",
  title: "demo",
  thread: "none",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1",
  cwd: "/repo",
  openedAt: new Date(T0 - 60 * MIN).toISOString(),
};
const LINE =
  "LANE_DONE_UNSIGNALED demo-lane result files no Done = signal checks: out/her_v3.pptx, out/her_v2.pptx, out/REPORT.md";

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
const read = async () => (await at(T0).registry.read("demo-lane")) ?? lane;

beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("the claim alert and the automatic close name the files no signal checks", async () => {
  await claimDone(at(T0), lane, EVIDENCE);
  expect(await watchTick(at(T0 + MIN))).toEqual([`LANE_DONE_CLAIMED demo-lane w:p1 ${EVIDENCE}`, LINE]);
  const closed = await watchTick(at(T0 + 6 * MIN));
  expect(closed[0]?.startsWith("LANE_CLOSED demo-lane ")).toBe(true);
  expect(closed.slice(1)).toEqual([LINE]);
});

test("a close by the lead prints the same line and still closes", async () => {
  await claimDone(at(T0), lane, EVIDENCE);
  const result = await closeLane(at(T0 + MIN), await read(), "done");
  expect(result.closed).toBe(true);
  expect(result.lines).toContain(LINE);
});

test("a claim that names no unchecked file adds no line", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1 abc123");
  const result = await closeLane(at(T0 + MIN), await read(), "done");
  expect(result.lines.some((line) => line.startsWith("LANE_DONE_UNSIGNALED"))).toBe(false);
});

test("only words with a lettered extension are files", () => {
  const evidence = "https://acme.dev/a.html v0.5.0 3f2a9c1 규격 오류 0 (out/cards.png). `out/WORDS.json`";
  expect(unsignaledFiles(evidence, "merged acme/app#1", "/repo")).toEqual(["out/cards.png", "out/WORDS.json"]);
});

test("a path in a file or command signal is checked however it is written", () => {
  const done = 'file ./out/a.md; command ["test","-f","/repo/out/b.md"]';
  expect(unsignaledFiles("/repo/out/a.md out/b.md out/data.md other/a.md", done, "/repo")).toEqual([
    "out/data.md",
    "other/a.md",
  ]);
});
