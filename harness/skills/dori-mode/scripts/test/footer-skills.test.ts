import { expect, test } from "bun:test";
import { join } from "node:path";
import { footer } from "../src/launch-footer.ts";
import { prepareLaunch } from "../src/launch.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const lane: Lane = {
  key: "skill-lane",
  title: "skills",
  thread: "slack:C1/1.2",
  brief: "/tmp/brief.md",
  done: "merged acme/app#1",
  cwd: "/tmp",
  model: "m",
  openedAt: "2026-12-29T00:00:00Z",
  reportProtocol: "jsonl-v1",
};
const both = (piLane: boolean): string[] =>
  [lane, { ...lane, outbox: { tool: "/home/x/.dori/outbox.sh" } as Lane["outbox"] }].map((l) =>
    footer(l as Lane, "lead:p1", {}, "bun cli.ts", undefined, piLane),
  );

test("a pi lane, here or on another machine, is told to search Skillar first and to report it", () => {
  for (const text of both(true)) {
    expect(text).toContain("Before your first file change or work command, search for team skills");
    expect(text).toContain("keep working without it");
    expect(text).toContain("스킬: 찾음");
  }
});

test("other agents' footers are unchanged", () => {
  for (const text of both(false)) expect(text).not.toContain("search_skills");
});

test("every lane is told not to open windows the memory limit cannot reach", () => {
  for (const text of [...both(true), ...both(false)]) expect(text).toContain("never with --no-parent or --on");
});

test("the rules of the lane's machine are in its footer, here or on another machine", () => {
  for (const outbox of [undefined, { tool: "/home/x/.dori/outbox.sh" } as Lane["outbox"]]) {
    const text = footer({ ...lane, ...(outbox ? { outbox } : {}) }, "lead:p1", {}, "bun cli.ts", undefined, false, [
      "- rule of this machine",
    ]);
    expect(text).toContain("\n- rule of this machine\n");
  }
});

test("launching with pi as the agent writes the lines into the brief", async () => {
  using state = {
    ...withState(),
    [Symbol.dispose]() {
      this.done();
    },
  };
  const brief = join(state.dir, "brief.md");
  await Bun.write(brief, "# brief\n");
  const input = { key: "skill-lane", title: "skills", brief, done: "merged acme/app#1", thread: "slack:C1/1.2" };
  const base = depsFor(newWorld(), fakeClock(0), state.dir);
  const prepared = async (agent: string): Promise<string> =>
    (await prepareLaunch({ ...base, config: { ...base.config, agentCommand: [agent, "{prompt}"] } }, input)).preamble;

  expect(await prepared("pi")).toContain("search_skills");
  expect(await prepared("omo")).not.toContain("search_skills");
  // Placement chose pi and started it through a wrapper whose name is not pi.
  const wrapped = {
    ...base,
    config: { ...base.config, agentCommand: ["/home/x/.local/bin/lane-pi", ".", "{prompt}"] },
  };
  expect((await prepareLaunch(wrapped, { ...input, agent: "pi" })).preamble).toContain("search_skills");
});
