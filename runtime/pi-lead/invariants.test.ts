// The invariants of docs/formal/LeadDelivery.tla and WakeAlarm.tla, on the real modules and the real inbox files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, list as inboxItems } from "../inbox.mjs";
import { claimLease, lives, readLease } from "./lease.ts";
import { LeadMailbox } from "./mailbox.ts";
import { WakeStore, type WakeEvent } from "./wake-store.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lead-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** pi as the mailbox sees it: a memory queue that a crash empties, and a session log that survives. */
function fakeSession() {
  const log: string[] = [];
  let queue: string[] = [];
  return {
    log,
    mailbox: (epoch: number) => new LeadMailbox({ epoch, send: (text) => queue.push(text), userTexts: () => log, idle: () => false }),
    toolsFinish: () => log.push(...queue.splice(0)),
    crash: () => {
      queue = [];
    },
  };
}

test("asking again while the message waits for tools sends it once", () => {
  const session = fakeSession();
  const mailbox = session.mailbox(1);
  const event = { eventId: "slack-1", epoch: 1, text: "hello" };
  assert.equal(mailbox.receive(event), "queued");
  assert.equal(mailbox.receive(event), "queued");
  session.toolsFinish();
  assert.equal(mailbox.receive(event), "persisted");
  assert.deepEqual(session.log, ["[inbox slack-1]\nhello"]);
});

test("a message lost with the process is sent again; one in the session log is not", () => {
  const session = fakeSession();
  const lost = { eventId: "slack-1", epoch: 1, text: "lost" };
  const kept = { eventId: "slack-2", epoch: 1, text: "kept" };
  const first = session.mailbox(1);
  first.receive(kept);
  session.toolsFinish();
  first.receive(lost);
  session.crash();

  const second = session.mailbox(2);
  assert.equal(second.receive({ ...kept, epoch: 2 }), "persisted");
  assert.equal(second.receive({ ...lost, epoch: 2 }), "queued");
  session.toolsFinish();
  assert.deepEqual(session.log, ["[inbox slack-2]\nkept", "[inbox slack-1]\nlost"]);
});

test("an event id that starts another id is not taken for it, and quoting a marker is not a receipt", () => {
  const session = fakeSession();
  const mailbox = session.mailbox(1);
  session.log.push("[inbox slack-12]\nlonger id", "why did [inbox slack-1]\n arrive late?");
  assert.equal(mailbox.receive({ eventId: "slack-1", epoch: 1, text: "real" }), "queued");
});

test("a request for an earlier lead is refused and leaves nothing in the session", () => {
  const session = fakeSession();
  assert.equal(session.mailbox(2).receive({ eventId: "slack-1", epoch: 1, text: "late" }), "refused");
  session.toolsFinish();
  assert.deepEqual(session.log, []);
});

test("only one of several leads starting together gets the lease", async (t) => {
  const dir = await tempDir(t);
  const started = async () => "t0";
  const claims = await Promise.allSettled(
    [101, 102, 103].map((pid) => claimLease(dir, { pid, sessionId: `s${pid}` }, { started })),
  );
  const winners = claims.filter((claim) => claim.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.deepEqual(await readLease(dir), winners[0].value);
});

test("a dead lead's lease passes on with a higher epoch", async (t) => {
  const dir = await tempDir(t);
  await claimLease(dir, { pid: 101, sessionId: "a" });
  const next = await claimLease(dir, { pid: 102, sessionId: "a" }, { started: async () => null });
  assert.equal(next.epoch, 2);
});

test("a running lead is seen from a shell in another time zone, also one recorded in local time by an earlier version", async (t) => {
  const dir = await tempDir(t);
  const { TZ } = process.env;
  t.after(() => (TZ === undefined ? delete process.env.TZ : (process.env.TZ = TZ)));
  process.env.TZ = "Asia/Seoul";
  const lease = await claimLease(dir, { pid: process.pid, sessionId: "a" });
  process.env.TZ = "America/New_York";
  assert.equal(await lives(lease), true);
  await assert.rejects(claimLease(dir, { pid: 102, sessionId: "b" }), /lead_already_running/);
  const env = { ...process.env, LC_ALL: "C" };
  const started = execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env }).trim();
  assert.notEqual(started, lease.started);
  assert.equal(await lives({ pid: process.pid, started }), true);
  assert.equal(await lives({ pid: process.pid, started: "Thu Jan  1 00:00:00 1970" }), false);
});

test("an alarm rings once, not before it is due, even with two workers", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "inbox");
  let now = T0;
  const worker = () =>
    new WakeStore({ dir: join(dir, "alarms"), now: () => now, enqueue: (event: WakeEvent) => enqueue(event, inbox) });
  const alarm = await worker().arm("check the PR", T0 + 7 * MIN);
  now = T0 + 7 * MIN - 1;
  assert.deepEqual(await worker().tick(), []);
  now = T0 + 7 * MIN;
  await Promise.all([worker().tick(), worker().tick()]);
  await worker().tick();
  assert.deepEqual(
    inboxItems(inbox).map((item: { eventId: string; text: string }) => [item.eventId, item.text]),
    [[`wake-${alarm.id}`, "check the PR"]],
  );
});

test("a worker killed after the inbox write and before the mark does not ring twice", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "inbox");
  const alarms = join(dir, "alarms");
  const killed = new WakeStore({
    dir: alarms,
    now: () => T0,
    enqueue: (event) => {
      enqueue(event, inbox);
      throw new Error("killed");
    },
  });
  await killed.arm("once", T0);
  await assert.rejects(killed.tick(), /killed/);
  assert.equal((await killed.list())[0].state, "armed");

  const restarted = new WakeStore({ dir: alarms, now: () => T0, enqueue: (event) => enqueue(event, inbox) });
  assert.equal((await restarted.tick()).length, 1);
  assert.equal(inboxItems(inbox).length, 1);
  assert.equal((await restarted.list())[0].state, "fired");
});

test("a cancelled alarm stays silent and a fired one cannot be cancelled", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "inbox");
  const store = new WakeStore({ dir: join(dir, "alarms"), now: () => T0, enqueue: (event) => enqueue(event, inbox) });
  const cancelled = await store.arm("no longer needed", T0);
  assert.equal(await store.cancel(cancelled.id), true);
  assert.deepEqual(await store.tick(), []);
  const fired = await store.arm("ring", T0);
  await store.tick();
  assert.equal(await store.cancel(fired.id), false);
  assert.deepEqual((await readdir(inbox)).filter((name) => name.endsWith(".json")), [`wake-${fired.id}.json`]);
});

test("a pid that a later process got does not keep the next lead out", async (t) => {
  const dir = await tempDir(t);
  await claimLease(dir, { pid: 101, sessionId: "old" }, { started: async () => "Mon" });
  const next = { pid: 102, sessionId: "new" };
  await assert.rejects(claimLease(dir, next, { started: async () => "Mon" }), /lead_already_running:101/);
  assert.equal((await claimLease(dir, next, { started: async (pid) => (pid === 101 ? "Tue" : "Wed") })).epoch, 2);
});
