import {iyenHome} from '../home.mjs';
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shellFromCode } from "../../guardrail/src/classify.ts";
import { blocking, explain, gate } from "../../guardrail/src/gate.ts";
import { principal } from "../../guardrail/src/principals.ts";

type Verdict = { block: true; reason: string } | { warning: string } | undefined;

/** The shell text a tool call would run. In a js cell it stands in the string literals. */
function shellIn(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName === "bash" || toolName === "background") return input.command as string;
  return toolName === "js" ? shellFromCode(input.code as string) : undefined;
}

/** Same decision as the OmO lead's guardrail extension, including that a broken checker lets the command run. */
export function checkCommand(shell: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Verdict {
  try {
    const verdicts = gate({
      subject: principal(env.GUARDRAIL_SUBJECT || "iyen"),
      shell,
      cwd,
      channel: env.GUARDRAIL_CHANNEL,
      state: env.GUARDRAIL_STATE || join(iyenHome(), "state/guardrail"),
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
    const shell = shellIn(event.toolName, event.input);
    const verdict = shell && checkCommand(shell, ctx.cwd);
    if (!verdict) return;
    if ("block" in verdict) return verdict;
    ctx.ui.notify(verdict.warning, "warning");
  });
}
