#!/usr/bin/env bun
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HcRuntime } from "../../../../src/runtime/hc/index.ts";
import { admitWorker, AdmissionError } from "../../../../../runtime/launch/admission.mjs";
import { makeResourceProbes } from "../../../../../runtime/launch/netdata.mjs";
import { loadConfig } from "./config.ts";
import { underLock } from "./heavy-lock.ts";
import { launchLane } from "./launch.ts";
import { Registry } from "./registry.ts";
import { ChosenRuntimes, realClock, run } from "./run.ts";

const routes = { macmini: { hcName: "mac-mini" }, jomarchy: { hcName: "jomarchy" }, "oracle-1": {} };
type Machine = keyof typeof routes;
const isMachine = (value: string): value is Machine => Object.hasOwn(routes, value);
const usage =
  "iyen launch <key> --task TASK --machine MACHINE --agent AGENT (--dry-run | --title TITLE --brief FILE --done DONE [--thread REF] [--cwd DIR] [--model MODEL])";

async function main(args: string[]) {
  const [command, ...rest] = args;
  if (command === "--help" || (command === "launch" && rest.includes("--help"))) {
    console.log(usage);
    return;
  }
  if (command !== "launch") throw new Error(`Lead entry point is not configured in this draft. ${usage}`);
  const { positionals, values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean" },
      task: { type: "string" },
      machine: { type: "string" },
      agent: { type: "string" },
      title: { type: "string" },
      brief: { type: "string" },
      done: { type: "string" },
      thread: { type: "string" },
      cwd: { type: "string" },
      model: { type: "string" },
    },
  });
  const { task, machine, agent, title, brief, done, thread, cwd, model } = values;
  const [key] = positionals;
  if (positionals.length !== 1 || !key || !task || !machine || !agent) throw new Error(usage);
  if (!isMachine(machine)) throw new AdmissionError("POLICY_DENIED", "Unknown worker machine");
  let policy: unknown;
  try {
    // Set by the launcher operator to a policy file from the trusted agent-team checkout.
    const path = process.env["IYEN_SPAWN_POLICY"];
    if (!path) throw new Error("No policy path");
    policy = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new AdmissionError("POLICY_UNAVAILABLE", "Cannot read the configured agent-team spawn policy");
  }
  if (process.env["IYEN_LAUNCH_HUB"] !== "oracle-1") {
    throw new AdmissionError(
      "PLACEMENT_UNAVAILABLE",
      "Run this draft from the oracle-1 hub with IYEN_LAUNCH_HUB=oracle-1",
    );
  }
  const hc = process.env["IYEN_HC_BIN"] || "hc";
  const checkAdmission = () => admitWorker({ task, machine, agent }, policy, makeResourceProbes({ hc, routes }));
  if (values["dry-run"]) {
    console.log(JSON.stringify({ dryRun: true, admitted: true, evidence: await checkAdmission() }));
    return;
  }
  if (!title || !brief || !done) throw new Error(usage);
  const config = await loadConfig();
  const lockDir = join(config.stateDir, "iyen-worker-launch");
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  await underLock(lockDir, async () => {
    const evidence = await checkAdmission();
    // Do not pass lead-local paths or unverified agent commands to a remote machine.
    const route = routes[machine];
    if ("hcName" in route)
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", "Remote brief and report paths are not configured", evidence);
    if (agent !== config.agentCommand[0])
      throw new AdmissionError(
        "PLACEMENT_UNAVAILABLE",
        "Configured worker command does not match the admitted agent",
        evidence,
      );
    const space = process.env["IYEN_HERDR_SPACE"];
    if (!space)
      throw new AdmissionError(
        "PLACEMENT_UNAVAILABLE",
        "Set IYEN_HERDR_SPACE to the existing local iyen space ID",
        evidence,
      );
    const runtime = new HcRuntime(
      async (_cmd, argv) => {
        const result = await run([hc, ...argv]);
        return { code: result.code, stdout: result.out, stderr: result.err };
      },
      { placement: { space } },
    );
    const rts = new ChosenRuntimes(
      () => ({ kind: "hc", source: "config" }),
      () => runtime,
    );
    const result = await launchLane(
      { config, rts, run, clock: realClock, registry: new Registry(config.stateDir) },
      {
        key,
        title,
        brief,
        done,
        ...(thread !== undefined ? { thread } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(model !== undefined ? { model } : {}),
      },
    );
    console.log(
      JSON.stringify({ evidence, session: result.lane.hcTerminal, startup: result.startup, warnings: result.warnings }),
    );
    if (!/^STARTUP_(OK|DONE)\b/.test(result.startup)) process.exitCode = 3;
  });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      JSON.stringify(
        error instanceof AdmissionError
          ? { code: error.code, reason: error.message, evidence: error.evidence }
          : { code: "LAUNCH_FAILED", reason: error instanceof Error ? error.message : String(error) },
      ),
    );
    process.exitCode = 1;
  }
}
