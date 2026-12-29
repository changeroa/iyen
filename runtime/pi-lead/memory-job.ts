// The only tools of the scheduled memory jobs. They run without bash or file tools: what they read was partly written by
// strangers, and nothing they save may skip the checks in changeAsJob.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJson } from "../inbox.mjs";
import { conversation, type Line, type Range } from "./conversation.ts";
import { changeAsJob, type JobChange, memoryRepo, readNotes } from "./memory.ts";

const PAGE = 60_000;
const DAY_MS = 86_400_000;
const SPEAKERS = { owner: "회장님", other: "다른 사람", lead: "이연" };

/** The gate's range, or without a gate (run-job --force) everything since the last run. */
export function range(env = process.env, now = Date.now()): Range {
  const read = (path?: string) => (path ? readJson(path) : null);
  return read(env.GATE_PENDING) ?? { after: read(env.GATE_STATE)?.until ?? new Date(now - DAY_MS).toISOString() };
}

const show = ({ session, ts, item, speaker, who, text }: Line): string =>
  `### ${SPEAKERS[speaker]} (${who})\nsession=${session} ts=${ts}${item ? ` item=${item}` : ""}\n${text}`;

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
const string = (description: string) => ({ type: "string", description });

export default function memoryJob(pi: Pick<ExtensionAPI, "registerTool">, env = process.env): void {
  // The job that reads conversations cannot delete, and the one that merges files reads no conversations.
  const merging = env.LEAD_MEMORY_MERGE === "1";
  if (!merging)
    pi.registerTool({
      name: "conversation",
      label: "Conversation",
      description: "The lead's new conversation, with who wrote each message and the session, ts and item to give as its source.",
      parameters: { type: "object", properties: { page: { type: "number", description: "From 1" } } } as never,
      async execute(_id, { page = 1 }: { page?: number }) {
        const { earlier, lines } = await conversation(range(env));
        const whole = [
          ...(earlier.length ? ["## 앞선 맥락 (이미 처리함, 새로 저장하지 않음)", ...earlier.map(show)] : []),
          "## 새 대화",
          ...lines.map(show),
        ].join("\n\n");
        const pages = Math.ceil(whole.length / PAGE);
        return text(`${whole.slice((page - 1) * PAGE, page * PAGE)}\n\n(${page}/${pages}쪽)`);
      },
    });

  pi.registerTool({
    name: "memory_read",
    label: "Read memory",
    description: "Without arguments: every memory file and its description. With path: that file. With search: the lines that hold those words.",
    parameters: { type: "object", properties: { path: string("Such as notes/facts/x.md"), search: string("Words to find") } } as never,
    async execute(_id, { path, search }: { path?: string; search?: string }) {
      const notes = readNotes(memoryRepo());
      if (path) {
        if (!notes.some((note) => note.path === path)) throw new Error("no such memory");
        return text(readFileSync(join(memoryRepo(), path), "utf8"));
      }
      if (!search) return text(notes.map((note) => `- ${note.path}: ${note.description}`).join("\n") || "(없음)");
      const words = search.toLowerCase().split(/\s+/).filter(Boolean);
      const found = notes.flatMap((note) =>
        note.text.split("\n").filter((line) => words.some((word) => line.toLowerCase().includes(word))).map((line) => `${note.path}: ${line.slice(0, 500)}`),
      );
      return text(found.slice(0, 100).join("\n") || "(없음)");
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
      return text(`committed ${(await changeAsJob(memoryRepo(), changes)).join(" ")}`);
    },
  });
}
