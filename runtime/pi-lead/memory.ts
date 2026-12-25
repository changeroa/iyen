import { execFile } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inboxDir, itemPath, list, readJson, settings } from "../inbox.mjs";
import { assertLeadMay } from "../lead-mode.mjs";
import { locked } from "../slack-common.mjs";

export type Note = { path: string; description: string; text: string };
export type Change = { path: string; text?: string; old?: string; reason: string };

const run = promisify(execFile);
const EXCERPT = 1_500;
/** What one message may bring back, in passages and in characters. */
const RECALLED = 3;
const RECALLED_CHARS = 4_500;

const field = (text: string, name: string): string | undefined =>
  /^---\n([\s\S]*?)\n---/.exec(text)?.[1].match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1];

export function memoryRepo(): string {
  const repo = settings().leadMemory;
  if (!repo) throw new Error("leadMemory is not configured");
  return repo;
}

export function readNotes(repo: string, now = Date.now()): Note[] {
  return globSync("**/*.md", { cwd: repo })
    .sort()
    .map((path) => ({ path, text: readFileSync(join(repo, path), "utf8") }))
    .filter(({ text }) => !(Date.parse(field(text, "expires") ?? "") <= now))
    .map(({ path, text }) => ({ path, text, description: field(text, "description") ?? "" }));
}

/** What the lead always knows: the system files in full, and where to find the rest. */
export function memorySection(repo: string): string {
  const notes = readNotes(repo);
  const always = notes.filter(({ path }) => path.startsWith("system/"));
  if (!always.length) throw new Error(`no system memory in ${repo}`);
  const others = notes.filter((note) => !always.includes(note));
  return [
    ...always.map(({ path, text }) => `## ${path}\n${text}`),
    `## Other memory files, under ${repo}\n${others.map(({ path, description }) => `- ${path}: ${description}`).join("\n")}`,
  ].join("\n\n");
}

/** Writes, edits (`old` becomes `text`) or, without `text`, deletes one file and commits exactly that file. */
export async function changeMemory(repo: string, { path, text, old, reason }: Change): Promise<string> {
  assertLeadMay("memory");
  if (!/^(?!.*\.\.)[^/.][^\0]*\.md$/.test(path)) throw new Error("path must be a .md file inside the memory");
  const file = join(repo, path);
  return locked(join(repo, ".git/lead-memory"), async () => {
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (before !== null && field(before, "read_only") === "true") throw new Error("this memory is read-only");
    if (before === null && (old !== undefined || text === undefined)) throw new Error("no such memory");
    if (old !== undefined && before?.split(old).length !== 2) throw new Error("old must occur exactly once");
    const after = old === undefined || text === undefined ? text : before?.replace(old, () => text);
    if (after !== undefined && !field(after, "description")) throw new Error("a description in the front matter is required");
    const put = async (content: string | null | undefined) => {
      if (content == null) return rm(file, { force: true });
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    };
    const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
    await put(after);
    try {
      await git("add", "--", path);
      await git("commit", "-q", "-m", reason, "--", path);
    } catch (error) {
      await put(before);
      await git("reset", "-q", "--", path);
      throw error;
    }
    return (await git("rev-parse", "--short", "HEAD")).stdout.trim();
  });
}

/** Words, and pairs of letters inside Korean words, whose endings change. */
function terms(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}|[가-힣]{2,}/g) ?? [];
  return new Set(words.flatMap((w) => (/[가-힣]/.test(w) ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w])));
}

/** A long note is many entries, one per line: only the entries that matter are recalled, not the top of the file. */
export function passages(note: Note): Note[] {
  if (note.text.length <= EXCERPT) return [note];
  const lines = new Set(note.text.split("\n").filter((line) => line.trim()));
  return [...lines].flatMap((line) =>
    Array.from({ length: Math.ceil(line.length / EXCERPT) }, (_, i) => ({ ...note, text: line.slice(i * EXCERPT, (i + 1) * EXCERPT) })),
  );
}

