import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendEvent, beginTool, createRun, endTool, inflightTools, migrateRunLog, readEvents, runOf, setStatus, type Sql } from "../src/run-log.ts";

function log(): Sql {
  const db = new Database(":memory:");
  const sql = ((strings: TemplateStringsArray, ...values: (string | number | null)[]) => db.query(strings.join("?")).all(...values)) as Sql;
  migrateRunLog(sql);
  createRun(sql, { run_id: "r".repeat(64), lead_id: "lead-a", launch_id: "lane#1", request: "{}", request_hash: "h" }, 1);
  return sql;
}

test("events page strictly after the cursor and report whether more remain", () => {
  const sql = log();
  for (let i = 1; i <= 5; i++) appendEvent(sql, "milestone", `step ${i}`, [`ref:${i}`], null, i);
  const first = readEvents(sql, 0, 2);
  expect(first.events.map(e => [e.seq, e.summary, e.evidence_refs])).toEqual([[1, "step 1", ["ref:1"]], [2, "step 2", ["ref:2"]]]);
  expect([first.more, first.last]).toEqual([true, 5]);
  const rest = readEvents(sql, 4, 2);
  expect([rest.events.map(e => e.seq), rest.more]).toEqual([[5], false]);
});

test("a replay-safe tool that reruns with the same call key records its event once", () => {
  const sql = log();
  appendEvent(sql, "milestone", "half way", [], "call:c1");
  appendEvent(sql, "milestone", "half way", [], "call:c1");
  appendEvent(sql, "done", "finished", [], "call:c2");
  expect(readEvents(sql, 0).events.map(e => [e.seq, e.kind])).toEqual([[1, "milestone"], [2, "done"]]);
});

test("in-flight tools are tracked by call id and status changes are durable", () => {
  const sql = log();
  beginTool(sql, "c1", "notes.write", 1);
  beginTool(sql, "c2", "notes.read", 2);
  endTool(sql, "c1");
  expect(inflightTools(sql)).toEqual(["notes.read"]);
  setStatus(sql, "cancelled");
  expect(runOf(sql)?.status).toBe("cancelled");
});
