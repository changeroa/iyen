import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { prepareLaunch } from "../src/launch.ts";
import { Reports } from "../src/reports.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

test("the launched lane report command journals and queues without a second pane send", async () => {
  const state = withState();
  try {
    const inboxDir = join(state.dir, "inbox");
    const deps = depsFor(newWorld(), fakeClock(0), state.dir, { inboxDir });
    const brief = join(state.dir, "brief.md");
    await Bun.write(brief, "Verify delivery");
    const { lane, preamble } = await prepareLaunch(deps, {
      key: "test-lane",
      title: "test",
      brief,
      done: "merged acme/app#1",
    });
    expect(preamble).not.toContain("send-text");
    await deps.registry.write(lane);
    const config = join(state.dir, "config.json");
    await Bun.write(config, JSON.stringify({ stateDir: state.dir, inboxDir }));
    const cli = join(import.meta.dir, "../src/cli.ts");
    const proc = Bun.spawn([process.execPath, cli, "report", lane.key, "--kind", "done", "--text", "verified"], {
      env: { ...process.env, DORI_CONFIG: config, DORI_STATE_DIR: state.dir, DORI_INBOX_DIR: "" },
      stderr: "inherit",
    });
    expect(await proc.exited).toBe(0);
    expect(new Reports(state.dir).read(lane.key)?.state).toBe("done");
    const names = readdirSync(inboxDir);
    expect(names).toHaveLength(1);
    expect(await Bun.file(join(inboxDir, names[0] ?? "")).json()).toMatchObject({
      key: lane.key,
      source: "lane",
      class: "needed",
      kind: "done",
      text: "verified",
    });
  } finally {
    state.done();
  }
});
