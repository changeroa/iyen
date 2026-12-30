// IYEN-200, acceptance criteria 1 to 11: the real dispatcher, inbox, socket and mailbox with a fake clock, a stand-in for
// the pi session and a fake classifier.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, list, readEvent, readJson } from "../inbox.mjs";
import { command } from "../inbox-command.mjs";
import { createDispatcher } from "../lead-dispatcher.mjs";
import { clef } from "../triage.mjs";
import { claimLease } from "./lease.ts";
import { serveLead } from "./link.ts";
import { LeadMailbox } from "./mailbox.ts";
import memory from "./memory.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const SECOND = 1_000;
const MIN = 60 * SECOND;
/** The only sender the model may be asked about. */
const BOT = "BOT";
const OWNER_TEXT = "어제 말한 배포 순서는 데이터베이스부터 바꾸는 걸로 하자";

type Answer = { probability: number; inputTokens?: number };
type Ask = (state: string) => Promise<Answer>;
type Triage = { mode: string; verdict: string; reason: string; at: string; until?: string; deliveredAt?: string };

const gather: Ask = async () => ({ probability: 0.05, inputTokens: 100 });
const never: Ask = () => new Promise(() => {});

async function setup(t: TestContext, cfg: { triageModel?: object; [key: string]: unknown }, ask: Ask = gather) {
  const dir = await mkdtemp(join(tmpdir(), "batch-triage-"));
  const log: string[] = [];
  const alerts: string[] = [];
  const sent: string[] = [];
  let queue: string[] = [];
  let server: Server | undefined;
  let busy = false;
  let surprise = false;
  let pid = 1000;
  const clock = { now: T0 };
  const stop = () => new Promise<void>((resolve) => (server?.listening ? server.close(() => resolve()) : resolve()));
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(console, "log", (line: string) => void printed.push(line));
  const printed: string[] = [];
  const h = {
    dir,
    log,
    alerts,
    /** Texts the classifier was asked about. */
    sent,
    printed,
    ask,
    cfg,
    tick: async () => {},
    /** A new dispatcher process on the same files. */
    restartDispatcher() {
      h.tick = createDispatcher({
        dir,
        cfg: { leadPane: "lead", leadTransport: "pi", ownerUserIds: ["OWNER"], ...h.cfg, triageModel: { userIds: [BOT], ...h.cfg.triageModel } },
        clock: () => clock.now,
        alert: async (info: { id: string; reason: string }) => void alerts.push(`${info.reason} ${info.id}`),
        ask: (state: string) => {
          sent.push(state);
          return h.ask(state);
        },
      });
    },
    async start() {
      const lease = await claimLease(dir, { pid: ++pid, sessionId: "s" }, { started: async () => null });
      const send = (text: string) => (busy ? queue : log).push(text);
      const mailbox = new LeadMailbox({ epoch: lease.epoch, send, userTexts: () => log, idle: () => !busy });
      server = await serveLead(dir, {
        deliver: (delivery) => {
          busy ||= surprise;
          surprise = false;
          return mailbox.receive(delivery);
        },
        state: () => (busy ? "busy" : "idle"),
      });
    },
    async restartLead() {
      queue = [];
      busy = false;
      await stop();
      await h.start();
    },
    work: () => {
      busy = true;
    },
    workOnDelivery: () => {
      surprise = true;
    },
    escape: () => {
      queue = [];
      busy = false;
    },
    rest: () => {
      busy = false;
      log.push(...queue.splice(0));
    },
    add(id: string, more: object = {}) {
      const at = new Date(clock.now).toISOString();
      const ts = `${clock.now / SECOND}.${id.padStart(6, "0")}`;
      return enqueue({ source: "slack", id, owner: false, user: BOT, channel: "C1", threadTs: "1.1", ts, text: `착수: 일 ${id}`, receivedAt: at, ...more }, dir);
    },
    boss: (id: string, more: object = {}) => h.add(id, { owner: true, principal: true, user: "OWNER", text: OWNER_TEXT, ...more }),
    async at(ms: number) {
      clock.now = T0 + ms;
      await h.tick();
      // The answer of an immediate classifier is there before the next tick.
      await new Promise((resolve) => setImmediate(resolve));
    },
    get: (key: string) => readEvent(dir, key),
    triage: (id: string): Triage => readEvent(dir, `slack-${id}`).triage,
    accept: (key: string) => command("accept", key, dir),
    async finish(key: string) {
      await command("accept", key, dir);
      await command("finish", key, dir);
    },
    records: () =>
      existsSync(join(dir, "triage.jsonl"))
        ? readFileSync(join(dir, "triage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
        : [],
  };
  h.restartDispatcher();
  await h.start();
  return h;
}
type Harness = Awaited<ReturnType<typeof setup>>;

/** The item ids of one message to the lead, in the order it lists them. */
const itemsIn = (text = "") => [...text.matchAll(/^\d+\. ([\w.-]+) ·/gm)].map(([, id]) => id);
const batches = (h: Harness) => h.log.filter((text) => text.startsWith("[inbox batch-"));

/** Three bot messages wait behind a lead that works, then an owner message that could not be put in. */
async function backlog(t: TestContext, cfg: object = { batch: true }, ask?: Ask) {
  const h = await setup(t, cfg, ask);
  h.boss("0");
  await h.at(0);
  await h.accept("slack-0");
  h.work();
  for (const [i, id] of ["1", "2", "3"].entries()) {
    await h.at((i + 1) * MIN);
    h.add(id);
  }
  await h.at(4 * MIN);
  h.boss("4", { text: "이것부터 봐 줘", files: [{ id: "F1", name: "a.png" }], channel: "C2", threadTs: "2.2" });
  await h.at(5 * MIN);
  await command("finish", "slack-0", h.dir);
  h.rest();
  // The owner's message did not wait with them: it went in alone while the lead worked.
  await h.at(5 * MIN + 30 * SECOND);
  await h.finish("slack-4");
  return h;
}

test("AC1 the owner's message goes in at once and alone; what else waited arrives in one message, by priority and time", async (t) => {
  const h = await backlog(t);
  enqueue({ source: "health", id: "n1", text: "notice", at: new Date(T0).toISOString() }, h.dir);
  assert.equal(h.log.length, 2);
  assert.ok(h.log[1].startsWith("[inbox slack-4]\n") && h.log[1].includes("이것부터 봐 줘"));
  await h.at(6 * MIN);
  assert.equal(h.log.length, 3);
  const items = itemsIn(h.log[2]);
  assert.deepEqual(items.slice(0, 3), ["slack-1", "slack-2", "slack-3"]);
  assert.match(items[3], /^digest-/);
  assert.equal(items.length, 4);
});

test("AC2 each item of a batch is the inbox original and is answered and finished on its own", async (t) => {
  const h = await backlog(t);
  const before = ["slack-1", "slack-2", "slack-3"].map((id) => h.get(id));
  await h.at(6 * MIN);
  const text = h.log[2];
  for (const item of before) {
    const now = h.get(item.eventId);
    for (const field of ["text", "id", "eventId", "channel", "threadTs", "ts", "at", "receivedAt", "owner", "user", "files"])
      assert.deepEqual(now[field], item[field], `${item.eventId} ${field}`);
    const path = join(h.dir, `${item.eventId}.json`);
    assert.ok(text.includes(`지시: ${path}.prompt.txt`));
    const prompt = readFileSync(`${path}.prompt.txt`, "utf8");
    assert.ok(prompt.includes(path) && prompt.includes(`inbox accept --event ${item.eventId}`) && prompt.includes(`finish --event ${item.eventId}`));
  }
  assert.doesNotMatch(text, /owner=true|slack-4/);
  // Any order, each by itself.
  await h.finish("slack-2");
  await h.at(6 * MIN + 5 * SECOND);
  assert.deepEqual(["1", "2", "3", "4"].map((id) => h.get(`slack-${id}`).status), ["submitted", "handled", "submitted", "handled"]);
  for (const id of ["slack-1", "slack-3"]) await h.finish(id);
  await h.at(6 * MIN + 10 * SECOND);
  assert.ok(list(h.dir).every(({ status }) => status === "handled"));
  assert.equal(h.log.length, 3);
});

test("IYEN-338 in a batch the skill line is on the owner's item only", async (t) => {
  const h = await backlog(t);
  await h.at(6 * MIN);
  const line = "`search_skills`로 찾고";
  const prompt = (id: string) => readFileSync(join(h.dir, `slack-${id}.json.prompt.txt`), "utf8");
  assert.equal(prompt("4").split(line).length, 2);
  for (const id of ["1", "2", "3"]) assert.ok(!prompt(id).includes(line), id);
  assert.ok(!h.log[2].includes(line));
});

test("AC3 after a lead restart only the unfinished items of a batch come again", async (t) => {
  const h = await setup(t, { batch: true });
  h.work();
  for (const id of ["1", "2", "3"]) h.add(id);
  await h.at(0);
  h.rest();
  await h.at(5 * SECOND);
  assert.deepEqual(itemsIn(h.log[0]), ["slack-1", "slack-2", "slack-3"]);
  await h.finish("slack-2");
  await h.accept("slack-1");
  await h.restartLead();
  await h.at(10 * SECOND);
  await h.at(15 * SECOND);
  assert.equal(h.log.length, 2);
  assert.deepEqual(itemsIn(h.log[1]), ["slack-1", "slack-3"]);
  assert.match(h.log[1], /다시 전달/);
  for (const id of ["slack-1", "slack-3"]) await h.finish(id);
  await h.restartLead();
  await h.at(20 * SECOND);
  await h.at(25 * SECOND);
  assert.equal(h.log.length, 2);
});

test("a batch that Escape removed from pi's queue is sent again, once, also across a dispatcher restart", async (t) => {
  const h = await backlog(t);
  // The lead takes up work between the idle check and the delivery, so pi keeps the batch in memory.
  h.workOnDelivery();
  await h.at(6 * MIN);
  assert.equal(batches(h).length, 0);
  h.escape();
  h.restartDispatcher();
  for (const s of [5, 10, 15]) await h.at(6 * MIN + s * SECOND);
  assert.equal(batches(h).length, 1);
  assert.equal(h.get("slack-3").status, "submitted");
});

test("a new owner message still joins the work while a batch of others is open", async (t) => {
  const h = await setup(t, { batch: true });
  h.work();
  for (const id of ["1", "2", "3"]) h.add(id);
  await h.at(0);
  h.rest();
  await h.at(5 * SECOND);
  await h.at(10 * SECOND);
  h.work();
  h.boss("4");
  await h.at(15 * SECOND);
  assert.equal(h.get("slack-4").status, "dispatching");
  h.rest();
  await h.at(20 * SECOND);
  assert.ok(h.log.at(-1)?.startsWith("[inbox slack-4]\n"));
  for (const id of ["slack-4", "slack-3", "slack-1", "slack-2"]) await h.finish(id);
});

test("items that wait their turn in a batch raise one alert at most, not one each", async (t) => {
  const h = await backlog(t);
  for (const minute of [6, 6.1, 6.2, 17, 18]) {
    await h.at(minute * MIN);
    h.work();
  }
  assert.equal(itemsIn(h.log[2]).length, 3);
  assert.deepEqual(h.alerts, ["submitted slack-1"]);
});

test("AC4 a gathered message is delivered ten minutes after it arrived, also across a dispatcher restart", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" });
  h.add("1");
  await h.at(0);
  await h.at(5 * SECOND);
  assert.deepEqual([h.triage("1").verdict, h.triage("1").until], ["hold", new Date(T0 + 10 * MIN).toISOString()]);
  h.restartDispatcher();
  await h.at(10 * MIN - SECOND);
  assert.equal(h.log.length, 0);
  await h.at(10 * MIN + 4 * SECOND);
  assert.equal(h.log.length, 1);
  assert.ok(h.log[0].startsWith("[inbox slack-1]\n"));
  assert.equal(h.sent.length, 1);
});

test("AC4 a message that wakes the lead earlier takes the gathered ones along", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" });
  h.add("1");
  h.add("2");
  await h.at(0);
  await h.at(5 * SECOND);
  assert.equal(h.log.length, 0);
  h.ask = async () => ({ probability: 0.9 });
  h.add("3", { text: "막힘: 시험이 실패했어요" });
  await h.at(MIN);
  await h.at(MIN + 5 * SECOND);
  assert.deepEqual(itemsIn(h.log[0]), ["slack-1", "slack-2", "slack-3"]);
});

