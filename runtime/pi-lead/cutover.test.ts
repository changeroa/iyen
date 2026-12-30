// Moving the lead from OmO to pi and back while items are open: nothing is lost and nothing is answered twice.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, readEvent, save } from "../inbox.mjs";
import { command } from "../inbox-command.mjs";
import { createDispatcher } from "../lead-dispatcher.mjs";
import { claimLease } from "./lease.ts";
import { serveLead } from "./link.ts";
import { LeadMailbox } from "./mailbox.ts";

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cutover-"));
  const config = join(dir, "slack.json");
  mkdirSync(join(dir, "state/outbound"), { recursive: true });
  writeFileSync(config, JSON.stringify({ stateDir: join(dir, "state") }));
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const clock = () => now;
  const inbox = join(dir, "inbox");
  let busy = false;
  const omo: string[] = [];
  const pi: string[] = [];
  let server: Server | undefined;
  const stopPi = () => new Promise<void>((resolve) => (server?.listening ? server.close(() => resolve()) : resolve()));
  t.after(async () => {
    await stopPi();
    await rm(dir, { recursive: true, force: true });
  });
  const base = { leadPane: "omo", alertsEnabled: false };
  const deliver = async (_pane: string, text: string) => {
    omo.push(readFileSync(/^Read (\S+)/.exec(text)?.[1] ?? "", "utf8"));
    return "queued";
  };
  const dispatchers = {
    omo: () => createDispatcher({ dir: inbox, cfg: base, clock, deliver, leadState: async () => (busy ? "busy" : "idle") }),
    pi: () => createDispatcher({ dir: inbox, cfg: { ...base, leadTransport: "pi" }, clock }),
  };
  let tick = dispatchers.omo();
  return {
    got: { omo: (id: string) => omo.filter((text) => text.includes(`accept --event slack-${id},`)), pi: (id: string) => pi.filter((text) => text.startsWith(`[inbox slack-${id}]`)) },
    add: (id: string, owner = true) => enqueue({ source: "slack", id, owner, config, text: id, at: new Date(now).toISOString() }, inbox),
    run: (action: string, id: string) => command(action, `slack-${id}`, inbox),
    status: (id: string) => readEvent(inbox, `slack-${id}`).status,
    answered: (id: string, text: string) =>
      writeFileSync(join(dir, `state/outbound/${id}.1.json`), JSON.stringify({ eventId: id, status: "delivered", text, at: new Date(now).toISOString() })),
    /** What the dispatcher does after ten minutes without an accept. */
    unaccepted: (id: string) => save(inbox, { ...readEvent(inbox, `slack-${id}`), status: "pending", redispatchCount: 1 }),
    busy: (value: boolean) => (busy = value),
    async ticks(count = 1) {
      for (let i = 0; i < count; i++) {
        now += 5_000;
        await tick();
      }
    },
    async toPi() {
      tick = dispatchers.pi();
      const lease = await claimLease(inbox, { pid: 7, sessionId: "s" }, { started: async () => null });
      const queue: string[] = [];
      const mailbox = new LeadMailbox({ epoch: lease.epoch, send: (text) => (busy ? queue : pi).push(text), userTexts: () => pi, idle: () => !busy });
      server = await serveLead(inbox, { deliver: (delivery) => mailbox.receive(delivery), state: () => (busy ? "busy" : "idle") });
    },
    async toOmo() {
      await stopPi();
      tick = dispatchers.omo();
    },
  };
}

test("items open under OmO reach the pi lead once", async (t) => {
  const h = await setup(t);
  h.add("a", false);
  await h.ticks();
  await h.run("accept", "a");
  h.add("b");
  await h.ticks(2);
  assert.deepEqual([h.status("a"), h.status("b")], ["processing", "submitted"]);
  h.answered("a", "보고 있어요.");
  await h.toPi();
  await h.ticks(3);
  assert.equal(h.got.pi("b").length, 1);
  await h.run("accept", "b");
  await h.run("finish", "b");
  await h.ticks(3);
  assert.equal(h.got.pi("a").length, 1);
  assert.match(h.got.pi("a")[0], /이미 보낸 글[\s\S]*보고 있어요\./);
  await h.run("accept", "a");
  await h.run("finish", "a");
  await h.ticks();
  assert.deepEqual([h.status("a"), h.status("b")], ["handled", "handled"]);
});

test("rolling back hands every item the pi lead held to OmO, and says what was already answered", async (t) => {
  const h = await setup(t);
  await h.toPi();
  h.add("working", false);
  await h.ticks();
  await h.run("accept", "working");
  h.answered("working", "확인했어요. 처리 중이에요.");
  h.busy(true);
  h.add("steered");
  await h.ticks(2);
  h.add("waiting");
  await h.ticks();
  assert.deepEqual([h.status("working"), h.status("steered"), h.status("waiting")], ["processing", "dispatching", "dispatching"]);

  await h.toOmo();
  h.busy(false);
  for (const id of ["steered", "waiting", "working"]) {
    await h.ticks(2);
    assert.equal(h.got.omo(id).length, 1, id);
    await h.run("accept", id);
    await h.run("finish", id);
  }
  await h.ticks();
  for (const id of ["steered", "waiting", "working"]) assert.equal(h.status(id), "handled", id);
  assert.match(h.got.omo("working")[0], /이미 보낸 글[\s\S]*확인했어요\. 처리 중이에요\./);
  assert.match(h.got.omo("steered")[0], /보낸 기록은 없어요/);
  // The owner's later message was handed to the pi lead too.
  assert.match(h.got.omo("waiting")[0], /보낸 기록은 없어요/);
});

test("an item the pi lead never accepted reaches OmO once after a rollback", async (t) => {
  const h = await setup(t);
  await h.toPi();
  h.add("a");
  await h.ticks();
  h.unaccepted("a");
  await h.toOmo();
  await h.ticks(2);
  await h.run("accept", "a");
  await h.ticks(3);
  await h.run("finish", "a");
  await h.ticks();
  assert.equal(h.got.omo("a").length, 1);
  assert.equal(h.status("a"), "handled");
});

test("work the pi lead finished just before the rollback stays finished", async (t) => {
  const h = await setup(t);
  await h.toPi();
  h.add("a");
  await h.ticks();
  await h.run("accept", "a");
  await h.run("finish", "a");
  await h.toOmo();
  await h.ticks(3);
  assert.equal(h.status("a"), "handled");
  assert.equal(h.got.omo("a").length, 0);
});
