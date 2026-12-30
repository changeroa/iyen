#!/usr/bin/env node
// Runs one scheduled agent job on pi. cron/bin/run-job calls it in place of omo when state/<job>.engine says pi.
import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piArgs, subscriptionEnv, upstreamPi } from "./start.ts";
import { MODEL, PROVIDER } from "./subscription.ts";

const OMO_ONLY = new Set(["--no-model-fallback", "--no-recommended-models", "--no-ask-user"]);
const CLAUDE = "anthropic-subscription/";
/** Each of these would pick another login, provider or model than the one run-job checked. */
const LOGIN = new Set(["--api-key", "--provider", "--models", "--agent-dir"]);
/** Keys and tokens of every provider pi knows (pi --help). The lead's own list covers only Claude's. */
const KEYS = /(_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$|^(AWS_|AZURE_OPENAI_|OPENAI_)/;
/** What a job's pi has: --no-extensions leaves the built-in tools only. */
const TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);

export const jobEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(subscriptionEnv(env)).filter(([name]) => !KEYS.test(name)));

export function jobArgs(args: string[]): string[] {
  const model = args[args.indexOf("--model") + 1];
  if (!args.includes("--model") || !model?.startsWith(CLAUDE)) throw new Error(`pi has no subscription login for ${model}`);
  // The prompt comes last and may contain anything.
  const options = args.slice(0, -1);
  const login = options.find((arg) => LOGIN.has(arg.split("=")[0]));
  if (login || options.indexOf("--model") !== options.lastIndexOf("--model")) throw new Error(`a pi job cannot set ${login ?? "a second --model"}`);
  const names = options.flatMap((arg, i) => (["--tools", "-t"].includes(options[i - 1]) ? arg.split(",") : []));
  const missing = names.filter((name) => !TOOLS.has(name.trim().replace(/^[+-]/, "")));
  if (missing.length) throw new Error(`pi has no tool ${missing.join(", ")}`);
  const same = args.filter((arg) => !OMO_ONLY.has(arg) && arg !== "--no-extensions");
  return same.map((arg) => (arg === model ? `${PROVIDER}/${model.slice(CLAUDE.length)}` : arg));
}

/** Loaded into the job's pi: a print run exits 0 after a failed request, and run-job must see the failure and its reason. */
export default function failLoudly(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || message.stopReason !== "error") return;
    console.error(message.errorMessage ?? "unknown provider error");
    process.exit(1);
  });
}

// Unattended cron jobs retain their separate billing check.
const TEST_CALL = [
  ...["-p", "Reply with OK only.", "--model", MODEL, "--tools", "", "--setting-sources", "", "--strict-mcp-config"],
  ...["--no-session-persistence", "--output-format", "stream-json", "--verbose"],
];

type AuthStatus = { loggedIn?: boolean; authMethod?: string; subscriptionType?: string | null };

export function subscriptionProblem(status: AuthStatus): string | null {
  if (!status.loggedIn) return "Claude is not logged in";
  if (status.authMethod !== "claude.ai" || !status.subscriptionType)
    return `Claude is logged in without a subscription (${status.authMethod})`;
  return null;
}

/** Claude Code reports with every call whether it could go on past the plan at extra cost. Only a firm no will do. */
export function extraUsageProblem(output: string): string | null {
  const events = output.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const result = events.find(({ type }) => type === "result");
  if (!result || result.is_error) return `Claude refused a test call: ${result?.result ?? "no result"}`;
  const limits = events.findLast(({ type }) => type === "rate_limit_event")?.rate_limit_info;
  if (limits?.overageStatus === "rejected" && !limits.isUsingOverage) return null;
  return `extra usage is not confirmed off (${limits?.overageStatus ?? "not reported"})`;
}

function claude(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("claude", args, { env, timeout: 60_000 }, (error, stdout) =>
      stdout.trim() ? resolve(stdout) : reject(error ?? new Error("claude printed nothing")),
    );
    child.stdin?.on("error", () => {}).end();
  });
}

async function billingProblem(env: NodeJS.ProcessEnv): Promise<string | null> {
  const status: AuthStatus = JSON.parse(await claude(["auth", "status", "--json"], env));
  return subscriptionProblem(status) ?? extraUsageProblem(await claude(TEST_CALL, env));
}

async function runJob(args: string[]): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  const guardrail = fileURLToPath(new URL("./guardrail.ts", import.meta.url));
  const dryRun = process.env.DORI_DRY_RUN_DIR ? ["-e", fileURLToPath(new URL("./dry-run.ts", import.meta.url)), "--no-builtin-tools"] : [];
  const all = [...piArgs(), "-e", guardrail, "-e", self, ...dryRun, ...jobArgs(args)];
  const env: NodeJS.ProcessEnv = { GUARDRAIL_SUBJECT: "lane:cron", ...jobEnv(process.env) };
  const path = await upstreamPi(env);
  const problem = await billingProblem(env);
  if (problem) throw new Error(problem);
  const pi = spawn(path, all, { env, stdio: "inherit" });
  // run-job stops a job that takes too long with SIGALRM, which reaches only this process.
  for (const signal of ["SIGALRM", "SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.once(signal, () => {
      pi.kill("SIGKILL");
      process.exit(128 + constants.signals[signal]);
    });
  process.exitCode = await new Promise((resolve, reject) => pi.once("error", reject).once("exit", (code) => resolve(code ?? 1)));
}

if (import.meta.main)
  runJob(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
