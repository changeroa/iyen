/** The lead's or the watch's objection to a claim: recorded, then told to the lane once. */
import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { type Lane, sessionOf, withStatus } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";
import { type Delivery, type Sent, sendReported } from "./sessions.ts";

/** Reasons quote program output, and `sendVerified` refuses text with a backtick or `$(`. */
const sendable = (text: string): string => text.replaceAll("`", "'").replaceAll("$(", "$ (");

/** Records the objection first, so it stands however the message to the lane goes. */
const recordObjection = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<void> => {
  const at = iso(deps.clock);
  await deps.registry.write(withStatus(lane, "not-done", reasons.join("; "), at, { objection: { at, reasons } }));
};

const tellObjection = (deps: FlowDeps, ref: SessionRef, reasons: readonly string[]): Promise<Sent> => {
  const text = `[LEAD] not done: ${sendable(reasons.join("; "))}; keep working, claim again when fixed`;
  return sendReported(runtimesOf(deps), deps.clock, ref, text);
};

const objectionLine = (lane: Lane, reasons: readonly string[], told?: Delivery): string => {
  const unheard = lane.outbox && told === "failed" ? " (the lane was not told: object again when it answers)" : "";
  return `LANE_NOT_DONE ${lane.key} ${reasons.join("; ")}${unheard}`;
};

export const objectDone = async (
  deps: FlowDeps,
  lane: Lane,
  reasons: readonly string[],
  tell = true,
): Promise<string> => {
  await recordObjection(deps, lane, reasons);
  const ref = tell ? sessionOf(lane) : undefined;
  const sent = ref ? await tellObjection(deps, ref, reasons) : undefined;
  return objectionLine(lane, reasons, sent?.delivery);
};

/**
 * `dori object-done`: objectDone that also shows the Done line and says whether the lane got the message. Exit 0: it
 * did; 2: it did not; 3: it may have. The watch's own objections stay on objectDone.
 */
export const leadObjection = async (
  deps: FlowDeps,
  lane: Lane,
  reasons: readonly string[],
): Promise<{ readonly code: 0 | 2 | 3; readonly lines: string[] }> => {
  await recordObjection(deps, lane, reasons);
  const ref = sessionOf(lane);
  let sent: Sent;
  try {
    sent = ref ? await tellObjection(deps, ref, reasons) : { delivery: "failed", reason: "레인에 등록된 세션 없음" };
  } catch (e) {
    // The runtime threw part way through: the text may be there.
    console.error(`object-done ${lane.key}: ${e instanceof Error ? e.message : String(e)}`);
    sent = { delivery: "unconfirmed" };
  }
  // Text typed without its Enter never reached the agent, whatever its status did afterwards.
  const typed = sent.outcome === "typed";
  const failed = typed || sent.delivery === "failed";
  const arrived = sent.delivery === "delivered" || (sent.wasWorking === true && sent.outcome === "delivered");
  const code = failed ? 2 : arrived ? 0 : 3;
  const why = typed ? "글자는 입력했지만 Enter 실패 (입력칸에 글이 남아 있을 수 있음)" : sent.reason;
  const head = failed
    ? [`레인에 전달되지 않음: ${why}`]
    : code === 3
      ? ["전달 확인 못 함, 다시 보내기 전에 레인 화면 확인"]
      : [];
  return {
    code,
    lines: [
      ...head,
      objectionLine(lane, reasons, failed ? "failed" : sent.delivery),
      `Done = ${lane.done}`,
      `새 결과물을 맡겼으면 dori set-done ${lane.key} --add "..."`,
    ],
  };
};
