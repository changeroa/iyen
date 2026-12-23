import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, list } from "../inbox.mjs";
import { JobStore, type Job } from "./jobs.ts";

type Item = { eventId: string; text: string; class: string };

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-jobs-"));
  const store = new JobStore(dir);
  await store.list();
  t.after(async () => {
    for (const { id } of await store.list()) await store.cancel(id);
    await rm(dir, { recursive: true, force: true });
  });
  const items = (): Item[] => list(dir);
  /** Resolves on the directory change that makes `ready` true. */
  const until = async (folder: string, ready: () => boolean | Promise<boolean>) => {
    const signal = AbortSignal.timeout(20_000);
    await new Promise<void>((resolve, reject) => {
      const check = async () => {
        if (await ready()) {
          watcher.close();
          resolve();
        }
      };
      const watcher = watch(folder, () => void check().catch(reject));
      signal.addEventListener("abort", () => {
        watcher.close();
        reject(new Error("timed out"));
      });
      void check().catch(reject);
    });
  };
  return {
    dir,
    store,
    items,
    start: (command: string, more: object = {}) => store.start({ command, cwd: dir, note: "note", ...more }),
    settled: (id: string) => until(join(dir, "jobs"), async () => (await store.read(id))?.state === "done"),
    reported: (id: string) => until(dir, () => items().some((item) => item.eventId === id)),
    async killRunner({ pid }: Job) {
      process.kill(-(pid as number), "SIGKILL");
    },
  };
}

test("a finished command reports its exit code and last output once", async (t) => {
  const h = await setup(t);
  const job = await h.start("echo out; echo err >&2; exit 3");
  await h.settled(job.id);
  await h.store.sweep();
  const [item, ...rest] = h.items();
  assert.deepEqual(rest, []);
  assert.equal(item.eventId, `wake-${job.id}-1-end`);
  assert.equal(item.class, "needed");
  assert.match(item.text, /종료 코드 3/);
  assert.match(item.text, /out/);
  assert.match(item.text, /err/);
});

test("matching lines arrive while the command still runs", async (t) => {
  const h = await setup(t);
  const job = await h.start("echo READY; echo noise; read -r < <(sleep 60)", { filter: "^READY$" });
  await h.reported(`wake-${job.id}-1-1`);
  assert.match(h.items()[0].text, /READY$/);
  assert.equal((await h.store.read(job.id))?.state, "running");
});

test("a command whose runner was killed is reported lost once", async (t) => {
  const h = await setup(t);
  const job = await h.start("sleep 60");
  await h.killRunner(job);
  while ((await h.store.read(job.id))?.state === "running") await h.store.sweep();
  await h.store.sweep();
  assert.deepEqual(
    h.items().map((item) => item.eventId),
    [`wake-${job.id}-1-lost`],
  );
});

test("a persistent command starts again after its runner was killed", async (t) => {
  const h = await setup(t);
  const job = await h.start("sleep 60", { persistent: true });
  await h.killRunner(job);
  while ((await h.store.read(job.id))?.run === 1) await h.store.sweep();
  const again = await h.store.read(job.id);
  assert.equal(again?.run, 2);
  assert.notEqual(again?.pid, job.pid);
  assert.deepEqual(h.items(), []);
});

test("a cancelled command stops and stays silent", async (t) => {
  const h = await setup(t);
  const job = await h.start("sleep 60");
  assert.equal(await h.store.cancel(job.id), true);
  assert.equal(await h.store.cancel(job.id), false);
  await h.store.sweep();
  assert.deepEqual(h.items(), []);
});

test("a report repeated after a crash before the mark is refused by the inbox", async (t) => {
  const h = await setup(t);
  const job = await h.start("sleep 60");
  h.store.report(job, "end", "first");
  h.store.report(job, "end", "second");
  assert.deepEqual(
    h.items().map((item) => item.text.split("\n").at(-1)),
    ["first"],
  );
  assert.equal(enqueue({ source: "wake", id: `${job.id}-1-end`, text: "third" }, h.dir), false);
});

test("a command runs under Node also when the program that starts it is not Node", async (t) => {
  const node = process.execPath;
  process.env.LEAD_NODE = node;
  process.execPath = "/usr/bin/false";
  t.after(() => {
    process.execPath = node;
    delete process.env.LEAD_NODE;
  });
  const h = await setup(t);
  const job = await h.start("echo out");
  await h.settled(job.id);
  assert.match(h.items()[0].text, /종료 코드 0/);
});

test("a runner is known from its own record, and starts only while its job runs", async (t) => {
  const h = await setup(t);
  const job = await h.start("sleep 60");
  assert.equal((await h.store.begin(job.id, job.pid as number))?.pid, job.pid);
  await h.store.cancel(job.id);
  assert.equal(await h.store.begin(job.id, 1), null);
});

test("a restarted command keeps the PATH it was given", async (t) => {
  const h = await setup(t);
  const { PATH } = process.env;
  process.env.PATH = `/only/for/this/test:${PATH}`;
  t.after(() => (process.env.PATH = PATH));
  const job = await h.start("sleep 60", { persistent: true });
  process.env.PATH = PATH;
  await h.killRunner(job);
  while ((await h.store.read(job.id))?.run === 1) await h.store.sweep();
  assert.match((await h.store.read(job.id))?.path ?? "", /^\/only\/for\/this\/test:/);
  const { stdout } = spawnSync("ps", ["eww", "-o", "command=", "-p", String((await h.store.read(job.id))?.pid)], { encoding: "utf8" });
  assert.match(stdout, /PATH=\/only\/for\/this\/test:/);
});

test("a finished command and its log are removed after thirty days", async (t) => {
  const h = await setup(t);
  const job = await h.start("echo out");
  await h.settled(job.id);
  const day = 24 * 3_600_000;
  await h.store.sweep(Date.now() + 29 * day);
  assert.equal((await h.store.list()).length, 1);
  await h.store.sweep(Date.now() + 31 * day);
  assert.deepEqual([(await h.store.list()).length, existsSync(h.store.logPath(job.id))], [0, false]);
});
