import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { convertToLlm, serializeConversation, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { root, settings } from "../../inbox.mjs";
import { Compaction, MARK, type PiParts, type Swap } from "./engine.ts";
import { dori } from "./lead-work.ts";
import { DEFAULTS, readConfig, type Config } from "./policy.ts";
import { dropOldOutputs, shortenResult } from "./tool-output.ts";

const DIR = process.env.DORI_COMPACTION_DIR ?? join(root, "pi-lead/compaction");

/** Numbers only, never what was said: this is what the thresholds are tuned with. */
function record(event: string, facts: object): void {
  try {
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    appendFileSync(join(DIR, "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), event, ...facts })}\n`, { mode: 0o600 });
  } catch {
    // A full disk must not stop the lead.
  }
}

/** Summarizes the lead's conversation while its cache is warm and swaps the summary in once it is cold, or when it must. */
export default function compaction(pi: ExtensionAPI): void {
  let config: Config = DEFAULTS;
  let problem: string | undefined;
  try {
    config = readConfig(settings().leadCompaction);
  } catch (error) {
    problem = (error as Error).message;
  }

  const engine = new Compaction({
    config,
    pi: { toLlm: convertToLlm, serialize: serializeConversation, currentSystem: getCurrentSystemMessage } as unknown as PiParts,
    work: dori,
    now: Date.now,
    later: (ms, run) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
    remember: (ready) => pi.appendEntry(MARK, ready),
    record,
  });
  const outputs = join(DIR, "tool-output");
  const entry = ({ summary, firstKeptEntryId, usage, details }: Swap) => ({ type: "compaction" as const, summary, firstKeptEntryId, usage, details });

  pi.on("session_start", (_event, ctx) => {
    if (problem) ctx.ui.notify(`컴팩션 설정이 잘못돼 기본값으로 돌아요: ${problem}`, "error");
    dropOldOutputs(outputs, config.keepOriginalsDays, Date.now());
    engine.restore(ctx);
  });
  pi.on("session_tree", (_event, ctx) => engine.restore(ctx));
  pi.on("session_shutdown", () => engine.stop());

  pi.on("agent_start", (_event, ctx) => engine.starting(ctx));
  pi.on("message_end", ({ message }, ctx) => engine.answer(ctx, message));
  pi.on("turn_end", async (event, ctx) => {
    if (event.outcome !== "completed") return;
    const swap = await engine.turnEnd(ctx);
    if (swap) return { entries: [...event.entries, entry(swap)] };
  });
  pi.on("agent_settled", (_event, ctx) => {
    // The lead's session goes on for weeks, so its start is not enough.
    dropOldOutputs(outputs, config.keepOriginalsDays, Date.now());
    engine.settled(ctx);
  });
  pi.on("session_before_compact", async (event, ctx) => {
    const swap = await engine.beforeCompact(ctx, event);
    if (swap === "cancel") return { cancel: true };
    if (swap) return { compaction: swap };
  });

  pi.on("tool_result", (event, ctx: ExtensionContext) => {
    // A script that called the tool reads the whole result itself.
    if (event.parentToolCallId || event.content.some(({ type }) => type !== "text")) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    const dir = join(outputs, ctx.sessionManager.getSessionId());
    const shorter = shortenResult({ toolName: event.toolName, toolCallId: event.toolCallId, text, details: event.details }, config.toolOutputChars, dir);
    if (shorter !== undefined) return { content: [{ type: "text", text: shorter }], structuredContent: event.structuredContent };
  });

  pi.registerCommand("compaction-status", {
    description: "Show the compaction stage, the fixed floor and what the last swap saved",
    handler: async (_args, ctx) => ctx.ui.notify(JSON.stringify(engine.status(ctx), null, 2), "info"),
  });
}
