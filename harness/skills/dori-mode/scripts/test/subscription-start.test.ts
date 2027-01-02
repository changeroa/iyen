import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchLane } from "../src/launch.ts";
import { piModelCommand } from "../src/iyen-placement.ts";
import { subscriptionCallbacks } from "../src/subscription-start.ts";
import { run } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import type { FlowDeps } from "../src/done-flow.ts";

async function launch(observe?: FlowDeps["subscriptionState"], subscriptionFailure?: FlowDeps["subscriptionFailure"]) {
  const state = withState(),
    world = newWorld(),
    fake = fakeClock(Date.parse("2026-01-01T00:00:00Z"));
  const clock = {
    now: fake.now,
    sleep: async (ms: number) => {
      fake.at += ms;
    },
  };
  try {
    const brief = join(state.dir, "brief.md");
    writeFileSync(brief, "Keep the existing task and files.");
    const base = depsFor(world, clock, state.dir, {
      runtime: "hc",
      startupWaitSeconds: 3,
      defaultModel: "openai-codex/gpt-6.1-sol",
      agentCommand: ["pi", "--model", "{model}", "{prompt}"],
    });
    return (
      await launchLane(
        {
          ...base,
          ...(observe ? { subscriptionState: observe } : {}),
          ...(subscriptionFailure ? { subscriptionFailure } : {}),
        },
        { key: "sub-test", agent: "pi", title: "test", brief, done: "closed acme/app#3" },
      )
    ).startup;
  } finally {
    state.done();
  }
}

test("pi preparation/ready status without a current first-response observer is never STARTUP_OK", async () => {
  expect(await launch()).toStartWith("STARTUP_UNCONFIRMED");
  expect(
    await launch(async () => ({ runId: "old-run", responseAt: "earlier", actualModel: "openai-codex/gpt-6.1-sol" })),
  ).toContain("observation unreadable");
});

test("a fresh first response needs a matching provider model; unknown and mismatch stay explicit", async () => {
  expect(await launch(async (_ref, runId) => ({ runId, responseAt: "now", actualModel: "확인 불가" }))).toContain(
    "actual model unavailable",
  );
  expect(
    await launch(async (_ref, runId) => ({ runId, responseAt: "now", actualModel: "claude-sdk/claude-opus-5-6" })),
  ).toStartWith("STARTUP_ERROR");
  expect(
    await launch(async (_ref, runId) => ({
      runId,
      responseAt: "now",
      actualModel: "openai-codex/gpt-6.1-sol-20251001",
    })),
  ).toStartWith("STARTUP_OK");
  expect(await launch(async (_ref, runId) => ({ runId, errorKind: "auth" }))).toContain("auth");
  expect(
    await launch(async (_ref, runId) => ({ runId, responseAt: "now", actualModel: "openai-codex/gpt-6.1-sol" })),
  ).toStartWith("STARTUP_OK");
});

test("a readable first-response timeout invokes the priority reporter, and a missing receipt remains explicit", async () => {
  const calls: string[] = [];
  await launch(
    async (_ref, runId) => ({ runId }),
    async (_ref, runId) => {
      calls.push(runId);
    },
  );
  expect(calls).toHaveLength(1);
  expect(
    await launch(
      async (_ref, runId) => ({ runId }),
      async () => {
        throw new Error("missing");
      },
    ),
  ).toContain("priority delivery unconfirmed");
});

test("unreadable, malformed and throwing observations remain unconfirmed without a startup failure report", async () => {
  let failures = 0;
  for (const read of [
    undefined,
    async () => null,
    async () => {
      throw new Error("transport");
    },
    async (_ref: unknown, runId: string) => ({ runId, errorKind: "observer_unavailable" }),
  ]) {
    expect(
      await launch(read, async () => {
        failures++;
      }),
    ).toStartWith("STARTUP_UNCONFIRMED");
  }
  expect(failures).toBe(0);
});

test("a slow remote observation has ten seconds to read, and can still confirm the first response", async () => {
  const callbacks = subscriptionCallbacks("hc", ["--on", "oracle"], "/home/lane", async (args, options) => {
    expect(args).toContain("9");
    expect(options?.timeoutMs).toBe(10000);
    return {
      code: 0,
      out: JSON.stringify({ runId: "run", responseAt: "now", actualModel: "openai-codex/gpt-6.1-sol" }),
      err: "",
    };
  });
  const result = await callbacks.subscriptionState({ id: "t1" } as never, "run");
  expect(result?.responseAt).toBe("now");
  let attempts = 0,
    failures = 0;
  expect(
    await launch(
      async (_ref, runId) =>
        ++attempts === 1 ? null : { runId, responseAt: "now", actualModel: "openai-codex/gpt-6.1-sol" },
      async () => {
        failures++;
      },
    ),
  ).toStartWith("STARTUP_OK");
  expect(failures).toBe(0);
});

test("a real 3.4 second state-reader child is not killed by the previous three second limit", async () => {
  const callbacks = subscriptionCallbacks("hc", [], "/home/lane", async (_args, options) =>
    run(
      [
        process.execPath,
        "-e",
        `await Bun.sleep(3400); console.log(JSON.stringify({runId:"slow",responseAt:"now",actualModel:"openai-codex/gpt-6.1-sol"}))`,
      ],
      options,
    ),
  );
  expect((await callbacks.subscriptionState({ id: "t1" } as never, "slow"))?.responseAt).toBe("now");
});

test("a configured pi wrapper must receive exactly the requested model, not its saved default", () => {
  expect(piModelCommand(["lane-pi", "{cwd}", "{prompt}"])).toEqual([
    "lane-pi",
    "{cwd}",
    "--model",
    "{model}",
    "{prompt}",
  ]);
  expect(piModelCommand(["pi", "--model", "{model}", "{prompt}"])).toEqual(["pi", "--model", "{model}", "{prompt}"]);
  expect(() => piModelCommand(["pi", "--model", "claude-opus", "{prompt}"])).toThrow("exactly one");
  expect(() => piModelCommand(["pi", "--model={model}", "--model={model}", "{prompt}"])).toThrow("exactly one");
});
