import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchLane } from "../src/launch.ts";
import { piModelCommand } from "../src/iyen-placement.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";
import type { FlowDeps } from "../src/done-flow.ts";

async function launch(observe?: FlowDeps["subscriptionState"]) {
  const state = withState(),
    world = newWorld(),
    clock = fakeClock(Date.parse("2026-01-01T00:00:00Z"));
  clock.sleep = async (ms: number) => { clock.at += ms; };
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
        { ...base, ...(observe ? { subscriptionState: observe } : {}) },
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
  ).toContain("no first model response within 3 s");
});

test("a fresh first response needs a matching provider model; unknown and mismatch stay explicit", async () => {
  expect(await launch(async (_ref, runId) => ({ runId, responseAt: "now", actualModel: "확인 불가" }))).toContain(
    "actual model unavailable",
  );
  expect(
    await launch(async (_ref, runId) => ({ runId, responseAt: "now", actualModel: "claude-sdk/claude-opus-5-6" })),
  ).toStartWith("STARTUP_ERROR");
  expect(await launch(async (_ref, runId) => ({ runId, errorKind: "auth" }))).toContain("auth");
  expect(
    await launch(async (_ref, runId) => ({ runId, responseAt: "now", actualModel: "openai-codex/gpt-6.1-sol" })),
  ).toStartWith("STARTUP_OK");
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
