// What was said to and by the lead, read from its session files. A session names the inbox items it was given; who wrote
// an item, and its words, are in the item file.
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { classify, inboxDir, itemPath, readJson, root } from "../inbox.mjs";

export type Line = { session: string; ts: string; item?: string; speaker: "owner" | "other" | "lead"; who: string; text: string };
/** What the gate of the extraction job hands to its model: everything said after `after`, up to `until`. */
export type Range = { after: string; until?: string };

export const sessionsDir = (): string => process.env.DORI_LEAD_SESSIONS || join(root, "pi-lead/sessions");

type Item = {
  source: string;
  owner?: boolean;
  qa?: boolean;
  forwarded?: boolean;
  config?: string | null;
  user?: string;
  name?: string;
  text?: string;
  transcript?: string;
};
type Part = { type: string; text?: string; name?: string; arguments?: { command?: string } };

const isSlack = ({ source }: Item): boolean => source === "slack" || source === "slack-dat";
const SPOKEN = new Set(["slack", "slack-dat", "telegram", "discord", "kakao", "dui"]);

/**
 * `owner: true` alone does not mean the owner wrote it: system notices carry it, and so do people who may give orders in
 * one Slack channel (channelOwnerUserIds). A forwarded message is someone else's words.
 */
function byOwner(item: Item): boolean {
  if (classify(item) !== "owner" || item.qa || item.forwarded) return false;
  return !isSlack(item) || (!!item.config && (readJson(item.config, {}).ownerUserIds ?? []).includes(item.user));
}

const decoded = (item: Item): string =>
  isSlack(item) ? (item.text ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&") : (item.text ?? "");

/** The items a user message hands over. The dispatcher writes both forms; a batch names one item per numbered line. */
function itemIds(text: string): string[] {
  const id = /^\[inbox ([\w.-]+)\]\n/.exec(text)?.[1];
  if (!id) return [];
  return id.startsWith("batch-") ? [...text.matchAll(/^\d+\. ([\w.-]+) · /gm)].map((match) => match[1]) : [id];
}

function told(text: string, at: { session: string; ts: string }): Line[] {
  const dir = inboxDir();
  return itemIds(text).flatMap((id): Line[] => {
    const item: Item | null = /^[a-z][\w.-]*-[\w.-]+$/.test(id) ? readJson(itemPath(dir, id)) : null;
    if (!item || !SPOKEN.has(item.source) || item.qa) return [];
    const who = `${item.source} ${item.name ?? item.user ?? ""}`.trim();
    const owner = byOwner(item);
    const lines: Line[] = [{ ...at, item: id, speaker: owner ? "owner" : "other", who, text: decoded(item) }];
    // Speech turned into text is not the original wording, and a recording may hold other people.
    if (item.transcript) lines.push({ ...at, item: id, speaker: "other", who: `${who} (음성 받아쓰기)`, text: item.transcript });
    return lines.filter((line) => line.text.trim());
  });
}

const SENDS = /bin\/(?:slack|telegram|discord|kakao)'?\s+(?:send|edit)\b/;
const answered = (content: Part[]): string =>
  content
    .map((part) => (part.type === "text" ? part.text : part.type === "toolCall" && SENDS.test(part.arguments?.command ?? "") ? part.arguments?.command : ""))
    .filter((text) => text?.trim())
    .join("\n");

const textOf = (content: string | Part[]): string => (typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));

/** Every line of one session. Turns that only handle notices and timers are not conversation and are left out. */
async function readSession(dir: string, session: string): Promise<Line[]> {
  const lines: Line[] = [];
  let talking = false;
  for await (const raw of createInterface({ input: createReadStream(join(dir, session)), crlfDelay: Infinity })) {
    if (!/"role":"(?:user|assistant)"/.test(raw)) continue; // most of a session is tool output
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue; // the last line while it is being written
    }
    if (entry.type !== "message") continue;
    const at = { session, ts: entry.timestamp as string };
    const { role, content } = entry.message;
    if (role === "user") {
      const said = told(textOf(content), at);
      talking = said.length > 0;
      lines.push(...said);
    } else if (role === "assistant" && talking) {
      const text = answered(content);
      if (text) lines.push({ ...at, speaker: "lead", who: "이연", text });
    }
  }
  return lines;
}

/** What was said in the range, oldest first, and the few lines before it that a short answer may refer to. */
export async function conversation({ after, until }: Range, dir = sessionsDir()): Promise<{ earlier: Line[]; lines: Line[] }> {
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl") && statSync(join(dir, name)).mtime.toISOString() > after) : [];
  const all = (await Promise.all(files.map((name) => readSession(dir, name)))).flat().sort((a, b) => a.ts.localeCompare(b.ts));
  const lines = all.filter(({ ts }) => ts > after && (!until || ts <= until));
  return { earlier: all.filter(({ ts }) => ts <= after).slice(-6), lines };
}

/** What one run of the extraction job can read through. A longer backlog is taken in several runs. */
export const BATCH = 100_000;

/** The time of the last line that fits in one run. Lines of one time stay together, and at least one time is taken. */
export function batchEnd(lines: Line[], budget = BATCH): string {
  let used = 0;
  let end = lines[0].ts;
  for (let from = 0, to = 0; from < lines.length; from = to) {
    while (to < lines.length && lines[to].ts === lines[from].ts) used += lines[to++].text.length + 200;
    if (used > budget && from > 0) break;
    end = lines[from].ts;
  }
  return end;
}

/** The lines one session entry holds, for checking a source. */
export async function linesAt(session: string, ts: string, dir = sessionsDir()): Promise<Line[]> {
  if (!/^[\w.-]+\.jsonl$/.test(session) || !existsSync(join(dir, session))) return [];
  return (await readSession(dir, session)).filter((line) => line.ts === ts);
}

const tidy = (text: string): string =>
  text.normalize("NFC").replace(/<@[^>]+>/g, "").replace(/[^\S\n]+/g, " ").replace(/ *\n\s*/g, "\n").trim();

/** Without what the writer only passes on: quoted lines, everything after `>>>`, and code blocks. */
const ownWords = (text: string): string => text.replace(/```[\s\S]*?(?:```|$)/g, "\n").replace(/^\s*>>>[\s\S]*/m, "").replace(/^\s*>.*$/gm, "");
const INSIDE_QUOTES = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|(?<![\p{L}\p{N}])'[^'\n]*'/gu;

/**
 * Whether `quote` stands in `text` as the writer's own whole sentences. Part of a sentence can say the opposite of it
 * ("배포해도 된다" out of "배포해도 된다는 뜻은 아니야"), and words inside quotation marks are someone else's.
 */
export function says(text: string, quote: string): boolean {
  const hay = tidy(ownWords(text));
  const needle = tidy(quote);
  if (!needle) return false;
  const quoted = [...hay.matchAll(INSIDE_QUOTES)].map((match) => [match.index, match.index + match[0].length]);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const starts = /(?:^|\n|[.!?。…~]["'”’)]* )$/.test(hay.slice(0, at));
    const ends = /^(?:$|\n|[.!?。…~]+(?:\s|$))/.test(hay.slice(end)) || (/[.!?。…~]$/.test(needle) && /^\s/.test(hay.slice(end)));
    if (starts && ends && !quoted.some(([from, to]) => at >= from && end <= to)) return true;
  }
  return false;
}
