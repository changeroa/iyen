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
    for (let i = 0; i < 50 && (await run(["ps", "-o", "stat=", "-p", out])).out.match(/^[^Z]/); i++)
      await Bun.sleep(20);
    expect((await run(["ps", "-o", "stat=", "-p", out])).out).not.toMatch(/^[^Z]/);
  }
});
