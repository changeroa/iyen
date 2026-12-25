// A model for tests, loaded into the real pi. It counts four characters as a token, keeps a prompt cache like the
// provider's, and does what the last user message says:  RUN ["command", "command"]  runs one command per answer.
// $FAKE/plan.json says how summaries go; every request is written to $FAKE/requests.jsonl.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Plan = {
  /** How long a summary takes. */
  summaryMs?: number;
  /** How long a second try takes, if not as long. */
  repairMs?: number;
  /** good, forgetful (leaves out everything it was told to keep), fail, or tool (calls a tool instead). */
  summary?: "good" | "forgetful" | "fail" | "tool";
  /** Tokens a summary is longer than it has to be. */
  wordy?: number;
  /** Whether a second try puts back what was missing. */
  repair?: boolean;
  /** The provider's real limit, when it is below the window in the settings. */
  limit?: number;
  /** Tokens the provider counts in every request that the conversation does not show. */
  hidden?: number;
  ttlMs?: number;
};
type Block = { type: string; text?: string; id?: string };
type Message = { role: string; content: string | Block[]; toolCallId?: string };

const dir = process.env.FAKE as string;
const plan = (): Plan => (existsSync(join(dir, "plan.json")) ? JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")) : {});
const tokens = (parts: string[]): number => Math.ceil(parts.reduce((sum, part) => sum + part.length, 0) / 4);
const text = ({ content }: Message): string => (typeof content === "string" ? content : content.map((block) => block.text ?? "").join(""));

const cached: { parts: string[]; until: number }[] = [];
/** Conversations Claude Code is answering right now. A second request on one of them goes out without the cache. */
const busy = new Set<string>();

/** What the last RUN still asks for. */
const commands: string[] = [];

const SECTIONS = ["사용자 요청", "최종 목표", "제약", "한 일", "작업 맥락", "남은 일", "다음 행동"];
const summarize = (kept: string): string => `<summary>\n${SECTIONS.map((name, i) => `## ${i + 1}. ${name}\n${i === 0 ? kept || "없음" : "없음"}`).join("\n")}\n</summary>`;

function answer(messages: Message[], kind: string): { text?: string; command?: string } {
  const { summary = "good", repair = true, wordy = 0 } = plan();
  const last = text(messages.at(-1) as Message);
  if (kind === "repair") return { text: summarize(repair ? last.slice(last.indexOf("</draft>"), last.indexOf("## 1.")) : "") };
  if (kind !== "lead") {
    if (summary === "tool" && kind === "prefix") return { command: "echo no" };
    return { text: summarize(summary === "forgetful" ? "" : (last.split("글자 그대로 들어가야 한다.")[1] ?? "") + "z".repeat(wordy * 4)) };
  }
  // Taken from the message itself, not from a summary that quotes it.
  const asked = /RUN (\[.*\])$/.exec(last)?.[1];
  if (asked) commands.push(...(JSON.parse(asked) as string[]));
  const command = commands.shift();
  return command ? { command } : { text: "done" };
}

export default function fake(pi: ExtensionAPI): void {
  const api = process.env.FAKE_API ?? "fake";
  pi.registerProvider("fake", {
    ...{ name: "Fake", apiKey: "none", api: api as never, baseUrl: "fake://local" },
    models: ["one", "two"].map((id) => ({ id, name: id, reasoning: false, input: ["text" as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: Number(process.env.FAKE_WINDOW ?? 100_000), maxTokens: 8_000 })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const messages = (context.messages as unknown as Message[]).filter(({ role }) => role !== "system");
      const parts = [getCurrentSystemMessage(context.messages), ...messages].map((message) => JSON.stringify(message, (key, value) => (["timestamp", "usage", "details"].includes(key) ? undefined : value)));
      const last = text(messages.at(-1) as Message);
      const kind = last.startsWith("<draft>") ? "repair" : last.startsWith("[컨텍스트 정리") ? "prefix" : last.startsWith("<conversation>") ? "text" : "lead";
      const now = Date.now();
      const { summaryMs = 0, repairMs = summaryMs, summary, limit = Number.POSITIVE_INFINITY, hidden = 0, ttlMs = 3_600_000 } = plan();
      const shared = parts.slice(0, 2).join();
      const input = tokens(parts) + hidden;
      let read = 0;
      if (options?.cacheRetention !== "none" && !(api === "claude-agent-sdk" && busy.has(shared)))
        for (const entry of cached) {
          if (entry.until < now) continue;
          let same = 0;
          while (same < entry.parts.length && entry.parts[same] === parts[same]) same++;
          read = Math.max(read, tokens(parts.slice(0, same)));
        }
      const usage = (output: number) => {
        const write = options?.cacheRetention === "none" ? 0 : input - read;
        return {
          ...{ input: input - read - write, output, cacheRead: read, cacheWrite: write, cacheWrite1h: write, totalTokens: input + output },
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
      };
      const message = { role: "assistant", content: [] as object[], api, provider: "fake", model: model.id, usage: usage(0), stopReason: "stop", timestamp: now, errorMessage: undefined as string | undefined };
      const log = (end: string) => appendFileSync(join(dir, "requests.jsonl"), `${JSON.stringify({ kind, end, input, read, at: now, messages: messages.length, last: last.slice(0, 200) })}\n`);
      const finish = (error?: "error" | "aborted", why?: string) => {
        busy.delete(shared);
        if (error) {
          Object.assign(message, { stopReason: error, errorMessage: why });
          stream.push({ type: "error", reason: error, error: message as never });
        } else stream.push({ type: "done", reason: message.stopReason as "stop", message: message as never });
        stream.end();
        log(error ?? "done");
      };
      const run = () => {
        if (options?.signal?.aborted) return finish("aborted", "stopped");
        if (input > limit) return finish("error", `prompt is too long: ${input} tokens > ${limit} maximum`);
        if (kind !== "lead" && summary === "fail") return finish("error", "You've hit your limit");
        const { text: said, command } = answer(messages, kind);
        if (command !== undefined) message.content = [{ type: "toolCall", id: `call_${now}_${messages.length}`, name: "bash", arguments: { command } }];
        else message.content = [{ type: "text", text: said }];
        message.stopReason = command === undefined ? "stop" : "toolUse";
        message.usage = usage(tokens([JSON.stringify(message.content)]));
        if (options?.cacheRetention !== "none") cached.push({ parts, until: Date.now() + ttlMs });
        finish();
      };
      busy.add(shared);
      const timer = setTimeout(run, kind === "lead" ? 5 : kind === "repair" ? repairMs : summaryMs);
      options?.signal?.addEventListener("abort", () => (clearTimeout(timer), busy.has(shared) && finish("aborted", "stopped")), { once: true });
      return stream;
    },
  });
}
