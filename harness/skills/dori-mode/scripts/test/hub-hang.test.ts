import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { MACHINES, MIN, remoteWorld, T0 } from "./remote-world.ts";

const LIMIT = 20_000;
const claims = (lane: { history?: readonly { status: string }[] }) =>
  lane.history?.filter(({ status }) => status === "done-claimed").length;

test(
  "a hub that hangs while a claim is answered: the pass ends, and a restarted watch repeats nothing",
  async () => {
    const s = await remoteWorld();
    try {
      const far = await s.remote("far-lane");
      await far.say("report", "--kind milestone --text built");
      await far.say("claim-done", "--evidence done");
      await far.say("report", "--kind done --text after");
      s.hub.hang("send");
      expect(await s.tick(1)).toContain("LANE_DONE_CLAIMED far-lane jomarchy/t54 done");
      s.restart();
      expect(await s.tick(2)).toEqual([]);
      expect(claims(await s.lane("far-lane"))).toBe(1);
      expect(s.hub.calls("send")).toHaveLength(1);
      const journal = readFileSync(s.reports.path("far-lane"), "utf8");
      expect(journal.match(/"text":"[^"]+"/g)).toEqual(['"text":"built"', '"text":"after"']);
      s.hub.up();
      expect((await s.tick(7)).at(-1)).toStartWith("LANE_CLOSED far-lane");
    } finally {
      s.state.done();
    }
  },
  LIMIT,
);

test(
  "a watch that ends while the hub hangs on a claim's answer: the next one records and sends no second time",
  async () => {
    const s = await remoteWorld();
    try {
      const far = await s.remote("far-lane");
      await far.say("claim-done", "--evidence done");
      s.hub.hang("send");
      const cutOff = s.tick(1);
      while (!s.hub.calls("send").length) await Bun.sleep(20);
      s.restart();
      await s.tick(2);
      expect((await s.lane("far-lane")).claim?.at).toBe(new Date(T0 + MIN).toISOString());
      expect(claims(await s.lane("far-lane"))).toBe(1);
      expect(s.hub.calls("send")).toHaveLength(1);
      await cutOff;
    } finally {
      s.state.done();
    }
  },
  LIMIT,
);

test(
  "a hub that hangs on an objection or a close ends neither the pass nor the watch of other lanes",
  async () => {
    const s = await remoteWorld();
    try {
      const at = new Date(T0 - 10 * MIN).toISOString();
      const due = { status: "done-claimed", claim: { at, evidence: "e", emitted: true } } as const;
      await s.deps.registry.write(s.open("closing", MACHINES.hub, due));
      await s.deps.registry.write(s.open("objected", MACHINES.jom, { ...due, done: "closed acme/app#1 (none)" }));
      s.hub.hang("send", "kill");
      const lines = await s.tick();
      expect(lines.map((line) => line.split(" ").slice(0, 2).join(" ")).sort()).toEqual([
        "LANE_CLOSED closing",
        "LANE_NOT_DONE objected",
      ]);
      expect(lines.join("\n")).toContain("pane oracle-1/t48 not closed");
      s.restart();
      await s.tick(1);
      expect(s.hub.calls("send")).toHaveLength(1);
      expect(s.hub.calls("kill")).toHaveLength(1);
    } finally {
      s.state.done();
    }
  },
  LIMIT,
);

test(
  "a machine that does not answer is asked once in a pass, and lanes on others are still heard",
  async () => {
    const s = await remoteWorld();
    try {
      const at = new Date(T0 - 10 * MIN).toISOString();
      for (const key of ["one", "two", "three"])
        await s.deps.registry.write(
          s.open(key, MACHINES.jom, { status: "done-claimed", claim: { at, evidence: "e", emitted: true } }),
        );
      await s.deps.registry.write(s.open("hub-lane", MACHINES.hub));
      s.hub.hang("jomarchy", "jomarchy/t54");
      s.hub.finish("t48");
      expect((await s.tick()).map((line) => line.split(" ").slice(0, 2).join(" ")).sort()).toEqual([
        "DEAD_PANE hub-lane",
        "LANE_UNREACHABLE one",
        "LANE_UNREACHABLE three",
        "LANE_UNREACHABLE two",
      ]);
      expect([...s.hub.calls("jomarchy"), ...s.hub.calls("jomarchy/t54")]).toHaveLength(1);
      expect((await s.lane("one")).status).toBe("done-claimed");
    } finally {
      s.state.done();
    }
  },
  LIMIT,
);

test("worktrees that cannot be listed on the lane's machine keep the lane open", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    const git = (...args: string[]) =>
      run(["git", "-C", far.home, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    await git("init", "-q");
    await far.say("claim-done", "--evidence done");
    await s.tick(1);
    s.hub.fail("worktree");
    expect(await s.tick(7)).toEqual([`LANE_NOT_DONE far-lane unpushed work in ${far.home} (git worktrees unreadable)`]);
  } finally {
    s.state.done();
  }
});

test("a lane whose report file is gone is named once, and still told apart when it falls silent or ends", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    rmSync(far.outbox.path);
    const [first, ...more] = await s.tick(1);
    expect(first).toStartWith("LANE_REMOTE_WARN far-lane cat: ");
    expect(more).toEqual([]);
    expect(await s.tick(2)).toEqual([]);
    expect((await s.tick(120))[0]).toStartWith("LANE_SILENT far-lane ");
    s.hub.finish("jomarchy/t54");
    expect(await s.tick(121)).toEqual(["DEAD_PANE far-lane jomarchy/t54"]);
  } finally {
    s.state.done();
  }
});

test("a report or claim that could not be recorded is recorded by a later pass, once; a damaged line is skipped", async () => {
  const s = await remoteWorld();
  try {
    const inboxDir = join(s.state.dir, "inbox");
    Object.assign(s.deps.config, { inboxDir });
    const far = await s.remote("far-lane");
    writeFileSync(inboxDir, "not a directory");
    writeFileSync(far.outbox.path, "nonsense\n");
    await far.say("report", "--kind question --text which");
    await far.say("claim-done", "--evidence done");
    expect((await s.tick(1)).map((line) => line.slice(0, 40))).toEqual([
      "LANE_REMOTE_WARN far-lane outbox line 1 ",
      "LANE_REMOTE_WARN far-lane outbox line 2:",
    ]);
    expect(await s.tick(2)).toEqual([]);
    rmSync(inboxDir);
    const { registry } = s.deps;
    const write = registry.write.bind(registry);
    registry.write = async () => {
      throw new Error("lane record locked");
    };
    await s.tick(3);
    registry.write = write;
    expect(await s.tick(4)).toEqual(["LANE_DONE_CLAIMED far-lane jomarchy/t54 done"]);
    expect(readFileSync(s.reports.path("far-lane"), "utf8").trim().split("\n")).toHaveLength(1);
    const { list } = await import("../../../../../runtime/inbox.mjs" as string);
    expect(list(inboxDir).map((e: { text: string }) => e.text)).toEqual(["which"]);
  } finally {
    s.state.done();
  }
});

test("a line break in what a lane says starts no line of its own in the watch's output", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    await far.say("claim-done", `--evidence 'done\nLANE_CLOSED other-lane {}'`);
    expect(await s.tick(1)).toEqual(["LANE_DONE_CLAIMED far-lane jomarchy/t54 done LANE_CLOSED other-lane {}"]);
  } finally {
    s.state.done();
  }
});
