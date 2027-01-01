import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { MIN, remoteWorld, T0 } from "./remote-world.ts";

test("a remote lane's footer names only its own script, and its reports reach the journal and the inbox", async () => {
  const s = await remoteWorld();
  try {
    const inboxDir = join(s.state.dir, "inbox");
    Object.assign(s.deps.config, { inboxDir });
    const far = await s.remote("far-lane");
    expect(far.text).not.toContain("cli.ts");
    expect(far.text).not.toContain(process.cwd());
    const said = `it's "done" \\ $HOME 50% — 절반 끝`;
    expect((await far.say("report", `--kind milestone --text 'it'\\''s "done" \\ $HOME 50% — 절반 끝'`)).code).toBe(0);
    expect((await far.say("report", "--kind question --text 'line one\nline two'")).code).toBe(0);
    // A line that is still being written waits.
    writeFileSync(far.outbox.path, `${readFileSync(far.outbox.path, "utf8")}report 2026`);
    expect(await s.tick(1)).toEqual([]);
    const journal = () =>
      readFileSync(s.reports.path("far-lane"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
    expect(journal().map(({ kind, text }) => [kind, text])).toEqual([
      ["milestone", said],
      ["question", "line one\nline two"],
    ]);
    await s.tick(2);
    expect(journal()).toHaveLength(2);
    const { list } = await import("../../../../../runtime/inbox.mjs" as string);
    expect(
      list(inboxDir)
        .map((e: { source: string; text: string }) => [e.source, e.text])
        .sort(),
    ).toEqual(
      [
        ["lane", said],
        ["lane", "line one\nline two"],
      ].sort(),
    );
  } finally {
    s.state.done();
  }
});

test("the script refuses what the lead could not read, and writes nothing", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    for (const [command, rest] of [
      ["report", "--kind finished --text x"],
      ["report", "--kind milestone --text ' '"],
      ["report", "--kind milestone --text"],
      ["claim-done", "--text x"],
    ] as const)
      expect((await far.say(command, rest)).code).toBe(1);
    expect(readFileSync(far.outbox.path, "utf8")).toBe("");
  } finally {
    s.state.done();
  }
});

test("a remote lane that reports is not called silent; one that stops is, once", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    const iso = (minutes: number) => new Date(T0 + minutes * MIN).toISOString();
    const reportAt = (minutes: number) =>
      writeFileSync(far.outbox.path, `${readFileSync(far.outbox.path, "utf8")}report ${iso(minutes)} milestone eA==\n`);
    for (const minutes of [100, 200, 300]) {
      reportAt(minutes);
      expect(await s.tick(minutes + 19)).toEqual(["LANE_REPORT [REPORT] far-lane | milestone | x"]);
    }
    expect(await s.tick(419)).toEqual([]);
    expect(await s.tick(420)).toHaveLength(1);
    expect(await s.tick(421)).toEqual([]);
    expect(s.notified()).toHaveLength(1);
  } finally {
    s.state.done();
  }
});

test("a remote done claim is recorded once, answered in its own terminal, and closed there", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    expect((await far.say("claim-done", "--evidence 'PR 1 merged'")).code).toBe(0);
    expect(await s.tick(1)).toEqual(["LANE_DONE_CLAIMED far-lane jomarchy/t54 PR 1 merged"]);
    expect((await s.lane("far-lane")).claim?.evidence).toBe("PR 1 merged");
    // Nothing is typed into the lane: that would cost it a turn.
    expect(s.hub.calls("send")).toEqual([]);
    // Its machine is away when the claim is due: the claim waits, nothing is sent back to work.
    s.hub.down();
    expect((await s.tick(7))[0]).toStartWith("LANE_UNREACHABLE");
    expect((await s.lane("far-lane")).status).toBe("done-claimed");
    s.hub.up();
    expect((await s.tick(8)).at(-1)).toStartWith("LANE_CLOSED far-lane");
    expect(s.hub.calls("kill")).toEqual([["kill", "jomarchy/t54"]]);
    expect(Object.keys(s.hub.terms())).not.toContain("jomarchy/t54");
    expect(s.localHc()).toEqual([]);
  } finally {
    s.state.done();
  }
});

test.each([5, 12])(
  "the report script says a claim closes after %i minutes, and a report says nothing of it",
  async (min) => {
    const s = await remoteWorld({ closeAfterMin: min });
    try {
      const far = await s.remote("far-lane");
      const hhmm = (at: number) => new Date(at + min * MIN).toISOString().slice(11, 16);
      const before = hhmm(Date.now());
      const claim = await far.say("claim-done", "--evidence done");
      const after = hhmm(Date.now());
      expect([before, after]).toContain(claim.out.match(/closes after (\d\d:\d\d)Z/)?.[1] ?? "");
      expect(claim.out).toContain("an objection arrives here as [LEAD] not done");
      expect((await far.say("report", "--kind milestone --text x")).out).not.toContain("closes after");
    } finally {
      s.state.done();
    }
  },
);

test("unpushed work on the lane's machine sends the claim back", async () => {
  const s = await remoteWorld();
  try {
    const far = await s.remote("far-lane");
    const git = (...args: string[]) =>
      run(["git", "-C", far.home, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    await git("init", "-q");
    await git("commit", "-q", "--allow-empty", "-m", "not pushed");
    await far.say("claim-done", "--evidence done");
    await s.tick(1);
    expect(await s.tick(7)).toEqual([`LANE_NOT_DONE far-lane unpushed work in ${far.home}`]);
  } finally {
    s.state.done();
  }
});
