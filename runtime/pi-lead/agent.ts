#!/usr/bin/env node
// Runs one scheduled agent job on pi. cron/bin/run-job calls it in place of omo when state/<job>.engine says pi.
import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { settings } from "../inbox.mjs";
import { failureKind } from "../subscription-events/events.mjs";
import { emitFailure } from "../subscription-events/emit.mjs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piArgs, subscriptionEnv, upstreamPi } from "./start.ts";
import { MODEL, PROVIDER } from "./subscription.ts";

const OMO_ONLY = new Set(["--no-model-fallback", "--no-recommended-models", "--no-ask-user", "--resume-checked"]);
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
  if (!args.includes("--model") || !(model?.startsWith(CLAUDE) || model?.startsWith("openai-codex/")))
    throw new Error("pi has no allowed subscription login for requested provider");
  // The prompt comes last and may contain anything.
  const options = args.slice(0, -1);
  const login = options.find((arg) => LOGIN.has(arg.split("=")[0]));
  if (login || options.some((arg) => arg.startsWith("--model=")) || options.indexOf("--model") !== options.lastIndexOf("--model"))
    throw new Error(`a pi job cannot set ${login ?? "a second --model"}`);
  const resume = options.includes("--session");
  if (options.some((arg) => ["-c", "--continue", "-r", "--resume"].includes(arg) || arg.startsWith("--session=")) ||
      resume !== options.includes("--resume-checked"))
    throw new Error("resume requires an explicit saved --session and --resume-checked after external effects are reconciled");
  const names = options.flatMap((arg, i) => (["--tools", "-t"].includes(options[i - 1]) ? arg.split(",") : []));
  const missing = names.filter((name) => !TOOLS.has(name.trim().replace(/^[+-]/, "")));
  if (missing.length) throw new Error(`pi has no tool ${missing.join(", ")}`);
  const same = args.filter((arg) => !OMO_ONLY.has(arg) && arg !== "--no-extensions");
  const index = same.indexOf("--model") + 1;
  return same.map((arg, i) => (i === index && model.startsWith(CLAUDE) ? `${PROVIDER}/${model.slice(CLAUDE.length)}` : arg));
}

/** Loaded into the job's pi: a print run exits 0 after a failed request, and run-job must see the failure and its reason. */
export default function failLoudly(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || message.stopReason !== "error") return;
    const kind = failureKind(message.errorMessage ?? "");
    console.error(kind === "auth" ? "subscription authentication_failed" :
      kind === "text_quota" ? "subscription text quota exhausted" :
      kind === "image_quota" ? "subscription image quota exhausted" : "subscription startup_failed");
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

export function codexSubscriptionProblem(auth: Record<string, { type?: string }> | null): string | null {
  return auth?.["openai-codex"]?.type === "oauth" ? null : "GPT subscription OAuth login unavailable; no API fallback";
}

async function runJob(args: string[], runId: string): Promise<void> {
  const translated = jobArgs(args);
  const selector = translated[translated.indexOf("--model") + 1];
  const codex = selector?.startsWith("openai-codex/");
  const codexDir = settings().jobCodexAgentDir ?? join(homedir(), ".pi/agent");
  const resuming = translated.includes("--session");
  if (resuming) {
    const path = translated[translated.indexOf("--session") + 1];
    const input = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let header = false, context = false;
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (!header) {
          if (entry.type !== "session" || typeof entry.id !== "string") throw new Error();
          header = true;
        } else if (entry.type === "message" && entry.message?.role === "user" || entry.type === "compaction" && entry.summary) {
          context = true; break;
        }
      }
      if (!context) throw new Error();
    } catch { throw new Error("saved session context unavailable; no resume started"); }
    finally { lines.close(); input.destroy(); }
  }
  const self = fileURLToPath(import.meta.url);
  const guardrail = fileURLToPath(new URL("./guardrail.ts", import.meta.url));
  const dryRun = process.env.DORI_DRY_RUN_DIR ? ["-e", fileURLToPath(new URL("./dry-run.ts", import.meta.url)), "--no-builtin-tools"] : [];
  const monitor = fileURLToPath(new URL("../subscription-events/monitor.mjs", import.meta.url));
  const base = codex ? ["--agent-dir", codexDir, "--no-extensions", "--no-approve"] : piArgs();
  const continuation = resuming ? ["--append-system-prompt", "기존 지시·대화·산출물과 진행 위치를 보존하세요. 이미 끝난 외부 효과는 반복하지 말고 불명확한 실행 결과는 실제 상태를 먼저 확인하세요."] : [];
  const all = [...base, "-e", guardrail, ...(dryRun.length ? [] : ["-e", monitor]), "-e", self, ...dryRun, ...continuation, ...translated];
  const env: NodeJS.ProcessEnv = { GUARDRAIL_SUBJECT: "lane:cron", ...jobEnv(process.env),
    IYEN_SUBSCRIPTION_RUN_ID: runId, IYEN_SUBSCRIPTION_MODEL: selector, IYEN_SUBSCRIPTION_SCOPE: "cron",
    IYEN_SUBSCRIPTION_RESUMING: resuming ? "1" : "0" };
  const path = await upstreamPi(env);
  let problem: string | null;
  if (codex) {
    let auth;
    try { auth = JSON.parse(await readFile(join(codexDir, "auth.json"), "utf8")); }
    catch { auth = null; }
    problem = codexSubscriptionProblem(auth);
  } else problem = await billingProblem(env);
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

if (import.meta.main) {
  const runId = randomUUID();
  runJob(process.argv.slice(2), runId).catch(async (error: Error) => {
    const args = process.argv.slice(2);
    const kind = failureKind(error.message);
    // Billing/auth checks and spawn failures happen before the pi extension can observe anything.
    try { if (!process.env.DORI_DRY_RUN_DIR) await emitFailure(kind, { model: args[args.indexOf("--model") + 1], scope: "cron", env: { ...process.env, IYEN_SUBSCRIPTION_RUN_ID: runId } }); }
    catch { console.error("subscription parent failure final delivery unconfirmed"); }
    console.error(error.message);
    process.exitCode = 1;
  });
}
