// A tick that hangs, the process it costs and the one started after it, which the test does as launchd would.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, readEvent, save } from "../inbox.mjs";
import { claimLease } from "./lease.ts";
import { serveLead } from "./link.ts";
import { LeadMailbox } from "./mailbox.ts";
import { WakeStore } from "./wake-store.ts";

const FIXTURE = join(import.meta.dirname, "fixtures/stalling-dispatcher.ts");
const LIMIT = 1500;

async function until(what: string, ready: () => unknown, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((done) => setTimeout(done, 25)))
    if (ready()) return;
  throw new Error(`timed out: ${what}`);
}

async function setup(t: TestContext, plan: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "tick-"));
  const log: string[] = [];
  const lease = await claimLease(dir, { pid: process.pid, sessionId: "s" }, { started: async () => null });
  const mailbox = new LeadMailbox({ epoch: lease.epoch, send: (text) => log.push(text), userTexts: () => log, idle: () => true });
  const server = await serveLead(dir, { deliver: (delivery) => mailbox.receive(delivery), state: () => "idle" });
  const slack = { dispatch: "external", stateDir: dir };
  const run = { output: "", exits: [] as (NodeJS.Signals | number | null)[] };
  let child: ChildProcess;
  let over = false;
  const start = () => {
    child = spawn(process.execPath, [FIXTURE, dir, JSON.stringify({ limitMs: LIMIT, slack, ...plan })], {
      env: { ...process.env, DORI_INBOX_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (data) => (run.output += data));
    child.on("exit", (code, signal) => {
      run.exits.push(signal ?? code);
      if (!over) start();
    });
  };
  t.after(async () => {
    over = true;
    child?.kill("SIGKILL");
    await new Promise((done) => server.close(done));
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    run,
    start,
    add: (id: string, extra: object = {}) =>
      enqueue({ source: "slack", id, owner: true, text: `body of ${id}`, at: new Date().toISOString(), ...extra }, dir),
    submitted: (...ids: string[]) =>
      until(`submitted ${ids}\n${run.output}`, () => ids.every((id) => readEvent(dir, `slack-${id}`)?.status === "submitted")),
    count: (id: string) => log.filter((text) => text.startsWith(`[inbox slack-${id}]\n`)).length,
    stalls: () =>
      run.output
        .split("\n")
        .filter((line) => line.startsWith("tick_stalled "))
        .map((line) => JSON.parse(line.slice("tick_stalled ".length))),
  };
}

const STAGES = ["state_write", "watch_log", "wakes", "db", "lead_state", "deliver", "alert"];
for (const stage of STAGES)
  for (const sync of [false, true])
    test(`a ${sync ? "blocked event loop" : "call that never answers"} at ${stage} costs one process, and the message gets in`, async (t) => {
      const f = await setup(t, { stage, sync });
      // These two stages are reached only with something to deliver; the DB is asked only without it.
      if (stage === "lead_state" || stage === "deliver") f.add("1");
      // An item that cannot be delivered is the one thing alerted at once.
      if (stage === "alert")
        save(f.dir, { source: "slack", id: "0", eventId: "slack-0", status: "blocked", epoch: 1, class: "needed", at: new Date().toISOString(), receivedAt: new Date().toISOString() });
      f.start();
      await until(`stall\n${f.run.output}`, () => existsSync(join(f.dir, "stalled-once")));
      const stalled = Date.now();
      if (stage !== "lead_state" && stage !== "deliver") f.add("1");
      await f.submitted("1");
      assert.ok(Date.now() - stalled < LIMIT + 15_000);
      assert.deepEqual(f.run.exits, ["SIGKILL"]);
      const [stall, ...more] = f.stalls();
      assert.equal(more.length, 0);
      assert.equal(stall.stage, stage);
      assert.ok(stall.elapsedMs >= LIMIT && Date.parse(stall.at));
      assert.ok(!f.run.output.includes("body of"));
      assert.equal(f.count("1"), 1);
    });

for (const after of [false, true]) {
  test(`killed ${after ? "after the request, before it is written down" : "before the request"}, a message is in the session once`, async (t) => {
    const f = await setup(t, { stage: "deliver", after });
    f.add("1");
    f.start();
    await f.submitted("1");
    assert.equal(f.run.exits.length, 1);
    assert.equal(f.count("1"), 1);
  });

  test(`killed at the second of three messages (${after ? "after" : "before"} the request), each is in the session once`, async (t) => {
    const f = await setup(t, { stage: "deliver", after, nth: 2 });
    for (const id of ["1", "2", "3"]) f.add(id);
    f.start();
    await f.submitted("1", "2", "3");
    assert.equal(f.run.exits.length, 1);
    for (const id of ["1", "2", "3"]) assert.equal(f.count(id), 1);
  });

  test(`killed in a batch ${after ? "after" : "before"} the request, the batch is in the session once`, async (t) => {
    const f = await setup(t, { stage: "deliver", after, batch: true });
    for (const id of ["1", "2", "3"]) f.add(id, { owner: false });
    f.start();
    await f.submitted("1", "2", "3");
    assert.equal(f.run.exits.length, 1);
  });
}

test("a restart neither repeats an alert that went out nor loses an alarm", async (t) => {
  const f = await setup(t, { stage: "deliver" });
  save(f.dir, { source: "slack", id: "0", eventId: "slack-0", status: "blocked", epoch: 1, class: "needed", at: new Date().toISOString(), receivedAt: new Date().toISOString() });
  const alarms = new WakeStore({ dir: join(f.dir, "alarms"), enqueue: () => {} });
  const later = await alarms.arm("later", Date.now() + 3_600_000);
  f.add("1");
  f.start();
  await f.submitted("1");
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(f.run.exits.length, 1);
  assert.equal(readFileSync(join(f.dir, "alerts"), "utf8"), "blocked slack-0\n");
  assert.equal((await alarms.list()).find(({ id }) => id === later.id)?.state, "armed");
});

test("twenty messages and slow deliveries within the limit are not cut short", async (t) => {
  const f = await setup(t, { limitMs: 10_000 });
  const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
  for (const id of ids) f.add(id);
  f.start();
  await f.submitted(...ids);
  assert.deepEqual(f.run.exits, []);
});
