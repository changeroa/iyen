/** The lane record as registry.ts stores it. */
import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { BudgetLimits } from "./supervision-observe.ts";

export type LaneStatus = "working" | "paused" | "done-claimed" | "verified-done" | "not-done" | "closed";
/** `sentAt`: when a lane on another machine wrote the claim, so the same line of its outbox is recorded once. */
export type Claim = {
  readonly at: string;
  readonly evidence: string;
  readonly emitted?: boolean;
  readonly sentAt?: string;
};
export type Objection = { readonly at: string; readonly reasons: readonly string[] };
export type HistoryEntry = { readonly at: string; readonly status: LaneStatus; readonly note: string };

export type Lane = {
  readonly hcTerminal?: string | undefined;
  readonly key: string;
  readonly title: string;
  readonly thread: string;
  /** The lane's session on its runtime. `pane`/`tab` mirror its id and container for older readers. */
  readonly sessionRef?: SessionRef;
  readonly pane?: string | undefined;
  readonly tab?: string;
  readonly session?: string;
  readonly sessionVia?: string;
  readonly brief: string;
  readonly done: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly worktrees?: readonly string[];
  readonly status?: LaneStatus;
  readonly claim?: Claim;
  readonly objection?: Objection;
  readonly history?: readonly HistoryEntry[];
  readonly openedAt: string;
  /** The lead itself launched it: its registration in the work record does not wake the lead. */
  readonly openedByLead?: boolean;
  readonly closedAt?: string;
  /** Set by `dori cancel`: the lane is closed but its work was not done (blocked, duplicate or dropped). */
  readonly cancelled?: { readonly at: string; readonly reason: string; readonly successor?: string };
  readonly lastReplyAt?: number;
  readonly lastNudgeAt?: number;
  readonly lastAutoReplyAt?: number;
  /** The [REPORT] line the freshness sweep last posted, so a stale screen is never posted twice. */
  readonly lastPostedReport?: string | undefined;
  /** The [REPORT] line seen on the previous freshness tick (a line is posted only once it holds across two ticks). */
  readonly lastSeenReport?: string | undefined;
  /** The last held-back freshness outcome, so a quiet lane logs each state change once, not every tick. */
  readonly lastFreshnessNote?: string | undefined;
  /** A paused lane whose pane read working on the previous freshness tick (two in a row is reported, never a resume). */
  readonly pausedSeenWorking?: boolean | undefined;
  /** The status a paused lane had before it was paused; `resume` restores it. */
  readonly pausedFrom?: LaneStatus | undefined;
  readonly reportProtocol?: "jsonl-v1" | undefined;
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
  /** The question an omo-host lane's footer showed on the last freshness tick, so it is journaled once. */
  readonly lastQuestion?: string | undefined;
  /** The last supervision failure printed by `freshness`, so the same one is printed once. */
  readonly lastSupervisionError?: string | undefined;
  /** The moment (last report, or start) whose two silent hours were already told to the thread, so each silence is told once. */
  readonly silenceAlertedFor?: string | undefined;
  /** A lane on another machine reports through outbox.ts: the hub's `hc`, the machine's name there, the script the lane runs and the file it writes. */
  readonly outbox?: { readonly hc: string; readonly on?: string; readonly tool: string; readonly path: string };
  readonly receipt?: unknown;
  /** What `iyen launch --task` said the lane is for; runtime/work names the work by it. */
  readonly task?: string;
};
