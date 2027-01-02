import { execFile } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ownerTitle } from "../aspects/personal.mjs";
import { inboxDir, itemPath, list, readJson, settings } from "../inbox.mjs";
import { assertLeadMay } from "../lead-mode.mjs";
import { locked } from "../slack-common.mjs";
import { linesAt, says } from "./conversation.ts";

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

const git = (repo: string, ...args: string[]) => run("git", ["-C", repo, ...args]);
const read = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);
async function put(file: string, content: string | null | undefined): Promise<void> {
  if (content == null) return rm(file, { force: true });
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}
const alone = <T>(repo: string, work: () => Promise<T>): Promise<T> => locked(join(repo, ".git/lead-memory"), work);

/** Writes, edits (`old` becomes `text`) or, without `text`, deletes one file and commits exactly that file. */
export async function changeMemory(repo: string, change: Change): Promise<string> {
  assertLeadMay("memory");
  return alone(repo, () => commitChange(repo, change));
}

async function commitChange(repo: string, { path, text, old, reason }: Change): Promise<string> {
  if (!/^(?!.*\.\.)[^/.][^\0]*\.md$/.test(path)) throw new Error("path must be a .md file inside the memory");
  const file = join(repo, path);
  const before = read(file);
  if (before !== null && field(before, "read_only") === "true") throw new Error("this memory is read-only");
  if (before === null && (old !== undefined || text === undefined)) throw new Error("no such memory");
  if (old !== undefined && before?.split(old).length !== 2) throw new Error("old must occur exactly once");
  const after = old === undefined || text === undefined ? text : before?.replace(old, () => text);
  if (after !== undefined && !field(after, "description")) throw new Error("a description in the front matter is required");
  await put(file, after);
  try {
    await git(repo, "add", "--", path);
    await git(repo, "commit", "-q", "-m", reason, "--", path);
  } catch (error) {
    await put(file, before);
    await git(repo, "reset", "-q", "--", path);
    throw error;
  }
  return (await git(repo, "rev-parse", "--short", "HEAD")).stdout.trim();
}

/** Where a scheduled job got something: one entry of a lead session, and for the owner's own words the exact sentence. */
export type Source = { by: "owner" | "other"; session: string; ts: string; item?: string; quote?: string };
/** `text` is added to the file, or takes the place of `old`. `from` names the memory files it is based on; `merge` deletes those once it is saved. */
export type JobChange = {
  path: string;
  description?: string;
  old?: string;
  text: string;
  reason: string;
  sources?: Source[];
  from?: string[];
  merge?: boolean;
};

