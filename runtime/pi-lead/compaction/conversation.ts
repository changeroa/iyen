import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Projection = ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>;
export type Entry = Projection["entries"][number];
export type Message = Entry["messages"][number];
export type BranchEntry = Entry["sourceEntry"];

type Block = { type: string; text?: string; thinking?: string; name?: string; arguments?: unknown };
const IMAGE = 4_800;

const blocks = (content: unknown): Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Block[]) : [];

export const textOf = (message: Message): string =>
  "content" in message ? blocks(message.content).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("") : "";

/** Characters a message adds to a request. Only ratios of these are used: the provider's own count gives the scale. */
export function size(message: Message): number {
  if (message.role === "bashExecution") return message.excludeFromContext ? 0 : message.command.length + message.output.length;
  if (message.role === "compactionSummary" || message.role === "branchSummary") return message.summary.length;
  let chars = 0;
  for (const block of blocks(message.content)) {
    if (block.type === "image") chars += IMAGE;
    else if (block.type === "toolCall") chars += (block.name ?? "").length + JSON.stringify(block.arguments ?? {}).length;
    else chars += (block.text ?? block.thinking ?? "").length;
  }
  if (message.role === "system") {
    for (const section of Object.values(message.sections ?? {})) chars += section?.length ?? 0;
    if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
  }
  return chars;
}

export const isConversation = (message: Message): boolean => message.role !== "system";
const sizeOf = (entries: Entry[]): number =>
  entries.reduce((sum, entry) => sum + entry.messages.filter(isConversation).reduce((all, message) => all + size(message), 0), 0);

/** The conversation as the next request would carry it, with sizes in tokens. */
export type View = {
  entries: Entry[];
  tokens: number;
  /** Tokens per character here. Korean needs several times what English does, so a fixed number would be far off. */
  scale: number;
  /** Prompt, tools and the last summary: what a swap cannot take away. */
  floor: number;
  prompt: number;
  /** Id of the compaction this conversation starts from. */
  after: string | null;
  model: string;
};

/** For Korean and code mixed, until the provider has counted. */
const USUAL_SCALE = 0.4;

export function viewOf(entries: Entry[], counted: number | null, system: Message | undefined, model: string): View {
  const prompt = system ? size(system) : 0;
  const chars = prompt + sizeOf(entries);
  const scale = counted !== null && chars > 0 ? counted / chars : USUAL_SCALE;
  const tokens = counted ?? Math.round(chars * scale);
  const first = entries[0]?.sourceEntry.type === "compaction" ? entries[0] : undefined;
  const summary = first ? sizeOf([first]) : 0;
  return {
    ...{ entries, tokens, scale, model },
    floor: Math.round((prompt + summary) * scale),
    prompt: Math.round(prompt * scale),
    after: first?.sourceEntry.id ?? null,
  };
}

const startsKept = ({ sourceEntry, messages }: Entry): boolean =>
  sourceEntry.type !== "compaction" && messages.some(({ role }) => role !== "toolResult" && role !== "system");

/**
 * Index of the first entry that stays word for word. A tool result never starts the kept part, since it would lose its
 * call. Null when nothing would be left to summarize.
 */
export function cutIndex(view: View, keepRecentTokens: number): number | null {
  const { entries, scale } = view;
  const start = view.after ? 1 : 0;
  let kept = 0;
  let from = entries.length;
  while (from > start && kept < keepRecentTokens) kept += sizeOf([entries[--from]]) * scale;
  let cut = from;
  while (cut < entries.length && !startsKept(entries[cut])) cut++;
  // The newest tool results alone fill the budget, or there is none: keep the call they answer, or the last message.
  if (cut === entries.length) for (cut = Math.min(from, cut - 1); cut > start && !startsKept(entries[cut]); cut--);
  return sizeOf(entries.slice(start, cut)) > 0 && startsKept(entries[cut]) ? cut : null;
}

/** Changes when any covered message does: an edit, a branch, another compaction. */
export function fingerprint(entries: Entry[]): string {
  const hash = createHash("sha256");
  for (const { sourceEntry, messages } of entries) {
    const visible = messages.filter(isConversation);
    if (visible.length) hash.update(JSON.stringify([sourceEntry.id, visible]));
  }
  return hash.digest("hex");
}

/** Size after replacing everything before `cut` with a summary of `summaryChars` characters. */
export const sizeAfter = (view: View, cut: number, summaryChars: number): number =>
  Math.round(view.prompt + (summaryChars + sizeOf(view.entries.slice(cut))) * view.scale);

export const tokensFrom = (view: View, index: number): number => Math.round(sizeOf(view.entries.slice(index)) * view.scale);

type Assistant = Extract<Message, { role: "assistant" }>;
export const answered = (message: Message): message is Assistant =>
  message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" && contextTokens(message) > 0;
export const contextTokens = ({ usage }: Assistant): number => usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

type LastSwap = { id: string; before: number; estimate: number | null; after: number | null; first?: Assistant };
/** What the last compaction really did: the size before it, the size it was to reach, and the size the provider counted in the first answer after it. */
export function lastSwap(branch: BranchEntry[]): LastSwap | null {
  const index = branch.findLastIndex(({ type }) => type === "compaction");
  const entry = branch[index];
  if (entry?.type !== "compaction") return null;
  const estimate = (entry.details as { estimate?: number } | undefined)?.estimate ?? null;
  const swap = { id: entry.id, before: entry.tokensBefore, estimate };
  for (const later of branch.slice(index + 1))
    if (later.type === "message" && answered(later.message)) return { ...swap, after: contextTokens(later.message), first: later.message };
  return { ...swap, after: null };
}

/** The last time the provider read or wrote the cached conversation, and its usage reports, newest first. */
export function cacheUse(branch: BranchEntry[]): { at: number | null; reports: Assistant["usage"][] } {
  const reports: Assistant["usage"][] = [];
  let at: number | null = null;
  for (const entry of [...branch].reverse()) {
    if (entry.type === "compaction") break;
    if (entry.type === "usage" && entry.kind === "cache_warm") at ??= Date.parse(entry.timestamp);
    if (entry.type !== "message" || !answered(entry.message)) continue;
    at ??= Date.parse(entry.timestamp);
    reports.push(entry.message.usage);
  }
  return { at, reports };
}
