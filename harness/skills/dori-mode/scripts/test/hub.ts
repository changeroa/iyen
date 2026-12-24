// A stand-in for the hub's `hc`: terminals come from terms.json, `exec` runs here, and `down` makes it unreachable.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const program = (dir: string) => `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2).filter((a) => a !== "--json");
appendFileSync(dir + "/hub-calls", JSON.stringify(args) + "\\n");
const fail = (kind, code) => { console.error(JSON.stringify({ error: { kind, message: kind } })); process.exit(code); };
if (existsSync(dir + "/down")) fail("unavailable", 5);
const file = dir + "/terms.json";
const terms = JSON.parse(readFileSync(file, "utf8"));
const [verb, id] = args;
if (verb === "exec") {
  const argv = args.slice(args.indexOf("--") + 1);
  const r = Bun.spawnSync(argv, { stdin: args.includes("-i") ? "inherit" : "ignore", stdout: "inherit", stderr: "inherit" });
  process.exit(r.exitCode);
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
  const read = () => JSON.parse(readFileSync(terms, "utf8")) as Record<string, { state: string }>;
  return {
    hc,
    terms: read,
    finish: (id: string) => set({ ...read(), [id]: { state: "finished" } }),
    remove: (id: string) => set(Object.fromEntries(Object.entries(read()).filter(([key]) => key !== id))),
    down: () => writeFileSync(join(dir, "down"), ""),
    up: () => rmSync(join(dir, "down")),
    calls: (verb: string) =>
      (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [])
        .map((line) => JSON.parse(line) as string[])
        .filter(([first]) => first === verb),
  };
};