test("triage on without batch only records, says so in one line, and holds nothing", async (t) => {
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => void errors.push(line));
  const off = await day(t, {}, gather);
  assert.deepEqual(errors, []);
  const on = await day(t, { triage: "on" }, gather);
  assert.deepEqual(errors, ["triage_on_needs_batch: treated as shadow"]);
  for (const key of ["seen", "active", "states", "alerts"] as const) assert.deepEqual(on[key], off[key], key);
  assert.ok(on.h.records().some(({ mode, verdict }) => mode === "shadow" && verdict === "hold"));
  // What was held goes out at once when batch is turned off.
  const h = await setup(t, { batch: true, triage: "on" });
  h.add("1");
  await h.at(0);
  await h.at(5 * SECOND);
  assert.equal(h.log.length, 0);
  h.cfg = { triage: "on" };
  h.restartDispatcher();
  await h.at(10 * SECOND);
  assert.equal(h.log.length, 1);
});

test("AC5 when the ten minutes end while the lead works, nothing interrupts it or alerts, and the first batch has them", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" });
  h.add("1");
  h.add("2");
  await h.at(0);
  await h.at(5 * SECOND);
  // The lead starts a turn of its own.
  h.work();
  for (let minute = 1; minute <= 45; minute++) await h.at(minute * MIN);
  assert.equal(h.log.length, 0);
  assert.deepEqual(h.alerts, []);
  h.rest();
  await h.at(45 * MIN + 5 * SECOND);
  assert.deepEqual(itemsIn(h.log[0]), ["slack-1", "slack-2"]);
  assert.deepEqual(h.alerts, []);
});

