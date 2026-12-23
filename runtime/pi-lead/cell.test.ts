import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Cells } from "./cell.ts";

/** Empty once the process is gone. On Linux it can stay a zombie (Z) when nothing collects it. */
const stateOf = (pid: number): string => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cell-"));
  const cells = new Cells(dir);
  t.after(async () => {
    cells.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, run: (code: string, timeoutMs = 20_000, signal?: AbortSignal) => cells.run(code, timeoutMs, signal) };
}

test("values and functions stay for the next cell, and a name can be declared again", async (t) => {
  const { run } = await setup(t);
  await run("const big = 'x'.repeat(2 ** 21); const twice = (n) => n * 2;");
  assert.equal(await run("[big.length, twice(21)]"), "[ 2097152, 42 ]");
  await run("const twice = (n) => n * 20;");
  assert.equal(await run("await twice(1)"), "20");
});

test("a cell reaches files, the network, timers and several commands at once", async (t) => {
  const { dir, run } = await setup(t);
  const server = createServer((_request, response) => response.end("pong")).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  assert.equal(await run(`await (await fetch("http://127.0.0.1:${port}")).text()`), "pong");
  await run(`require("node:fs").writeFileSync("a.txt", "file"); console.log("printed")`);
  assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "file");
  assert.equal(await run("await new Promise((done) => setTimeout(() => done('late'), 5))"), "late");
  const both = "(await Promise.all([sh('cat a.txt'), sh('exit 3')])).map(({ code, out }) => code + out)";
  assert.equal(await run(both), "[ '0file', '3' ]");
});

test("printed text comes before the value, and before an error", async (t) => {
  const { run } = await setup(t);
  assert.equal(await run("console.log('one'); ({ two: 2 })"), "one\n{ two: 2 }");
  await assert.rejects(run("console.log('one'); null.x"), /^Error: one\nTypeError: /);
  await assert.rejects(run("const ="), /SyntaxError/);
});

test("cells asked for at the same time run in order", async (t) => {
  const { run } = await setup(t);
  const slow = run("await new Promise((done) => setTimeout(done, 50)); globalThis.order = ['slow']; 1");
  assert.deepEqual(await Promise.all([slow, run("order.push('fast'); order.join()")]), ["1", "slow,fast"]);
});

test("a cell that hangs, is cancelled or ends the process says the state is gone, and the next one works", async (t) => {
  const { run } = await setup(t);
  await run("globalThis.kept = 1");
  await assert.rejects(run("while (true);", 300), /No result in 0.3 s. Values from earlier cells are gone/);
  assert.equal(await run("typeof kept"), "undefined");
  const cancel = new AbortController();
  const waiting = assert.rejects(run("await new Promise(() => {})", 20_000, cancel.signal), /Cancelled/);
  setImmediate(() => cancel.abort());
  await waiting;
  await assert.rejects(run("process.exit(1)"), /ended/);
  assert.equal(await run("1 + 1"), "2");
});

test("cells run under Node also when the program that starts them is not Node", async (t) => {
  const node = process.execPath;
  process.env.LEAD_NODE = node;
  process.execPath = "/usr/bin/false";
  t.after(() => {
    process.execPath = node;
    delete process.env.LEAD_NODE;
  });
  const { run } = await setup(t);
  assert.equal(await run("process.versions.node === '" + process.versions.node + "'"), "true");
});

test("a process that ended between two cells is replaced, and the next cell says so once", async (t) => {
  const { run } = await setup(t);
  const pid = Number(await run("globalThis.kept = 1; setImmediate(() => { throw new Error('left behind'); }); process.pid"));
  await t.waitFor(() => assert.match(stateOf(pid), /^(Z|$)/), { timeout: 10_000 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(await run("typeof kept"), /ended after the last cell.*\nundefined$/);
  assert.equal(await run("1 + 1"), "2");
});

test("a stopped cell takes its shell commands with it", async (t) => {
  const { dir, run } = await setup(t);
  await assert.rejects(run("await sh('echo $$ > pid; sleep 60; echo late > late')", 1_500), /No result/);
  const pid = Number(await readFile(join(dir, "pid"), "utf8"));
  await t.waitFor(() => assert.match(stateOf(pid), /^(Z|$)/), { timeout: 10_000 });
});

test("a huge value is cut and says so", async (t) => {
  const { run } = await setup(t);
  const text = await run("'x'.repeat(3_000_000)");
  assert.ok(text.length < 51_000);
  assert.match(text, /\[cut: 3000000 characters/);
});
