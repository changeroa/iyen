import { mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A line, or a slice of a very long one. Lines count from 1, as the read tool counts them. */
type Piece = { line: number; from: number; text: string };
type Range = { start: number; end: number };

const PIECE = 1_000;
const BEFORE = 2;
const AFTER = 6;

/** Names an exception, or is where a tool says that it failed. */
const STRONG = [
  /^\s*(?:[\w$]+\.)*[A-Z][\w$]*(?:Error|Exception|Panic)\b/,
  /^Traceback \(most recent call last\)/,
  /\b(?:FATAL|PANIC|FAIL(?:ED|URE)?|ERROR)\b/,
  /^(?:npm ERR!|error(?:\[\w+\])?:|fatal:|panic:)/i,
  /^not ok \d/,
  /^\s*[✗✘✖×]\s/,
  /\bSegmentation fault\b/,
];
const WEAK = [/\b(?:error|exception|failed|failure|fatal|panic|denied|refused|timed out|not found|unhandled|cannot|killed)\b/i, /오류|에러|실패/];
/** A line that counts failures and found none. */
const CLEAN = /\b(?:0|no|zero|without)\s+(?:\w+\s+)?(?:errors?|failures?|failed|exceptions?)\b|\b(?:errors?|failures?|failed)\s*[:=]\s*0\b/i;
const FRAME = /^\s+at .+|^\s+File ".+", line \d+/;

function split(text: string): Piece[] {
  return text.split("\n").flatMap((line, index) => {
    if (line.length <= PIECE) return [{ line: index + 1, from: 0, text: line }];
    return Array.from({ length: Math.ceil(line.length / PIECE) }, (_, i) => ({ line: index + 1, from: i * PIECE, text: line.slice(i * PIECE, (i + 1) * PIECE) }));
  });
}

const continues = (pieces: Piece[], index: number): boolean => pieces[index].from > 0;
/** What a piece costs, with the line break in front of it. */
const cost = (pieces: Piece[], index: number): number => pieces[index].text.length + (continues(pieces, index) ? 0 : 1);

function strength(pieces: Piece[], index: number): number {
  const { text } = pieces[index];
  if (CLEAN.test(text)) return 0;
  // The first frame of a stack: what was thrown stands right above it.
  const next = pieces[index + 1]?.text;
  if (next !== undefined && FRAME.test(next) && !FRAME.test(text) && text.trim()) return 2;
  if (STRONG.some((pattern) => pattern.test(text))) return 2;
  return WEAK.some((pattern) => pattern.test(text)) ? 1 : 0;
}

/** The parts around failures inside `within` that fit the budget: named errors first, then lines that only mention one. */
function errorRanges(pieces: Piece[], within: Range, budget: number): Range[] {
  const hits: { index: number; strength: number }[] = [];
  const seen = new Set<string>();
  for (let index = within.start; index < within.end; index++) {
    const found = strength(pieces, index);
    // The same message with other numbers is the same failure again.
    const message = pieces[index].text.replace(/\d+/g, "#").trim();
    if (!found || seen.has(message)) continue;
    seen.add(message);
    hits.push({ index, strength: found });
  }
  hits.sort((a, b) => b.strength - a.strength || a.index - b.index);
  const taken = new Set<number>();
  let left = budget;
  for (const { index } of hits) {
    // The failing line itself first, then what follows it, then what led to it.
    const around = [index, ...Array.from({ length: AFTER }, (_, i) => index + 1 + i), ...Array.from({ length: BEFORE }, (_, i) => index - 1 - i)];
    for (const near of around) {
      if (near < within.start || near >= within.end || taken.has(near)) continue;
      const price = cost(pieces, near);
      if (price > left) break;
      taken.add(near);
      left -= price;
    }
  }
  const ranges: Range[] = [];
  for (const index of [...taken].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last?.end === index) last.end++;
    else ranges.push({ start: index, end: index + 1 });
  }
  return ranges;
}

const show = (pieces: Piece[], { start, end }: Range): string =>
  pieces.slice(start, end).map((piece, i) => (i > 0 && piece.from === 0 ? `\n${piece.text}` : piece.text)).join("");

