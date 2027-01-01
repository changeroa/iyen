// The dispatcher, the socket and the mailbox together, with a stand-in for the pi session.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, readEvent } from "../inbox.mjs";
import { command } from "../inbox-command.mjs";
import { createDispatcher, OWED_RETRY_MS } from "../lead-dispatcher.mjs";
import { claimLease } from "./lease.ts";
import { serveLead, socketPath } from "./link.ts";
import { LeadMailbox } from "./mailbox.ts";
import { haltPath } from "./subscription.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;
const iso = (minute: number) => new Date(T0 + minute * MIN).toISOString();

async function setup(t: TestContext, extra: object = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-dispatch-"));
  const log: string[] = [];
  const alerts: string[] = [];
  let queue: string[] = [];

  let server: Server | undefined;
  let busy = false;
  let pid = 1000;
  const stop = () => new Promise<void>((resolve) => (server?.listening ? server.close(() => resolve()) : resolve()));
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const clock = { now: T0 };
  const dispatcher = (link?: object) =>
    createDispatcher({
      dir,
      cfg: { leadPane: "lead", leadTransport: "pi", alertsEnabled: true, ...extra },
      clock: () => clock.now,
      alert: async (info: { id: string; reason: string }) => void alerts.push(`${info.reason} ${info.id}`),
      ...(link ? { link } : {}),
    });
  let tick = dispatcher();
  return {
    dir,
    log,
    alerts,
    lead: {
      async start() {
        const lease = await claimLease(dir, { pid: ++pid, sessionId: "s" }, { started: async () => null });
        const send = (text: string) => (busy ? queue : log).push(text);
        const mailbox = new LeadMailbox({ epoch: lease.epoch, send, userTexts: () => log, idle: () => !busy });
        server = await serveLead(dir, {
          deliver: (delivery) => mailbox.receive(delivery),
          state: () => (busy ? "busy" : "idle"),
        });
      },
      async crash() {
        queue = [];
        busy = false;
        await stop();
      },
      /** Escape in the lead's window: the current turn ends and pi's memory queue is emptied. */
      escape: () => {
        queue = [];
        busy = false;
      },
      work: () => {
        busy = true;
      },
      toolsFinish: () => {
        busy = false;
        log.push(...queue.splice(0));
      },
    },
    /** A new dispatcher process, which remembers only what is on disk. */
    restart: () => {
      tick = dispatcher();
    },
    /** The process ends while the item is on its way: nothing after the request is written down. */
    async cutShort(minutes: number) {
      clock.now = T0 + minutes * MIN;
      const cut = dispatcher({
        state: async () => "idle",
        deliver: async () => {
          throw new Error("killed");
        },
      });
      await assert.rejects(cut(), /killed/);
    },
    add: (id: string, owner = true) =>
      enqueue({ source: "slack", id, owner, text: `text ${id}`, at: new Date(T0).toISOString() }, dir),
    async at(minutes: number) {
      clock.now = T0 + minutes * MIN;
      await tick();
    },
    status: (id: string) => readEvent(dir, `slack-${id}`).status,
    count: (id: string) => log.filter((text) => text.startsWith(`[inbox slack-${id}]\n`)).length,
    reminders: (id: string) => log.filter((text) => text.startsWith(`[inbox-reminder slack-${id} `)).length,
  };
}

test("subscription errors bypass the busy-lead gate while normal work stays pending", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("normal", false);
  enqueue({ source: "subscription", id: "quota", kind: "error", text: "text quota exhausted", at: iso(0) }, h.dir);
  await h.at(0);
  assert.notEqual(readEvent(h.dir, "subscription-quota").status, "pending");
  assert.equal(h.status("normal"), "pending");
  h.lead.toolsFinish();
  await h.at(1);
  assert.ok(h.log.some((text) => text.startsWith("[inbox subscription-quota]")));
});

test("an item waits while no lead runs and is delivered once when one starts", async (t) => {
  const h = await setup(t);
  h.add("1");
  await h.at(0);
  assert.equal(h.status("1"), "pending");
  await h.lead.start();
  await h.at(1);
  await h.at(2);
  assert.equal(h.status("1"), "submitted");
  assert.equal(h.count("1"), 1);
});

test("an owner message steers a busy lead and counts as delivered only once the session holds it", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("1");
  await h.at(0);
  await h.at(1);
  assert.equal(h.status("1"), "dispatching");
  h.lead.toolsFinish();
  await h.at(2);
  assert.equal(h.status("1"), "submitted");
  assert.equal(h.count("1"), 1);
});

