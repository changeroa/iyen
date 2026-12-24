import { fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type Lane, statusOf } from "./registry.ts";
import { ReportError, Reports } from "./reports.ts";

const SILENT_MS = 2 * 60 * 60_000;
/** A hook that hangs must not stop the watch, which also settles done claims. */
const HOOK_TIMEOUT_MS = 60_000;

const kst = (at: number): string =>
  `${new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })} KST`;

/** When the lane last spoke: its last report or done claim, else its start. A resume starts the quiet time again. */
const lastHeard = (lane: Lane, reports: Reports): { readonly at: number; readonly what: string } => {
  const report = reports.read(lane.key)?.lastReport;
  return [
    { at: Date.parse(lane.openedAt), what: "레인 시작" },
    { at: lane.lastReplyAt ?? 0, what: "레인 재개" },
    { at: lane.claim ? Date.parse(lane.claim.at) : 0, what: "마지막 완료 주장" },
    { at: report ? Date.parse(report.at) : 0, what: "마지막 보고" },
  ].reduce((last, next) => (next.at >= last.at ? next : last));
};

/**
 * One message in the work thread of each lane that has not reported for two hours. The moment it was silent since is
 * stored on the lane once the hook has succeeded, so neither the next tick nor a restarted watch repeats it, and a failed
 * send is tried again. A lane in `unheard` may have reported on a machine that cannot be asked now, so it waits. `told` keeps a problem that lasts from being printed on every tick.
 */
export const silenceTick = async (
  deps: FlowDeps,
  told = new Map<string, string>(),
  unheard: ReadonlySet<string> = new Set(),
): Promise<string[]> => {
  const out: string[] = [];
  const problem = (lane: Lane, text: string): void => {
    if (told.get(lane.key) !== text) out.push(`LANE_SILENT_WARN ${lane.key} ${text}`);
    told.set(lane.key, text);
  };
  const reports = new Reports(deps.config.stateDir);
  for (const lane of await deps.registry.open()) {
    if (!["working", "not-done"].includes(statusOf(lane)) || lane.thread === "none" || unheard.has(lane.key)) continue;
    let heard: ReturnType<typeof lastHeard>;
    try {
      heard = lastHeard(lane, reports);
    } catch (error) {
      if (!(error instanceof ReportError)) throw error;
      problem(lane, `report journal unreadable: ${error.message}`);
      continue;
    }
    if (deps.clock.now() - heard.at < SILENT_MS) continue;
    const since = new Date(heard.at).toISOString();
    if (lane.silenceAlertedFor === since) continue;
    const hook = deps.config.hooks.threadReply;
    if (!hook) {
      problem(lane, `silent since ${since}, but hooks.threadReply is not set`);
      continue;
    }
    const text = `무보고 2시간 알림: ${lane.key} 레인에서 2시간 넘게 보고가 없어요. 기준 시각은 ${kst(heard.at)}(${heard.what})예요.`;
    const sent = await deps.run(fill(hook, { thread: lane.thread, text, key: lane.key }), {
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    if (sent.code !== 0) {
      problem(lane, `alert not sent, trying again: ${(sent.err || sent.out).slice(0, 160)}`);
      continue;
    }
    await deps.registry.update(lane.key, (current) => ({ ...current, silenceAlertedFor: since }));
    told.delete(lane.key);
    out.push(`LANE_SILENT ${lane.key} since ${since}; told ${lane.thread}`);
  }
  return out;
};
