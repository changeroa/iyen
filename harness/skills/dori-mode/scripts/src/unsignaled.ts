/** Result files a claim names that no Done = signal looks at: a lane can otherwise close on an older result alone. */
import { homedir } from "node:os";
import { posix } from "node:path";

import { parseSignal, splitDone } from "./signals-parse.ts";

/** A word that ends in an extension with a letter in it: not v0.5.0, a commit hash or a bare number. */
const FILE = /[^/]\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/;
const URL_WORD = /^[a-z][a-z0-9+.-]*:\/\//i;

const words = (text: string, split: RegExp): string[] =>
  text
    .split(split)
    .map((word) => word.replace(/^[("'`[<]+|[)"'`\]>.:]+$/g, ""))
    .filter((word) => word);

const signalPaths = (done: string): string[] =>
  splitDone(done).flatMap((part) => {
    try {
      const signal = parseSignal(part);
      if (signal.kind === "file") return [signal.path];
      return signal.kind === "command" ? signal.argv.flatMap((arg) => words(arg, /[\s=;]+/)) : [];
    } catch {
      // A signal that does not parse checks no file.
      return [];
    }
  });

export const unsignaledFiles = (evidence: string, done: string, cwd: string): string[] => {
  const full = (path: string): string => posix.resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
  const checked = new Set(signalPaths(done).map(full));
  const named = new Map<string, string>();
  for (const word of words(evidence, /[\s,;]+/))
    if (!URL_WORD.test(word) && FILE.test(word) && !checked.has(full(word))) named.set(full(word), word);
  return [...named.values()];
};

export const unsignaledLine = (key: string, evidence: string, done: string, cwd: string): string[] => {
  const files = unsignaledFiles(evidence, done, cwd);
  return files.length ? [`LANE_DONE_UNSIGNALED ${key} result files no Done = signal checks: ${files.join(", ")}`] : [];
};
