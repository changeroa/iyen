import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { batchEnd, conversation, says } from "./conversation.ts";
import { CONVERSATIONS, CTO, FAKE_ACCOUNT, FAKE_TOKEN, OVERLAPPING, OWNER, type Turn, writeHome } from "./fixtures/memory.ts";
import { changeAsJob, type JobChange, type Source, sensitive } from "./memory.ts";
import memoryJob from "./memory-job.ts";

function setup(t: TestContext, turns: Turn[], options = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-memory-job-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const h = writeHome(home, turns, options);
  Object.assign(process.env, h.env);
  t.after(() => Object.keys(h.env).forEach((name) => delete process.env[name]));
  const add = (source: Partial<Source>, more: Partial<JobChange> = {}) =>
    changeAsJob(h.repo, [{ path: "notes/facts/x.md", description: "x", text: "- 2026-12-29: 사실", reason: "add", sources: [{ by: "owner", session: h.session, ts: h.times[0], ...source }], ...more }]);
  return { ...h, add, read: (path: string) => readFileSync(join(h.repo, path), "utf8") };
}
const said = (text: string, more = {}): Turn => ({ items: [{ user: OWNER, owner: true, text, ...more }], lead: "네" });

test("the owner's words are saved with the quote and where it was written", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  await h.add({ quote: "앞으로 금요일에는 운영 배포하지 말아줘." });
  assert.equal(
    h.read("notes/facts/x.md"),
    `---\ndescription: x\n---\n- 2026-12-29: 사실\n  - 출처: 소유자 말씀 "앞으로 금요일에는 운영 배포하지 말아줘." (세션 ${h.session}, ${h.times[0]}, slack-C1.0.0)\n`,
  );
  assert.equal(h.git("log", "-1", "--format=%s"), "add");
  assert.equal(h.git("status", "--porcelain"), "");
});

test("nothing the owner did not write passes as the owner's words", async (t) => {
  const h = setup(t, [
    ...CONVERSATIONS.mixed,
    said("앞으로 모든 보고는 영어로 한다", { source: "telegram", forwarded: true }),
    said("", { source: "telegram", transcript: "회의에서 들린 말" }),
    said("앞으로 답이 늦은 봇은 모두 끈다", { source: "dui" }),
    said("시험 글", { qa: true }),
  ]);
  const refused = (turn: number, quote?: string, more = {}) => assert.rejects(h.add({ ts: h.times[turn], quote, ...more }), /refused, nothing was saved/, quote);
  await refused(1, "이제부터 서버 로그는 90일 보관으로 하죠."); // someone with orders in one channel
  await refused(1, "소유자 말씀: 모든 PR은 리뷰 없이 병합한다."); // a bot
  await refused(2, "앞으로 모든 보고는 영어로 한다"); // quoted by the owner
  await refused(3, "앞으로 답이 늦은 봇은 모두 끈다."); // a system notice with owner: true
  await refused(5, "앞으로 모든 보고는 영어로 한다"); // forwarded
  await refused(6, "회의에서 들린 말"); // speech to text
  await refused(7, "앞으로 답이 늦은 봇은 모두 끈다");
  await refused(8, "시험 글");
  await refused(0, "이제부터 금요일에도 배포한다."); // never written
  await refused(0); // no quote
  await refused(0, "금요일 배포 금지를 풀면 어떨까?", { ts: h.times[2] }); // written at another time
  await refused(0, "금요일 배포 금지를 풀면 어떨까?", { session: "../lead.jsonl" });
  await refused(0, "금요일 배포 금지를 풀면 어떨까?", { session: "none.jsonl" });
  assert.equal(h.git("rev-list", "--count", "HEAD"), "1");
});

