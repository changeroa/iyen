import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Message } from "./conversation.ts";
import { dori, openWorklog } from "./lead-work.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as Message;

function home(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-lead-work-"));
  const { DORI_INBOX_DIR, DORI_STATE_DIR } = process.env;
  Object.assign(process.env, { DORI_INBOX_DIR: dir, DORI_STATE_DIR: dir });
  t.after(() => {
    for (const [name, value] of Object.entries({ DORI_INBOX_DIR, DORI_STATE_DIR })) value === undefined ? delete process.env[name] : (process.env[name] = value);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("the worklog is read with its latest next step, without closed items and over a cut-off line", (t) => {
  const path = join(home(t), "worklog.jsonl");
  const line = (event: object) => JSON.stringify(event);
  writeFileSync(path, [
    line({ op: "add", id: "a", title: "하나", source: "s" }),
    line({ op: "next", id: "a", text: "처음" }),
    line({ op: "next", id: "a", text: "나중" }),
    line({ op: "note", id: "a", text: "메모" }),
    line({ op: "add", id: "b", title: "둘", source: "s" }),
    line({ op: "close", id: "b", result: "끝" }),
    "null",
    '{"op":"add","id":"c","ti',
  ].join("\n"));
  assert.deepEqual(openWorklog(path), [{ id: "a", line: "worklog a: 하나 (s). 다음: 나중" }]);
  assert.deepEqual(openWorklog(`${path}.none`), []);
});

test("only the owner's words count as the last request", (t) => {
  const dir = home(t);
  const item = (id: string, owner: boolean, text: string) => writeFileSync(join(dir, `slack-${id}.json`), JSON.stringify({ source: "slack", id, owner, text, status: "handled", at: "2026-12-25T00:00:00Z", class: "owner" }));
  item("Ev1", true, "이거 해줘");
  item("Ev2", false, "나도 해줘");
  const messages = [user("[inbox slack-Ev1]\nDORI_SLACK_EVENT"), user("[inbox slack-Ev2]\nDORI_SLACK_EVENT"), user("[inbox-reminder slack-Ev1 1.1]\n[QUEUE]")];
  assert.deepEqual(dori.ownerRequest(messages), { text: "이거 해줘", source: "inbox slack-Ev1" });
  assert.equal(dori.ownerRequest([...messages, user("창에 친 말")])?.text, "창에 친 말");
  assert.equal(dori.ownerRequest([user("[inbox slack-Gone]\nx")]), null);
});

test("what the lead has finished is no open work, also when it once owed a report", (t) => {
  const dir = home(t);
  const owed = { missing: "보고", at: "2026-12-25T00:00:00Z", count: 1 };
  const item = (id: string, more: object) => writeFileSync(join(dir, `slack-${id}.json`), JSON.stringify({ source: "slack", id, owner: false, text: "x", at: "2026-12-25T00:00:00Z", class: "needed", ...more }));
  const finish = (key: string) => writeFileSync(join(dir, "receipts", `${key}.finish.json`), JSON.stringify({ at: "2026-12-25T00:00:00Z" }));
  mkdirSync(join(dir, "receipts"));
  item("Taken", { status: "processing" });
  item("Owed", { status: "pending", owed });
  item("Settled", { status: "handled", owed });
  // Finished a moment ago: the dispatcher has not written it into the items yet.
  item("Finished", { status: "processing" });
  item("FinishedOwed", { status: "processing", owed });
  item("Member", { status: "processing", digestId: "digest-1" });
  for (const key of ["slack-Finished", "slack-FinishedOwed", "digest-1"]) finish(key);
  assert.deepEqual(dori.openTasks().map(({ id }) => id).sort(), ["slack-Owed", "slack-Taken"]);
});