const SECRETS = [
  /\b(?:xox[a-z]|xapp|gh[opsur]|github_pat|glpat|npm|sk|rk|pk|lin_api|AIza|hf|ntn|secret)[-_][\w-]{10,}/,
  /\bAIza[\w-]{20,}|\bA[KS]IA[0-9A-Z]{16}\b|\beyJ[\w-]{8,}\.[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\bBearer\s+[\w.~+/=-]{12,}/i,
  /[?&](?:token|key|secret|sig|signature|password|code|auth)=[^&\s]{6,}/i,
  /(?:password|passwd|secret|token|api[_ -]?key|비밀번호|암호|토큰|비밀값|인증키)["'`]?\s*(?:[:=]|은|는|이|가)?\s*["'`]?(?=[\x21-\x7e]*\d)[\x21-\x7e]{6,}/i,
  /\b(?=\w*[a-z])(?=\w*[A-Z])(?=\w*\d)\w{32,}\b/,
  /\b(?![0-9a-f]{40}\b)[0-9a-f]{32,}\b/i,
];
const FINANCIAL = [
  /\b\d{4}([ -]?)\d{4}\1\d{4}\1\d{4}\b|\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b/,
  /\b\d{6}-[1-8]\d{6}\b/,
  /(?:계좌|통장|카드|은행|뱅크|account|card|iban)[^\n]{0,30}?\d(?:[ -]?\d){8,}/i,
];
/** Something shaped like a secret, or like a card, account or resident number. */
export function sensitive(text: string): boolean {
  const undated = text.normalize("NFC").replace(/\b20\d\d-\d\d-\d\d\b/g, "");
  const accounts = undated.match(/\b\d{2,6}(?:-\d{2,8}){2,3}\b/g) ?? [];
  return [...SECRETS, ...FINANCIAL].some((shape) => shape.test(undated)) || accounts.some((found) => found.replace(/\D/g, "").length >= 10);
}

const SOURCE = /^\s*(?:[-*]\s*)?출처\s*[:\uFF1A].*$/gm;
const sourceLines = (text: string): string[] => text.match(SOURCE) ?? [];
const SOURCE_LINE = /^\s*(?:[-*]\s*)?출처\s*[:\uFF1A]/;
// Lines saved under an earlier title stay protected, whatever the owner is called now.
const ownerLine = (line: string): boolean => {
  const said = /^\s*(?:[-*]\s*)?출처\s*[:\uFF1A]\s*(.*)$/.exec(line)?.[1] ?? "";
  return ["소유자", "회장님", ownerTitle()].some((title) => said.startsWith(`${title} 말씀 `));
};

/** Every quote of the owner in a file, with the text it stands under: the lines since the last blank or 출처 line. */
function quoted(content: string): { line: string; body: string }[] {
  const found = [];
  let body: string[] = [];
  let sources = false;
  for (const line of content.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n")) {
    if (SOURCE_LINE.test(line)) {
      sources = true;
      if (ownerLine(line)) found.push({ line: line.trim(), body: body.join("\n") });
      continue;
    }
    if (sources || !line.trim()) body = [];
    sources = false;
    if (line.trim()) body.push(line.trimEnd());
  }
  return found;
}

/** Puts each quote a merge carries over under its own text, which must be in the merged text as it was. */
function carry(text: string, quotes: { line: string; body: string }[]): string {
  const lines = text.split("\n");
  const edge = (line: string | undefined) => line === undefined || !line.trim() || SOURCE_LINE.test(line);
  for (const { line, body } of quotes) {
    if (lines.some((other) => other.trim() === line)) continue;
    const block = body.split("\n");
    const at = lines.findIndex((_, i) => edge(lines[i - 1]) && block.every((part, j) => lines[i + j]?.trimEnd() === part) && edge(lines[i + block.length]));
    if (!body || at < 0) throw new Error(`keep this entry, which quotes the owner, word for word and set off by blank lines: ${body}`);
    lines.splice(at + block.length, 0, `  - ${line.replace(/^[-*]\s*/, "")}`);
  }
  return lines.join("\n");
}
const writer = (speaker: Line["speaker"]): string =>
  ({
    owner: `${ownerTitle()} 메시지를 보고 정리함(말씀 그대로가 아님)`,
    other: `다른 사람의 글(${ownerTitle()} 말씀 아님)`,
    lead: `이연의 글(${ownerTitle()} 말씀 아님)`,
  })[speaker];

/** The line a source becomes. Who said it comes from the session and the inbox, never from the job. */
async function sourceLine({ by, session, ts, item, quote }: Source): Promise<string> {
  const lines = (await linesAt(session, ts)).filter((line) => !item || line.item === item);
  if (!lines.length) throw new Error(`no message at ${session} ${ts} ${item ?? ""}`);
  const at = (line: { item?: string }) => `(세션 ${session}, ${ts}${line.item ? `, ${line.item}` : ""})`;
  if (by !== "owner") {
    if (new Set(lines.map(({ speaker }) => speaker)).size > 1) throw new Error("this entry holds several messages: name the item");
    return `  - 출처: ${writer(lines[0].speaker)} ${at(lines[0])}`;
  }
  if (!quote || quote.length > 500) throw new Error("the owner's words need a quote of at most 500 characters");
  const said = lines.find((line) => line.speaker === "owner" && says(line.text, quote));
  if (!said) throw new Error("the owner did not write this there. Quote whole sentences exactly, not words the owner passes on, or use by: other");
  return `  - 출처: ${ownerTitle()} 말씀 "${quote.replace(/\s+/g, " ").trim()}" ${at(said)}`;
}

async function jobChange(repo: string, change: JobChange): Promise<Change> {
  const { path, description, old, reason, sources = [], from = [], merge } = change;
  const text = change.text?.trimEnd();
  if (!text?.trim() || !reason?.trim()) throw new Error("text and reason are required");
  if (!/^(notes|people)\/[^/]/.test(path)) throw new Error("a job may only change notes/ and people/");
  if ([path, text, reason, description ?? "", ...sources.map(({ quote }) => quote ?? "")].some(sensitive))
    throw new Error("this looks like a secret or a financial number and is not saved");
  if (!sources.length && !from.length) throw new Error("sources (or, for text made from memory files, from) are required");
  const missing = from.find((name) => name === path || !readNotes(repo, 0).some((note) => note.path === name));
  if (missing) throw new Error(`no such other memory: ${missing}`);
  if (merge && !(from.length && from.every((name) => name.startsWith("notes/")))) throw new Error("merge needs files under notes/ in from");
  const kept = sourceLines(old ?? "");
  if (sourceLines(text).some((line) => !kept.includes(line))) throw new Error("do not write 출처 lines; give sources");
  if (old === undefined && readNotes(repo).some((note) => note.text.includes(text) && !(merge && from.includes(note.path)))) throw new Error("this is already saved");
  const merged = merge ? from.map((name) => readFileSync(join(repo, name), "utf8")) : [];
  const carried = merged.flatMap(quoted);
  const added = await Promise.all(sources.map(sourceLine));
  const lines = [
    ...[...kept, ...merged.flatMap(sourceLines).filter((line) => !ownerLine(line))].filter((line) => !text.includes(line)),
    ...added,
    ...(from.length ? [`  - 출처: ${merge ? "합친 기억" : "기억 대조"} ${from.join(", ")}`] : []),
  ];
  const entry = [carry(text, carried), ...new Set(lines)].join("\n");
  const before = read(join(repo, path));
  let saved: Change;
  if (old !== undefined) saved = { path, old, text: old.endsWith("\n") ? `${entry}\n` : entry, reason };
  else if (before !== null) saved = { path, text: `${before.trimEnd()}\n\n${entry}\n`, reason };
  else if (!description?.trim()) throw new Error("a new file needs a description");
  else saved = { path, text: `---\ndescription: ${description.replace(/\s+/g, " ").trim()}\n---\n${entry}\n`, reason };
  const after = old === undefined ? (saved.text as string) : (before ?? "").replace(old, () => saved.text as string);
  keepQuotes(quoted(before ?? ""), quoted(after), carried, added);
  return saved;
}

/**
 * The owner's words stay under the text they were saved with. Only a change that brings new words of the owner may
 * rewrite that text, and no quote appears, disappears or changes except through a checked source.
 */
function keepQuotes(before: ReturnType<typeof quoted>, after: ReturnType<typeof quoted>, carried: ReturnType<typeof quoted>, added: string[]): void {
  const fresh = added.filter((line) => ownerLine(line)).map((line) => line.trim());
  const same = (a: { line: string; body: string }, b: { line: string; body: string }) => a.line === b.line && a.body === b.body;
  const lost = before.find((b) => !after.some((a) => (fresh.length ? a.line === b.line : same(a, b))));
  const made = after.find((a) => ![...before, ...carried].some((b) => b.line === a.line) && !fresh.includes(a.line));
  if (lost || made || carried.some((c) => !after.some((a) => same(a, c))))
    throw new Error("this rewrites or drops text that quotes the owner: keep it as it is, or give the owner's new words as a source (by: owner)");
}

/**
 * What a scheduled job may do: add or correct entries whose source is checked here, and merge files. Each change is one
 * commit, a merged file is deleted in a commit after the one that saves the merged text, and one refusal undoes them all.
 */
export async function changeAsJob(repo: string, changes: JobChange[]): Promise<string[]> {
  assertLeadMay("memory");
  return alone(repo, async () => {
    const head = async () => (await git(repo, "rev-parse", "HEAD")).stdout.trim();
    const start = await head();
    const before = new Map<string, string | null>();
    const commits: string[] = [];
    let last = start;
    const commit = async (change: Change) => {
      if (!before.has(change.path)) before.set(change.path, read(join(repo, change.path)));
      commits.push(await commitChange(repo, change));
      last = await head();
    };
    for (const [index, change] of changes.entries())
      try {
        const saved = await jobChange(repo, change);
        await commit(saved);
        if (!change.merge) continue;
        const stored = (await git(repo, "show", `HEAD:${change.path}`)).stdout;
        if (stored !== read(join(repo, change.path))) throw new Error("the merged text was not saved");
        for (const path of change.from ?? []) await commit({ path, reason: `${change.reason} (${change.path}에 합침)` });
      } catch (error) {
        const undone = last === (await head());
        if (undone && last !== start) {
          await git(repo, "reset", "-q", "--soft", start);
          for (const [path, content] of before) await put(join(repo, path), content);
          await git(repo, "reset", "-q", "--", ...before.keys());
        }
        throw new Error(`change ${index + 1} refused, ${undone ? "nothing was saved" : `saved before it: ${commits.join(" ")}`}: ${(error as Error).message}`);
      }
    return commits;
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

// The same checked changes by hand, one or a list:  node runtime/pi-lead/memory.ts < changes.json
if (import.meta.main) console.log((await changeAsJob(memoryRepo(), [JSON.parse(readFileSync(0, "utf8"))].flat())).join("\n"));
