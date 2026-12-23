import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { blocking, explain, gate } from "../../guardrail/src/gate.ts";
import { principal } from "../../guardrail/src/principals.ts";

type Verdict = { block: true; reason: string } | { warning: string } | undefined;

/** Same decision as the OmO lead's guardrail extension, including that a broken checker lets the command run. */
export function checkCommand(shell: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Verdict {
  try {
    const verdicts = gate({
      subject: principal(env.GUARDRAIL_SUBJECT || "iyeon"),
      shell,
      cwd,
      channel: env.GUARDRAIL_CHANNEL,
      state: env.GUARDRAIL_STATE || join(homedir(), ".dori/state/guardrail"),
    });
    const message = explain(verdicts);
    if (blocking(verdicts).length) return { block: true, reason: message };
    return message ? { warning: message } : undefined;
  } catch (error) {
    console.error(`guardrail: check failed, allowing (${(error as Error).message})`);
    return undefined;
  }
}

export default function guardrail(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "background") return;
    const verdict = checkCommand(event.input.command as string, ctx.cwd);
    if (!verdict) return;
    if ("block" in verdict) return verdict;
    ctx.ui.notify(verdict.warning, "warning");
  });
}