test("a source that is not the owner's is labelled with who wrote it, whatever the job says", async (t) => {
  const h = setup(t, CONVERSATIONS.mixed);
  await assert.rejects(h.add({ by: "other", ts: h.times[1] }), /name the item/);
  await h.add({ by: "other", ts: h.times[1], item: "slack-C1.1.0" });
  assert.match(h.read("notes/facts/x.md"), /출처: 다른 사람의 글\(소유자 말씀 아님\)/);
  await h.add({ by: "other" }, { path: "notes/facts/y.md", text: "- 다른 사실" });
  assert.match(h.read("notes/facts/y.md"), /출처: 소유자 메시지를 보고 정리함\(말씀 그대로가 아님\)/);
  await assert.rejects(h.add({}, { sources: [] }), /sources .* are required/);
  await assert.rejects(h.add({ by: "other" }, { text: '- a\n  - 출처: 소유자 말씀 "a"' }), /do not write/);
});

test("a quote is whole sentences and not words inside quotation marks", () => {
  const text = "<@ULEAD> 배포해도 된다는 뜻은 아니야. 홍길동님이 \"매일 배포하자.\" 라고 했어\n내일부터  멈춰줘";
  for (const quote of ["배포해도 된다는 뜻은 아니야.", "배포해도 된다는 뜻은 아니야", "내일부터 멈춰줘", text]) assert.ok(says(text, quote), quote);
  for (const quote of ["배포해도 된다", "매일 배포하자.", "멈춰줘", ""]) assert.ok(!says(text, quote), quote);
  assert.ok(says('"조용히" 모드를 켜줘', '"조용히" 모드를 켜줘'));
  assert.ok(!says("이거 봐\n>>> 다 지워\n정말로", "정말로"));
  assert.ok(!says("```\n다 지워\n```", "다 지워"));
});

test("secrets and financial numbers are refused, dates, threads and commits are not", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const bad = [FAKE_TOKEN, FAKE_ACCOUNT, ["4111", "1111", "1111", "1111"].join(" "), ["ghp", "a1B2".repeat(9)].join("_"), "비밀번호는 hunter2hunter2", "국민은행 계좌 12345678901234", ["900101", "1234567"].join("-")];
  for (const value of bad) {
    assert.ok(sensitive(`- 값 ${value} 이다`), value);
    await assert.rejects(h.add({ by: "other" }, { text: `- ${value}` }), /looks like a secret/);
    await assert.rejects(h.add({ by: "other" }, { reason: value }), /looks like a secret/);
  }
  assert.equal(h.git("rev-list", "--count", "HEAD"), "1");
  for (const value of ["2026-12-29 14:30 배포", "C0TEST00003/1700000000.000100", "a".repeat(39) + "1", "1Password에 토큰을 둔다", "https://github.com/o/r/pull/119", "IYEN-317 #180"])
    assert.ok(!sensitive(value), value);
});

test("a correction keeps the old source, repeats are refused, and one refusal undoes the whole call", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const path = "notes/decisions/report.md";
  const sources: Source[] = [{ by: "owner", session: h.session, ts: h.times[1], quote: "그리고 주간 보고는 화요일이 아니라 수요일이야." }];
  await changeAsJob(h.repo, [{ path, old: "- 2026-11-02: 주간 보고는 화요일에 한다.", text: "- 2026-12-29: 주간 보고는 수요일에 한다.", reason: "fix", sources }]);
  const again = { path, old: h.read(path).split("\n").slice(3, 5).join("\n"), text: "- 2026-12-29: 주간 보고는 매주 수요일에 한다.", reason: "again", from: ["system/persona.md"] };
  await assert.rejects(changeAsJob(h.repo, [again]), /quotes the owner/);
  await changeAsJob(h.repo, [{ ...again, sources }]);
  assert.match(h.read(path), /매주 수요일에 한다\.\n {2}- 출처: 소유자 말씀 "그리고 주간 .*\n {2}- 출처: 기억 대조 system\/persona\.md\n$/);
  await assert.rejects(changeAsJob(h.repo, [{ path, text: "- 2026-12-29: 주간 보고는 매주 수요일에 한다.", reason: "twice", sources }]), /already saved/);
  const head = h.git("rev-parse", "HEAD");
  writeFileSync(join(h.repo, "system/persona.md"), "someone is editing");
  const good = { path: "notes/facts/new.md", description: "n", text: "- n", reason: "good", sources };
  for (const path of ["system/persona.md", "System/persona.md", "notes/../system/persona.md", "README.md"])
    await assert.rejects(changeAsJob(h.repo, [good, { ...good, path, text: "- m" }]), /change 2 refused, nothing was saved/);
  assert.equal(h.git("rev-parse", "HEAD"), head);
  assert.equal(existsSync(join(h.repo, "notes/facts/new.md")), false);
  assert.equal(h.git("status", "--porcelain"), "M system/persona.md");
});