test("AC6 an error, an empty or malformed answer and an unclear one wake the lead", async (t) => {
  const cases: [string, Ask][] = [
    ["error", async () => Promise.reject(new Error("down"))],
    ["invalid_response", async () => undefined as never],
    ["invalid_response", async () => ({ probability: "0" }) as never],
    ["invalid_response", async () => ({ probability: Number.NaN })],
    ["unsure", async () => ({ probability: 0.4 })],
  ];
  for (const [reason, ask] of cases) {
    const h = await setup(t, { batch: true, triage: "on" }, ask);
    h.add("1");
    await h.at(0);
    await h.at(5 * SECOND);
    assert.deepEqual([h.triage("1").verdict, h.triage("1").reason, h.log.length], ["wake", reason, 1]);
  }
});

test("AC6 a classifier that does not answer is given up after the set time, 30 seconds by default", async (t) => {
  for (const [triageModel, seconds] of [[undefined, 30], [{ timeoutMs: 10_000 }, 10]] as const) {
    const h = await setup(t, { batch: true, triage: "on", triageModel }, never);
    h.add("1");
    await h.at(0);
    await h.at((seconds - 1) * SECOND);
    assert.equal(h.log.length, 0);
    await h.at(seconds * SECOND);
    assert.deepEqual([h.triage("1").reason, h.log.length], ["timeout", 1]);
  }
});

