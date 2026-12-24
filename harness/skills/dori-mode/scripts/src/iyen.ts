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
import { isOpsCommand, opsUsageLines, runOps } from "./iyen-ops/index.ts";

const routes = { macmini: { hcName: "mac-mini" }, jomarchy: { hcName: "jomarchy" }, "oracle-1": {} };
type Machine = keyof typeof routes;
const isMachine = (value: string): value is Machine => Object.hasOwn(routes, value);
const launchUsage =
  "iyen launch <key> --task TASK --machine MACHINE --agent AGENT (--dry-run | --title TITLE --brief FILE --done DONE [--thread REF] [--cwd DIR] [--model MODEL])";

function printUsage() {
  const lines = [
    "iyen — operate the iyen pi-lead and worker lanes",
    "",
    "usage: iyen <command> [args]",
    "",
    "commands:",
    "  launch   Start a worker lane on a target machine",
    ...opsUsageLines(),
    "",
    "  help, -h, --help               show this message",
    "  launch --help                  show launch arguments",
  ];
  console.log(lines.join("\n"));
}

async function runLaunch(rest: string[]) {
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
  if (positionals.length !== 1 || !key || !task || !machine || !agent) throw new Error(launchUsage);
  if (!isMachine(machine)) throw new AdmissionError("POLICY_DENIED", "Unknown worker machine");
  let policy: unknown;
  try {
    // policy-runtime/spawn-policy.json from the trusted agent-team checkout, generated from the machine limit table in
    // policies/iyeon-operations.md (agent-team CI keeps them equal). The numbers are never copied here.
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
  if (!title || !brief || !done) throw new Error(launchUsage);
  const config = await loadConfig();
  const lockDir = join(config.stateDir, "iyen-worker-launch");
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  await underLock(lockDir, async () => {
    const evidence = await checkAdmission();
    const route = routes[machine];
    const remote = "hcName" in route ? route.hcName : undefined;
    // A remote lane starts in a directory of that machine; the lead's default cwd does not exist there.
    if (remote && cwd === undefined)
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", "A remote launch needs --cwd on the target machine", evidence);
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
      // The lead's $SHELL may not exist on the target, and agents installed per user (mise, bun) are on PATH only in a
      // login shell there.
      remote ? { placement: { space, machine: remote }, shell: ["bash", "-l"] } : { placement: { space } },
    );
    if (remote) {
      // The agent reads the brief by path, so the final brief (written by launchLane just before start) goes to the
      // same path on the target. The footer's dori commands still run only on the lead.
      const startAgent = runtime.start.bind(runtime);
      runtime.start = async (ref, command) => {
        const copy = Bun.spawn([hc, "file", "write", "--on", remote, brief], {
          stdin: Bun.file(brief),
          stdout: "ignore",
          stderr: "pipe",
        });
        if ((await copy.exited) !== 0)
          throw new Error(`brief copy to ${remote} failed: ${(await new Response(copy.stderr).text()).trim()}`);
        return startAgent(ref, command);
      };
    }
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

async function main(args: string[]) {
  const [command, ...rest] = args;
  if (!command || command === "help" || command === "-h" || command === "--help") {
    printUsage();
    return;
  }
  if (command === "launch") {
    if (rest.includes("--help")) {
      console.log(launchUsage);
      return;
    }
    return runLaunch(rest);
  }
  if (isOpsCommand(command)) {
    // Ops commands report errors in plain text and return their own exit code; they do not fall into the
    // launch-side JSON error wrapper.
    try {
      const code = await runOps(command, rest);
      if (code !== 0) process.exitCode = code;
    } catch (error) {
      console.error(`iyen ${command}: ${(error as Error).stack ?? (error as Error).message ?? error}`);
      process.exitCode = 2;
    }
    return;
  }
  console.error(`iyen: no such command: ${command}`);
  printUsage();
  process.exitCode = 1;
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
