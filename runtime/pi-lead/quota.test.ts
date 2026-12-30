import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { quotaPause } from "./quota.ts";
import { makeHalt, MODEL, PROVIDER } from "./subscription.ts";

const reason = "You've hit your weekly limit";
const model = { provider: PROVIDER, id: MODEL };
async function setup(t: TestContext) {
  const dir = mkdtempSync("/tmp/iyen-quota-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "halt.json");
  writeFileSync(path, JSON.stringify(makeHalt(reason, null, Date.now())));
  const handlers = new Map();
  const pi = { on: (name: string, handler: Function) => handlers.set(name, handler) };
  const ctx = { model, ui: { setStatus() {}, notify() {} } };
  const pending: { id: string; finish: (error: string | null) => void }[] = [];
  const gate = quotaPause(pi as never, path, (id) => new Promise((finish) => pending.push({ id, finish })));
  t.after(() => gate.stop());
  await gate.start(ctx as never);
  return {
    gate, pending, path,
    select: (id: string, provider = PROVIDER) => handlers.get("model_select")({ model: { id, provider } }),
    input: () => handlers.get("input")({ source: "rpc" }, ctx),
  };
}

test("only a successful check for the current subscription model can release delivery", async (t) => {
  const h = await setup(t);
  assert.deepEqual(h.input(), { action: "handled" });
  h.select("other", "elsewhere");
  assert.equal(h.pending.length, 0);
  h.select("a");
  h.select("b");
  assert.deepEqual(h.pending.map(({ id }) => id), ["a", "b"]);
  h.pending[0].finish(null);
  h.pending[1].finish("extra usage is not confirmed off");
  await t.waitFor(() => assert.equal(JSON.parse(readFileSync(h.path, "utf8")).failures, 2));
  assert.ok(h.gate.paused());
  h.select("c");
  h.pending[2].finish(null);
  await t.waitFor(() => assert.ok(!h.gate.paused()));
  assert.equal(existsSync(h.path), false);
  assert.equal(h.input(), undefined);
});

test("a closed session cannot release a pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(t);
  t.mock.timers.tick(60_000);
  assert.equal(h.pending[0].id, MODEL);
  h.gate.stop();
  h.pending[0].finish(null);
  await new Promise((done) => setImmediate(done));
  assert.ok(existsSync(h.path));
});

test("a healthy timer probe resumes the lead even without incoming messages", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(t);
  t.mock.timers.tick(59_999);
  assert.equal(h.pending.length, 0);
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  h.pending[0].finish(null);
  await t.waitFor(() => assert.ok(!h.gate.paused()));
  assert.equal(existsSync(h.path), false);
});