test("an owner message joins work for someone else, and also follows another owner message at once", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1", false);
  await h.at(0);
  await command("accept", "slack-1", h.dir);
  h.lead.work();
  await h.at(1);
  h.add("2");
  await h.at(2);
  assert.equal(h.status("2"), "dispatching");
  h.add("3");
  await h.at(3);
  assert.equal(h.status("3"), "dispatching");
});

test("other people's messages wait until the lead is idle", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("1", false);
  await h.at(0);
  assert.equal(h.status("1"), "pending");
  h.lead.toolsFinish();
  await h.at(1);
  assert.equal(h.count("1"), 1);
});

test("a message lost with a crashed lead is delivered to the next one", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("1");
  await h.at(0);
  await h.lead.crash();
  await h.lead.start();
  await h.at(1);
  await h.at(2);
  assert.equal(h.status("1"), "submitted");
  assert.equal(h.count("1"), 1);
});

test("after a restart unfinished work is brought up once and finished work is not", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1");
  await h.at(0);
  await command("accept", "slack-1", h.dir);
  await command("finish", "slack-1", h.dir);
  await h.at(1);
  h.add("2");
  await h.at(2);
  await command("accept", "slack-2", h.dir);
  await h.at(3);
  assert.equal(h.status("2"), "processing");

  await h.lead.crash();
  await h.lead.start();
  await h.at(4);
  await h.at(5);
  assert.deepEqual([h.count("1"), h.reminders("1")], [1, 0]);
  assert.deepEqual([h.count("2"), h.reminders("2")], [1, 1]);
  await command("accept", "slack-2", h.dir);
  await command("finish", "slack-2", h.dir);
  await h.at(6);
  assert.equal(h.status("2"), "handled");
});

test("a finish written just before the crash still counts", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1");
  await h.at(0);
  await command("accept", "slack-1", h.dir);
  await command("finish", "slack-1", h.dir);
  await h.lead.crash();
  await h.lead.start();
  await h.at(1);
  assert.equal(h.status("1"), "handled");
  assert.equal(h.reminders("1"), 0);
});

test("an item the lead never accepted is brought up again after ten minutes, not sent twice", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1");
  for (const minute of [0, 0.1, 10.1, 10.2, 10.3]) await h.at(minute);
  assert.deepEqual([h.count("1"), h.reminders("1")], [1, 1]);
});

test("a message that Escape removed from pi's queue is sent again, once", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("1");
  await h.at(0);
  h.lead.escape();
  for (const minute of [1, 2, 3, 4]) await h.at(minute);
  assert.equal(h.status("1"), "submitted");
  assert.equal(h.count("1"), 1);
});

test("a message that waits behind a long tool run raises one alert", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("1");
  for (const minute of [0, 1, 12, 13]) await h.at(minute);
  assert.deepEqual(h.alerts, ["dispatching slack-1"]);
});

test("an item waits while the lead is down, also when the socket file is gone", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  await h.lead.crash();
  h.add("1");
  await h.at(0);
  assert.equal(h.status("1"), "pending");
});

test("a new lead may take up work it still sees in its session before it is handed out again", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1", false);
  await h.at(0);
  await command("accept", "slack-1", h.dir);
  h.add("2");
  await h.at(1);
  await command("accept", "slack-2", h.dir);
  await h.at(2);
  await h.lead.crash();
  await h.lead.start();
  h.lead.work();
  await h.at(3);
  assert.equal(h.status("1"), "pending");
  await command("accept", "slack-1", h.dir);
  await h.at(4);
  await h.at(5);
  assert.equal(h.status("1"), "processing");
  assert.equal(h.reminders("1"), 0);
});

test("a request the lead took without answering keeps the item with it", async (t) => {
  const h = await setup(t);
  await claimLease(h.dir, { pid: 1, sessionId: "s" }, { started: async () => null });
  const silent = createServer((socket) => socket.on("data", () => socket.destroy())).listen(socketPath(h.dir));
  t.after(() => silent.close());
  await new Promise((resolve) => silent.once("listening", resolve));
  h.add("1");
  await h.at(0);
  assert.equal(h.status("1"), "dispatching");
  assert.equal(await command("accept", "slack-1", h.dir), "ACCEPTED slack-1");
});

test("a message logged just before a crash is raised with the next lead, also when the dispatcher asked in between", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.lead.work();
  h.add("1");
  await h.at(0);
  h.lead.toolsFinish();
  await h.lead.crash();
  await h.at(1);
  await h.lead.start();
  await h.at(2);
  await h.at(3);
  assert.deepEqual([h.count("1"), h.reminders("1")], [1, 1]);
});

