import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { askWeb } from "./web.ts";

async function fakeClaude(t: TestContext, body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-"));
  const { PATH } = process.env;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(async () => {
    process.env.PATH = PATH;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "claude"), `#!/bin/sh\ncd "${dir}"\n${body}\n`);
  await chmod(join(dir, "claude"), 0o755);
  return dir;
}

test("the request goes in as input and only web tools are allowed", async (t) => {
  const dir = await fakeClaude(t, 'echo "$@" > args; cat > input; echo "found it"');
  assert.equal(await askWeb("--what is new?"), "found it");
  assert.equal(await readFile(join(dir, "input"), "utf8"), "--what is new?");
  assert.match(await readFile(join(dir, "args"), "utf8"), /--tools WebSearch,WebFetch --allowedTools WebSearch,WebFetch /);
});

test("a refused call fails with the reason Claude gave", async (t) => {
  await fakeClaude(t, `echo "You've hit your limit"; exit 1`);
  await assert.rejects(askWeb("q"), /hit your limit/);
});

test("an empty answer is a failure", async (t) => {
  await fakeClaude(t, "exit 0");
  await assert.rejects(askWeb("q"), /empty answer/);
});

test("a call that hangs is stopped", async (t) => {
  await fakeClaude(t, "exec sleep 60");
  await assert.rejects(askWeb("q", undefined, 200), /no answer in 0.2 s/);
});
