import assert from "node:assert/strict";
import { test } from "node:test";
import { cutIndex, fingerprint, lastSwap, sizeAfter, viewOf, type BranchEntry, type Entry, type Message } from "./conversation.ts";
import type { LeadWork } from "./lead-work.ts";
import { changedFiles, compose, factsIn, fallback, missingFacts, missingSections, SECTIONS } from "./summary.ts";

const user = (text: string) => ({ role: "user", content: text }) as Message;
const says = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as Message;
const calls = (name: string, args: object) => ({ role: "assistant", content: [{ type: "toolCall", id: "c", name, arguments: args }] }) as Message;
const result = (text: string) => ({ role: "toolResult", toolCallId: "c", content: [{ type: "text", text }] }) as Message;
const entries = (...messages: Message[]): Entry[] => messages.map((message, i) => ({ sourceEntry: { type: "message", id: `e${i}`, message } as BranchEntry, messages: [message] }));
const view = (list: Entry[], scale = 1) => {
  const chars = viewOf(list, null, undefined, "m").tokens / 0.4;
  return viewOf(list, Math.round(chars * scale), undefined, "m");
};
const work = (request: string | null, tasks: { id: string; line: string }[] = []): LeadWork => ({ openTasks: () => tasks, ownerRequest: () => (request === null ? null : { text: request, source: "inbox x" }) });

test("the kept part is counted from the end and never starts with a tool result", () => {
  const list = entries(user("a".repeat(100)), calls("bash", { x: 1 }), result("b".repeat(100)), says("c".repeat(50)), user("d".repeat(50)));
  assert.equal(cutIndex(view(list), 60), 3);
  // 150 characters reach into the result. The next message that can stand alone starts the kept part.
  assert.equal(cutIndex(view(list), 150), 3);
  assert.equal(cutIndex(view(list), 10_000), null);
  const running = entries(user("a".repeat(100)), calls("bash", { x: 1 }), result("b".repeat(100)));
  assert.equal(cutIndex(view(running), 50), 1);
  // With nothing to keep, the last message that can stand alone stays: the summary needs one to stand before.
  assert.equal(cutIndex(view(list), 0), 4);
  assert.equal(cutIndex(view(running), 0), 1);
  assert.equal(cutIndex(view([]), 0), null);
});

test("sizes follow the provider's count, not a fixed number of characters", () => {
  const list = entries(user("가".repeat(1_000)), says("나".repeat(1_000)));
  assert.equal(view(list, 1).tokens, 2_000);
  assert.equal(sizeAfter(view(list, 1), 1, 100), 1_100);
  assert.equal(sizeAfter(view(list, 0.25), 1, 100), 275);
});

test("the fingerprint changes with an edited message and not with invisible entries", () => {
  const list = entries(user("a"), says("b"));
  const before = fingerprint(list);
  assert.equal(fingerprint([...list, { sourceEntry: { type: "custom", id: "x" } as BranchEntry, messages: [] }]), before);
  assert.notEqual(fingerprint([list[0], { ...list[1], messages: [says("B")] }]), before);
});

test("the last swap is judged by the first answer after it", () => {
  const swap = { type: "compaction", id: "k", tokensBefore: 300 } as BranchEntry;
  const answer = (totalTokens: number, stopReason = "stop") => ({ type: "message", id: "m", message: { ...says("x"), stopReason, usage: { totalTokens } } }) as unknown as BranchEntry;
  assert.equal(lastSwap([answer(5)]), null);
  assert.equal(lastSwap([swap])?.after, null);
  const last = lastSwap([answer(5), swap, answer(0, "error"), answer(250), answer(400)]);
  assert.deepEqual([last?.before, last?.after], [300, 250]);
});

test("the last request, open tasks that were talked about and changed files must be in the summary", () => {
  const messages = [user("0a1b2c3d 시작해"), calls("edit", { path: "/a.ts" }), calls("read", { path: "/b.ts" }), calls("write", { path: "/c.ts" })];
  const facts = factsIn(messages, work("이거 먼저 해", [{ id: "0a1b2c3d", line: "worklog 0a1b2c3d: 배포" }, { id: "99999999", line: "never mentioned" }]));
  assert.deepEqual(facts.map(({ kind, needle }) => [kind, needle]), [["request", "이거 먼저 해"], ["task", "0a1b2c3d"], ["file", "/c.ts"], ["file", "/a.ts"]]);
  assert.match(facts[1].original, /worklog 0a1b2c3d: 배포\n0a1b2c3d 시작해/);
  assert.deepEqual(changedFiles(messages), ["/c.ts", "/a.ts"]);
  assert.deepEqual(missingFacts('요청: "이거\n먼저 해", 0a1b2c3d, `/a.ts`', facts).map(({ needle }) => needle), ["/c.ts"]);
});

test("a request is found in a file that was read as JSON", () => {
  const [fact] = factsIn([], work('첫 줄\n둘째 "줄"'));
  assert.deepEqual(missingFacts(JSON.stringify({ text: '첫 줄\n둘째 "줄"' }), [fact]), []);
});

test("all seven sections are asked for", () => {
  const full = SECTIONS.map((name, i) => `## ${i + 1}. ${name}\n없음`).join("\n");
  assert.deepEqual(missingSections(full), []);
  assert.deepEqual(missingSections(full.replace("## 3. 제약", "제약")), ["제약"]);
});

test("the summary code writes has all sections, the words themselves, and the summary before it", () => {
  const before = { role: "compactionSummary", summary: "## 1. 사용자 요청\n예전 요청", tokensBefore: 1 } as Message;
  const text = fallback([before, user("새 요청"), says("하는 중")], 10_000);
  assert.deepEqual(missingSections(text), []);
  for (const words of ["예전 요청", "새 요청", "하는 중"]) assert.match(text, new RegExp(words));
  // It has to fit however much was said.
  assert.ok(fallback(Array.from({ length: 500 }, () => user("x".repeat(3_000))), 10_000).length < 10_000);
});

test("missing words and the open work stand behind the summary", () => {
  const text = compose("S", [{ kind: "file", needle: "/a", original: "/a" }], [], "/log.jsonl");
  assert.match(text, /^S\n\n## 요약에 빠져서 덧붙인 원문\n- 수정 중인 파일: \/a\n\n## 열린 작업[^\n]*\n- 없음\n\n.*\/log\.jsonl/);
  // The words kept after it may be steps ahead of its "다음 행동".
  assert.match(text, /\n\n이 뒤에 이어지는 원문이 요약보다 새것이다[^\n]*$/);
  assert.match(compose("S", [], [], undefined), /요약보다 새것이다[^\n]*$/);
});