/** What a message names exactly: tickets, pull requests and Slack threads, also when written as a link. */
function references(text: string): Set<string> {
  const found = text.matchAll(/\b([A-Z]{2,}-\d+)\b|(?:#|\/pull\/|\/issues\/)(\d{2,})\b|\bp?(1\d{9})\.?(\d{6})\b/g);
  return new Set([...found].map(([, ticket, number, seconds, rest]) => ticket ?? (number ? `#${number}` : `${seconds}.${rest}`)));
}

/** Notes about the same ticket, pull request or thread, or else those that share the rarest terms. One shared term is a coincidence. */
export function recall(message: string, notes: Note[]): Note[] {
  const named = references(message);
  const same = named.size ? notes.filter(({ text }) => [...references(text)].some((name) => named.has(name))) : [];
  if (same.length) notes = same;
  const asked = terms(message);
  const held = notes.map((note) => ({ note, shared: [...terms(`${note.path} ${note.text}`)].filter((term) => asked.has(term)) }));
  const count = new Map<string, number>();
  for (const { shared } of held) for (const term of shared) count.set(term, (count.get(term) ?? 0) + 1);
  let left = RECALLED_CHARS;
  const weight = (term: string) => Math.log((notes.length + 1) / (count.get(term) as number));
  return held
    .filter(({ shared }) => same.length || shared.length > 1)
    .map(({ note, shared }) => ({ note, score: shared.reduce((sum, term) => sum + weight(term), 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, RECALLED)
    .map(({ note }) => note)
    .filter(({ text }) => (left -= text.length) >= 0);
}

/** Recall for several texts within what one message may bring back. The first text has the first claim on it. */
function recallEach(texts: string[], notes: Note[]): Note[] {
  const found: Note[] = [];
  let left = RECALLED_CHARS;
  for (const text of texts)
    for (const note of recall(text, notes.filter((other) => !found.includes(other)))) {
      if (found.length === RECALLED || note.text.length > left) continue;
      found.push(note);
      left -= note.text.length;
    }
  return found;
}

type Item = { class: string; batchId?: string; text?: string; threadTs?: string };
const words = ({ text = "", threadTs = "" }: Partial<Item>): string => `${text}\n${threadTs}`;

/** An inbox prompt only names its items, so the words and the threads to look for are in the item files. */
function asked(prompt: string): string[] {
  const id = /^\[inbox ([\w.-]+)\]\n/.exec(prompt)?.[1];
  if (!id) return [prompt];
  if (!id.startsWith("batch-")) return [words(readJson(itemPath(inboxDir(), id), {}))];
  const items: Item[] = list(inboxDir()).filter((item: Item) => item.batchId === id);
  return [true, false].map((owner) => items.filter((item) => (item.class === "owner") === owner).map(words).join("\n"));
}

export default function memory(pi: Pick<ExtensionAPI, "on" | "registerTool">): void {
  const repo = memoryRepo();
  const shown = new Set<string>();

  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return;
    const key = ({ path, text }: Note) => `${path}\n${text}`;
    const notes = readNotes(repo)
      .filter(({ path }) => !path.startsWith("system/"))
      .flatMap(passages)
      .filter((note) => !shown.has(key(note)));
    const found = recallEach(asked(event.prompt), notes);
    if (!found.length) return;
    for (const note of found) shown.add(key(note));
    const content = found.map(({ path, text }) => `# ${join(repo, path)}\n${text}`).join("\n\n");
    return { message: { customType: "recalled-memory", content: `Possibly related memory:\n\n${content}`, display: true } };
  });

  pi.registerTool({
    name: "memory",
    label: "Memory",
    description:
      "Change one memory file and commit it. Give text to write the whole file, old and text to replace one passage, " +
      "or neither to delete the file. Every file starts with front matter that has a description.",
    promptSnippet: "Save, edit or delete a memory file",
    promptGuidelines: ["Use memory, not bash or edit, to change memory files."],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path inside the memory, such as notes/facts/x.md" },
        text: { type: "string" },
        old: { type: "string", description: "Passage to replace. It must occur exactly once" },
        reason: { type: "string", description: "Commit message" },
      },
      required: ["path", "reason"],
    } as never,
    async execute(_id, change: Change) {
      return { content: [{ type: "text", text: `committed ${await changeMemory(repo, change)}` }], details: {} };
    },
  });
}

// Scheduled tidying changes memory the same way the lead does:  node runtime/pi-lead/memory.ts < change.json
if (import.meta.main) console.log(await changeMemory(memoryRepo(), JSON.parse(readFileSync(0, "utf8"))));
