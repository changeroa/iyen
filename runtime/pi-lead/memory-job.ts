// The only tools of the scheduled memory jobs. They run without bash or file tools: what they read was partly written by
// strangers, and nothing they save may skip the checks in changeAsJob.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ownerTitle } from "../aspects/personal.mjs";
import { readJson } from "../inbox.mjs";
import { conversation, type Line, type Range } from "./conversation.ts";
import { changeAsJob, type JobChange, memoryRepo, readNotes } from "./memory.ts";

// Claude Code puts a tool result of more than 50,000 characters into a file and shows the model its first 2KB.
export const PAGE = 25_000;
const DAY_MS = 86_400_000;
const speaker = (who: Line["speaker"]): string => ({ owner: ownerTitle(), other: "다른 사람", lead: "이연" })[who];

/** The gate's range, or without a gate (run-job --force) everything since the last run. */
export function range(env = process.env, now = Date.now()): Range {
  const read = (path?: string) => (path ? readJson(path) : null);
  return read(env.GATE_PENDING) ?? { after: read(env.GATE_STATE)?.until ?? new Date(now - DAY_MS).toISOString() };
}

const show = ({ session, ts, item, speaker: by, who, text }: Line): string =>
  `### ${speaker(by)} (${who})\nsession=${session} ts=${ts}${item ? ` item=${item}` : ""}\n${text}`;

/** Cut at line ends where possible. A longer line is cut between characters. */
function pages(whole: string): string[] {
  const found = [""];
  for (const line of whole.split(/(?<=\n)/))
    for (const part of line.match(/[^]{1,12000}/gu) ?? []) {
      if (found[found.length - 1].length + part.length > PAGE) found.push(part);
      else found[found.length - 1] += part;
    }
  return found;
}

function pageOf(parts: string[], page: number) {
  if (!Number.isInteger(page) || page < 1 || page > parts.length) throw new Error(`there are pages 1 to ${parts.length}`);
  return text(parts.length === 1 ? parts[0] : `${parts[page - 1]}\n\n(${page}/${parts.length}쪽)`);
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
const string = (description: string) => ({ type: "string", description });

export default function memoryJob(pi: Pick<ExtensionAPI, "registerTool">, env = process.env): void {
  // The job that reads conversations cannot delete, and the one that merges files reads no conversations.
  const merging = env.LEAD_MEMORY_MERGE === "1";
  // Which pages of each file were handed out: a file that was only seen in part must not be merged away.
  const seen = new Map<string, { content: string; read: Set<number> }>();
  const readToEnd = (path: string): boolean => {
    const held = seen.get(path);
    return !!held && held.content === readFileSync(join(memoryRepo(), path), "utf8") && held.read.size === pages(held.content).length;
  };
  if (!merging)
    pi.registerTool({
      name: "conversation",
      label: "Conversation",
      description: "The lead's new conversation, with who wrote each message and the session, ts and item to give as its source.",
      parameters: { type: "object", properties: { page: { type: "number", description: "From 1" } } } as never,
      async execute(_id, { page = 1 }: { page?: number }) {
        const { earlier, lines } = await conversation(range(env));
        // A range that is tried again may hold messages an earlier attempt already saved something from.
        const notes = readNotes(memoryRepo(), 0);
        const marked = (line: Line): string => {
          const at = `(세션 ${line.session}, ${line.ts}${line.item ? `, ${line.item}` : ""})`;
          const saved = notes.filter((note) => note.text.includes(at)).map((note) => note.path);
          if (!saved.length) return show(line);
          const [who, source, ...said] = show(line).split("\n");
          return [who, `${source} saved=${saved.join(",")}`, ...said].join("\n");
        };
        const whole = [
          ...(earlier.length ? ["## 앞선 맥락 (이미 처리함, 새로 저장하지 않음)", ...earlier.map(show)] : []),
          "## 새 대화",
          ...lines.map(marked),
        ].join("\n\n");
        return pageOf(pages(whole), page);
      },
    });

  pi.registerTool({
    name: "memory_read",
    label: "Read memory",
    description:
      "Without arguments: every memory file and its description. With path: that file. With search: the lines that hold those words. " +
      "A long answer comes in pages: ask for one page at a time.",
    parameters: {
      type: "object",
      properties: { path: string("Such as notes/facts/x.md"), search: string("Words to find"), page: { type: "number", description: "From 1" } },
    } as never,
    async execute(_id, { path, search, page = 1 }: { path?: string; search?: string; page?: number }) {
      const notes = readNotes(memoryRepo());
      if (path) {
        if (!notes.some((note) => note.path === path)) throw new Error("no such memory");
        const content = readFileSync(join(memoryRepo(), path), "utf8");
        const parts = pages(content);
        const result = pageOf(parts, page);
        const held = seen.get(path)?.content === content ? seen.get(path)! : { content, read: new Set<number>() };
        seen.set(path, { content, read: held.read.add(page) });
        return result;
      }
      if (!search) return pageOf(pages(notes.map((note) => `- ${note.path}: ${note.description}`).join("\n") || "(없음)"), page);
      const words = search.toLowerCase().split(/\s+/).filter(Boolean);
      const found = notes.flatMap((note) =>
        note.text.split("\n").filter((line) => words.some((word) => line.toLowerCase().includes(word))).map((line) => `${note.path}: ${line.slice(0, 500)}`),
      );
      return pageOf(pages(found.join("\n") || "(없음)"), page);
    },
  });

  pi.registerTool({
    name: "memory_change",
    label: "Change memory",
    description:
      "Save changes to memory files, one commit each. One refused change undoes the whole call, so correct it and call again with all of them. " +
      "The 출처 lines are written for you from sources and from.",
    parameters: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              path: string("File under notes/ or people/"),
              description: string("One line about the file. Needed for a new file"),
              text: string("The entry to add at the end, or what takes the place of old"),
              old: string("Passage to replace. It must occur exactly once"),
              reason: string("Commit message"),
              sources: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    by: { type: "string", enum: ["owner", "other"], description: "owner: the owner's own decision or wish, with quote. other: anything else" },
                    session: string("As shown by the conversation"),
                    ts: string("As shown by the conversation"),
                    item: string("As shown by the conversation"),
                    quote: string("Whole sentences of the owner's message, unchanged"),
                  },
                  required: ["by", "session", "ts"],
                },
              },
              from: { type: "array", items: { type: "string" }, description: "Other memory files the text is based on" },
              ...(merging ? { merge: { type: "boolean", description: "Delete the files in from once the text is saved" } } : {}),
            },
            required: ["path", "text", "reason"],
          },
        },
      },
      required: ["changes"],
    } as never,
    async execute(_id, { changes }: { changes: JobChange[] }) {
      if (!merging && changes.some(({ merge }) => merge)) throw new Error("this job cannot merge files");
      const notes = readNotes(memoryRepo(), 0).map(({ path }) => path);
      for (const { path, from = [] } of changes.filter(({ merge }) => merge)) {
        const unread = [...from, path].find((name) => notes.includes(name) && !readToEnd(name));
        if (unread) throw new Error(`nothing was saved: read every page of ${unread} with memory_read before merging it`);
      }
      return text(`committed ${(await changeAsJob(memoryRepo(), changes)).join(" ")}`);
    },
  });
}
