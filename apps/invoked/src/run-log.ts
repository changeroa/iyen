// The run's durable record, in the talk-pi mailbox style: plain functions over the Durable Object's SQL tag, so the
// same code runs on bun:sqlite in unit tests. The model session itself lives in pi-durable's tables.
import type { EventKind, RunEvent, RunStatus } from "./protocol.ts";

export type Sql = <T = Record<string, string | number | null>>(strings: TemplateStringsArray, ...values: (string | number | null)[]) => T[];
export type Run = {
  run_id: string; lead_id: string; launch_id: string; request: string; request_hash: string;
  skill_uri: string | null; skill_digest: string | null; skill_text: string | null; tools: string | null;
  session_id: string | null; status: RunStatus; result: string | null;
};
export type Skill = { uri: string; digest: string; text: string };
export type OfferedTool = { name: string; description: string };

export function migrateRunLog(sql: Sql): void {
  sql`CREATE TABLE IF NOT EXISTS run (id INTEGER PRIMARY KEY CHECK (id = 1), run_id TEXT NOT NULL, lead_id TEXT NOT NULL, launch_id TEXT NOT NULL,
    request TEXT NOT NULL, request_hash TEXT NOT NULL, skill_uri TEXT, skill_digest TEXT, skill_text TEXT, tools TEXT, session_id TEXT,
    status TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`;
  sql`CREATE TABLE IF NOT EXISTS run_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, summary TEXT NOT NULL,
    evidence_refs TEXT NOT NULL, call_key TEXT UNIQUE, created_at INTEGER NOT NULL)`;
  sql`CREATE TABLE IF NOT EXISTS run_inflight (call_id TEXT PRIMARY KEY, tool TEXT NOT NULL, started_at INTEGER NOT NULL)`;
}

export const runOf = (sql: Sql): Run | undefined => sql<Run>`SELECT * FROM run WHERE id = 1`[0];

export function createRun(sql: Sql, run: Pick<Run, "run_id" | "lead_id" | "launch_id" | "request" | "request_hash">, now = Date.now()): void {
  sql`INSERT INTO run (id, run_id, lead_id, launch_id, request, request_hash, status, created_at, updated_at)
    VALUES (1, ${run.run_id}, ${run.lead_id}, ${run.launch_id}, ${run.request}, ${run.request_hash}, 'queued', ${now}, ${now})`;
}

export const setStatus = (sql: Sql, status: RunStatus, now = Date.now()) => { sql`UPDATE run SET status = ${status}, updated_at = ${now} WHERE id = 1`; };
export const setSession = (sql: Sql, sessionId: string) => { sql`UPDATE run SET session_id = ${sessionId} WHERE id = 1`; };
export const setResult = (sql: Sql, result: unknown) => { sql`UPDATE run SET result = ${JSON.stringify(result)} WHERE id = 1`; };
export function pinSkill(sql: Sql, skill: Skill, tools: OfferedTool[], now = Date.now()): void {
  sql`UPDATE run SET skill_uri = ${skill.uri}, skill_digest = ${skill.digest}, skill_text = ${skill.text}, tools = ${JSON.stringify(tools)}, updated_at = ${now} WHERE id = 1`;
}
export const skillOf = (run: Run): Skill | undefined =>
  run.skill_uri && run.skill_digest && run.skill_text !== null ? { uri: run.skill_uri, digest: run.skill_digest, text: run.skill_text } : undefined;
export const toolsOf = (run: Run): OfferedTool[] => run.tools ? JSON.parse(run.tools) as OfferedTool[] : [];

/** `callKey` makes an event idempotent for a replay-safe tool that reruns after a restart. */
export function appendEvent(sql: Sql, kind: EventKind, summary: string, refs: string[] = [], callKey: string | null = null, now = Date.now()): void {
  // A conflicting INSERT OR IGNORE would still consume a sequence number; skipping the insert keeps seq gap-free.
  if (callKey !== null && sql`SELECT 1 FROM run_events WHERE call_key = ${callKey}`.length) return;
  sql`INSERT INTO run_events (kind, summary, evidence_refs, call_key, created_at) VALUES (${kind}, ${summary}, ${JSON.stringify(refs)}, ${callKey}, ${now})`;
}

export function readEvents(sql: Sql, afterSeq: number, limit = 200): { events: RunEvent[]; more: boolean; last: number } {
  const rows = sql<{ seq: number; kind: EventKind; summary: string; evidence_refs: string; created_at: number }>`
    SELECT seq, kind, summary, evidence_refs, created_at FROM run_events WHERE seq > ${afterSeq} ORDER BY seq LIMIT ${limit + 1}`;
  const last = Number(sql<{ seq: number | null }>`SELECT max(seq) AS seq FROM run_events`[0]?.seq ?? 0);
  return {
    events: rows.slice(0, limit).map(row => ({ seq: Number(row.seq), kind: row.kind, summary: row.summary,
      evidence_refs: JSON.parse(row.evidence_refs) as string[], created_at: new Date(Number(row.created_at)).toISOString() })),
    more: rows.length > limit, last,
  };
}

export const beginTool = (sql: Sql, callId: string, tool: string, now = Date.now()) => { sql`INSERT OR REPLACE INTO run_inflight (call_id, tool, started_at) VALUES (${callId}, ${tool}, ${now})`; };
export const endTool = (sql: Sql, callId: string) => { sql`DELETE FROM run_inflight WHERE call_id = ${callId}`; };
export const inflightTools = (sql: Sql): string[] => sql<{ tool: string }>`SELECT tool FROM run_inflight ORDER BY started_at`.map(row => row.tool);