test("AC6 a restart in the middle of a classification loses nothing", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" }, never);
  h.add("1");
  await h.at(0);
  assert.equal(h.get("slack-1").status, "pending");
  h.restartDispatcher();
  h.ask = async () => ({ probability: 0.9 });
  await h.at(5 * SECOND);
  await h.at(10 * SECOND);
  assert.equal(h.log.length, 1);
  assert.equal(h.sent.length, 2);
});

test("AC7 an owner message does not wait for a classification that is still running", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" }, never);
  h.add("1");
  await h.at(0);
  h.boss("2");
  await h.at(5 * SECOND);
  assert.equal(h.log.length, 1);
  assert.ok(h.log[0].startsWith("[inbox slack-2]\n"));
  assert.equal(h.get("slack-1").status, "pending");
});

test("AC8 gathered messages stay in the inbox as they came, and every input is delivered exactly once", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" }, async (state) => ({ probability: state.startsWith("착수") ? 0.05 : 0.9 }));
  const ids = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const original = new Map<string, object>();
  const held = new Set<string>();
  for (const [i, id] of ids.entries()) {
    h.add(id, { text: i % 5 === 4 ? `막힘: 일 ${id}` : `착수: 일 ${id}` });
    original.set(id, h.get(`slack-${id}`));
    await h.at(i * 2 * MIN);
    await h.at(i * 2 * MIN + 5 * SECOND);
    for (const { eventId, status } of list(h.dir)) {
      if (status === "pending") {
        const { triage, ...item } = h.get(eventId);
        assert.equal(triage?.verdict, "hold");
        held.add(eventId);
        assert.deepEqual(item, original.get(item.id));
      } else if (status !== "handled") await h.finish(eventId);
    }
  }
  for (const minute of [34, 34.1, 34.2]) await h.at(minute * MIN);
  assert.equal(held.size, 10);
  const delivered = h.log.flatMap((text) => (text.startsWith("[inbox batch-") ? itemsIn(text) : [text.slice(7, text.indexOf("]"))]));
  assert.deepEqual(delivered.sort(), ids.map((id) => `slack-${id}`).sort());
  assert.equal(existsSync(join(h.dir, "outbound")), false);
});

test("AC9 owner messages, calls to the lead and typed blockers go straight through without a classification", async (t) => {
  const items: [string, object][] = [
    ["owner", { owner: true }],
    ["owner of one channel", { owner: true, user: "CTO", channel: "C9" }],
    ["mention", { mention: true, text: "<@SELF> 봐 주세요" }],
    ["name", { text: "이연아 이거 확인해 줘" }],
    ["dm", { dm: true, channel: "D1" }],
    ["lane blocker", { source: "lane", kind: "blocker" }],
    ["lane question", { source: "lane", kind: "question" }],
    ["lane halted", { source: "lane", kind: "halted" }],
    ["stall", { source: "stall", text: "[STALL] x" }],
    ["overdue", { source: "overdue" }],
    ["health", { source: "automation-health" }],
  ];
  for (const [name, item] of items) {
    const h = await setup(t, { batch: true, triage: "on" }, never);
    h.add("1", item);
    await h.at(0);
    assert.deepEqual([h.log.length, h.sent.length], [1, 0], name);
  }
});

test("AC9 nothing the owner wrote is in any request body, also when others quote it", async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    bodies.push(init.body);
    return Response.json({ success: true, result: { answers: { wake: { type: "noul", noul: 0.05 } }, usage: { input_tokens: 100 } } });
  });
  const h = await setup(t, { batch: true, triage: "on" }, clef({ accountId: "a", token: "k" }) as Ask);
  const cto = "문서는 금요일 전까지 영어로도 준비해 두면 좋겠어요";
  h.boss("1");
  h.add("2", { owner: true, user: "CTO", channel: "C9", text: cto });
  await h.at(0);
  for (const id of ["slack-1", "slack-2"]) await h.finish(id);
  await h.at(5 * SECOND);
  const quotes = [
    `착수: "${OWNER_TEXT}" 기준으로 정리`,
    `착수: 배포 순서는 *데이터베이스부터* 바꾸는 걸로 진행`,
    `착수\n&gt; ${OWNER_TEXT}`,
    `착수: ${cto} 라는 의견 반영`,
    "착수: 회장님이 말한 순서대로 정리",
    "착수: <@OWNER> 답 반영",
  ];
  let now = MIN;
  for (const [i, text] of quotes.entries()) {
    h.add(String(10 + i), { text });
    await h.at((now += 5 * SECOND));
    assert.equal(h.triage(String(10 + i)).reason, "may_quote_owner", text);
    await h.finish(`slack-${10 + i}`);
    await h.at((now += 5 * SECOND));
  }
  assert.equal(bodies.length, 0);
  // A reply in the owner's thread: only the reply's own text goes out.
  h.add("30", { text: "착수: 화면 정리 / 예상 10분", threadTs: h.get("slack-1").ts, thread: [{ user: "OWNER", text: OWNER_TEXT }] });
  await h.at((now += 5 * SECOND));
  assert.equal(bodies.length, 1);
  assert.equal(JSON.parse(bodies[0]).state, "착수: 화면 정리 / 예상 10분");
  for (const said of [OWNER_TEXT, cto])
    for (let i = 0; i + 4 <= said.length; i++) assert.equal(bodies[0].includes(said.slice(i, i + 4)), false);
});

