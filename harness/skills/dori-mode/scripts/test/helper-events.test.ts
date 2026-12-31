import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaneEventTracker } from "../src/lane-events.ts";
import { helperEvents } from "../src/helper-events.ts";
import { laneEventSink } from "../src/lane-bindings.ts";
import type { Registry } from "../src/registry.ts";

const terminal = (address: string, parent?: string) => ({
  address,
  state: "live",
  status: "working",
  labels: { "dori.lane": "a", ...(parent ? { "dori.parent": parent } : {}) },
});
test("parent, two helpers and unknown relation: only explicit distinct verified parentage can gather", () => {
  const tracker = new LaneEventTracker();
  const events = tracker.reconcile(
    [
      terminal("parent"),
      terminal("one", "parent"),
      terminal("two", "parent"),
      terminal("unknown"),
      terminal("self", "self"),
      terminal("missing", "nope"),
    ],
    1,
  );
  for (const id of ["one", "two"])
    expect(
      events.filter((e) => e.terminal === id).every((e) => e.helperVerified === true && e.helperParent === "parent"),
    ).toBe(true);
  expect(events.find((e) => e.terminal === "parent")?.helperParent).toBeUndefined();
  expect(events.find((e) => e.terminal === "unknown")?.helperParent).toBeUndefined();
  expect(events.find((e) => e.terminal === "self")?.helperVerified).toBe(false);
  expect(events.find((e) => e.terminal === "missing")?.helperVerified).toBe(false);
  for (const kind of ["status", "lost", "finished"] as const) {
    const found = tracker.apply({
      seq: kind === "status" ? 2 : kind === "lost" ? 3 : 4,
      type: kind,
      terminal: "one",
      data: { status: "blocked" },
    });
    expect(found[0]?.helperParent).toBe("parent");
  }
});

test("helper events cannot overwrite or clear the parent registry binding; parent stop is unchanged", async () => {
  const changes: unknown[] = [],
    logs: string[] = [],
    helpers: unknown[] = [];
  const lane = { key: "aa", status: "working", hcTerminal: "parent", sessionRef: { runtime: "hc", id: "parent" } };
  const registry = {
    read: async () => lane,
    update: async (...args: unknown[]) => changes.push(args),
  } as unknown as Registry;
  const sink = laneEventSink(
    registry,
    (line) => logs.push(line),
    (e) => {
      helpers.push(e);
    },
  );
  await sink({ lane: "aa", terminal: "one", kind: "finished", helperParent: "parent", helperVerified: true });
  expect(changes).toHaveLength(0);
  expect(helpers).toHaveLength(1);
  await sink({ lane: "aa", terminal: "parent", kind: "finished" });
  expect(changes).toHaveLength(1);
  expect(logs).toEqual(["DEAD_PANE aa parent"]);
});

test("helper original IDs, raw event and stop survive restart without a repeated snapshot or stop alarm", () => {
  const dir = mkdtempSync(join(tmpdir(), "helper-event-")),
    state = join(dir, "state"),
    inbox = join(dir, "inbox");
  try {
    const base = { lane: "a", terminal: "one", helperParent: "parent", helperVerified: true };
    let sink = helperEvents(state, inbox);
    sink({ ...base, kind: "created" });
    sink({ ...base, kind: "status", status: "working" });
    sink = helperEvents(state, inbox);
    sink({ ...base, kind: "created" });
    sink({ ...base, kind: "status", status: "working" });
    sink({ ...base, kind: "finished", reason: "exit" });
    sink({ ...base, kind: "removed" });
    const files = readdirSync(inbox)
      .filter((n) => n.endsWith(".json"))
      .map((n) => JSON.parse(readFileSync(join(inbox, n), "utf8")));
    expect(files).toHaveLength(3);
    expect(new Set(files.map((e) => e.eventId)).size).toBe(3);
    expect(files.filter((e) => e.kind === "halted")).toHaveLength(1);
    expect(files.every((e) => e.terminal === "one" && e.helperParent === "parent")).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
