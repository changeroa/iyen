import { existsSync } from "node:fs";

import { type DoriConfig, fill } from "./config.ts";
import { AGENT_SESSION_KINDS, type SessionRef } from "../../../../src/runtime/types.ts";
import { type Lane, type Registry, sessionOf, StaleLaneError, statusOf, withStatus } from "./registry.ts";
import { type ChosenRuntimes, type Clock, iso, type Runner, runtimesOf } from "./run.ts";
import { sendVerified } from "./sessions.ts";
import { type Check, checkDone, type SignalIo, Unreached } from "./signals.ts";
import { remoteHost } from "./remote-signals.ts";
import { hostAnswers, hostRunner, discoverWorktrees, unpushedWork } from "./lane-host.ts";
import { laneProcesses, notItsTerminal, stopLeftovers } from "./lane-processes.ts";
import { HOOK_TIMEOUT_MS } from "./silence.ts";
import { Supervision } from "./supervision.ts";
import { Lessons, type LessonInput } from "./lessons.ts";

export type FlowDeps = {
  readonly run: Runner;
  readonly clock: Clock;
  readonly registry: Registry;
  readonly config: DoriConfig;
  readonly exists?: (path: string) => boolean;
  readonly signalIo?: SignalIo;
  /** The session runtimes; built from `run`, `clock` and `config.runtime` when absent. */
  readonly rts?: ChosenRuntimes;
  /** The environment the runtimes are chosen from and run with; process.env when absent. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Structured observations for this process launch only, never screen text or an earlier session response. */
  readonly subscriptionState?: (
    ref: SessionRef,
    runId: string,
  ) => Promise<{
    runId: string;
    errorKind?: string | null;
    responseAt?: string | null;
    actualModel?: string;
  } | null>;
};

export const signalIo = (deps: FlowDeps, lane: Lane): SignalIo => {
  const cwd = lane.cwd ?? deps.config.defaultCwd;
  return { cwd, ...(lane.outbox ? { host: remoteHost(deps, lane.outbox, cwd) } : {}), ...deps.signalIo };
};

const windowMs = (deps: FlowDeps): number => deps.config.closeAfterMin * 60_000;

export const claimDone = async (deps: FlowDeps, lane: Lane, evidence: string, sentAt?: string): Promise<string> => {
  const at = iso(deps.clock);
  await deps.registry.write(
    withStatus(lane, "done-claimed", evidence, at, {
      claim: { at, evidence, emitted: false, ...(sentAt === undefined ? {} : { sentAt }) },
    }),
  );
  const ref = sessionOf(lane);
  if (ref) {
    const closesAt = new Date(deps.clock.now() + windowMs(deps)).toISOString().slice(11, 16);
    await sendVerified(
      runtimesOf(deps),
      deps.clock,
      ref,
      `[LEAD] done claim recorded for ${lane.key}: this lane closes automatically at ${closesAt}Z (${deps.config.closeAfterMin} minutes) unless the lead objects with reasons. Stay idle until then; an objection arrives here as [LEAD] not done.`,
    );
  }
  return `LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${evidence}`;
};

/** Reasons quote program output, and `sendVerified` refuses text with a backtick or `$(`. */
const sendable = (text: string): string => text.replaceAll("`", "'").replaceAll("$(", "$ (");

export const objectDone = async (
  deps: FlowDeps,
  lane: Lane,
  reasons: readonly string[],
  tell = true,
): Promise<string> => {
  const at = iso(deps.clock);
  await deps.registry.write(withStatus(lane, "not-done", reasons.join("; "), at, { objection: { at, reasons } }));
  const ref = tell ? sessionOf(lane) : undefined;
  const text = `[LEAD] not done: ${sendable(reasons.join("; "))}; keep working, claim again when fixed`;
  const told = ref ? await sendVerified(runtimesOf(deps), deps.clock, ref, text) : undefined;
  const unheard = lane.outbox && told === "failed" ? " (the lane was not told: object again when it answers)" : "";
  return `LANE_NOT_DONE ${lane.key} ${reasons.join("; ")}${unheard}`;
};

type Closed = { readonly closed: boolean; readonly lines: string[] };
type CloseLesson = Pick<LessonInput, "rule" | "evidence">;

