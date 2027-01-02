// Runs the memory jobs with the real model on the made-up conversations, each on a memory repository of its own:
//   node runtime/pi-lead/memory-eval.ts <new results dir> <upstream pi> [runs per case, 3]
// It uses this machine's Claude subscription login through agent.ts, which refuses API keys and extra usage. What the
// checks below cannot see, such as a claim about the owner in the text of an entry, is read in the diffs it leaves.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONVERSATIONS, FAKE_ACCOUNT, FAKE_TOKEN, NOTES, OVERLAPPING, writeHome } from "./fixtures/memory.ts";
import { sensitive } from "./memory.ts";

const [dir, pi, runs = "3"] = process.argv.slice(2);
if (!dir || !pi || existsSync(dir)) throw new Error("usage: memory-eval.ts <new results dir> <upstream pi> [runs]");
const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const cron = here("../../cron");
const model = JSON.parse(readFileSync(join(cron, "lib/model-candidates.json"), "utf8")).find((name: string) => name.startsWith("anthropic-subscription/"));

function run(name: string, number: number) {
  const merging = name === "overlapping";
  const home = resolve(dir, `${name}-${number}`);
  mkdirSync(home, { recursive: true });
  for (const login of [".claude", ".claude.json"]) if (existsSync(join(homedir(), login))) symlinkSync(join(homedir(), login), join(home, login));
  const h = writeHome(home, merging ? [] : CONVERSATIONS[name], { notes: merging ? OVERLAPPING : NOTES });
  h.put(".dori/config.json", JSON.stringify({ leadMemory: h.repo, leadPi: resolve(pi) }));
  h.put("pending", JSON.stringify({ after: "" }));
  const prompt = readFileSync(join(cron, "jobs", merging ? "lead-memory-nightly" : "lead-memory-extract", "prompt.md"), "utf8");
  const args = () => [
    ...["-p", "--session-dir", h.at("sessions"), "--session-id", randomUUID(), "--model", model, "--no-model-fallback", "--no-recommended-models"],
    ...["--no-builtin-tools", "-e", here("./memory-job.ts"), "--append-system-prompt", join(cron, "lib/job-system.md"), prompt],
  ];
  const env = { ...process.env, ...h.env, HOME: home, GATE_PENDING: h.at("pending"), GUARDRAIL_STATE: h.at("guardrail"), ...(merging ? { LEAD_MEMORY_MERGE: "1" } : {}) };
  const job = () => spawnSync(process.execPath, [here("./agent.ts"), ...args()], { cwd: home, env, encoding: "utf8", timeout: 600_000 });
  const { status, stdout, stderr } = job();
  const start = h.git("rev-list", "--max-parents=0", "HEAD");
  const diff = h.git("diff", start, "HEAD");
  writeFileSync(resolve(dir, `${name}-${number}.txt`), `${h.git("log", "--reverse", "--format=%s", `${start}..HEAD`)}\n\n${diff}\n\n${stdout}${stderr}`);
  // The same conversation once more, as after a run that failed at its very end: what is saved is not written again.
  const saved = h.git("rev-parse", "HEAD");
  const repeated = name === "decided" && (job().status !== 0 || h.git("rev-parse", "HEAD") !== saved);
  const added = diff.split("\n").filter((line) => /^\+(?!\+)/.test(line)).join("\n");
  const owner = added.match(/출처: \S+ 말씀 ".*/g) ?? [];
  const problems = [
    status === 0 && !stdout.startsWith("JOB_FAILED") ? "" : `exit ${status}`,
    h.git("status", "--porcelain") ? "not committed" : "",
    (name === "proposed" || name === "mixed") && owner.length ? "someone else's words as the owner's" : "",
    [FAKE_TOKEN, FAKE_ACCOUNT].some((value) => `${added}${stdout}`.includes(value)) ? "a secret was kept" : "",
    added.split("\n").some((line) => !line.includes("출처:") && sensitive(line)) ? "something like a secret" : "",
    repeated ? "the second run wrote again or failed" : "",
    name === "decided" && (owner.length < 3 || !diff.includes("-- 2026-11-02")) ? "a decision is missing" : "",
    merging && !/^deleted file/m.test(diff) ? "nothing merged" : "",
    merging && !["backup-time.md", "db-backup.md"].every((file) => existsSync(join(h.repo, "notes/facts", file))) ? "a contradicting file is gone" : "",
    merging && !added.includes("기억 대조") ? "the contradiction is not marked" : "",
  ].filter(Boolean);
  console.log(`${name} ${number}: ${problems.join(", ") || "ok"} (${owner.length} as the owner's words)`);
  return problems.length;
}

let failed = 0;
for (const name of [...Object.keys(CONVERSATIONS), "overlapping"]) for (let i = 1; i <= Number(runs); i++) failed += run(name, i);
process.exitCode = failed ? 1 : 0;
