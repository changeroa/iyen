/** `dori set-done`: the Done line of an open lane, changed before the lane is handed its next job. */
import { type FlowDeps, signalIo } from "./done-flow.ts";
import { type Lane, statusOf, withStatus } from "./registry.ts";
import { iso } from "./run.ts";
import { splitDone } from "./signals-parse.ts";
import { checkSignal, doneSyntaxErrors } from "./signals.ts";

export class DoneChangeError extends Error {}

/** A `verified-done` lane is in the middle of being closed: its session may already be gone. */
const refuseEnded = (lane: Lane): void => {
  const status = statusOf(lane);
  if (status === "closed" || status === "verified-done")
    throw new DoneChangeError(`lane ${lane.key} is ${status === "closed" ? "already closed" : "being closed"}`);
};

export const changeDone = async (
  deps: FlowDeps,
  lane: Lane,
  change: { readonly done: string } | { readonly add: readonly string[] },
): Promise<string> => {
  refuseEnded(lane);
  const old = splitDone(lane.done);
  const given = "done" in change ? splitDone(change.done) : change.add.flatMap(splitDone);
  const done = ("done" in change ? given : [...new Set([...old, ...given])]).join("; ");
  const errors = doneSyntaxErrors(done);
  if (errors.length) throw new DoneChangeError(`Done line is not checkable: ${errors.join("; ")}`);
  const fresh = given.filter((signal) => !old.includes(signal));
  // Without a signal that is not live yet, the lane would still read as finished.
  if (!fresh.length) throw new DoneChangeError("no new signal: every given signal is already on the Done line");
  const checks = await Promise.all(fresh.map((signal) => checkSignal(signal, deps.run, signalIo(deps, lane))));
  const refused = checks.filter((check) => check.ok || check.unreached || check.unqueried);
  if (refused.length)
    throw new DoneChangeError(
      refused.map((c) => `${c.ok ? "already passes" : "could not be checked"}: ${c.signal} -> ${c.detail}`).join("\n"),
    );
  await deps.registry.update(lane.key, (stored) => {
    refuseEnded(stored);
    if (stored.openedAt !== lane.openedAt || stored.done !== lane.done)
      throw new DoneChangeError(`lane ${lane.key} changed while the new signals were checked; run the command again`);
    const status = statusOf(stored);
    // The first line of the latest note of a status says why the lane has it (a pause, an objection): it stays first.
    const why = [...(stored.history ?? [])].reverse().find((entry) => entry.status === status)?.note;
    const changed = `Done changed from "${stored.done}" to "${done}"`;
    return withStatus(stored, status, why === undefined ? changed : `${why}\n${changed}`, iso(deps.clock), { done });
  });
  const written = await deps.registry.read(lane.key);
  return `DONE_CHANGED ${lane.key} ${written?.done}`;
};