test("AC10 every verdict is recorded with id, time, verdict, reason and real delivery time, and no text", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" });
  h.add("1", { text: "착수: 비밀스러운 본문" });
  await h.at(0);
  await h.at(5 * SECOND);
  h.ask = async () => ({ probability: 0.9 });
  h.add("2");
  for (const s of [0, 5, 10, 15]) await h.at(MIN + s * SECOND);
  const delivered = new Date(T0 + MIN + 10 * SECOND).toISOString();
  const [first, woke] = h.records();
  assert.deepEqual([woke.id, woke.verdict, woke.reason, woke.at, woke.deliveredAt], ["slack-2", "wake", "model", new Date(T0 + MIN).toISOString(), delivered]);
  assert.deepEqual(first, {
    ...{ id: "slack-1", mode: "on", verdict: "hold", reason: "model", probability: 0.05, inputTokens: 100, model: "clef-flash" },
    ...{ at: new Date(T0).toISOString(), released: "woken_together", deliveredAt: delivered },
  });
  await h.at(MIN + 15 * SECOND);
  assert.equal(h.records().length, 2);
  const logs = h.printed.join("\n") + readFileSync(join(h.dir, "triage.jsonl"), "utf8");
  assert.match(logs, /TRIAGE slack-1 on hold model 0\.05/);
  for (const text of ["비밀스러운", "착수", "배포"]) assert.equal(logs.includes(text), false);
});

test("AC10 a delivery the lead accepts or finishes before the next tick is recorded too", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" });
  h.ask = async () => ({ probability: 0.9 });
  h.add("1");
  h.add("2");
  await h.at(0);
  await h.at(0);
  await h.accept("slack-1");
  await h.finish("slack-2");
  await h.at(5 * SECOND);
  await h.at(10 * SECOND);
  assert.deepEqual(h.records().map(({ id }) => id).sort(), ["slack-1", "slack-2"]);
  assert.ok(h.records().every(({ deliveredAt }) => deliveredAt));
});

test("AC11 messages read again after an outage go out at once, the owner's first, with their Slack time and only once", async (t) => {
  const h = await setup(t, { batch: true, triage: "on" }, never);
  const posted = (minute: number) => String(T0 / SECOND + minute * 60);
  const recovered = { recovered: true, late: true };
  h.add("live", { ts: posted(-60) });
  await h.at(0);
  h.boss("live-boss", { ts: posted(-59) });
  await h.at(5 * SECOND);
  // The bot message is gathered for later; the owner's went without it.
  await h.finish("slack-live-boss");
  await h.at(10 * SECOND);
  const before = h.log.length;
  // The same two under other ids, one under the same id, and two that are new.
  h.add("C1.again", { ts: posted(-60), ...recovered });
  h.boss("C1.again-boss", { ts: posted(-59), ...recovered });
  assert.equal(h.add("live", { ts: posted(-60), ...recovered }), false);
  h.add("C1.a", { ts: posted(-50), at: new Date(T0 - 50 * MIN).toISOString(), ...recovered });
  h.boss("C1.b", { ts: posted(-40), at: new Date(T0 - 40 * MIN).toISOString(), ...recovered });
  await h.at(15 * SECOND);
  await h.at(20 * SECOND);
  assert.equal(h.log.length, before + 1);
  assert.ok(h.log.at(-1)?.startsWith("[inbox slack-C1.b]\n"));
  assert.match(h.log.at(-1) ?? "", /늦게 도착한 글/);
  await h.finish("slack-C1.b");
  await h.at(25 * SECOND);
  await h.at(30 * SECOND);
  // The bot message follows once the lead is done with the owner.
  assert.ok(itemsIn(h.log.at(-1)).includes("slack-C1.a") || h.log.at(-1)?.startsWith("[inbox slack-C1.a]\n"));
  assert.equal(h.triage("C1.a").reason, "recovered");
  assert.deepEqual([h.get("slack-C1.again").status, h.get("slack-C1.again").duplicateOf], ["handled", "slack-live"]);
  assert.equal(h.sent.length, 1);
});

test("AC11 the live and the recovered copy of one message, both still waiting, are delivered once", async (t) => {
  const h = await setup(t, { batch: true });
  h.work();
  const ts = String(T0 / SECOND);
  h.add("again", { ts, recovered: true });
  h.add("live", { ts });
  h.add("other");
  await h.at(0);
  h.rest();
  await h.at(5 * SECOND);
  assert.deepEqual(itemsIn(h.log[0]), ["slack-live", "slack-other"]);
});

/** One day of mixed arrivals: what the lead was sent, when, and what the inbox says. */
async function day(t: TestContext, cfg: object, ask: Ask) {
  const h = await setup(t, cfg, ask);
  const seen: string[] = [];
  for (let step = 0; step < 60; step++) {
    if (step % 4 === 0) h.add(`m${step}`, { text: step % 8 ? "착수: 정리" : "막힘: 실패" });
    if (step % 7 === 0) h.boss(`o${step}`);
    if (step % 9 === 0) enqueue({ source: "health", id: `n${step}`, text: "n", at: new Date(T0 + step * 5 * SECOND).toISOString() }, h.dir);
    if (step % 10 === 5) h.work();
    if (step % 10 === 8) h.rest();
    const before = h.log.length;
    await h.at(step * 5 * SECOND);
    seen.push(...h.log.slice(before).map((text) => `${step} ${text.replaceAll(h.dir, "").replace(/(batch-\d+)-\w+/g, "$1")}`));
    if (step % 3 === 2) for (const { eventId, status } of list(h.dir)) if (["dispatching", "submitted", "processing"].includes(status)) await h.finish(eventId);
  }
  const active = readJson(join(h.dir, "active-event.json"));
  return { h, seen, active: active.eventId, states: list(h.dir).map(({ eventId, status }) => `${eventId} ${status}`), alerts: h.alerts };
}

