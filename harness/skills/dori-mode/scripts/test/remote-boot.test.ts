// What `dori boot` and `dori sync` say about lanes on other machines.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { bootCheck } from "../src/boot.ts";
import { run } from "../src/run.ts";
import { syncRegistry } from "../src/sync.ts";
import { Worklog } from "../src/worklog.ts";
import { MACHINES, remoteWorld } from "./remote-world.ts";

const world = async () => {
  const s = await remoteWorld();
  for (const [key, at] of Object.entries(MACHINES)) await s.deps.registry.write(s.open(key, at));
  const { dir } = s.deps.registry;
  return {
    ...s,
    boot: () =>
      bootCheck({
        ...s.deps,
        reports: s.reports,
        worklog: new Worklog(s.state.dir),
        slack: async () => null,
        monitorDirs: [],
      }),
    records: () =>
      readdirSync(dir)
        .sort()
        .map((file) => [file, readFileSync(join(dir, file), "utf8")]),
  };
};

const about = (lines: readonly string[]) =>
  lines.filter((line) => /^(PANES|VANISHED|UNCHECKED|DRIFT)/.test(line)).map((line) => line.split(": ")[0]);

test("boot and sync show live lanes of three machines as live, and one that ended as ended", async () => {
  const s = await world();
  try {
    const live = await s.boot();
    expect(about(live.lines)).toEqual([
      "PANES lead=lead:p1 leadState=missing registeredLive=3 vanished=0 unregistered=0",
      "DRIFT n=0",
    ]);
    expect(live.exitCode).toBe(0);
    expect(await syncRegistry(s.deps, false)).toMatchObject({ drift: [], unchecked: [] });

    s.hub.finish("t48");
    s.hub.remove("jomarchy/t54");
    const ended = await s.boot();
    expect(about(ended.lines)).toEqual([
      "PANES lead=lead:p1 leadState=missing registeredLive=1 vanished=2 unregistered=0",
      "VANISHED hub pane=oracle-1/t48 status=working; ended on its machine; registry and worktrees preserved; no relaunch",
      "VANISHED jom pane=jomarchy/t54 status=working; ended on its machine; registry and worktrees preserved; no relaunch",
      "DRIFT n=2 hub jom",
    ]);
    expect(ended.exitCode).toBe(1);
    const { drift, unchecked } = await syncRegistry(s.deps, false);
    expect(drift.sort()).toEqual([
      "hub: pane oracle-1/t48 has ended but the lane is working",
      "jom: pane jomarchy/t54 has ended but the lane is working",
    ]);
    expect(unchecked).toEqual([]);
  } finally {
    s.state.done();
  }
});

test("a machine that hangs is asked once; its lanes are unchecked, not gone, and no record changes", async () => {
  const s = await world();
  try {
    await s.deps.registry.write(s.open("jom-two", ["jomarchy/t55", "jomarchy/t55"]));
    s.hub.hang("jomarchy");
    const before = s.records();
    const { lines, exitCode } = await s.boot();
    expect(about(lines)).toEqual([
      "PANES lead=lead:p1 leadState=missing registeredLive=2 vanished=0 unregistered=0 unchecked=2",
      "UNCHECKED jom pane=jomarchy/t54 status=working; may still be running, do not relaunch",
      "UNCHECKED jom-two pane=jomarchy/t55 status=working; may still be running, do not relaunch",
      "DRIFT n=0",
    ]);
    expect(lines.at(-1)).toStartWith("BOOT incomplete");
    expect(exitCode).toBe(1);
    expect(s.hub.calls("jomarchy")).toHaveLength(1);
    const { drift, unchecked } = await syncRegistry(s.deps, true);
    expect(drift).toEqual([]);
    expect(unchecked.sort().map((line) => line.split(": ").slice(0, 2).join(": "))).toEqual([
      "jom-two: pane jomarchy/t55 could not be checked and may still be running",
      "jom: pane jomarchy/t54 could not be checked and may still be running",
    ]);
    expect(s.hub.calls("jomarchy")).toHaveLength(2);
    expect(s.records()).toEqual(before);
  } finally {
    s.state.done();
  }
});

test("with the hub down, what the two commands print never calls a lane gone", async () => {
  const s = await world();
  try {
    s.hub.down();
    // This machine's own hc answers and knows no terminal.
    const bin = join(s.state.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "hc"), `#!/bin/sh\necho '{"terminals":[]}'\n`);
    chmodSync(join(bin, "hc"), 0o755);
    const dori = async (command: string) => {
      const env = {
        ...{ HOME: s.state.dir, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, DORI_RUNTIME: "hc" },
        ...{ DORI_CONFIG: join(s.state.dir, "none.json"), DORI_STATE_DIR: s.state.dir, DORI_TELEMETRY: "0" },
      };
      const cli = join(import.meta.dir, "..", "src", "cli.ts");
      const set = Object.entries(env).map(([name, value]) => `${name}=${value}`);
      return (await run(["env", "-i", ...set, process.execPath, cli, command])).out;
    };
    const [boot, sync] = [await dori("boot"), await dori("sync")];
    for (const key of Object.keys(MACHINES)) {
      expect(boot).toContain(`\nUNCHECKED ${key} pane=`);
      expect(sync).toMatch(new RegExp(`\\n- ${key}: pane \\S+ could not be checked and may still be running: `));
    }
    expect(boot).toContain("\nDRIFT n=0\n");
    expect(sync).toContain("\nDRIFT none\nUNCHECKED (3):\n");
    expect(`${boot}${sync}`).not.toMatch(/VANISHED|gone|ended/);
  } finally {
    s.state.done();
  }
});
