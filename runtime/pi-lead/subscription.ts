import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { atomic, json } from "../slack-common.mjs";

export const PROVIDER = "claude-sdk";
export const MODEL = "claude-opus-5-6";

export type Halt = {
  /** Only the lead's subscription probe may release this pause. */
  probeRequired?: true;
  at: string;
  provider: string;
  model: string;
  reason: string;
  /** Failed calls in a row, and when the first one was. The dispatcher waits longer after each. */
  failures: number;
  since: string;
};

export const haltPath = (dir: string): string => join(dir, "lead-halt.json");
export const quotaReached = (reason: string): boolean =>
  /^(?:Claude refused a test call: )?you['’]ve hit your (?:weekly |session |usage )?limit\b/i.test(reason);

export const makeHalt = (reason: string, last: Halt | null, now: number, provider = PROVIDER, model = MODEL): Halt => {
  const at = new Date(now).toISOString();
  return {
    ...(quotaReached(reason) || last?.probeRequired ? { probeRequired: true as const } : {}),
    at, provider, model, reason,
    failures: (last?.failures ?? 0) + 1,
    since: last?.since ?? at,
  };
};

/**
 * pi exits 0 and stays open after a failed request, so the reason is written where the dispatcher reads it: it tells the
 * owner, holds deliveries and later asks the lead to go on. Nothing here retries or picks another model: the lead's agent directory holds no other login, and its settings turn retry off.
 */
export function recordSubscriptionFailures(pi: Pick<ExtensionAPI, "on">, path: string, now = Date.now): void {
  pi.on("message_end", async ({ message }) => {
    if (message.role !== "assistant") return;
    if (message.stopReason === "error") {
      const reason = message.errorMessage ?? "unknown provider error";
      await atomic(path, makeHalt(reason, await json(path, null), now(), message.provider, message.model));
    } else if (message.stopReason !== "aborted" && !(await json(path, null))?.probeRequired) {
      await rm(path, { force: true });
    }
  });
}