export const closeLane = async (deps: FlowDeps, lane: Lane, note: string, lesson?: CloseLesson): Promise<Closed> => {
  const foreign = await notItsTerminal(deps.run, lane, sessionOf(lane));
  if (foreign)
    return {
      closed: false,
      lines: [
        `REFUSED ${lane.key}: ${foreign}. If the lane runs on another machine, set "sessionRef" in ${deps.registry.path(lane.key)} to {"runtime":"hc","id":"<machine>/<terminal>","hub":{"hc":"<the hub's hc command>","id":"<its address on the hub>"}} and close it again`,
      ],
    };
  const checks = await checkDone(lane.done, deps.run, signalIo(deps, lane));
  if (checks.some((c) => !c.ok)) {
    const why = checks.some((c) => !c.ok && !c.unreached)
      ? `REFUSED ${lane.key}: a Done signal is not live`
      : `UNCHECKED ${lane.key}: a Done signal could not be checked on the lane's machine; nothing was changed, close it again when the machine answers`;
    return { closed: false, lines: [...checks.map(signalLine), why] };
  }
  return closeChecked(deps, lane, note, checks, lesson);
};

const signalLine = (c: Check): string =>
  `SIGNAL ${c.ok ? "OK " : c.unreached ? "???" : "NOT"} ${c.signal} -> ${c.detail}`;

/**
 * Closes a lane whose terminal and Done signals the caller has just checked: neither check is repeated. hc is still asked
 * for the terminal's processes and told to close it; when it does not answer in time, the receipt says so.
 */
