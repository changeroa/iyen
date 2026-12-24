import { afterEach, beforeEach, expect, test } from "bun:test";

import { recordLaunch } from "../src/launch-record.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

const openedAt = "2026-01-01T12:00:00.000Z";
const lane: Lane = { key: "demo-lane", title: "demo", thread: "slack:C1/1.2", brief: "", done: "x", openedAt };
let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());
const deps = (laneLaunched?: string[]) =>
  depsFor(world, fakeClock(Date.parse(openedAt)), state.dir, { hooks: laneLaunched ? { laneLaunched } : {} });

test("a launched lane is registered and handed to the placement hook with its terminal and thread", async () => {
  expect(await recordLaunch(deps(["notify", "{terminal}", "{thread}"]), lane, "t9")).toBe("");
  expect(world.calls).toEqual([["notify", "t9", "slack:C1/1.2"]]);
  expect((await deps().registry.read("demo-lane"))?.key).toBe("demo-lane");
});

test("a failed placement is named in the startup line and the lane stays registered", async () => {
  expect(await recordLaunch(deps(["show-lanes", "{terminal}"]), lane, "t9")).toBe(
    " (laneLaunched hook failed: unexpected show-lanes t9)",
  );
  expect((await deps().registry.read("demo-lane"))?.key).toBe("demo-lane");
});
