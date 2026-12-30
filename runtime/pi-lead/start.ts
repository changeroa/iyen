// Starts the pi lead in this terminal:  node runtime/pi-lead/start.ts
import { execFile, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inboxDir, root, settings } from "../inbox.mjs";
import { atomic, json } from "../slack-common.mjs";
import { leadSection } from "./prompt.ts";
import { haltPath, makeHalt, quotaReached, MODEL, PROVIDER } from "./subscription.ts";

/** Written by `herdr integration install pi`. It shows the lead's state in Herdr. */
const HERDR = join(homedir(), ".pi/agent/extensions/herdr-agent-state.ts");
const BILLED = /^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_BEDROCK$)/;

/** The provider's catalog does not list this model yet, so its limits are given here. */
const LIMITS = { contextWindow: 1_000_000, maxTokens: 128_000 };
/** Compaction defers to senpi defaults (reserveTokens=16384, scaled to ~40K on a 1M window
 *  via reserveScalingEnabled, soft adaptive threshold at ~80%, speculative/idle/warm-anchor/grace-band
 *  machinery around that). Earlier we set reserveTokens to ContextWindow - 200_000, which forced the
 *  hard valve at 20% and structurally disabled every softer trigger above it. */
/** Another program on this machine is called pi as well: OmO's own engine. Config `leadPi` gives the path of the right one. */
const PI_VERSION = "1.11.0";
const testCall = (model: string) => [
  ...["-p", "Reply with OK only.", "--model", model, "--tools", "", "--setting-sources", "", "--strict-mcp-config"],
  ...["--no-session-persistence", "--output-format", "stream-json", "--verbose"],
];

type AuthStatus = { loggedIn?: boolean; authMethod?: string; subscriptionType?: string | null };

/** Any of these variables would move the calls off the subscription, so the lead never sees them. */
export const subscriptionEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !BILLED.test(name)));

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

export async function upstreamPi(env: NodeJS.ProcessEnv): Promise<string> {
  const path: string = settings().leadPi ?? "pi";
  const version = await new Promise<string>((resolve, reject) =>
    execFile(path, ["--version"], { env, timeout: 20_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim()))),
  );
  if (version !== PI_VERSION) throw new Error(`${path} is not upstream pi ${PI_VERSION} (it says ${version || "nothing"}); set leadPi`);
  return path;
}

const BASE = join(root, "pi-lead");

/** pi with this directory's settings and only the subscription provider. Without --no-approve it may stop to ask for trust. */
export const piArgs = (): string[] => [
  ...["--agent-dir", join(BASE, "agent"), "--no-extensions", "--no-approve"],
  ...["-e", fileURLToPath(new URL("./node_modules/pi-claude-subscription/src/index.ts", import.meta.url))],
];

/** With this file the next start opens a new session, which reads the onboarding first. The file is used up by that start. */
export const freshPath = (): string => join(BASE, "fresh");
export const ONBOARDING = "새 리드 세션이에요. ~/.dori/runtime/ONBOARDING.md를 읽고 순서대로 확인해 주세요. 그 사이 회장님 글이 오면 그 글이 먼저예요.";

export function leadArgs(fresh = false, paused = false): string[] {
  const extension = (name: string) => ["-e", fileURLToPath(new URL(name, import.meta.url))];
  return [
    ...piArgs(),
    // --no-extensions also turns off the built-in MCP support that connects what tools.ts registers.
    ...["-e", "builtin:mcp"],
    // Loads the tools of a deferred server when the model asks for them.
    ...["-e", "builtin:tool-search"],
    ...["--session-dir", process.env.DORI_LEAD_SESSIONS || join(BASE, "sessions"), ...(fresh ? [] : ["--continue"])],
    ...["./extension.ts", "./guardrail.ts", "./prompt.ts", "./wake.ts", "./cell.ts", "./memory.ts", "./tools.ts", "./web.ts", "./nudge.ts"].flatMap(extension),
    ...(settings().leadCompaction ? extension("./compaction/index.ts") : []),
    ...(existsSync(HERDR) ? ["-e", HERDR] : []),
    ...["--provider", PROVIDER, "--model", MODEL],
    ...(fresh && !paused ? [ONBOARDING] : []),
  ];
}

function claude(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("claude", args, { env, timeout: 60_000 }, (error, stdout) =>
      stdout.trim() ? resolve(stdout) : reject(error ?? new Error("claude printed nothing")),
    );
    child.stdin?.on("error", () => {}).end();
  });
}

export async function billingProblem(env: NodeJS.ProcessEnv, model = MODEL): Promise<string | null> {
  const status: AuthStatus = JSON.parse(await claude(["auth", "status", "--json"], env));
  return subscriptionProblem(status) ?? extraUsageProblem(await claude(testCall(model), env));
}

/**
 * The provider remembers which Claude Code transcript to resume and does not check that it still exists. With a missing
 * one every call fails, also after a restart. Without the reference it rebuilds the conversation from pi's own session.
 */
async function forgetLostTranscripts(): Promise<void> {
  const file = join(homedir(), ".pi/agent/claude-sdk/anchors.jsonl");
  if (!existsSync(file)) return;
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const kept = new Set(existsSync(projects) ? (await readdir(projects, { recursive: true })).filter((path) => path.endsWith(".jsonl")).map((path) => basename(path, ".jsonl")) : []);
  const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
  const usable = lines.filter((line) => {
    try {
      return kept.has(JSON.parse(line).s);
    } catch {
      return false; // cut off while it was written; it is only a hint for resuming
    }
  });
  if (usable.length === lines.length) return;
  await writeFile(`${file}.next`, usable.map((line) => `${line}\n`).join(""));
  await rename(`${file}.next`, file);
}

async function start(): Promise<number> {
  if (settings().leadTransport !== "pi") throw new Error("leadTransport is not pi: the pi lead is not enabled");
  const env = subscriptionEnv(process.env);
  const path = await upstreamPi(env);
  const problem = await billingProblem(env).catch((error: Error) => error.message);
  if (problem) {
    const halt = makeHalt(problem, await json(haltPath(inboxDir()), null), Date.now());
    await atomic(haltPath(inboxDir()), halt);
    if (!quotaReached(problem)) throw new Error(problem);
  } else {
    await rm(haltPath(inboxDir()), { force: true });
  }
  leadSection();
  await forgetLostTranscripts();
  await mkdir(join(BASE, "agent"), { recursive: true, mode: 0o700 });
  await atomic(join(BASE, "agent/settings.json"), {
    retry: { enabled: false },
    // Several owner messages enter the turn together instead of one per turn.
    steeringMode: "all",
  });
  await atomic(join(BASE, "agent/models.json"), { providers: { [PROVIDER]: { modelOverrides: { [MODEL]: LIMITS } } } });
  const fresh = existsSync(freshPath());
  if (!problem) rmSync(freshPath(), { force: true });
  const pi = spawn(path, leadArgs(fresh, !!problem), { cwd: root, env: { ...env, LEAD_NODE: process.execPath }, stdio: "inherit" });
  return new Promise((resolve, reject) => pi.once("error", reject).once("exit", (code) => resolve(code ?? 1)));
}

if (import.meta.main)
  start().then(
    (code) => (process.exitCode = code),
    (error: Error) => {
      console.error(`pi lead not started: ${error.message}`);
      process.exitCode = 1;
    },
  );
