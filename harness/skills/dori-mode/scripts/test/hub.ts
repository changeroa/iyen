// A stand-in for the hub's `hc`: terminals come from terms.json, `exec` runs here, and `down` makes it unreachable.
// `hang` and `fail` hold words: a call with one of them never answers (a child keeps its output open), or is refused.
// The machine's home is `far home`. As hc 0.1.21 does, `--json exec` answers with the program's exit code and output in
// base64, stdout cut at 8 MB; `limit` holds the milliseconds that replace a call's own --timeout.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const program = (dir: string) => `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const dir = ${JSON.stringify(dir)};
const json = process.argv[2] === "--json";
const args = process.argv.slice(json ? 3 : 2);
appendFileSync(dir + "/hub-calls", JSON.stringify(args) + "\\n");
const fail = (kind, code) => { console.error(JSON.stringify({ error: { kind, message: kind } })); process.exit(code); };
if (existsSync(dir + "/down")) fail("unavailable", 5);
const hit = (name) => existsSync(dir + "/" + name) && readFileSync(dir + "/" + name, "utf8").split(" ").some((word) => args.includes(word));
if (hit("hang")) Bun.spawnSync(["sleep", "30"], { stdout: "inherit", stderr: "inherit" });
if (hit("fail")) fail("unavailable", 5);
const file = dir + "/terms.json";
const terms = JSON.parse(readFileSync(file, "utf8"));
const [verb, id] = args;
if (verb === "exec") {
  const argv = args.slice(args.indexOf("--") + 1);
  const out = json ? "pipe" : "inherit";
  const limit = existsSync(dir + "/limit") ? { timeout: Number(readFileSync(dir + "/limit", "utf8")) } : {};
  const env = { ...process.env, HOME: dir + "/far home" };
  const r = Bun.spawnSync(argv, { stdin: args.includes("-i") ? "inherit" : "ignore", stdout: out, stderr: out, env, ...limit });
  if (!json) process.exit(r.exitCode);
  const [stdout, stderr] = [r.stdout.subarray(0, 8 << 20), r.stderr.subarray(0, 1 << 20)];
  const truncated = stdout.length + stderr.length < r.stdout.length + r.stderr.length;
  const ended = { code: r.signalCode ? null : r.exitCode, signal: r.signalCode ? 15 : null, timed_out: !!r.exitedDueToTimeout };
  await Bun.write(Bun.stdout, JSON.stringify({ ...ended, truncated, stdout: stdout.toString("base64"), stderr: stderr.toString("base64") }));
  process.exit(0);
}
if (!terms[id]) fail("not_found", 3);
if (verb === "get") console.log(JSON.stringify({ address: id, pid: 1, foreground: { name: "pi", argv: ["pi"], pid: 1 }, status: { state: "idle", app: "pi" }, ...terms[id] }));
else if (verb === "send") { terms[id].status = { state: "working", app: "pi" }; writeFileSync(file, JSON.stringify(terms)); console.log(JSON.stringify({ turn: 1, started: true })); }
else if (verb === "read") console.log(JSON.stringify({ text: "" }));
else if (verb === "kill") { terms[id].state = "finished"; writeFileSync(file, JSON.stringify(terms)); console.log("{}"); }
else if (verb === "rm") { delete terms[id]; writeFileSync(file, JSON.stringify(terms)); console.log("{}"); }
else fail("usage", 2);
`;

export const fakeHub = (dir: string, ids: readonly string[]) => {
  const hc = join(dir, "hub-hc");
  const terms = join(dir, "terms.json");
  const calls = join(dir, "hub-calls");
  writeFileSync(hc, program(dir));
  chmodSync(hc, 0o755);
  const set = (all: Record<string, { state: string }>) => writeFileSync(terms, JSON.stringify(all));
  set(Object.fromEntries(ids.map((id) => [id, { state: "live" }])));
  const words = join(dir, "hang");
  const called = (word: string) =>
    (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [])
      .map((line) => JSON.parse(line) as string[])
      .filter((args) => args.includes(word));
  const read = () => JSON.parse(readFileSync(terms, "utf8")) as Record<string, { state: string }>;
  return {
    hc,
    terms: read,
    finish: (id: string) => set({ ...read(), [id]: { state: "finished" } }),
    remove: (id: string) => set(Object.fromEntries(Object.entries(read()).filter(([key]) => key !== id))),
    down: () => writeFileSync(join(dir, "down"), ""),
    up: () => {
      for (const name of ["down", "hang", "fail"]) rmSync(join(dir, name), { force: true });
    },
    hang: (...on: string[]) => writeFileSync(words, on.join(" ")),
    hangsOn: (argv: readonly string[]) =>
      existsSync(words) &&
      readFileSync(words, "utf8")
        .split(" ")
        .some((word) => argv.includes(word)),
    limit: (ms: number) => writeFileSync(join(dir, "limit"), String(ms)),
    fail: (...on: string[]) => writeFileSync(join(dir, "fail"), on.join(" ")),
    /** The calls with this word among their arguments. */
    calls: called,
    /** Returns once there is one. */
    asked: async (word: string) => {
      while (!called(word).length) await Bun.sleep(10);
    },
  };
};
