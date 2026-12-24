import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DoriConfig } from "../src/config.ts";
import { type Lane, Registry, withStatus } from "../src/registry.ts";
import { Reports } from "../src/reports.ts";
import { silenceTick } from "../src/silence.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-12-24T01:00:00.000Z");
const MIN = 60_000;
const THREAD = "slack:C0TEST/1.1";
const base: Lane = {
  key: "quiet-lane",
  title: "t",
  thread: THREAD,
  brief: "/b.md",
  done: "merged acme/app#1",
  openedAt: new Date(T0).toISOString(),
  status: "working",
  reportProtocol: "jsonl-v1",
};
const world = async (patch: Partial<Lane> = {}, config: Partial<DoriConfig> = {}) => {
  const state = withState();
  const w = newWorld();
  const clock = fakeClock(T0);
  const deps = depsFor(w, clock, state.dir, { hooks: { threadReply: ["notify", "{thread}", "{text}"] }, ...config });
  await deps.registry.write({ ...base, ...patch });
  const told = new Map<string, string>();
  return {
    ...{ state, deps, reports: new Reports(state.dir), sent: () => w.calls.filter(([cmd]) => cmd === "notify") },
    tickAt: (minutes: number, from = deps) => {
      clock.at = T0 + minutes * MIN;
      return silenceTick(from, told);
    },
  };
};

test("a lane with no report gets nothing at 1 h 59 min, one alert at 2 h, and no more after that", async () => {
  const { state, tickAt, sent } = await world();
  try {
    expect(await tickAt(119)).toEqual([]);
    expect(sent()).toEqual([]);
    expect(await tickAt(120)).toEqual([`LANE_SILENT quiet-lane since 2026-12-24T01:00:00.000Z; told ${THREAD}`]);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.[1]).toBe(THREAD);
    expect(sent()[0]?.[2]).toContain("quiet-lane");
    expect(sent()[0]?.[2]).toContain("2026-12-24 10:00 KST");
    expect(await tickAt(120.5)).toEqual([]);
    expect(await tickAt(600)).toEqual([]);
    expect(sent()).toHaveLength(1);
  } finally {
    state.done();
  }
});

test("the two hours count from the last report, and each new silence is told once", async () => {
  const { state, tickAt, sent, reports } = await world();
  try {
    reports.report("quiet-lane", "milestone", "half way", T0 + 90 * MIN);
    expect(await tickAt(209)).toEqual([]);
    expect(await tickAt(210)).toHaveLength(1);
    expect(sent()[0]?.[2]).toContain("2026-12-24 11:30 KST");
    reports.report("quiet-lane", "milestone", "back", T0 + 220 * MIN);
    expect(await tickAt(339)).toEqual([]);
    expect(await tickAt(340)).toHaveLength(1);
    expect(await tickAt(341)).toEqual([]);
    expect(sent()).toHaveLength(2);
  } finally {
    state.done();
  }
});

test("a failed send is tried again on the next tick and named once", async () => {
  const { state, tickAt, sent, deps } = await world();
  try {
    const failing = { ...deps, run: async () => ({ code: 1, out: "", err: "event_context_mismatch" }) };
    expect(await tickAt(120, failing)).toEqual([
      "LANE_SILENT_WARN quiet-lane alert not sent, trying again: event_context_mismatch",
    ]);
    expect(await tickAt(120.5, failing)).toEqual([]);
    expect((await deps.registry.read("quiet-lane"))?.silenceAlertedFor).toBeUndefined();
    expect(await tickAt(121)).toHaveLength(1);
    expect(await tickAt(122)).toEqual([]);
    expect(sent()).toHaveLength(1);
  } finally {
    state.done();
  }
});

test("a writer that still holds the lane as it was before the alert does not bring the alert back", async () => {
  const { state, tickAt, sent, deps } = await world();
  try {
    const old = await deps.registry.read("quiet-lane");
    expect(await tickAt(120)).toHaveLength(1);
    await deps.registry.write({ ...(old ?? base), lastNudgeAt: 1 });
    expect(await tickAt(121)).toEqual([]);
    expect(sent()).toHaveLength(1);
  } finally {
    state.done();
  }
});

test("lanes that are not at work, and lanes without a thread, are never told", async () => {
  const at = new Date(T0).toISOString();
  for (const patch of [
    { thread: "none" },
    withStatus(base, "paused", "wait", at),
    withStatus(base, "done-claimed", "claimed", at, { claim: { at, evidence: "e" } }),
    withStatus(base, "verified-done", "ok", at),
    withStatus(base, "closed", "bye", at, { closedAt: at }),
  ]) {
    const { state, tickAt, sent } = await world(patch);
    try {
      expect(await tickAt(600)).toEqual([]);
      expect(sent()).toEqual([]);
    } finally {
      state.done();
    }
  }
});

test("a resumed lane and a lane sent back to work start their two hours again", async () => {
  const later = T0 + 300 * MIN;
  const at = new Date(later).toISOString();
  for (const patch of [
    withStatus(base, "working", "go", at, { lastReplyAt: later }),
    withStatus(base, "not-done", "fix it", at, { claim: { at, evidence: "e" } }),
  ]) {
    const { state, tickAt } = await world(patch);
    try {
      expect(await tickAt(419)).toEqual([]);
      expect(await tickAt(420)).toHaveLength(1);
    } finally {
      state.done();
    }
  }
});

test("a damaged journal or a missing hook is named once and sends nothing", async () => {
  const broken = await world();
  const unset = await world({}, { hooks: {} });
  try {
    broken.reports.report("quiet-lane", "milestone", "x", T0);
    writeFileSync(broken.reports.path("quiet-lane"), "not json\n");
    expect((await broken.tickAt(120))[0]).toStartWith("LANE_SILENT_WARN quiet-lane report journal unreadable");
    expect(await broken.tickAt(121)).toEqual([]);
    expect(broken.sent()).toEqual([]);
    expect((await unset.tickAt(120))[0]).toContain("hooks.threadReply is not set");
    expect(await unset.tickAt(121)).toEqual([]);
  } finally {
    broken.state.done();
    unset.state.done();
  }
});

test("dori watch alerts on its own, and a restarted watch does not repeat it", async () => {
  const state = withState();
  const sent = join(state.dir, "sent");
  const hook = join(state.dir, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${sent}'\n`);
  chmodSync(hook, 0o755);
  const config = join(state.dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({ runtime: "herdr", stateDir: state.dir, hooks: { threadReply: [hook, "{thread}"] } }),
  );
  const registry = new Registry(state.dir);
  const write = (key: string) =>
    registry.write({ ...base, key, openedAt: new Date(Date.now() - 121 * MIN).toISOString() });
  /** Runs the real command until it has told the thread of `key`. */
  const watchUntil = async (key: string): Promise<string> => {
    const child = Bun.spawn([process.execPath, new URL("../src/cli.ts", import.meta.url).pathname, "watch"], {
      env: { ...process.env, DORI_CONFIG: config, DORI_STATE_DIR: state.dir },
      stdout: "pipe",
      stderr: "inherit",
    });
    let out = "";
    for await (const chunk of child.stdout) {
      out += new TextDecoder().decode(chunk);
      if (out.includes(`LANE_SILENT ${key} `)) break;
    }
    child.kill();
    await child.exited;
    return out;
  };
  try {
    await write("first");
    await watchUntil("first");
    await write("second");
    expect(await watchUntil("second")).not.toContain("LANE_SILENT first");
    expect(existsSync(sent) && readFileSync(sent, "utf8")).toBe(`${THREAD}\n${THREAD}\n`);
  } finally {
    state.done();
  }
});