test("shadow records verdicts and delivers exactly as with triage off; off asks nothing and leaves no trace", async (t) => {
  for (const batch of [false, true]) {
    const off = await day(t, { batch }, gather);
    const shadow = await day(t, { batch, triage: "shadow" }, gather);
    for (const key of ["seen", "active", "states", "alerts"] as const) assert.deepEqual(shadow[key], off[key], key);
    assert.ok(off.seen.length > 10);
    assert.equal(off.h.sent.length, 0);
    assert.equal(off.h.records().length, 0);
    assert.ok(list(off.h.dir).every((item) => !("triage" in item) && (batch || !("batchId" in item))));
    const held = shadow.h.records().filter(({ verdict }) => verdict === "hold");
    assert.ok(held.length > 0 && held.every(({ mode, deliveredAt }) => mode === "shadow" && deliveredAt));
  }
});

test("a mode nobody knows is off, and the item goes out", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = await setup(t, { triage: "ON" }, never);
  h.add("1");
  await h.at(0);
  assert.deepEqual([h.log.length, h.sent.length], [1, 0]);
});

test("on the pane transport a batch is one line that names a file, and a failed paste blocks its items", async (t) => {
  const h = await setup(t, {});
  const lines: string[] = [];
  let result = "busy";
  const tick = createDispatcher({
    ...{ dir: h.dir, cfg: { leadPane: "lead", batch: true }, clock: () => T0, alert: async () => {} },
    ...{ leadState: async () => "idle", deliver: async (_pane: string, line: string) => (lines.push(line), result) },
  });
  h.add("1");
  h.boss("2");
  await tick();
  assert.deepEqual(["slack-1", "slack-2"].map((id) => h.get(id).status), ["pending", "pending"]);
  result = "delivered";
  await tick();
  const file = lines[1].match(/^Read (\S+\.prompt\.txt) and follow its event instructions\.$/)?.[1] ?? "";
  assert.deepEqual(itemsIn(readFileSync(file, "utf8")), ["slack-2", "slack-1"]);
  for (const id of ["slack-1", "slack-2"]) {
    assert.equal(h.get(id).status, "submitted");
    await h.finish(id);
  }
  h.add("3");
  h.add("4");
  result = "failed";
  await tick();
  assert.deepEqual(["slack-3", "slack-4"].map((id) => h.get(id).status), ["blocked", "blocked"]);
  assert.equal(await command("resend", "slack-3", h.dir), "RESEND_REQUESTED slack-3");
});

test("the daily limit turns classification into waking, and the count survives a restart", async (t) => {
  const h = await setup(t, { batch: true, triage: "on", triageModel: { dailyNeurons: 0.5 } });
  writeFileSync(join(h.dir, "triage-usage.txt"), JSON.stringify({ "2026-01-01": { "clef-flash": 140 } }));
  h.add("1");
  await h.at(0);
  await h.at(5 * SECOND);
  assert.deepEqual([h.sent.length, h.triage("1").reason, h.log.length], [0, "daily_limit", 1]);
});

test("only senders on the list reach the model: what a relay bot passes on is in no request", async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    bodies.push(init.body);
    return Response.json({ success: true, result: { answers: { wake: { type: "noul", noul: 0.05 } }, usage: { input_tokens: 100 } } });
  });
  // The owner said this on a call, so the inbox has no original, and nothing in the text marks it as passed on.
  const relayed = "결제 화면은 내일 오전까지 새 문구로 바꿔 주세요";
  const lists: [string, object][] = [
    ["sender_not_listed", {}],
    ["no_sender_list", { userIds: undefined }],
    ["no_sender_list", { userIds: [] }],
    ["no_sender_list", { userIds: "RELAY" }],
  ];
  for (const triage of ["on", "shadow"])
    for (const [reason, triageModel] of lists) {
      const h = await setup(t, { batch: true, triage, triageModel }, clef({ accountId: "a", token: "k" }) as Ask);
      h.add("1", { user: "RELAY", text: relayed });
      h.add("2", { user: undefined, text: relayed });
      await h.at(0);
      assert.deepEqual([bodies.length, h.log.length], [0, 1], `${triage} ${reason}`);
      for (const id of ["1", "2"]) assert.deepEqual([h.triage(id).verdict, h.triage(id).reason], ["wake", reason]);
    }
  const h = await setup(t, { batch: true, triage: "on" }, clef({ accountId: "a", token: "k" }) as Ask);
  h.add("1");
  await h.at(0);
  h.add("2", { user: "RELAY", text: relayed });
  await h.at(5 * SECOND);
  assert.deepEqual(bodies.map((body) => JSON.parse(body).state), ["착수: 일 1"]);
  assert.deepEqual(itemsIn(h.log[0]), ["slack-1", "slack-2"]);
});

