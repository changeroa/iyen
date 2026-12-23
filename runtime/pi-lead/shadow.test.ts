import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, list, readEvent, save } from "../inbox.mjs";
import { command } from "../inbox-command.mjs";
import { createDispatcher } from "../lead-dispatcher.mjs";
import { claimLease } from "./lease.ts";
import { asReceived, exportItems, receive, threadReader } from "./shadow.mjs";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-shadow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { live: join(root, "live"), copy: join(root, "copy"), log: join(root, "sends.jsonl") };
}
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const thread = async () => [{ ts: "1.0", text: "earlier" }];

test("the copy holds each item as it arrived, once, and nothing the live lead did", async (t) => {
  const { live, copy } = await setup(t);
  enqueue({ source: "slack", id: "old", owner: true, text: "before", at: at(0) }, live);
  enqueue({ source: "slack", id: "1", owner: true, text: "hello", threadTs: "1.0", at: at(5) }, live);
  enqueue({ source: "lane", id: "2", kind: "done", text: "done", at: at(6) }, live);
  save(live, { ...readEvent(live, "slack-1"), status: "handled", handledAt: at(7), acceptedAt: at(6), owed: { missing: "x", at: at(6), count: 1 }, settled: "y" });
  save(live, { id: "digest-1", eventId: "digest-1", source: "digest", status: "handled", at: at(6), members: ["lane-2"] }, true);
  const lines = (await exportItems(live, at(5), thread)).map((item) => JSON.stringify(item)).join("\n");
  assert.equal(receive(copy, lines), 2);
  assert.equal(receive(copy, lines), 0);
  assert.doesNotMatch(lines, /owed|settled/);
  const items = list(copy) as { eventId: string; status: string; handledAt?: string; class: string; thread?: object[] }[];
  assert.deepEqual(
    items.map((item) => [item.eventId, item.status, item.class, item.handledAt, item.thread?.length]).sort(),
    [
      ["lane-2", "pending", "needed", undefined, undefined],
      ["slack-1", "pending", "owner", undefined, 1],
    ],
  );
});

test("a shadow lead works through its copy but cannot touch the live inbox", async (t) => {
  const { live, copy } = await setup(t);
  process.env.DORI_LEAD_MODE = "shadow";
  t.after(() => delete process.env.DORI_LEAD_MODE);
  const item = JSON.stringify({ source: "slack", id: "1", owner: true, text: "hello", at: at(0) });
  receive(copy, item);
  enqueue(JSON.parse(item), live);
  for (const dir of [live, copy])
    await createDispatcher({ dir, cfg: { leadPane: "x", alertsEnabled: false }, deliver: async () => "queued", leadState: async () => "idle" })();
  await claimLease(copy, { pid: process.pid, sessionId: "s" });
  assert.equal(await command("accept", "slack-1", copy), "ACCEPTED slack-1");
  assert.equal(await command("finish", "slack-1", copy), "HANDLED slack-1");
  await assert.rejects(claimLease(live, { pid: process.pid, sessionId: "s" }), /read_only/);
  await assert.rejects(command("accept", "slack-1", live), /read_only/);
  await assert.rejects(command("resend", "slack-1", copy), /read_only/);
});

test("a send is refused and what it would have sent is recorded", async (t) => {
  const { log } = await setup(t);
  const script = join(import.meta.dirname, "../slack-command.mjs");
  const env = { PATH: process.env.PATH, HOME: tmpdir(), DORI_LEAD_MODE: "shadow", DORI_SHADOW_LOG: log };
  const { status, stderr } = spawnSync(process.execPath, [script, "send", "--to", "C1", "--text", "답"], { env, encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /shadow_lead_is_read_only/);
  const { command: name, argv } = JSON.parse(await readFile(log, "utf8"));
  assert.deepEqual([name, argv.slice(1)], ["send", ["send", "--to", "C1", "--text", "답"]]);
});

test("an item keeps everything it arrived with", () => {
  const arrived = { source: "slack", id: "1", text: "x", files: [{ id: "F1" }], transcript: "말", attachments: [], userKey: "k" };
  assert.deepEqual(asReceived({ ...arrived, status: "handled", epoch: 3, steered: true, handledAt: at(1) }), arrived);
});

test("each thread is read once, page by page, and waits when Slack says so", async () => {
  const calls: (string | undefined)[] = [];
  const waits: number[] = [];
  let limited = true;
  const messages = Array.from({ length: 250 }, (_, n) => ({ ts: `${n + 1}.0`, user: "U", text: `m${n + 1}` }));
  const read = threadReader(
    async (_method: string, { cursor }: { cursor?: string }) => {
      calls.push(cursor);
      if (limited) {
        limited = false;
        throw Object.assign(new Error("ratelimited"), { slackError: "ratelimited" });
      }
      return cursor ? { messages: messages.slice(200) } : { messages: messages.slice(0, 200), response_metadata: { next_cursor: "2" } };
    },
    async (ms: number) => void waits.push(ms),
  );
  const last = await read({ channel: "C1", threadTs: "1.0", ts: "240.0" });
  assert.deepEqual([last.length, last[0].text, last.at(-1).text], [30, "m211", "m240"]);
  assert.equal((await read({ channel: "C1", threadTs: "1.0", ts: "5.0" })).length, 5);
  assert.deepEqual([calls, waits], [[undefined, undefined, "2"], [30_000, 1200]]);
});

test("a thread that cannot be read stops the export, a deleted one is marked", async () => {
  const failing = (slackError: string) => threadReader(async () => Promise.reject(Object.assign(new Error(slackError), { slackError })), async () => {});
  await assert.rejects(failing("invalid_auth")({ channel: "C1", threadTs: "1.0", ts: "1.0" }), /invalid_auth/);
  assert.deepEqual(await failing("thread_not_found")({ channel: "C1", threadTs: "1.0", ts: "1.0" }), [{ error: "thread_not_found" }]);
});

test("a shadow lead cannot answer on the board", () => {
  const env = { PATH: process.env.PATH, HOME: tmpdir(), DORI_LEAD_MODE: "shadow" };
  for (const args of [["dui-messages.mjs", "reply", "m1", "--text", "x"], ["dui-answers-poll.mjs", "processed", "d1"]]) {
    const { status, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, "..", args[0]), ...args.slice(1)], { env, encoding: "utf8" });
    assert.notEqual(status, 0);
    assert.match(stderr, /shadow_lead_is_read_only/);
  }
});
