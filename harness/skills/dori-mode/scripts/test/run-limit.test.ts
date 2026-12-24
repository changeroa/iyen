import { expect, test } from "bun:test";

import { run } from "../src/run.ts";

test("a time limit holds when a child of the program keeps the output open, and the child is ended", async () => {
  const started = Date.now();
  // The program itself hangs, or has ended well and left a child behind.
  const hung = await run(["sh", "-c", "sleep 47.11 & echo $!; wait"], { timeoutMs: 300 });
  const left = await run(["sh", "-c", "sleep 47.11 & echo $!"], { timeoutMs: 300 });
  expect(Date.now() - started).toBeLessThan(5_000);
  expect([hung.code, left.code]).toEqual([124, 0]);
  expect(hung.err).toContain("timeout");
  for (const { out } of [hung, left]) {
    expect(out).toMatch(/^\d+$/);
    const gone = ["sh", "-c", 'while kill -0 "$1" 2>/dev/null; do sleep 0.02; done', "sh", out];
    expect((await run(gone, { timeoutMs: 3_000 })).code).toBe(0);
  }
});
