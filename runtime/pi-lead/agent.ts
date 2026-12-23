#!/usr/bin/env node
// Runs one scheduled agent job on pi. cron/bin/run-job calls it in place of omo:  DORI_OMO_BIN=.../runtime/pi-lead/agent.ts
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piArgs, subscriptionEnv } from "./start.ts";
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

if (import.meta.main) {
  try {
    const self = ["-e", fileURLToPath(import.meta.url)];
    const args = [...piArgs(), ...self, ...jobArgs(process.argv.slice(2))];
    const pi = spawn("pi", args, { env: subscriptionEnv(process.env), stdio: "inherit" });
    pi.once("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    pi.once("exit", (code) => (process.exitCode = code ?? 1));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
