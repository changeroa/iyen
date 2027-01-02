import { afterEach, beforeEach, expect, test } from "bun:test";

import { claimDone, watchTick } from "../src/done-flow.ts";
import { leadObjection } from "../src/objection.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, withState, type World } from "./fakes.ts";
import { FAR, farLane } from "./remote-world.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const lane: Lane = {
  key: "demo-lane",
  title: "demo",
  thread: "chat:team/123",
  pane: "w:p1",
  brief: "/briefs/demo.md",
  done: "merged acme/app#1; closed acme/app#2",
  cwd: "/repo",
  openedAt: new Date(T0).toISOString(),
};
const NOT_DELIVERED = "레인에 전달되지 않음: ";
const UNCONFIRMED = "전달 확인 못 함, 다시 보내기 전에 레인 화면 확인";
const TAIL = [
  "LANE_NOT_DONE demo-lane fix it",
  "Done = merged acme/app#1; closed acme/app#2",
  '새 결과물을 맡겼으면 dori set-done demo-lane --add "..."',
];

let state: ReturnType<typeof withState>;
let world: World;
const at = (ms = T0) => depsFor(world, fakeClock(ms), state.dir);
const pane = (agent_status: string) => ({ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status });
type Deps = ReturnType<typeof at>;
/** Deps whose runner answers one herdr command itself. */
const failing = (verb: string, err: string): Deps => {
  const deps = at();
  return {
    ...deps,
    run: async (argv, opts) => (argv.slice(0, 3).join(" ") === verb ? { code: 1, out: "", err } : deps.run(argv, opts)),
  };
};
const object = async (deps: Deps = at()) =>
  leadObjection(deps, (await deps.registry.read("demo-lane")) ?? lane, ["fix it"]);

const stands = async (): Promise<void> => {
  const after = await at().registry.read("demo-lane");
  expect(after && statusOf(after)).toBe("not-done");
  expect(after?.objection?.reasons).toEqual(["fix it"]);
  expect(after?.done).toBe(lane.done);
  await watchTick(at(T0 + 60 * 60_000));
  expect((await at().registry.read("demo-lane"))?.status).toBe("not-done");
};

beforeEach(async () => {
  state = withState();
  world = newWorld();
  await at().registry.write(lane);
  await claimDone(at(), lane, "merged");
});
afterEach(() => state.done());

test("a resting lane that moves to working: exit 0 with the Done line and the set-done reminder", async () => {
  world.panes = [pane("idle")];
  world.onEnterStatus = "working";
  expect(await object()).toEqual({ code: 0, lines: TAIL });
  await stands();
});

test("a working lane whose runtime takes the text: exit 0", async () => {
  world.panes = [pane("working")];
  expect(await object()).toEqual({ code: 0, lines: TAIL });
});

test("the runtime reports success but the lane stays resting: not confirmed, sent once", async () => {
  world.panes = [pane("idle")];
  expect(await object()).toEqual({ code: 3, lines: [UNCONFIRMED, ...TAIL] });
  expect(sent(world)).toHaveLength(1);
  await stands();
});

test("an ambiguous answer of the runtime: not confirmed, sent once", async () => {
  world.panes = [pane("idle")];
  const inner = failing("herdr agent prompt", "timed out");
  let prompts = 0;
  const deps: Deps = {
    ...inner,
    run: async (argv, opts) => {
      if (argv[1] === "agent" && argv[2] === "prompt") prompts++;
      return inner.run(argv, opts);
    },
  };
  expect(await object(deps)).toEqual({ code: 3, lines: [UNCONFIRMED, ...TAIL] });
  expect(prompts).toBe(1);
  expect(sent(world)).toEqual([]);
});

test("no session and a pane with only a shell are not delivered, and nothing is typed", async () => {
  for (const panes of [[], [{ pane_id: "w:p1", workspace_id: "w" }]]) {
    world.panes = panes;
    const r = await object();
    expect(r).toEqual({ code: 2, lines: [`${NOT_DELIVERED}에이전트 없음 (세션이 사라졌거나 셸만 남음)`, ...TAIL] });
  }
  expect(sent(world)).toEqual([]);
  await stands();
  world.panes = [pane("idle")];
  world.onEnterStatus = "working";
  expect((await object()).code).toBe(0);
});

test("a failed status lookup is not delivered and names the failure", async () => {
  const r = await object(failing("herdr pane list", "server down"));
  expect(r.code).toBe(2);
  expect(r.lines[0]).toStartWith(`${NOT_DELIVERED}상태 조회 실패: `);
  expect(r.lines.slice(1)).toEqual(TAIL);
  await stands();
});

test("a runtime that refuses the delivery: not delivered", async () => {
  world.panes = [pane("idle")];
  const r = await object(failing("herdr pane get", "server down"));
  expect(r).toEqual({ code: 2, lines: [`${NOT_DELIVERED}런타임이 전달을 거부함 (상태 unknown)`, ...TAIL] });
  await stands();
});

test("text typed whose Enter fails: not delivered", async () => {
  world.panes = [pane("idle")];
  const r = await object(failing("herdr pane send-keys", "no key"));
  expect(r.code).toBe(2);
  expect(r.lines[0]).toStartWith(`${NOT_DELIVERED}글자는 입력했지만 Enter 실패`);
  expect(r.lines.slice(1)).toEqual(TAIL);
  await stands();
});

test("a lane on a machine that does not answer keeps the not-told notice and exits non-zero", async () => {
  const s = await farLane("file out.txt");
  try {
    s.hub.down();
    const r = await leadObjection(s.deps, await s.lane(FAR), ["no changelog"]);
    expect(r.code).toBe(2);
    expect(r.lines[0]).toStartWith(NOT_DELIVERED);
    expect(r.lines[1]).toStartWith(`LANE_NOT_DONE ${FAR} no changelog (the lane was not told: `);
    expect(r.lines[2]).toBe("Done = file out.txt");
    expect((await s.lane(FAR)).status).toBe("not-done");
    s.hub.up();
    const again = await leadObjection(s.deps, await s.lane(FAR), ["no changelog"]);
    expect(again).toEqual({
      code: 0,
      lines: [
        `LANE_NOT_DONE ${FAR} no changelog`,
        "Done = file out.txt",
        `새 결과물을 맡겼으면 dori set-done ${FAR} --add "..."`,
      ],
    });
  } finally {
    s.state.done();
  }
});