for (const batch of [false, true])
  test(`an alert that went out is not sent again after a restart during ${batch ? "a batch" : "a"} delivery`, async (t) => {
    const h = await setup(t, { batch });
    const ids = batch ? ["1", "2"] : ["1"];
    for (const id of ids) h.add(id, !batch);
    await h.at(0);
    await h.at(11);
    assert.deepEqual(h.alerts, ["lead_missing slack-1"]);
    await h.lead.start();
    await h.cutShort(12);
    assert.equal(h.status("1"), "dispatching");
    assert.ok(readEvent(h.dir, "slack-1").alertedAt);
    await h.lead.crash();
    h.restart();
    await h.at(13);
    await h.at(30);
    assert.deepEqual(h.alerts, ["lead_missing slack-1"]);
    await h.lead.start();
    await h.at(31);
    await h.at(32);
    for (const id of ids) assert.equal(h.status(id), "submitted");
    assert.equal(readEvent(h.dir, "slack-1").alertedAt, undefined);
  });

test("a restart does not repeat the alert that Claude calls fail", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  await writeFile(haltPath(h.dir), JSON.stringify({ at: iso(0), since: iso(0), reason: "limit", failures: 1 }));
  await h.at(5);
  h.restart();
  await h.at(6);
  await h.at(15);
  assert.deepEqual(h.alerts, ["lead_halted lead-halt"]);
});

test("while Claude calls fail items are held, the owner hears why once, and work goes on when a call works", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1");
  await h.at(0);
  const failed = (minute: number, failures: number) =>
    writeFile(haltPath(h.dir), JSON.stringify({ at: iso(minute), since: iso(1), reason: "You've hit your limit", failures }));
  const pushes = () => h.log.filter((text) => text.startsWith("[inbox nudge-")).length;
  await failed(1, 1);
  h.add("2");
  await h.at(1.5);
  assert.deepEqual([pushes(), h.status("2"), h.alerts.length], [0, "pending", 0]);
  await h.at(5);
  assert.deepEqual([pushes(), h.alerts], [1, ["lead_halted lead-halt"]]);
  await failed(5, 6);
  for (const minute of [6, 12, 19]) await h.at(minute);
  assert.deepEqual([pushes(), h.status("2"), h.alerts.length], [1, "pending", 1]);
  await h.at(20);
  assert.equal(pushes(), 2);
  assert.equal(readEvent(h.dir, "slack-1").redispatchCount, undefined);
  await rm(haltPath(h.dir));
  await command("accept", "slack-1", h.dir);
  await command("finish", "slack-1", h.dir);
  await h.at(21);
  assert.equal(h.count("2"), 1);
});

test("an owed report survives a lead restart and returns as one reminder each time it is due", async (t) => {
  const h = await setup(t);
  const owe = async () => {
    await command("accept", "slack-1", h.dir);
    await command("owe", "slack-1", h.dir, { missing: "draft.json" });
  };
  await h.lead.start();
  h.add("1");
  await h.at(0);
  await owe();
  const wait = (Date.now() - T0 + OWED_RETRY_MS) / MIN;
  await h.at(1);
  assert.equal(h.status("1"), "pending");
  await h.lead.crash();
  await h.lead.start();
  await h.at(2);
  assert.equal(h.reminders("1"), 0);
  await h.at(wait + 1);
  await h.at(wait + 2);
  assert.deepEqual([h.status("1"), h.count("1"), h.reminders("1")], ["submitted", 1, 1]);
  assert.match(h.log.at(-1) ?? "", /draft\.json/);
  await owe();
  await h.at(wait + 3);
  const later = wait + 4 + (2 * OWED_RETRY_MS) / MIN;
  await h.at(later);
  await h.at(later + 1);
  assert.deepEqual([h.status("1"), h.reminders("1")], ["submitted", 2]);
  await command("accept", "slack-1", h.dir);
  await command("finish", "slack-1", h.dir, { settled: "thread 1.2" });
  await h.at(wait + 200);
  assert.equal(h.status("1"), "handled");
});

test("an owed report reaches the lead that owes it, however soon it accepted the item", async (t) => {
  const h = await setup(t);
  await h.lead.start();
  h.add("1");
  await h.at(0);
  await command("accept", "slack-1", h.dir);
  await h.at(1);
  await command("owe", "slack-1", h.dir, { missing: "draft.json" });
  await h.at(2);
  await h.at((Date.now() - T0 + OWED_RETRY_MS) / MIN + 1);
  assert.deepEqual([h.count("1"), h.reminders("1")], [1, 1]);
  assert.match(h.log.at(-1) ?? "", /draft\.json/);
});
