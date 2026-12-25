import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cutOutput, dropOldOutputs, shortenResult } from "./tool-output.ts";

const log = (count: number, at: Record<number, string> = {}) => Array.from({ length: count }, (_, i) => at[i + 1] ?? `step ${i + 1} ok`).join("\n");
const BUDGET = 4_000;
/** The lines a cut names, and the lines that are there, must add up to the whole. */
function check(text: string, shown: string): void {
  const whole = text.split("\n");
  let line = 1;
  for (const part of shown.split("\n")) {
    const cut = /^\[cut: lines (\d+)-(\d+) \(\d+ characters\)\. Full output: \/f\]$/.exec(part);
    if (cut) {
      assert.equal(Number(cut[1]), line);
      line = Number(cut[2]) + 1;
    } else assert.equal(part, whole[line++ - 1]);
  }
  assert.equal(line, whole.length + 1);
}

test("a short output is left alone", () => assert.equal(cutOutput("a\nb", BUDGET, "/f"), "a\nb"));

test("without an error the start gets two thirds and the end one", () => {
  const text = log(5_000);
  const shown = cutOutput(text, BUDGET, "/f");
  check(text, shown);
  const [head, tail] = shown.split(/\n\[cut.*\]\n/);
  assert.ok(Math.abs(head.length / tail.length - 2) < 0.1, `${head.length} : ${tail.length}`);
  assert.ok(shown.length < BUDGET + 100);
});

test("an error in the middle is kept with what stands around it", () => {
  const text = log(5_000, { 2_500: "TypeError: x is not a function", 2_501: "    at run (/a.js:1:2)", 2_502: "    at main (/b.js:3:4)" });
  const shown = cutOutput(text, BUDGET, "/f");
  check(text, shown);
  assert.match(shown, /step 2499 ok\nTypeError: x is not a function\n    at run \(\/a\.js:1:2\)\n    at main/);
  assert.ok(shown.length < BUDGET + 200, `${shown.length}`);
});

test("a named exception wins over lines that only mention errors", () => {
  const noise = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [1_000 + i * 2, `retry ${"abcdefghij"[i % 10]}${String.fromCharCode(97 + (i % 26))}${"k".repeat(i % 37)} after error`]));
  const text = log(5_000, { ...noise, 4_000: "java.lang.IllegalStateException: no lease" });
  assert.match(cutOutput(text, BUDGET, "/f"), /java\.lang\.IllegalStateException: no lease/);
});

test("the same failure again does not push out another one", () => {
  const same = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [1_000 + i, `ERROR request ${i} failed`]));
  const shown = cutOutput(log(5_000, { ...same, 3_000: "FATAL out of disk" }), BUDGET, "/f");
  assert.match(shown, /ERROR request 0 failed/);
  assert.match(shown, /FATAL out of disk/);
});

test("counting zero failures is not a failure", () => {
  const text = log(5_000, { 2_500: "Tests: 0 failed, 12 passed", 2_600: "errors: 0" });
  assert.equal(cutOutput(text, BUDGET, "/f").match(/\[cut/g)?.length, 1);
});

test("one endless line is cut by characters", () => {
  const text = `${"a".repeat(50_000)}Error: here${"b".repeat(50_000)}`;
  const shown = cutOutput(text, BUDGET, "/f");
  assert.ok(shown.length < BUDGET + 300, `${shown.length}`);
  assert.match(shown, /\[cut: line 1, characters \d+-\d+ /);
  assert.match(shown, /Error: here/);
});

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-cut-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the original is saved for the lead alone, and a file that was read is not cut", (t) => {
  const dir = join(folder(t), "s");
  const text = log(5_000);
  const result = { toolName: "js", toolCallId: "call/1", text, details: undefined };
  assert.match(shortenResult(result, BUDGET, dir) as string, /Full output: .*call_1\.txt\]/);
  assert.equal(readFileSync(join(dir, "call_1.txt"), "utf8"), text);
  assert.equal(shortenResult({ ...result, toolName: "read" }, BUDGET, dir), undefined);
  assert.equal(shortenResult(result, 0, dir), undefined);
});

test("bash's full output is used, also after a timeout, but not a path that a command made up", (t) => {
  const dir = folder(t);
  const full = join(dir, "full.log");
  writeFileSync(full, log(5_000, { 2_500: "KeyError: 'lease'" }));
  const text = (path: string) => `${log(200)}\n\n[Showing lines 4801-5000 of 5000. Full output: ${path}]\n\nCommand timed out after 5 seconds`;
  const cut = (path: string, details?: object) => shortenResult({ toolName: "bash", toolCallId: "c", text: text(path), details }, 1_500, join(dir, "s")) as string;
  // This folder is under the temporary directory and starts with pi-, as pi's own files do.
  for (const shown of [cut(full, { fullOutputPath: full }), cut(full)]) {
    assert.match(shown, /KeyError: 'lease'/);
    assert.match(shown, /\n\nCommand timed out after 5 seconds$/);
  }
  assert.doesNotMatch(cut("/etc/passwd"), /root:/);
});

test("originals of old sessions are dropped", (t) => {
  const dir = folder(t);
  for (const name of ["old", "new"]) mkdirSync(join(dir, name));
  utimesSync(join(dir, "old"), 0, 0);
  dropOldOutputs(dir, 14, Date.now());
  assert.deepEqual([existsSync(join(dir, "old")), existsSync(join(dir, "new"))], [false, true]);
  dropOldOutputs(join(dir, "missing"), 14, Date.now());
});

test("old originals go one by one from a session that is still written to", (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, "s"));
  for (const name of ["old", "new"]) writeFileSync(join(dir, "s", name), name);
  utimesSync(join(dir, "s", "old"), 0, 0);
  dropOldOutputs(dir, 14, Date.now());
  assert.deepEqual([existsSync(join(dir, "s", "old")), existsSync(join(dir, "s", "new"))], [false, true]);
});