test("a batch brings back memory about its items", async (t) => {
  const h = await setup(t, { batch: true });
  const repo = join(h.dir, "memory");
  await mkdir(repo);
  const notes = { pay: "checkout payment outage 9 on friday", ...Object.fromEntries([1, 2, 3, 4].map((n) => [`log${n}`, `nightly backup rotation finished ${n}`])) };
  for (const [name, text] of Object.entries(notes)) await writeFile(join(repo, `${name}.md`), `---\ndescription: ${name}\n---\n${text}\n`);
  await writeFile(join(h.dir, "config"), JSON.stringify({ leadMemory: repo, inboxDir: h.dir }));
  const before = [process.env.DORI_CONFIG, process.env.DORI_INBOX_DIR];
  t.after(() => {
    for (const [i, name] of ["DORI_CONFIG", "DORI_INBOX_DIR"].entries())
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
  });
  process.env.DORI_CONFIG = join(h.dir, "config");
  process.env.DORI_INBOX_DIR = h.dir;
  type Start = (event: object) => { message: { content: string } } | undefined;
  const recalled = (prompt: string) => {
    let start: Start = () => undefined;
    memory({ on: (_name: string, handler: Start) => void (start = handler), registerTool: () => {} } as never);
    const content = start({ messageType: "user", prompt })?.message.content ?? "";
    return [...content.matchAll(/^# .*\/(\w+)\.md$/gm)].map(([, name]) => name);
  };
  for (const id of ["1", "2", "3"]) h.add(id, { text: "nightly backup rotation finished" });
  h.add("4", { text: "payment outage again?" });
  await h.at(0);
  assert.ok(h.log[0].startsWith("[inbox batch-"));
  const found = recalled(h.log[0]);
  assert.ok(found.includes("pay"));
  assert.equal(found.length, 3);
  assert.ok(found.every((name) => name === "pay" || name.startsWith("log")));
});

test("a batch nobody accepted comes back in one tick, so an owner message does not wait for each item", async (t) => {
  const h = await setup(t, { batch: true });
  const ids = Array.from({ length: 6 }, (_, i) => `slack-${i + 1}`);
  h.work();
  for (const id of ids) h.add(id.slice(6));
  await h.at(0);
  h.rest();
  await h.at(5 * SECOND);
  await h.at(10 * SECOND);
  await h.accept("slack-6");
  await h.at(11 * SECOND);
  await h.finish("slack-6");
  await h.at(12 * SECOND);
  await h.at(11 * MIN);
  assert.deepEqual(ids.map((id) => h.get(id).status), [...Array(5).fill("pending"), "handled"]);
  h.boss("9");
  await h.at(11 * MIN + 5 * SECOND);
  assert.ok(h.log.at(-1)?.startsWith("[inbox slack-9]\n"));
  await h.finish("slack-9");
  await h.at(11 * MIN + 10 * SECOND);
  await h.at(11 * MIN + 15 * SECOND);
  assert.deepEqual(itemsIn(h.log.at(-1)), ids.slice(0, 5));
});

test("a broken usage file stops the calls, not the delivery", async (t) => {
  for (const triage of ["off", "shadow", "on"])
    for (const content of ["{", "", "null", "[]"]) {
      const h = await setup(t, { batch: true, triage });
      // Whatever file the count is kept in.
      if (triage !== "off") {
        h.add("0");
        await h.at(0);
        await h.at(5 * SECOND);
      }
      const files = readdirSync(h.dir).filter((name) => name.includes("usage"));
      for (const name of files.length ? files : ["triage-usage.txt"]) writeFileSync(join(h.dir, name), content);
      h.boss("1");
      await h.at(10 * SECOND);
      await h.at(15 * SECOND);
      assert.ok(h.log.some((text) => text.includes("slack-1")), `${triage} ${content}`);
      for (const { eventId, status } of list(h.dir)) if (status !== "handled" && status !== "pending") await h.finish(eventId);
      await h.at(20 * SECOND);
      for (const { eventId, status } of list(h.dir)) if (status !== "handled" && status !== "pending") await h.finish(eventId);
      h.add("2");
      await h.at(25 * SECOND);
      await h.at(30 * SECOND);
      if (triage === "on") assert.equal(h.triage("2").reason, "usage_unreadable");
      assert.ok(h.log.at(-1)?.startsWith("[inbox slack-2]"), `${triage} ${content}`);
    }
});

test("an owner message joins a batch that is still open after batch was turned off", async (t) => {
  const h = await setup(t, { batch: true });
  h.work();
  for (const id of ["1", "2", "3"]) h.add(id);
  await h.at(0);
  h.rest();
  await h.at(5 * SECOND);
  await h.at(10 * SECOND);
  h.cfg = {};
  h.restartDispatcher();
  h.boss("4");
  h.add("5");
  await h.at(15 * SECOND);
  await h.at(20 * SECOND);
  assert.ok(h.log.at(-1)?.startsWith("[inbox slack-4]\n"));
  // Every lease is still there, and the rest waits as it does without batches.
  assert.equal(h.get("slack-5").status, "pending");
  for (const id of ["slack-4", "slack-3", "slack-1", "slack-2"]) await h.finish(id);
});

test("a clock that goes back does not make a gathered message wait longer", async (t) => {
  // To before the verdict, and to a time after it.
  for (const [from, to] of [[MIN, -60 * MIN], [9 * MIN, 2 * MIN]]) {
    const h = await setup(t, { batch: true, triage: "on" });
    h.add("1");
    await h.at(0);
    await h.at(from);
    assert.equal(h.triage("1").verdict, "hold");
    assert.equal(h.log.length, 0);
    await h.at(to);
    assert.equal(h.log.length, 1);
    await h.at(to + 5 * SECOND);
    assert.equal(readEvent(h.dir, "slack-1").triage.released, "clock_back");
    // Only what was waiting then: later ones are gathered as before.
    await h.finish("slack-1");
    await h.at(to + 10 * SECOND);
    h.add("2");
    for (const s of [15, 20, 25]) await h.at(to + s * SECOND);
    assert.equal(h.log.length, 1);
  }
  // Across a dispatcher restart the verdict time tells.
  const h = await setup(t, { batch: true, triage: "on" });
  h.add("1");
  await h.at(0);
  await h.at(5 * SECOND);
  h.restartDispatcher();
  await h.at(-MIN);
  assert.equal(h.log.length, 1);
  // Back between the arrival and the verdict: ten minutes from the verdict at most.
  const late = await setup(t, { batch: true, triage: "on" });
  late.add("1");
  await late.at(-60 * MIN);
  await late.at(-60 * MIN + 5 * SECOND);
  assert.equal(late.log.length, 0);
  await late.at(-50 * MIN + 10 * SECOND);
  assert.equal(late.log.length, 1);
  // A call that was running when it went back is given up.
  const running = await setup(t, { batch: true, triage: "on" }, never);
  running.add("1");
  await running.at(0);
  await running.at(-60 * MIN);
  assert.deepEqual([running.triage("1").reason, running.log.length], ["timeout", 1]);
});

test("shadow closes no copy of a message: both go out, as with triage off", async (t) => {
  const run = async (triage: string, batch = false) => {
    const h = await setup(t, { triage, batch }, async () => ({ probability: 0.9 }));
    const ts = String(T0 / SECOND);
    h.add("live", { ts });
    h.add("again", { ts, recovered: true });
    for (let step = 0; step < 6; step++) {
      await h.at(step * 5 * SECOND);
      for (const { eventId, status } of list(h.dir)) if (status === "submitted") await h.finish(eventId);
    }
    return { log: h.log.map((text) => text.replaceAll(h.dir, "")), copies: list(h.dir).filter((e) => e.duplicateOf).length };
  };
  const [off, shadow, on] = [await run("off"), await run("shadow"), await run("on", true)];
  assert.equal(off.log.length, 2);
  assert.deepEqual(shadow, off);
  assert.deepEqual([on.log.length, on.copies], [1, 1]);
});

test("a batch has at most batchSize items, 20 by default; the owner's message goes alone before it", async (t) => {
  for (const [batchSize, size] of [[undefined, 20], [3, 3]]) {
    const h = await setup(t, { batch: true, batchSize });
    const ids = Array.from({ length: size + 2 }, (_, i) => String(i + 1));
    h.work();
    for (const [i, id] of ids.entries()) h.add(id, { at: new Date(T0 + i).toISOString() });
    await h.at(0);
    h.rest();
    h.boss("99", { at: new Date(T0 + SECOND).toISOString() });
    await h.at(5 * SECOND);
    assert.ok(h.log[0].startsWith("[inbox slack-99]\n"));
    await h.finish("slack-99");
    await h.at(10 * SECOND);
    await h.at(12 * SECOND);
    const first = itemsIn(h.log[1]);
    assert.deepEqual(first, ids.slice(0, size).map((id) => `slack-${id}`));
    for (const id of first) await h.finish(id);
    await h.at(15 * SECOND);
    await h.at(20 * SECOND);
    assert.deepEqual(itemsIn(h.log[2]), ids.slice(size).map((id) => `slack-${id}`));
  }
});

test("owner messages go one by one ahead of the batch, and a notice that waited too long gets a place in it", async (t) => {
  const h = await setup(t, { batch: true, batchSize: 2 });
  h.work();
  for (const id of ["1", "2"]) h.add(id);
  enqueue({ source: "health", id: "n1", text: "n", at: new Date(T0).toISOString() }, h.dir);
  await h.at(0);
  await h.at(11 * MIN);
  h.rest();
  h.boss("3");
  await h.at(11 * MIN + 5 * SECOND);
  assert.ok(h.log.at(-1)?.startsWith("[inbox slack-3]\n"));
  await h.finish("slack-3");
  await h.at(11 * MIN + 10 * SECOND);
  await h.at(11 * MIN + 12 * SECOND);
  const items = itemsIn(h.log.at(-1));
  assert.equal(items.length, 2);
  assert.ok(items.some((id) => id.startsWith("digest-")));
  const many = await setup(t, { batch: true, batchSize: 2 });
  many.work();
  many.add("1");
  await many.at(0);
  many.rest();
  for (const id of ["2", "3", "4"]) many.boss(id);
  await many.at(5 * SECOND);
  assert.deepEqual(many.log.map((text) => text.split("\n")[0]), ["[inbox slack-2]", "[inbox slack-3]", "[inbox slack-4]"]);
});
