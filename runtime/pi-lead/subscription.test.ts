import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordSubscriptionFailures } from "./subscription.ts";

const model = { role: "assistant", provider: "claude-sdk", model: "claude-opus-5-6" };

async function setup(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(join(tmpdir(), "pi-lead-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "halt.json");
  let handler: (event: { message: object }) => Promise<void> = async () => {};
  const pi = { on: (_name: string, fn: typeof handler) => (handler = fn) };
  recordSubscriptionFailures(pi as never, path, () => Date.parse("2026-01-01T00:00:00.000Z"));
  return { path, end: (message: object) => handler({ message }) };
}

for (const reason of ["You've hit your limit · resets 6pm (Asia/Seoul)", "Not logged in · Please run /login"])
  test(`the reason is recorded: ${reason}`, async (t) => {
    const { path, end } = await setup(t);
    await end({ ...model, stopReason: "error", errorMessage: reason });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
      at: "2026-01-01T00:00:00.000Z",
      provider: "claude-sdk",
      model: "claude-opus-5-6",
      reason,
      failures: 1,
      ...(reason.startsWith("You") ? { probeRequired: true } : {}),
      since: "2026-01-01T00:00:00.000Z",
    });
    await end({ ...model, stopReason: "error", errorMessage: reason });
    assert.equal(JSON.parse(await readFile(path, "utf8")).failures, 2);
  });

test("only an answer clears the record; an interrupted turn and other messages do not", async (t) => {
  const { path, end } = await setup(t);
  await end({ ...model, stopReason: "error", errorMessage: "limit" });
  await end({ ...model, stopReason: "aborted" });
  await end({ role: "user" });
  await access(path);
  await end({ ...model, stopReason: "stop" });
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("an unrelated successful reply cannot release a quota pause", async (t) => {
  const { path, end } = await setup(t);
  await end({ ...model, stopReason: "error", errorMessage: "You've hit your weekly limit" });
  await end({ ...model, stopReason: "stop" });
  assert.equal(JSON.parse(await readFile(path, "utf8")).probeRequired, true);
});
