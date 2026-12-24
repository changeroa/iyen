// The invariants of docs/formal/InboxLease.tla, on the real dispatcher, inbox files and commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, readEvent } from "../inbox.mjs";
import { command } from "../inbox-command.mjs";
import { createDispatcher } from "../lead-dispatcher.mjs";
import { claimLease } from "./lease.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;
const ID = "slack-1";

async function inbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "inbox-lease-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { now: T0 };
  const given: string[] = [];
  const tick = createDispatcher({
    dir,
    cfg: { leadPane: "lead", alertsEnabled: false },
    clock: () => clock.now,
    leadState: async () => "idle",
    deliver: async (_pane: string, text: string) => {
      given.push(text);
      return "delivered";
    },
    alert: async () => {},
  });
  enqueue({ source: "slack", id: "1", owner: true, text: "hello", at: new Date(T0).toISOString() }, dir);
  const at = async (minutes: number) => {
    clock.now = T0 + minutes * MIN;
    await tick();
  };
  return { dir, given, at, status: () => readEvent(dir, ID).status };
}

test("a lease nobody accepted runs out and the item goes to the lead again", async (t) => {
  const { given, at, status } = await inbox(t);
  await at(0);
  await at(9);
  assert.equal(given.length, 1);
  await at(10);
  assert.equal(status(), "pending");
  await at(10.1);
  assert.equal(given.length, 2);
  assert.equal(status(), "submitted");
});

test("a finish that arrives after the lease ran out counts, and the item is not handed out again", async (t) => {
  const { dir, given, at, status } = await inbox(t);
  await at(0);
  await at(10);
  assert.equal(status(), "pending");
  await command("accept", ID, dir);
  await command("finish", ID, dir);
  await at(10.1);
  await at(60);
  assert.equal(status(), "handled");
  assert.equal(given.length, 1);
});

test("a late accept keeps the item with the lead that has it", async (t) => {
  const { dir, given, at, status } = await inbox(t);
  await at(0);
  await at(10);
  await command("accept", ID, dir);
  await at(10.1);
  assert.equal(status(), "processing");
  assert.equal(given.length, 1);
});

test("a finished item is never handed out again and a second finish changes nothing", async (t) => {
  const { dir, given, at, status } = await inbox(t);
  await at(0);
  await command("accept", ID, dir);
  await command("finish", ID, dir);
  await at(1);
  assert.equal(await command("finish", ID, dir), `ALREADY_HANDLED ${ID}`);
  await at(120);
  assert.equal(status(), "handled");
  assert.equal(given.length, 1);
});

test("an item that was never handed to a lead cannot be accepted or finished", async (t) => {
  const { dir } = await inbox(t);
  await assert.rejects(command("accept", ID, dir), /event_lease_mismatch/);
  await assert.rejects(command("finish", ID, dir), /event_lease_mismatch/);
});

const runtime = join(import.meta.dirname, "..");
const commands = [
  ["inbox-command.mjs", "accept", "--event", ID],
  ["inbox-command.mjs", "finish", "--event", ID],
  ["inbox-command.mjs", "ack", "--event", ID],
  ["slack-command.mjs", "send", "--to", "C1", "--text", "hi"],
  ["slack-command.mjs", "edit", "--to", "C1", "--text", "hi", "--edit", "1.1"],
  ["slack-command.mjs", "finish", "--event", ID],
  ["slack-file.mjs", "upload", "--to", "C1", "--file", "x"],
  ["slack-file.mjs", "delete", "--id", "F1"],
  ["telegram-command.mjs", "send", "--to", "1", "--text", "hi"],
  ["discord-command.mjs", "send", "--to", "1", "--text", "hi"],
  ["kakao-command.mjs", "send", "--text", "hi"],
  ["linear-decisions.mjs", "decide", "IYEN-1"],
  ["decision-box.mjs", "post", "items.json"],
  ["../cron/lib/deliver.mjs", "C1", "message.txt"],
];
for (const [file, ...args] of commands)
  test(`a shadow lead is refused: ${file} ${args[0]}`, async (t) => {
    const { dir, at } = await inbox(t);
    await at(0);
    await writeFile(join(dir, "message.txt"), "hi");
    const before = await contents(dir);
    const run = spawnSync(process.execPath, [join(runtime, file), ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, DORI_LEAD_MODE: "shadow", DORI_INBOX_DIR: dir },
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /shadow_lead_is_read_only/);
    assert.deepEqual(await contents(dir), before);
  });

test("a shadow lead sees every item and gets no lease", async (t) => {
  const { dir, at } = await inbox(t);
  await at(0);
  process.env.DORI_LEAD_MODE = "shadow";
  t.after(() => delete process.env.DORI_LEAD_MODE);
  assert.deepEqual(
    (await command("list", undefined, dir)).map((item: { eventId: string }) => item.eventId),
    [ID],
  );
  await assert.rejects(claimLease(dir, { pid: process.pid, sessionId: "shadow" }), /shadow_lead_is_read_only/);
});

async function contents(dir: string): Promise<Record<string, string>> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  const pairs = files.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path, await readFile(path, "utf8")] as const;
  });
  return Object.fromEntries(await Promise.all(pairs));
}
