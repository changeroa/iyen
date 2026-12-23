#!/usr/bin/env node
// Runs one scheduled agent job on pi. cron/bin/run-job calls it in place of omo:  DORI_OMO_BIN=.../runtime/pi-lead/agent.ts
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { billingProblem, piArgs, subscriptionEnv, upstreamPi } from "./start.ts";
import { PROVIDER } from "./subscription.ts";

const OMO_ONLY = new Set(["--no-model-fallback", "--no-recommended-models", "--no-ask-user"]);
const CLAUDE = "anthropic-subscription/";

export function jobArgs(args: string[]): string[] {
  const model = args[args.indexOf("--model") + 1];
  if (!args.includes("--model") || !model?.startsWith(CLAUDE)) throw new Error(`pi has no subscription login for ${model}`);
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

async function runJob(args: string[]): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  const guardrail = fileURLToPath(new URL("./guardrail.ts", import.meta.url));
  const all = [...piArgs(), "-e", guardrail, "-e", self, ...jobArgs(args)];
  const env: NodeJS.ProcessEnv = { GUARDRAIL_SUBJECT: "lane:cron", ...subscriptionEnv(process.env) };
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
