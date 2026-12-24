import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Lane, withStatus } from "../src/registry.ts";
import { silenceTick } from "../src/silence.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-12-24T01:00:00.000Z");
const MIN = 60_000;
const lane = (key: string, patch: Partial<Lane> = {}): Lane => ({
  ...{ key, title: "t", thread: `slack:C0/${key}`, brief: "/b.md", done: "merged acme/app#1", status: "working" },
  ...{ openedAt: new Date(T0).toISOString(), reportProtocol: "jsonl-v1" },
  ...patch,
});

/** `onSend` runs while the hook of a lane does, before it succeeds. */
const world = async (lanes: readonly Lane[], onSend: (thread: string) => Promise<void> = async () => {}) => {
  const state = withState();
  const clock = fakeClock(T0);
  const threads: string[] = [];
  const base = depsFor(newWorld(), clock, state.dir, { hooks: { threadReply: ["notify", "{thread}"] } });
  const deps = {
    ...base,
    run: async ([, thread = ""]: readonly string[]) => {
      threads.push(thread);
      await onSend(thread);
      return { code: 0, out: "", err: "" };
    },
  };
  for (const each of lanes) await deps.registry.write(each);
  const told = new Map<string, string>();
  const sent = new Map<string, string>();
  return {
    ...{ state, deps, threads },
    tickAt: (minutes: number) => {
      clock.at = T0 + minutes * MIN;
      return silenceTick(deps, told, sent);
    },
  };
};

test("an adopted lane, whose reports are only on its screen, is never called silent", async () => {
  const s = await world([lane("adopted", { reportProtocol: undefined })]);
  try {
    expect(await s.tickAt(600)).toEqual([]);
    expect(s.threads).toEqual([]);
  } finally {
    s.state.done();
  }
});

test("an alert that was sent but could not be recorded is not sent again; the record is retried", async () => {
  const s = await world([lane("quiet")]);
  try {
    const { registry } = s.deps;
    const update = registry.update.bind(registry);
    registry.update = async () => {
      throw new Error("disk full");
    };
    expect(await s.tickAt(120)).toEqual([
      "LANE_SILENT_WARN quiet alert sent but not recorded, recording again: Error: disk full",
    ]);
    expect(await s.tickAt(120.5)).toEqual([]);
    registry.update = update;
    expect((await s.tickAt(121))[0]).toStartWith("LANE_SILENT quiet ");
    expect((await registry.read("quiet"))?.silenceAlertedFor).toBe(new Date(T0).toISOString());
    expect(await s.tickAt(122)).toEqual([]);
    expect(s.threads).toEqual(["slack:C0/quiet"]);
  } finally {
    s.state.done();
  }
});

test("lanes with a broken record are named once and keep no other lane from its alert", async () => {
  const s = await world([lane("a-bad", { openedAt: "yesterday" }), lane("quiet"), lane("z-bad", { openedAt: "?" })]);
  try {
    writeFileSync(join(s.deps.registry.dir, "torn.json"), "{");
    const first = (await s.tickAt(120)).map((line) => line.split(" ").slice(0, 2).join(" "));
    expect(first.sort()).toEqual([
      "LANE_SILENT quiet",
      "LANE_SILENT_WARN a-bad",
      "LANE_SILENT_WARN torn",
      "LANE_SILENT_WARN z-bad",
    ]);
    expect(await s.tickAt(121)).toEqual([]);
    expect(s.threads).toEqual(["slack:C0/quiet"]);
  } finally {
    s.state.done();
  }
});

test("a lane that is paused, or heard from, while the alert before it is sent gets none", async () => {
  const at = new Date(T0 + 120 * MIN).toISOString();
  for (const change of [
    (l: Lane) => withStatus(l, "paused", "wait", at),
    (l: Lane): Lane => ({ ...l, lastReplyAt: Date.parse(at) }),
  ]) {
    // Which of the two comes first is up to the directory.
    const s = await world([lane("one"), lane("two")], async (thread) => {
      await s.deps.registry.update(thread.endsWith("/one") ? "two" : "one", change);
    });
    try {
      expect(await s.tickAt(120)).toHaveLength(1);
      expect(s.threads).toHaveLength(1);
    } finally {
      s.state.done();
    }
  }
});

test("an objection starts the two hours again, however old the claim is", async () => {
  const early = new Date(T0).toISOString();
  const at = new Date(T0 + 300 * MIN).toISOString();
  const s = await world([
    withStatus(lane("sent-back"), "not-done", "fix it", at, {
      claim: { at: early, evidence: "e" },
      objection: { at, reasons: ["fix it"] },
    }),
  ]);
  try {
    expect(await s.tickAt(419)).toEqual([]);
    expect(await s.tickAt(420)).toHaveLength(1);
  } finally {
    s.state.done();
  }
});
