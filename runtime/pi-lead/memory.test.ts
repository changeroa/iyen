import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { changeMemory, memorySection, passages, readNotes, recall } from "./memory.ts";

const note = (description: string, body: string, more = "") => `---\ndescription: ${description}\n${more}---\n${body}\n`;

async function setup(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), "pi-memory-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  for (const [path, text] of Object.entries({
    "system/persona.md": note("who", "calm voice"),
    "notes/deploy.md": note("how to deploy", "배포는 금요일에 하지 않는다. release train"),
    "notes/lunch.md": note("lunch", "점심은 국수를 좋아한다"),
    "notes/old.md": note("over", "expired body", "expires: 2020-01-01\n"),
    "notes/fixed.md": note("fixed", "do not touch", "read_only: true\n"),
  })) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  git("add", ".");
  git("commit", "-q", "-m", "start");
  return { repo, git, read: (path: string) => readFile(join(repo, path), "utf8") };
}

test("the start prompt holds system memory in full and only names the rest", async (t) => {
  const { repo } = await setup(t);
  const section = memorySection(repo);
  assert.match(section, /calm voice/);
  assert.match(section, /- notes\/deploy\.md: how to deploy/);
  assert.doesNotMatch(section, /release train|notes\/old\.md/);
});

test("a write, an edit and a delete are one commit each and leave other changes alone", async (t) => {
  const { repo, git, read } = await setup(t);
  await writeFile(join(repo, "notes/lunch.md"), note("lunch", "someone else is editing"));
  const path = "people/재영/card.md";
  await changeMemory(repo, { path, text: note("card", "likes $& tea"), reason: "add" });
  await changeMemory(repo, { path, old: "tea", text: "$& coffee", reason: "edit" });
  assert.match(await read(path), /likes \$& \$& coffee/);
  await changeMemory(repo, { path, reason: "remove" });
  assert.equal(existsSync(join(repo, path)), false);
  assert.equal(git("log", "-3", "--format=%s"), "remove\nedit\nadd");
  assert.equal(git("status", "--short"), "M notes/lunch.md");
});

test("a refused change leaves the file and the history as they were", async (t) => {
  const { repo, git, read } = await setup(t);
  const before = await read("notes/deploy.md");
  for (const change of [
    { path: "../outside.md", text: note("x", "x") },
    { path: ".git/x.md", text: note("x", "x") },
    { path: "notes/deploy.md", text: "no front matter" },
    { path: "notes/deploy.md", old: "없는 글", text: "x" },
    { path: "notes/fixed.md", text: note("x", "x") },
    { path: "notes/missing.md" },
  ])
    await assert.rejects(changeMemory(repo, { ...change, reason: "bad" }));
  await writeFile(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n");
  await chmod(join(repo, ".git/hooks/pre-commit"), 0o755);
  await assert.rejects(changeMemory(repo, { path: "notes/deploy.md", text: note("x", "x"), reason: "hook" }));
  assert.equal(await read("notes/deploy.md"), before);
  assert.equal(git("status", "--short"), "");
  assert.equal(git("log", "-1", "--format=%s"), "start");
});

test("two changes at once are both committed", async (t) => {
  const { repo, git } = await setup(t);
  await Promise.all(
    ["a", "b"].map((name) => changeMemory(repo, { path: `notes/${name}.md`, text: note(name, name), reason: name })),
  );
  assert.deepEqual(git("log", "-2", "--format=%s").split("\n").sort(), ["a", "b"]);
});

test("a shadow lead cannot change memory", async (t) => {
  const { repo, git } = await setup(t);
  process.env.DORI_LEAD_MODE = "shadow";
  t.after(() => delete process.env.DORI_LEAD_MODE);
  await assert.rejects(changeMemory(repo, { path: "notes/a.md", text: note("a", "a"), reason: "a" }), /read_only/);
  assert.equal(git("status", "--short"), "");
});

test("a message brings up the note it is about, and small talk brings up none", async (t) => {
  const { repo } = await setup(t);
  const paths = (message: string) => recall(message, readNotes(repo)).map(({ path }) => path);
  assert.deepEqual(paths("금요일에 배포해도 돼?"), ["notes/deploy.md"]);
  assert.deepEqual(paths("안녕"), []);
});

test("the command used by scheduled tidying commits a change from its input", async (t) => {
  const { repo, git, read } = await setup(t);
  const config = join(repo, ".git/config.json");
  await writeFile(config, JSON.stringify({ leadMemory: repo }));
  const input = JSON.stringify({ path: "notes/new.md", description: "new", text: "- fact", reason: "tidy", from: ["notes/deploy.md"] });
  const command = fileURLToPath(new URL("./memory.ts", import.meta.url));
  execFileSync(process.execPath, [command], { input, env: { ...process.env, DORI_CONFIG: config }, stdio: "pipe" });
  assert.match(await read("notes/new.md"), /fact/);
  assert.equal(git("log", "-1", "--format=%s"), "tidy");
});

test("from a long log the entry that matters is recalled, however far down it is", async (t) => {
  const { repo } = await setup(t);
  const log = Array.from({ length: 300 }, (_, i) => `- day ${i}: routine deploy of service ${i}`);
  log[250] = "- day 250: hook latency test failed at p95 11.52 ms, passed on a rerun";
  await writeFile(join(repo, "notes/log.md"), note("work log", log.join("\n")));
  const found = recall("unit failed: hook latency p95 13.44 ms, passed on a rerun", readNotes(repo).flatMap(passages));
  assert.match(found[0].text, /^- day 250/);
  assert.ok(found.reduce((sum, { text }) => sum + text.length, 0) <= 4_500);
});

test("an entry is recalled once however often it is logged, and also from the far end of a long line", async (t) => {
  const { repo } = await setup(t);
  const repeated = "- hook latency test failed again";
  await writeFile(join(repo, "notes/log.md"), note("work log", [repeated, repeated, `- ${"filler ".repeat(400)}checkout payment outage`].join("\n")));
  const found = (message: string) => recall(message, readNotes(repo).flatMap(passages)).map(({ text }) => text);
  assert.deepEqual(found("hook latency failed"), [repeated]);
  assert.match(found("payment outage at checkout")[0], /checkout payment outage$/);
});

test("entries on the same ticket, pull request or thread come first, and at most three", async (t) => {
  const { repo } = await setup(t);
  const log = [
    "- deploy release train friday deploy release train",
    ...[1, 2, 3, 4].map((n) => `- IYEN-137 step ${n}`),
    "- IYEN-1370 deploy release train friday",
    "- merged https://github.com/o/r/pull/119 yesterday",
    "- promised an answer in C0CGG4QJL92/1797842075.747429",
  ];
  await writeFile(join(repo, "notes/log.md"), note("work log", [...log, "- filler ".repeat(200)].join("\n")));
  const found = (message: string) => recall(message, readNotes(repo).flatMap(passages)).map(({ text }) => text);
  const ticket = found("IYEN-137 deploy release train friday");
  assert.equal(ticket.length, 3);
  assert.ok(ticket.every((text) => text.startsWith("- IYEN-137 step")));
  assert.deepEqual(found("PR #119 deploy release train"), [log[6]]);
  assert.deepEqual(found("ㅇㅇ\n1797842075.747429"), [log[7]]);
  assert.deepEqual(found("https://x.slack.com/archives/C0CGG4QJL92/p1797842075747429"), [log[7]]);
});
