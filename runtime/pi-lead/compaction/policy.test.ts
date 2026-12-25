import assert from "node:assert/strict";
import { test } from "node:test";
import { atRest, atTurnEnd, coldAt, DEFAULTS, linesFor, namedLimit, readConfig, saving } from "./policy.ts";

const M = 1_000_000;
const free = { behind: null, writing: false };

test("the stages start where the design puts them on a window of a million tokens", () => {
  const lines = linesFor(DEFAULTS, M, 60_000);
  assert.deepEqual(lines, { idle: 200_000, prepare: 500_000, swap: 800_000, wait: 830_000, force: 960_000, floorTooBig: false });
  const step = (tokens: number, now: { behind: number | null; writing: boolean } = free) => atTurnEnd(DEFAULTS, lines, { tokens, ...now });
  assert.deepEqual(step(499_999), { prepare: false, swap: "no" });
  assert.deepEqual(step(500_000), { prepare: true, swap: "no" });
  assert.deepEqual(step(600_000, { behind: null, writing: true }), { prepare: false, swap: "no" });
  assert.deepEqual(step(600_000, { behind: 99_999, writing: false }), { prepare: false, swap: "no" });
  assert.deepEqual(step(600_000, { behind: 100_000, writing: false }), { prepare: true, swap: "no" });
  assert.deepEqual(step(499_999, { behind: 300_000, writing: false }), { prepare: false, swap: "no" });
  // Here the finished one is swapped in: a new one would be stopped at once.
  assert.deepEqual(step(800_000, { behind: 100_000, writing: false }), { prepare: false, swap: "ready" });
  assert.deepEqual(step(800_000, { behind: null, writing: true }), { prepare: false, swap: "ready" });
  assert.deepEqual(step(830_000, { behind: null, writing: true }), { prepare: false, swap: "wait" });
  assert.deepEqual(step(960_000), { prepare: true, swap: "force" });
});

test("no stage starts below twice the floor, and none after the last line", () => {
  const high = linesFor(DEFAULTS, 200_000, 75_000);
  assert.deepEqual([high.idle, high.prepare, high.swap, high.floorTooBig], [150_000, 150_000, 160_000, false]);
  const over = linesFor(DEFAULTS, 200_000, 120_000);
  assert.deepEqual([over.prepare, over.swap, over.force, over.floorTooBig], [192_000, 192_000, 192_000, true]);
});

test("at rest a summary is made from 200,000 tokens, and again only after enough was added", () => {
  const lines = linesFor(DEFAULTS, M, 60_000);
  const rest = (tokens: number, added: number | null, writing = false) => atRest(DEFAULTS, lines, { tokens, added, writing });
  assert.deepEqual([rest(199_999, null), rest(200_000, null), rest(200_000, null, true)], [false, true, false]);
  assert.deepEqual([rest(400_000, 99_999), rest(400_000, 100_000)], [false, true]);
});

test("the cache is cold after the lifetime that the provider reports", () => {
  const margin = DEFAULTS.cacheMarginMs;
  assert.equal(coldAt(DEFAULTS, 0, [{ cacheRead: 9 }, { cacheWrite: 5, cacheWrite1h: 5 }]), 3_600_000 + margin);
  assert.equal(coldAt(DEFAULTS, 0, [{ cacheWrite: 5 }, { cacheWrite: 5, cacheWrite1h: 5 }]), 300_000 + margin);
  assert.equal(coldAt(DEFAULTS, 0, []), 3_600_000 + margin);
  assert.equal(coldAt({ ...DEFAULTS, cacheTtlMs: 7 }, 100, []), 107 + margin);
});

test("the provider's error names the real limit", () => {
  assert.equal(namedLimit("prompt is too long: 213462 tokens > 200000 maximum"), 200_000);
  assert.equal(namedLimit("prompt is too long: 1,000,001 tokens > 1,000,000 maximum"), M);
  assert.equal(namedLimit("You've hit your limit"), undefined);
  assert.equal(namedLimit(undefined), undefined);
});

test("saving is the share that goes away", () => {
  assert.equal(saving(100, 80), 0.2);
  assert.equal(saving(0, 80), 0);
});

test("a setting that makes no sense is refused by name", () => {
  assert.deepEqual(readConfig(true), DEFAULTS);
  assert.equal(readConfig({ swapAt: 0.7 }).swapAt, 0.7);
  assert.throws(() => readConfig({ swapat: 0.7 }), /swapat is unknown/);
  assert.throws(() => readConfig({ swapAt: "80%" }), /swapAt must be/);
  assert.throws(() => readConfig({ swapAt: 0.4 }), /prepareAt <= swapAt/);
  assert.throws(() => readConfig("on"), /true or an object/);
});