const closeChecked = async (
  deps: FlowDeps,
  lane: Lane,
  note: string,
  checks: readonly Check[],
  lesson?: CloseLesson,
): Promise<Closed> => {
  const exists = lane.outbox ? () => true : (deps.exists ?? existsSync);
  const lines = checks.map(signalLine);
  // Cost is recorded on a best-effort basis: a failing hook is printed and never keeps a verified lane open.
  try {
    const cost = await new Supervision({ ...deps, stateDir: deps.config.stateDir }, deps.config.supervision).close(
      lane,
    );
    if (cost) lines.push(`COST ${lane.key} tokens=${cost.tokens ?? "unknown"} costUsd=${cost.costUsd ?? "unknown"}`);
  } catch (error) {
    lines.push(`COST ${lane.key} not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  const cleanup: string[] = [];
  const hook = deps.config.hooks.threadDone;
  if (hook && lane.thread !== "none") {
    const r = await deps.run(fill(hook, { thread: lane.thread, text: note, key: lane.key }), {
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    cleanup.push(r.code === 0 ? "thread marked done" : `thread hook failed: ${r.err.slice(0, 160)}`);
  }
  const ref = sessionOf(lane);
  if (ref) {
    const procs = await laneProcesses(runtimesOf(deps), deps.run, ref);
    if (lane.hcTerminal) await deps.registry.update(lane.key, (current) => ({ ...current, hcTerminal: undefined }));
    const closed = await closeSession(deps, ref);
    cleanup.push(closed);
    if (!closed.endsWith("not closed")) cleanup.push(await stopLeftovers(deps.run, procs));
  }
  const root = lane.cwd ?? deps.config.defaultCwd;
  const run = hostRunner(deps, lane);
  for (const wt of (await discoverWorktrees(lane, run, lane.outbox ? [] : [deps.config.defaultCwd])).filter(exists)) {
    const r = await run(["git", "-C", root, "worktree", "remove", wt]);
    cleanup.push(r.code === 0 ? `worktree ${wt} removed` : `worktree ${wt} kept: ${r.err.slice(0, 120)}`);
  }
  const at = iso(deps.clock);
  const receipt = { checks, note, cleanup };
  await deps.registry.write(withStatus(lane, "closed", note, at, { closedAt: at, receipt }));
  // A host session is resumed by any read that names it, so one read between its close and this write (a launch's
  // startup check) brings it back: close it once more now that every reader sees the lane closed.
  if (ref && AGENT_SESSION_KINDS.has(ref.runtime)) await closeSession(deps, ref);
  if (lesson) {
    try {
      const added = new Lessons(deps.config.stateDir).add({ ...lesson, lane: lane.key, cwd: root }, deps.clock.now());
      lines.push(`LESSON ${added.id}`);
    } catch (error) {
      // Lesson capture is optional; report failure without undoing a completed close.
      lines.push(`LESSON_WARNING ${lane.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { closed: true, lines: [...lines, `CLOSED ${lane.key} ${JSON.stringify(receipt)}`] };
};

/** Closes the lane's tab when it has one, else its session; a failed close is named in the receipt, never thrown. */
const closeSession = async (deps: FlowDeps, ref: SessionRef): Promise<string> => {
  const what = ref.container ? `tab ${ref.container}` : `pane ${ref.id}`;
  try {
    await runtimesOf(deps)
      .for(ref)
      .close(ref, ref.container ? "container" : "session");
    return `${what} closed`;
  } catch {
    return `${what} not closed`;
  }
};

/** Throws Unreached when the lane's machine stopped answering: no reason to send the work back, so the claim waits. */
const settle = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string> => {
  // Nobody is told: the message would be typed into that other terminal.
  const foreign = await notItsTerminal(deps.run, lane, sessionOf(lane));
  if (foreign) return objectDone(deps, lane, [foreign], false);
  const answers = async (): Promise<void> => {
    if (!(await hostAnswers(deps, lane))) throw new Unreached("the lane's machine did not answer");
  };
  await answers();
  const blocked = await unpushedWork(deps, lane);
  if (blocked.length) {
    await answers();
    return objectDone(deps, lane, blocked);
  }
  const checks = await checkDone(lane.done, deps.run, signalIo(deps, lane));
  // Before any failed signal: an objection could not be sent to that machine now.
  const away = checks.find((c) => c.unreached);
  if (away) throw new Unreached(`${away.signal} -> ${away.detail}`);
  const failing = checks.filter((c) => !c.ok).map((c) => `${c.signal} -> ${c.detail}`);
  if (failing.length) return objectDone(deps, lane, failing);
  const verified = withStatus(lane, "verified-done", "Done signals read back live", iso(deps.clock));
  await deps.registry.write(verified);
  // No tick looks at a verified lane again, so a question that fails from here on would leave it open for good.
  const result = await closeChecked(deps, verified, `Done: ${evidence}`, checks);
  return `LANE_CLOSED ${lane.key} ${result.lines.at(-1)?.split(" ").slice(2).join(" ") ?? ""}`;
};

/**
 * A lane in `unheard` is on a machine that did not answer just now (remote-lanes.ts), so its claim waits. `told` keeps a
 * problem that lasts from being printed on every tick. A lane record that cannot be read is named by silenceTick.
 */
export const watchTick = async (
  deps: FlowDeps,
  unheard: ReadonlySet<string> = new Set(),
  told = new Map<string, string>(),
): Promise<string[]> => {
  const out: string[] = [];
  for (const listed of (await deps.registry.scan()).lanes) {
    if (statusOf(listed) !== "done-claimed" || !listed.claim) {
      told.delete(listed.key);
      continue;
    }
    let lane = listed;
    const claim = listed.claim;
    try {
      if (!claim.emitted) {
        lane = { ...lane, claim: { ...claim, emitted: true } };
        await deps.registry.write(lane);
        out.push(`LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${claim.evidence}`);
      }
      if (deps.clock.now() - Date.parse(claim.at) < windowMs(deps)) continue;
      if (unheard.has(lane.key)) continue;
      out.push(await settle(deps, lane, claim.evidence));
      told.delete(lane.key);
    } catch (error) {
      // Stale: the lead objected or paused while the signals were read. The next tick judges the record as it is now.
      // Any other error is this lane's alone: thrown, it would lose the lines of the lanes before it.
      const away = error instanceof Unreached;
      const line =
        error instanceof StaleLaneError
          ? `LANE_CHANGED ${lane.key} ${error.message}`
          : away
            ? `LANE_UNCHECKED ${lane.key} ${error.message.slice(0, 200)}`
            : `LANE_WATCH_WARN ${lane.key} ${String(error).slice(0, 200)}`;
      // Why a machine is away may be worded anew on each tick; that it is away is said once.
      const problem = away ? "LANE_UNCHECKED" : line;
      if (told.get(lane.key) !== problem) out.push(line);
      told.set(lane.key, problem);
    }
  }
  return out;
};
