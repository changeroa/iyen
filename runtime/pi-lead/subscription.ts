import { rm } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { atomic } from "../slack-common.mjs";

export const PROVIDER = "claude-sdk";
export const MODEL = "claude-opus-5-6";

export type Halt = { at: string; provider: string; model: string; reason: string };

/**
 * pi exits 0 and stays open after a failed request, so the reason is written where the health check reads it. Nothing
 * here retries or picks another model: the lead's agent directory holds no other login, and its settings turn retry off.
 */
export function recordSubscriptionFailures(pi: Pick<ExtensionAPI, "on">, haltPath: string, now = Date.now): void {
  pi.on("message_end", async ({ message }) => {
    if (message.role !== "assistant") return;
    if (message.stopReason === "error") {
      const halt: Halt = {
        at: new Date(now()).toISOString(),
        provider: message.provider,
        model: message.model,
        reason: message.errorMessage ?? "unknown provider error",
      };
      await atomic(haltPath, halt);
    } else if (message.stopReason !== "aborted") await rm(haltPath, { force: true });
  });
}