function gap(pieces: Piece[], { start, end }: Range, path: string): string {
  const first = pieces[start];
  const last = pieces[end - 1];
  const chars = pieces.slice(start, end).reduce((sum, piece) => sum + piece.text.length, 0);
  const where =
    first.line === last.line && (first.from > 0 || pieces[end]?.line === last.line)
      ? `line ${first.line}, characters ${first.from + 1}-${last.from + last.text.length}`
      : `lines ${first.line}-${last.line}`;
  return `[cut: ${where} (${chars} characters). Full output: ${path}]`;
}

/**
 * Half of the budget goes to the start, a quarter to failures in the part that is cut out and a quarter to the end.
 * Without a failure in between, its quarter goes back to the start and the end. Every cut names the file and the lines.
 */
export function cutOutput(text: string, budget: number, path: string): string {
  if (text.length <= budget) return text;
  const pieces = split(text);
  const fill = (from: number, step: 1 | -1, chars: number): number => {
    let index = from;
    for (let left = chars; index >= 0 && index < pieces.length; index += step) {
      left -= cost(pieces, index);
      if (left < 0) break;
    }
    return index;
  };
  const between = (head: number, tail: number): Range => ({ start: fill(0, 1, head), end: fill(pieces.length - 1, -1, tail) + 1 });
  let middle = between(budget * 0.5, budget * 0.25);
  const errors = errorRanges(pieces, middle, budget * 0.25);
  if (!errors.length) middle = between((budget * 2) / 3, budget / 3);
  const parts = [show(pieces, { start: 0, end: middle.start })];
  let at = middle.start;
  for (const range of [...errors, { start: middle.end, end: pieces.length }]) {
    if (range.start > at) parts.push(gap(pieces, { start: at, end: range.start }, path));
    if (range.end > range.start) parts.push(show(pieces, range));
    at = range.end;
  }
  return parts.filter(Boolean).join("\n");
}

type Result = { toolName: string; toolCallId: string; text: string; details: unknown };
/** pi's shell tools keep only the end of a long output and name the file with all of it. */
const SHELL_NOTE = /\n\n\[Showing [^\n]*?Full output: ([^\n]+)\]/g;
const TOO_BIG = 64 * 1024 * 1024;

/** The whole output and what the tool added under it, such as the exit code. */
function whole({ toolName, text, details }: Result): { output: string; status: string } {
  const plain = { output: text, status: "" };
  if (toolName !== "bash" && toolName !== "powershell") return plain;
  const note = [...text.matchAll(SHELL_NOTE)].at(-1);
  if (!note) return plain;
  const named = (details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
  // After a timeout pi gives the path only in the text, which a command can imitate.
  const path = named ?? (note[1].startsWith(join(tmpdir(), "pi-")) ? note[1] : undefined);
  if (!path) return plain;
  try {
    if (statSync(path).size > TOO_BIG) return plain;
    return { output: readFileSync(path, "utf8"), status: text.slice(note.index + note[0].length) };
  } catch {
    return plain; // the end that pi kept is still there
  }
}

/** These show a file or change one: the original is the file itself. */
const OWN_FILE = new Set(["read", "edit", "write"]);

/** The shortened text of a tool result, or undefined when it can go out as it is. The original is saved under `dir`. */
export function shortenResult(result: Result, budget: number, dir: string): string | undefined {
  if (!budget || OWN_FILE.has(result.toolName)) return undefined;
  const { output, status } = whole(result);
  if (output.length <= budget) return undefined;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${result.toolCallId.replace(/[^\w.-]/g, "_").slice(-100)}.txt`);
  writeFileSync(path, output, { mode: 0o600 });
  return cutOutput(output, budget, path) + status;
}

/** Drops originals older than `days`, and the folders of old sessions once they are empty. */
export function dropOldOutputs(root: string, days: number, now: number): void {
  const old = (path: string): boolean => now - statSync(path).mtimeMs > days * 86_400_000;
  try {
    for (const name of readdirSync(root)) {
      const dir = join(root, name);
      const over = old(dir);
      for (const file of readdirSync(dir)) if (old(join(dir, file))) rmSync(join(dir, file), { force: true });
      if (over && !readdirSync(dir).length) rmdirSync(dir);
    }
  } catch {
    // No folder yet, or another lead was faster. The next time gets the rest.
  }
}
