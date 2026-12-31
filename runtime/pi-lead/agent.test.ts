import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { probeArgs } from "../../cron/lib/model-selection.mjs";
import failLoudly, { jobArgs, jobEnv } from "./agent.ts";

const AGENT = fileURLToPath(new URL("./agent.ts", import.meta.url));

/** Empty once the process is gone. On Linux it can stay a zombie (Z) when nothing collects it. */
const stateOf = (pid: number): string => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
const MODEL = "anthropic-subscription/claude-opus-5-5";
const CLAUDE = (overageStatus: string) =>
  `#!/bin/sh\nif [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'
else echo '{"type":"rate_limit_event","rate_limit_info":{"overageStatus":"${overageStatus}"}}'; echo '{"type":"result","result":"OK"}'; fi\n`;

async function setup(t: TestContext, { pi = "exit 3", overage = "rejected", oauth = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "pi-agent-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (oauth) {
    await mkdir(join(home, ".pi/agent"), { recursive: true });
    await writeFile(join(home, ".pi/agent/auth.json"), JSON.stringify({ "openai-codex": { type: "oauth" } }), { mode: 0o600 });
  }
  await writeFile(join(home, "pi"), `#!/bin/sh\n[ "$1" = --version ] && exec echo 1.11.0\nenv > "$HOME/env"; printf "%s\\n" "$@" > "$HOME/args"; echo $$ > "$HOME/pid"; ${pi}\n`);
  await writeFile(join(home, "claude"), CLAUDE(overage));
  for (const name of ["pi", "claude"]) await chmod(join(home, name), 0o755);
  const env = { HOME: home, PATH: `${home}:/usr/bin:/bin`, ANTHROPIC_API_KEY: "billed" };
  return { home, env, read: (name: string) => readFile(join(home, name), "utf8") };
}

async function runAgent(t: TestContext, args: string[], options = {}) {
  const { env, read } = await setup(t, options);
  const [code, stderr] = await new Promise<[unknown, string]>((resolve) =>
    execFile(process.execPath, [AGENT, ...args], { env }, (error, _out, err) => resolve([error?.code ?? 0, err])),
  );
  return { code, stderr, read };
}

test("a job keeps its arguments, runs on the subscription and passes on pi's exit code", async (t) => {
  const h = await runAgent(t, ["-p", "--session-dir", "/s", "--model", MODEL, "--no-model-fallback", "do it\nnow"]);
  assert.equal(h.code, 3, h.stderr);
  assert.match(await h.read("args"), /\n-p\n--session-dir\n\/s\n--model\nclaude-sdk\/claude-opus-5-5\ndo it\nnow\n$/);
  assert.match(await h.read("args"), /guardrail\.ts/);
  assert.match(await h.read("env"), /GUARDRAIL_SUBJECT=lane:cron/);
  assert.doesNotMatch(await h.read("env"), /ANTHROPIC_/);
});

test("a model without a subscription login on pi is refused before pi starts", async (t) => {
  const h = await runAgent(t, ["-p", "--model", "chatgpt-subscription/gpt", "hi"]);
  assert.equal(h.code, 1);
  assert.match(h.stderr, /no allowed subscription login/);
  await assert.rejects(h.read("args"), { code: "ENOENT" });
});

test("run-job's availability probe loses only what pi does not know", () => {
  const args = jobArgs(probeArgs("anthropic-subscription/claude-opus-5-5"));
  assert.deepEqual(
    args.filter((arg) => /fallback|recommended|ask-user|extensions|anthropic/.test(arg)),
    [],
  );
  assert.equal(args.at(-1), "Reply exactly DORI_MODEL_OK");
});

test("no other login, provider or unknown tool gets in through a job's arguments or environment", () => {
  const job = (...extra: string[]) => jobArgs(["-p", "--model", MODEL, ...extra, "write about --provider and --tools x"]);
  assert.equal(job("--thinking", "high", "--tools", "read,bash").at(-1), "write about --provider and --tools x");
  for (const extra of [["--api-key", "k"], ["--provider", "openai"], ["--provider=openai"], ["--models", "gpt*"], ["--agent-dir", "/x"], ["--model", MODEL]])
    assert.throws(() => job(...extra), /a pi job cannot set/);
  assert.throws(() => job("--tools", "read,browser"), /pi has no tool browser/);
  const env = { HOME: "/h", ANTHROPIC_API_KEY: "a", CLAUDE_CODE_OAUTH_TOKEN: "b", OPENAI_API_KEY: "c", GEMINI_API_KEY: "d", AWS_PROFILE: "e", ANTHROPIC_BASE_URL: "f" };
  assert.deepEqual(jobEnv(env), { HOME: "/h" });
});

test("a failed request ends the job with its reason", (t) => {
  let handler: (event: object) => void = () => {};
  failLoudly({ on: (_name: string, fn: typeof handler) => (handler = fn) } as never);
  const exit = t.mock.method(process, "exit", () => undefined as never);
  const error = t.mock.method(console, "error", () => {});
  handler({ message: { role: "assistant", stopReason: "stop" } });
  assert.equal(exit.mock.callCount(), 0);
  handler({ message: { role: "assistant", stopReason: "error", errorMessage: "You've hit your limit" } });
  assert.deepEqual([exit.mock.calls[0].arguments, error.mock.calls[0].arguments], [[1], ["subscription text quota exhausted"]]);
});

test("a job does not start while extra usage could be charged", async (t) => {
  const h = await runAgent(t, ["-p", "--model", MODEL, "hi"], { overage: "allowed" });
  assert.equal(h.code, 1);
  assert.match(h.stderr, /extra usage is not confirmed off/);
  await assert.rejects(h.read("args"), { code: "ENOENT" });
});

test("a job stopped for taking too long takes its pi with it", async (t) => {
  const { home, env, read } = await setup(t, { pi: "exec sleep 60" });
  const started = new Promise<void>((resolve) => {
    const watcher = watch(home, () => existsSync(join(home, "pid")) && (watcher.close(), resolve()));
  });
  const job = spawn(process.execPath, [AGENT, "-p", "--model", MODEL, "hi"], { env, stdio: "ignore" });
  const ended = new Promise((resolve) => job.once("exit", resolve));
  await started;
  job.kill("SIGALRM");
  assert.equal(await ended, 142);
  const pid = Number(await read("pid"));
  await t.waitFor(() => assert.match(stateOf(pid), /^(Z|$)/), { timeout: 10_000 });
});
