// The lead dies after an answer went out and before the item was closed. The real dispatcher, inbox and Slack commands
// run; only Slack itself and the model are stand-ins.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, readEvent } from "../inbox.mjs";
import { createDispatcher } from "../lead-dispatcher.mjs";
import { claimLease } from "./lease.ts";
import { serveLead } from "./link.ts";
import { LeadMailbox } from "./mailbox.ts";

const RUNTIME = join(import.meta.dirname, "..");
const SLACK = `import { appendFileSync, existsSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  const method = String(url).split("/api/")[1];
  if (method !== "chat.postMessage") return Response.json({ ok: true, user_id: "SELF", team_id: "T1" });
  appendFileSync(process.env.SENT, init.body + "\\n");
  if (existsSync(process.env.SENT + ".die")) process.kill(process.pid, "SIGKILL");
  return Response.json({ ok: true, channel: "C1", ts: "9.9" });
};`;

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-crash-"));
  const path = (name: string) => join(dir, name);
  const config = path("slack.json");
  writeFileSync(path("slack.mjs"), SLACK);
  writeFileSync(path("token"), "xoxp-test");
  writeFileSync(
    config,
    JSON.stringify({
      ...{ enabled: true, dispatch: "external", stateDir: path("state"), selfUserId: "SELF", teamId: "T1" },
      ...{ userSecret: "user", tokenFiles: { user: path("token") }, allowedChannels: ["C1"], ownerUserIds: ["OWNER"] },
    }),
  );
  const inbox = path("inbox");
  const log: string[] = [];
  let server: Server | undefined;
  const stop = () => new Promise<void>((resolve) => (server?.listening ? server.close(() => resolve()) : resolve()));
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const tick = createDispatcher({ dir: inbox, cfg: { leadPane: "x", leadTransport: "pi", alertsEnabled: false }, clock: () => now });
  const env = {
    ...{ PATH: process.env.PATH, HOME: dir, IYEN_PRIVATE_DIR: path("none"), DORI_INBOX_DIR: inbox, DORI_SLACK_CONFIG: config },
    ...{ SENT: path("sent.jsonl"), NODE_OPTIONS: `--import ${path("slack.mjs")}` },
  };
  const cli = (file: string, ...args: string[]) => {
    const { stdout, stderr, signal } = spawnSync(process.execPath, [join(RUNTIME, file), ...args], { env, encoding: "utf8" });
    return { out: stdout.trim(), err: stderr.trim(), signal };
  };
  let pid = 1;
  return {
    log,
    async start() {
      const lease = await claimLease(inbox, { pid: ++pid, sessionId: "s" }, { started: async () => null });
      const mailbox = new LeadMailbox({ epoch: lease.epoch, send: (text) => log.push(text), userTexts: () => log, idle: () => true });
      server = await serveLead(inbox, { deliver: (delivery) => mailbox.receive(delivery), state: () => "idle" });
    },
    crash: stop,
    async tick() {
      now += 5_000;
      await tick();
    },
    ask: () => enqueue({ source: "slack", id: "Ev1", owner: true, channel: "C1", threadTs: "1.0", text: "done?", config }, inbox),
    accept: () => cli("inbox-command.mjs", "accept", "--event", "slack-Ev1"),
    finish: () => cli("inbox-command.mjs", "finish", "--event", "slack-Ev1"),
    send: (text: string, ...more: string[]) =>
      cli("slack-command.mjs", "send", "--event", "slack-Ev1", "--to", "C1", "--thread", "1.0", "--text", text, ...more),
    dieWhileSending: (on: boolean) => (on ? writeFileSync(path("sent.jsonl.die"), "") : spawnSync("rm", [path("sent.jsonl.die")])),
    sent: () => (existsSync(path("sent.jsonl")) ? readFileSync(path("sent.jsonl"), "utf8").trim().split("\n") : []).map((line) => JSON.parse(line).text),
    status: () => readEvent(inbox, "slack-Ev1").status,
  };
}

test("a lead killed after its answer went out and before it closed the item does not answer twice", async (t) => {
  const h = await setup(t);
  await h.start();
  h.ask();
  await h.tick();
  assert.equal(h.accept().out, "ACCEPTED slack-Ev1");
  assert.equal(h.send("네, 끝났어요.").out, "SENT 9.9");
  await h.crash();

  await h.start();
  await h.tick();
  const reminder = h.log.at(-1) ?? "";
  assert.match(reminder, /다시 시작됐어요[\s\S]*이미 보낸 글[\s\S]*- 보냄 \(.*\): 네, 끝났어요\./);
  assert.equal(h.accept().out, "ACCEPTED slack-Ev1");
  assert.equal(h.send("네, 끝났어요.").out, "ALREADY_SENT Ev1");
  assert.equal(h.finish().out, "HANDLED slack-Ev1");
  await h.tick();
  assert.equal(h.status(), "handled");
  assert.deepEqual(h.sent(), ["네, 끝났어요."]);
});

test("a lead killed while Slack was answering must look before it sends the same text again", async (t) => {
  const h = await setup(t);
  await h.start();
  h.ask();
  await h.tick();
  h.accept();
  h.dieWhileSending(true);
  assert.equal(h.send("네, 끝났어요.").signal, "SIGKILL");
  h.dieWhileSending(false);
  await h.crash();

  await h.start();
  await h.tick();
  assert.match(h.log.at(-1) ?? "", /보냈는지 확실하지 않음, 대화를 먼저 읽고 판단 \(.*\): 네, 끝났어요\./);
  h.accept();
  assert.match(h.send("네, 끝났어요.").err, /send_unconfirmed/);
  assert.deepEqual(h.sent(), ["네, 끝났어요."]);
  assert.equal(h.send("네, 끝났어요.", "--again").out, "SENT 9.9");
});

test("a lead killed before it answered is told that nothing went out", async (t) => {
  const h = await setup(t);
  await h.start();
  h.ask();
  await h.tick();
  h.accept();
  await h.crash();
  await h.start();
  await h.tick();
  assert.match(h.log.at(-1) ?? "", /이 항목으로 보낸 기록은 없어요[^\n]*대화를 먼저 확인/);
  h.accept();
  assert.equal(h.send("네, 끝났어요.").out, "SENT 9.9");
  assert.equal(h.send("하나 더 있어요.").out, "SENT 9.9");
  assert.equal(h.sent().length, 2);
});