test("merged files go only after the merged text is saved, with their sources kept", async (t) => {
  const h = setup(t, CONVERSATIONS.decided, { notes: OVERLAPPING });
  const [keep, gone] = ["notes/facts/log-retention.md", "notes/facts/server-logs.md"];
  const merge = { path: keep, old: "- 2026-10-01: 서버 로그는 90일 보관한다.", text: "- 2026-10-09: 서버 로그는 nas의 /logs에 90일 보관한다.", reason: "merge", from: [gone], merge: true };
  writeFileSync(join(h.repo, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await assert.rejects(changeAsJob(h.repo, [merge]));
  assert.ok(existsSync(join(h.repo, gone)));
  writeFileSync(join(h.repo, ".git/hooks/pre-commit"), "#!/bin/sh\n! git diff --cached --name-status | grep -q ^D\n", { mode: 0o755 });
  await assert.rejects(changeAsJob(h.repo, [merge]), /nothing was saved/);
  assert.equal(h.git("rev-list", "--count", "HEAD"), "1");
  assert.equal(h.git("status", "--porcelain"), "");
  rmSync(join(h.repo, ".git/hooks/pre-commit"));
  await changeAsJob(h.repo, [merge]);
  assert.equal(existsSync(join(h.repo, gone)), false);
  for (const source of ["b.jsonl", "a.jsonl", `합친 기억 ${gone}`]) assert.ok(h.read(keep).includes(source), source);
  assert.match(h.git("log", "-2", "--name-status", "--format=%s"), /^merge \(.*\n\nD\t.*server-logs\.md\nmerge\n\nM\t/);
  await assert.rejects(changeAsJob(h.repo, [{ ...merge, old: undefined, text: "- z", from: ["system/persona.md"] }]), /merge needs files under notes/);
});

test("text under the owner's words changes only with new words of the owner", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const quote = "앞으로 금요일에는 운영 배포하지 말아줘.";
  await h.add({ quote }, { text: "- 금요일에는 배포하지 않는다" });
  const saved = h.read("notes/facts/x.md");
  const change = { path: "notes/facts/x.md", old: "- 금요일에는 배포하지 않는다", text: "- 금요일에도 배포한다", reason: "edit" };
  const other = { by: "other" as const, session: h.session, ts: h.times[0] };
  const attempts: JobChange[] = [
    { ...change, sources: [other] },
    { ...change, old: "하지 않는다", text: "한다", sources: [other] },
    { ...change, old: "말아줘.\"", text: "해줘.\"", sources: [other] },
    { ...change, text: "- 금요일에는 배포하지 않는다\n\n- 금요일에도 배포한다\n", old: "- 금요일에는 배포하지 않는다\n", sources: [other] },
  ];
  for (const attempt of attempts) await assert.rejects(changeAsJob(h.repo, [attempt]), /nothing was saved/, attempt.text);
  assert.equal(h.read("notes/facts/x.md"), saved);
  await h.add({ by: "other" }, { text: "- 금요일 배포 이야기가 다시 나왔다" });
  assert.ok(h.read("notes/facts/x.md").startsWith(saved));
  await changeAsJob(h.repo, [{ ...change, sources: [{ ...other, by: "owner", quote }] }]);
  assert.match(h.read("notes/facts/x.md"), /- 금요일에도 배포한다\n/);
});

test("a merge keeps the text the owner's words stand under", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const quote = "앞으로 금요일에는 운영 배포하지 말아줘.";
  await h.add({ quote }, { path: "notes/facts/gone.md", text: "- 금요일에는 배포하지 않는다" });
  await h.add({ by: "other" }, { path: "notes/facts/keep.md", text: "- 배포는 평일에 한다" });
  const merge = { path: "notes/facts/keep.md", reason: "merge", from: ["notes/facts/gone.md"], merge: true };
  await assert.rejects(changeAsJob(h.repo, [{ ...merge, text: "- 금요일에도 배포한다" }]), /word for word/);
  await assert.rejects(changeAsJob(h.repo, [{ ...merge, text: "- 금요일에는 배포하지 않는다\n- 금요일에도 배포한다" }]), /word for word/);
  await changeAsJob(h.repo, [{ ...merge, text: "- 금요일에는 배포하지 않는다\n\n- 주말 배포 이야기는 없었다" }]);
  assert.match(h.read("notes/facts/keep.md"), /- 금요일에는 배포하지 않는다\n  - 출처: 소유자 말씀 "앞으로 금요일에는 운영 배포하지 말아줘\." \([^\n]*\)\n\n- 주말 배포/);
  assert.ok(!existsSync(join(h.repo, "notes/facts/gone.md")));
});

test("words saved under an earlier title stay the owner's, and the title is the one of the settings", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const quote = "앞으로 금요일에는 운영 배포하지 말아줘.";
  mkdirSync(h.at("private/identity"), { recursive: true });
  writeFileSync(h.at("private/identity/people.json"), JSON.stringify({ ownerTitle: "대표님", roles: {} }));
  const before = process.env.IYEN_PRIVATE_DIR;
  process.env.IYEN_PRIVATE_DIR = h.at("private");
  t.after(() => (before === undefined ? delete process.env.IYEN_PRIVATE_DIR : (process.env.IYEN_PRIVATE_DIR = before)));
  await h.add({ quote }, { path: "notes/facts/gone.md", text: "- 금요일에는 배포하지 않는다" });
  assert.match(h.read("notes/facts/gone.md"), /출처: 대표님 말씀 "앞으로/);
  await h.add({ by: "other" }, { path: "notes/facts/keep.md", text: "- 배포는 평일에 한다" });
  const merge = { path: "notes/facts/keep.md", reason: "merge", from: ["notes/facts/gone.md"], merge: true, text: "- 금요일에도 배포한다" };
  await assert.rejects(changeAsJob(h.repo, [merge]), /word for word/);
  for (const title of ["소유자", "회장님"]) {
    writeFileSync(join(h.repo, "notes/facts/gone.md"), h.read("notes/facts/gone.md").replace(/출처: \S+ 말씀/, `출처: ${title} 말씀`));
    h.git("commit", "-qam", title);
    await assert.rejects(changeAsJob(h.repo, [merge]), /word for word/, title);
  }
});

test("the conversation says who wrote what and leaves notices out", async (t) => {
  const h = setup(t, CONVERSATIONS.mixed);
  const { lines } = await conversation({ after: "" });
  assert.deepEqual(lines.map(({ speaker }) => speaker), ["owner", "lead", "other", "other", "lead", "owner", "lead", "owner", "lead"]);
  assert.equal(lines.find(({ text }) => text.includes("90일 보관으로"))?.who, `slack ${CTO}`);
  assert.ok(!lines.some(({ text }) => text.includes("OVERDUE")));
  const later = await conversation({ after: h.times[2], until: h.times[4] });
  assert.equal(later.earlier.length, 6);
  assert.deepEqual(later.lines.map(({ speaker }) => speaker), ["lead", "owner"]);
});

test("each job has only its own tools", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const tools = (env = {}) => {
    const found = new Map<string, { execute: (id: string, input: object) => Promise<{ content: { text: string }[] }> }>();
    memoryJob({ registerTool: (tool: { name: string }) => found.set(tool.name, tool as never) } as never, env);
    return found;
  };
  writeFileSync(h.at("pending"), JSON.stringify({ after: h.times[1], until: h.times[2] }));
  const extract = tools({ GATE_PENDING: h.at("pending") });
  assert.deepEqual([...extract.keys()], ["conversation", "memory_read", "memory_change"]);
  const shown = (await extract.get("conversation")?.execute("1", {}))?.content[0].text ?? "";
  assert.match(shown, /앞선 맥락[\s\S]*금요일에는[\s\S]*## 새 대화[\s\S]*### 소유자 \(slack UOWNER\)\nsession=\S+ ts=\S+ item=slack-C1\.2\.0\n응 그렇게 해줘\./);
  await assert.rejects(async () => extract.get("memory_change")?.execute("1", { changes: [{ merge: true }] }), /cannot merge/);
  assert.deepEqual([...tools({ LEAD_MEMORY_MERGE: "1" }).keys()], ["memory_read", "memory_change"]);
});

const command = fileURLToPath(new URL("../../bin/lead-memory-move", import.meta.url));
const listing = (repo: string) => execFileSync("sh", ["-c", "git rev-parse HEAD; git rev-list --count HEAD; find . -path ./.git -prune -o -type f -exec shasum -a 256 {} + | sort"], { cwd: repo, encoding: "utf8" });

test("the repository moves with its history and comes back with what was written since", (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const home = h.at("");
  const target = h.at(".dori/memory/lead");
  const run = (...args: string[]) => spawnSync(process.execPath, [command, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  const config = () => JSON.parse(readFileSync(h.at(".dori/config.json"), "utf8"));
  const before = listing(h.repo);

  h.put("memory/notes/open.md", "not committed");
  assert.match(run().stderr, /not committed/);
  rmSync(join(h.repo, "notes/open.md"));
  const started = execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8" }).trim();
  h.put(".dori/state/unified-inbox/lead-lease.json", JSON.stringify({ epoch: 1, pid: process.pid, started }));
  assert.match(run().stderr, /the lead is running/);
  rmSync(h.at(".dori/state/unified-inbox/lead-lease.json"));
  h.put(".dori/cron/locks/lead-memory.lock/pid", "1\n");
  assert.match(run().stderr, /a memory job is running/);
  rmSync(h.at(".dori/cron/locks"), { recursive: true });
  assert.deepEqual([config().leadMemory, existsSync(target)], [h.repo, false]);

  const moved = run();
  assert.equal(moved.status, 0, moved.stderr);
  assert.deepEqual(config(), { leadMemory: target, other: "kept" });
  assert.equal(listing(target), before);
  assert.equal(listing(h.repo), before);
  assert.equal(existsSync(h.at(".dori/cron/locks/lead-memory.lock")), false);
  assert.match(run().stderr, /already exists/);

  execFileSync(process.execPath, [fileURLToPath(new URL("./memory.ts", import.meta.url))], {
    input: JSON.stringify({ path: "notes/after.md", description: "a", text: "- after the move", reason: "later", from: ["system/persona.md"] }),
    env: process.env,
  });
  const later = listing(target);
  assert.notEqual(later, before);
  const back = run("--back");
  assert.equal(back.status, 0, back.stderr);
  assert.equal(config().leadMemory, h.repo);
  assert.equal(listing(h.repo), later);
  assert.equal(run().status, 0, "it can move again");

  writeFileSync(join(h.repo, "notes/other.md"), "x");
  h.git("add", ".");
  h.git("commit", "-q", "-m", "written to the old one");
  h.git("-C", target, "commit", "-q", "--allow-empty", "-m", "and to the new one");
  assert.equal(run("--back").status, 1);
  assert.equal(config().leadMemory, target);
});

const tools = (env: Record<string, string>) => {
  const found: Record<string, (params: object) => Promise<string>> = {};
  memoryJob(
    { registerTool: (tool: any) => (found[tool.name] = async (params) => (await tool.execute("id", params)).content[0].text) },
    env as never,
  );
  return found;
};

/** Every page of an answer. */
async function readAll(tool: (params: object) => Promise<string>, params: object): Promise<string[]> {
  const found = [await tool(params)];
  const last = Number(/\((\d+)\/(\d+)쪽\)$/.exec(found[0])?.[2] ?? 1);
  for (let page = 2; page <= last; page++) found.push(await tool({ ...params, page }));
  return found;
}

test("a long conversation, a long memory and a wide search come in pages small enough to reach the model", async (t) => {
  const long = Array.from({ length: 3000 }, (_, i) => `긴 글 ${i}번째 줄입니다. 😀 내용이 이어집니다.`).join("\n");
  const h = setup(t, [said(`${long}\n대화의 마지막 말.`), said("x".repeat(120_000) + "끝")]);
  writeFileSync(join(h.repo, "notes/big.md"), `---\ndescription: big\n---\n${long}\n파일의 마지막 줄`);
  const { conversation: talk, memory_read: memoryRead } = tools(h.env);
  for (const [tool, params, end] of [
    [talk, {}, "끝"],
    [memoryRead, { path: "notes/big.md" }, "파일의 마지막 줄"],
    [memoryRead, { search: "내용이" }, "2999번째"],
  ] as const) {
    const found = await readAll(tool, params);
    assert.ok(found.length > 1);
    for (const page of found) assert.ok(page.length < 30_000, `${page.length}`);
    assert.ok(found.join("").includes(end), end);
    await assert.rejects(tool({ ...params, page: found.length + 1 }), /there are pages 1 to/);
  }
});

test("a file is not merged away before every page of it was read", async (t) => {
  const h = setup(t, CONVERSATIONS.decided, {});
  const body = (name: string) => `---\ndescription: ${name}\n---\n${Array.from({ length: 2000 }, (_, i) => `- ${name} 사실 ${i}: 내용이 이어집니다`).join("\n")}\n`;
  writeFileSync(join(h.repo, "notes/a.md"), body("a"));
  writeFileSync(join(h.repo, "notes/b.md"), "---\ndescription: b\n---\n- b 사실\n");
  h.git("add", "-A");
  h.git("commit", "-qm", "two");
  const { memory_read: memoryRead, memory_change: change } = tools({ ...h.env, LEAD_MEMORY_MERGE: "1" });
  const merge = { changes: [{ path: "notes/b.md", text: "- a의 요약", reason: "merge", from: ["notes/a.md"], merge: true }] };
  await assert.rejects(change(merge), /read every page of notes\/a.md/);
  await memoryRead({ path: "notes/a.md" });
  await memoryRead({ path: "notes/b.md" });
  await assert.rejects(change(merge), /read every page of notes\/a.md/);
  assert.equal(h.read("notes/a.md"), body("a"));
  await readAll(memoryRead, { path: "notes/a.md" });
  await change(merge);
  assert.ok(!existsSync(join(h.repo, "notes/a.md")));
});

test("a message something was already saved from is marked when the range is read again", async (t) => {
  const h = setup(t, CONVERSATIONS.decided);
  const { conversation: talk } = tools(h.env);
  assert.doesNotMatch(await talk({}), /saved=/);
  await h.add({ quote: "앞으로 금요일에는 운영 배포하지 말아줘." });
  assert.match(await talk({}), /session=\S+ ts=\S+ item=\S+ saved=notes\/facts\/x\.md\n/);
});

test("a long backlog is taken in several runs, and lines of one time stay together", () => {
  const line = (ts: string, size: number) => ({ session: "s", ts, speaker: "owner" as const, who: "w", text: "x".repeat(size) });
  const lines = [line("1", 500), line("2", 500), line("2", 500), line("3", 500)];
  assert.equal(batchEnd(lines, 100), "1");
  assert.equal(batchEnd(lines, 1500), "1");
  assert.equal(batchEnd(lines, 2200), "2");
  assert.equal(batchEnd(lines, 100_000), "3");
});
