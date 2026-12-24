// The invariants of docs/formal/LaneLifecycle.tla, on the real registry and watcher.
import { afterEach, beforeEach, expect, test } from "bun:test";

import { claimDone, objectDone, watchTick } from "../src/done-flow.ts";
import { type Lane, Registry, statusOf } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const MIN = 60_000;
const lane: Lane = {
  key: "demo-lane",
  title: "demo",
  thread: "chat:team/123",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1",
  cwd: "/repo",
  openedAt: new Date(T0 - 60 * MIN).toISOString(),
};

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms: number) => depsFor(world, fakeClock(ms), state.dir);
const stored = async (): Promise<Lane> => {
  const found = await new Registry(state.dir).read(lane.key);
  if (!found) throw new Error("lane record missing");
  return found;
};
const closes = () => world.calls.filter((c) => c[0] === "herdr" && c[2] === "close");

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await at(T0).registry.write(lane);
});
afterEach(() => state.done());

test("an objection raised while the watcher checks the Done signals is kept and the lane stays open", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  const deps = at(T0 + 6 * MIN);
  let objected = false;
  const run: typeof deps.run = async (argv, options) => {
    if (argv[0] === "gh" && !objected) {
      objected = true;
      await objectDone(at(T0 + 6 * MIN), await stored(), ["changelog entry missing"]);
    }
    return deps.run(argv, options);
  };
  await watchTick({ ...deps, run });
  expect(objected).toBe(true);
  expect(statusOf(await stored())).toBe("not-done");
  expect((await stored()).objection?.reasons).toEqual(["changelog entry missing"]);
  expect(closes()).toHaveLength(0);
});

test("bookkeeping written from an old read does not erase a claim made since", async () => {
  const old = await stored();
  await claimDone(at(T0), old, "merged acme/app#1");
  await at(T0)
    .registry.write({ ...old, lastFreshnessNote: "quiet" })
    .catch(() => {});
  expect(statusOf(await stored())).toBe("done-claimed");
});

test("a closed lane refuses later writes, and its key can be launched again", async () => {
  await claimDone(at(T0), lane, "merged acme/app#1");
  const claimed = await stored();
  await watchTick(at(T0 + 6 * MIN));
  expect(statusOf(await stored())).toBe("closed");
  await objectDone(at(T0 + 7 * MIN), claimed, ["too late"]).catch(() => {});
  expect(statusOf(await stored())).toBe("closed");
  await at(T0 + 8 * MIN).registry.write({ ...lane, openedAt: new Date(T0 + 8 * MIN).toISOString() });
  expect(statusOf(await stored())).toBe("working");
});
