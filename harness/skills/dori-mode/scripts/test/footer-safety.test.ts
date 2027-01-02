import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SAFETY_FALLBACK } from "../src/brief-rules.ts";
import { prepareLaunch } from "../src/launch.ts";
import type { LaunchInput } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const template = (secret: string): string =>
  `# 레인 브리프 템플릿\n\n- 목표:\n\n## 비밀값\n\n들어간다.\n\n- ${secret}\n- 로그인 줄\n\n## 프로세스 종료\n\n들어간다.\n\n- 종료 줄\n\n## 그 밖\n\n- 다른 줄\n`;
const remote = { outbox: { tool: "/home/x/.dori/outbox.sh" } as NonNullable<LaunchInput["outbox"]> };
const count = (text: string, part: string): number => text.split(part).length - 1;

const setup = async () => {
  const state = withState();
  const home = join(state.dir, "home");
  mkdirSync(join(home, "policies"), { recursive: true });
  const file = join(home, "policies", "lane-brief-template.md");
  const brief = join(state.dir, "brief.md");
  await Bun.write(brief, "# brief\nfix the login\n");
  const base = depsFor(newWorld(), fakeClock(0), state.dir);
  const deps = { ...base, env: { IYEN_HOME: home } };
  const input = { key: "safe-lane", title: "s", brief, done: "merged acme/app#1", thread: "slack:C1/1.2" };
  const prepare = (extra: Partial<LaunchInput> = {}, agent = "omo") =>
    prepareLaunch({ ...deps, config: { ...deps.config, agentCommand: [agent, "{prompt}"] } }, { ...input, ...extra });
  return { file, brief, prepare, [Symbol.dispose]: () => state.done() };
};

test("every lane, pi or not, here or on another machine, carries the template's three lines as written", async () => {
  using s = await setup();
  await Bun.write(s.file, template("비밀 줄"));
  for (const where of [{}, remote]) {
    for (const agent of ["pi", "omo"]) {
      const { preamble, warnings } = await s.prepare(where, agent);
      expect(preamble).toContain("\n- 비밀 줄\n- 로그인 줄\n- 종료 줄\n\n");
      expect(preamble).not.toContain("- 다른 줄");
      expect(warnings.filter((w) => w.startsWith("SAFETY"))).toEqual([]);
    }
  }
});

test("a relaunch of the same brief carries the lines once, and follows an edit", async () => {
  using s = await setup();
  await Bun.write(s.file, template("옛 줄"));
  await Bun.write(s.brief, (await s.prepare()).preamble);
  await Bun.write(s.file, template("새 줄"));
  const { preamble } = await s.prepare();
  expect(preamble).not.toContain("옛 줄");
  for (const line of ["- 새 줄", "- 로그인 줄", "- 종료 줄"]) expect(count(preamble, line)).toBe(1);
});

test("without the template the lane still gets the lines, and the launch says so", async () => {
  using s = await setup();
  const { preamble, warnings } = await s.prepare();
  expect(preamble).toContain(SAFETY_FALLBACK);
  expect(warnings.some((w) => w.startsWith("SAFETY_RULES_WARNING"))).toBe(true);
});
