import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { prepareLaunch } from "../src/launch.ts";
import type { LaunchInput } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const section = (rule: string): string =>
  `**무엇이 모으기인가.** 에이전트가 여는 것이다.\n\n- 받은 주소 한 쪽만 읽으면 \`해당 없음\`이다.\n\n공개 페이지도 같다.\n\n1. **${rule}**`;
const collectMd = (rule: string): string =>
  `# 바깥 사이트에서 모으기\n\n*여기 오는 때*: 조사\n\n${section(rule)}\n\n<!-- 판례 -->\n- 판례 줄\n<!-- /판례 -->\n`;
const SCOPE = "바깥 사이트를 열지 않는 레인에는 적용되지 않는다";
const MISSING =
  "수집 규칙 원문을 붙이지 못했다. 바깥 사이트는 받은 주소 한 쪽만 읽고, 더 열기 전에 lead에게 원문을 받는다";
const count = (text: string, part: string): number => text.split(part).length - 1;

const setup = async () => {
  const state = withState();
  const home = join(state.dir, "home");
  const file = join(home, "policies", "tree", "lanes", "collect.md");
  mkdirSync(join(home, "policies", "tree", "lanes"), { recursive: true });
  // The lines about secrets and processes (footer-safety.test.ts) come from here; without it a launch warns of that too.
  await Bun.write(
    join(home, "policies", "lane-brief-template.md"),
    "## 비밀값\n\n- 비밀\n\n## 프로세스 종료\n\n- 종료\n",
  );
  const brief = join(state.dir, "brief.md");
  await Bun.write(brief, "# brief\nfix the login\n");
  const base = depsFor(newWorld(), fakeClock(0), state.dir);
  const deps = { ...base, env: { IYEN_HOME: home } };
  const input = { key: "collect-lane", title: "c", brief, done: "merged acme/app#1", thread: "slack:C1/1.2" };
  const prepare = (extra: Partial<LaunchInput> = {}, agent = "omo") =>
    prepareLaunch({ ...deps, config: { ...deps.config, agentCommand: [agent, "{prompt}"] } }, { ...input, ...extra });
  return { file, brief, prepare, [Symbol.dispose]: () => state.done() };
};

const remote = { outbox: { tool: "/home/x/.dori/outbox.sh" } as NonNullable<LaunchInput["outbox"]> };

test("every lane, pi or not, here or on another machine, ends its footer with the section as the file has it", async () => {
  using s = await setup();
  await Bun.write(s.file, collectMd("약관을 확인한다"));
  for (const where of [{}, remote]) {
    for (const agent of ["pi", "omo"]) {
      const { preamble, warnings } = await s.prepare(where, agent);
      expect(preamble).toContain(`${SCOPE}.\n\n${section("약관을 확인한다")}\n<!-- dori launch: footer end -->`);
      expect(preamble).not.toContain("판례 줄");
      expect(preamble).not.toContain("*여기 오는 때*");
      expect(warnings).toEqual([]);
    }
  }
});

test("the next launch follows an edit of the file, and a relaunch of the same brief carries the rules once", async () => {
  using s = await setup();
  await Bun.write(s.file, collectMd("옛 규칙"));
  await Bun.write(s.brief, (await s.prepare()).preamble);
  await Bun.write(s.file, collectMd("새 규칙"));
  const { preamble } = await s.prepare();
  expect(count(preamble, "**무엇이 모으기인가.")).toBe(1);
  expect(preamble).toContain("새 규칙");
  expect(preamble).not.toContain("옛 규칙");
  expect(count(preamble, "fix the login")).toBe(1);
});

test("without the file or its markers the lane still launches, limited to one page, and launch warns", async () => {
  using s = await setup();
  for (const content of [undefined, "# 모으기\n\n<!-- 판례 -->\n", "**무엇이 모으기인가.** 끝 표시 없음\n"]) {
    if (content !== undefined) await Bun.write(s.file, content);
    for (const where of [{}, remote]) {
      const { preamble, warnings } = await s.prepare(where);
      expect(preamble).toContain(`${MISSING}\n<!-- dori launch: footer end -->`);
      expect(warnings).toEqual([expect.stringContaining(`COLLECT_WARNING ${s.file}: `)]);
    }
  }
});
