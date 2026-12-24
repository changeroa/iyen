import { basename } from "node:path";

import { fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type Lane, statusOf } from "./registry.ts";
import { ReportError, Reports } from "./reports.ts";

const SILENT_MS = 2 * 60 * 60_000;
/** A hook that hangs must not stop the watch, which also settles done claims. */
export const HOOK_TIMEOUT_MS = 60_000;

const kst = (at: number): string =>
  `${new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })} KST`;

/** When the lane last spoke: its last report or done claim, else its start. A resume or an objection starts the quiet time again. */
const lastHeard = (lane: Lane, reports: Reports): { readonly at: number; readonly what: string } => {
  const report = reports.read(lane.key)?.lastReport;
  return [
    { at: Date.parse(lane.openedAt), what: "레인 시작" },
    { at: lane.lastReplyAt ?? 0, what: "레인 재개" },
    { at: lane.claim ? Date.parse(lane.claim.at) : 0, what: "마지막 완료 주장" },
    { at: lane.objection ? Date.parse(lane.objection.at) : 0, what: "마지막 반려" },
    { at: report ? Date.parse(report.at) : 0, what: "마지막 보고" },
  ].reduce((last, next) => (next.at >= last.at ? next : last));
};

/**
 * One message in the work thread of each lane that has not reported for two hours. Only lanes that report through the
 * journal are watched: an adopted lane reports on its screen, so here it would always look silent. The moment a lane was
 * silent since is stored on it once the hook has succeeded, so neither the next tick nor a restarted watch repeats it,
 * and a failed send is tried again. `sent` keeps the same in memory for a record that could not be written. `told` keeps
 * a problem that lasts from being printed on every tick. A lane in `unheard` may have reported on a machine that cannot
 * be asked now, so it waits.
 */
export const silenceTick = async (
  deps: FlowDeps,
  told = new Map<string, string>(),
  sent = new Map<string, string>(),
  unheard: ReadonlySet<string> = new Set(),
): Promise<string[]> => {
  const out: string[] = [];
  const problem = (key: string, reason: string, detail = ""): void => {
    if (told.get(key) !== reason) out.push(`LANE_SILENT_WARN ${key} ${reason}${detail}`);
    told.set(key, reason);
  };
  const reports = new Reports(deps.config.stateDir);

  const check = async (key: string): Promise<void> => {
    // Read again: the hooks of the lanes before this one take time, and the lane may have been closed or paused since.
    const lane = await deps.registry.read(key);
    if (!lane || !["working", "not-done"].includes(statusOf(lane)) || lane.thread === "none") return;
    if (lane.reportProtocol !== "jsonl-v1") return;
    const heard = lastHeard(lane, reports);
    if (deps.clock.now() - heard.at < SILENT_MS) return;
    const since = new Date(heard.at).toISOString();
    if (lane.silenceAlertedFor === since) return;
    const hook = deps.config.hooks.threadReply;
    if (!hook) return problem(key, `silent since ${since}, but hooks.threadReply is not set`);
    if (sent.get(key) !== since) {
      const text = `무보고 2시간 알림: ${key} 레인에서 2시간 넘게 보고가 없어요. 기준 시각은 ${kst(heard.at)}(${heard.what})예요.`;
      const ran = await deps.run(fill(hook, { thread: lane.thread, text, key }), { timeoutMs: HOOK_TIMEOUT_MS });
      if (ran.code !== 0) return problem(key, `alert not sent, trying again: ${(ran.err || ran.out).slice(0, 160)}`);
      sent.set(key, since);
    }
    try {
      await deps.registry.update(key, (current) => ({ ...current, silenceAlertedFor: since }));
    } catch (error) {
      return problem(key, "alert sent but not recorded, recording again: ", String(error).slice(0, 160));
    }
    told.delete(key);
    out.push(`LANE_SILENT ${key} since ${since}; told ${lane.thread}`);
  };

  const { lanes, unreadable } = await deps.registry.scan();
  for (const path of unreadable) problem(basename(path, ".json"), "lane record unreadable");
  for (const { key } of lanes) {
    if (unheard.has(key)) continue;
    try {
      await check(key);
    } catch (error) {
      const what = error instanceof ReportError ? "report journal unreadable: " : "not checked: ";
      problem(key, `${what}${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out;
};
