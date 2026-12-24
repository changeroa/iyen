#!/usr/bin/env bun
import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { HcRuntime } from "../../../../src/runtime/hc/index.ts";
import { admitWorker, AdmissionError } from "../../../../../runtime/launch/admission.mjs";
import { makeResourceProbes } from "../../../../../runtime/launch/netdata.mjs";
import { ConfigError, expandHome, loadConfig } from "./config.ts";
import { underLock } from "./heavy-lock.ts";
import { lead } from "./iyen-lead.ts";
import { ensureIyenSpace } from "./iyen-space.ts";
import { launchLane } from "./launch.ts";
import { installOutbox, outboxPaths } from "./outbox.ts";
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
    "  (none)   Start or reattach this machine's lead (same as iyen lead)",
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
  const configuredHc = process.env["IYEN_HC_BIN"] || "hc";
  // The lane record keeps this command, and the watch that uses it may run with another PATH.
  const hc = Bun.which(configuredHc) ?? configuredHc;
  const config = await loadConfig();
  // A misspelt machine would quietly start the default command there.
  const unknown = Object.keys(config.workerCommands ?? {}).find((name) => !isMachine(name));
  if (unknown !== undefined) throw new ConfigError(`invalid workerCommands.${unknown}: unknown worker machine`);
  const workerCommand = config.workerCommands?.[machine]?.[agent];
  const checkAdmission = async () => {
    const evidence = await admitWorker({ task, machine, agent }, policy, makeResourceProbes({ hc, routes }));
    if (workerCommand === false)
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", `workerCommands forbids ${agent} on ${machine}`, evidence);
    return evidence;
  };
  if (values["dry-run"]) {
    console.log(JSON.stringify({ dryRun: true, admitted: true, evidence: await checkAdmission() }));
    return;
  }
  if (!title || !brief || !done) throw new Error(launchUsage);
  const lockDir = join(config.stateDir, "iyen-worker-launch");
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  await underLock(lockDir, async () => {
    const evidence = await checkAdmission();
    const route = routes[machine];
    const remote = "hcName" in route ? route.hcName : undefined;
    // A remote lane starts in a directory of that machine; the lead's default cwd does not exist there.
    if (remote && cwd === undefined)
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", "A remote launch needs --cwd on the target machine", evidence);
    // Without a workerCommands entry, pi is started with its own command, since the production config names the lead's
    // own agent (omo); any other agent must still be the configured command. The config may give that
    // command by a path that only the lead's machine has, so the worker is started by name from the target's login shell.
    const [configured = "", ...agentArgs] = config.agentCommand;
    // The space is chosen below, on any machine; hooks.laneLaunched places only the lead machine's own lanes.
    const { laneLaunched: _, ...hooks } = config.hooks;
    const worker = {
      ...config,
      hooks,
      agentCommand: agent === "pi" ? ["pi", "{prompt}"] : [basename(configured), ...agentArgs],
    };
    if (!workerCommand && agent !== worker.agentCommand[0])
      throw new AdmissionError(
        "PLACEMENT_UNAVAILABLE",
        "Configured worker command does not match the admitted agent",
        evidence,
      );
    // Every lane runs on the hub's core or one it routes to (`--on`), never on the lead's machine: the agent reads the
    // brief by path, so it gets a copy under its machine's home, since the lead's path may not exist there (another OS,
    // another user). Its report and claim-done are a script beside that copy, except on the lead's own machine,
    // where the footer calls this CLI by path.
    const on = remote ? ["--on", remote] : [];
    const home = await run([hc, "exec", ...on, "--", "printenv", "HOME"]);
    if (home.code !== 0 || !home.out.trim().startsWith("/"))
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", `Cannot read the home folder on ${machine}`, evidence);
    // `~` is the target's home: launchLane quotes each word, so the shell there would not expand it.
    if (workerCommand) worker.agentCommand = workerCommand.map((part) => expandHome(part, home.out.trim()));
    const briefs = `${home.out.trim()}/.dori/briefs`;
    const agentBrief = `${briefs}/${key}.md`;
    const outbox =
      machine === "macmini" ? undefined : { hc, ...(remote ? { on: remote } : {}), ...outboxPaths(briefs, key) };
    let space: string;
    try {
      space = (await ensureIyenSpace(hc, remote)).id;
    } catch (e) {
      throw new AdmissionError(
        "PLACEMENT_UNAVAILABLE",
        `Cannot open the iyen space on ${machine}: ${e instanceof Error ? e.message : String(e)}`,
        evidence,
      );
    }
    const runtime = new HcRuntime(
      async (_cmd, argv, options) => {
        const result = await run([hc, ...argv], options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {});
        return { code: result.code, stdout: result.out, stderr: result.err };
      },
      // The lead's $SHELL may not exist on the target (oracle-1 has no zsh), and agents installed per user (mise, bun)
      // are on PATH only in a login shell there.
      { placement: { space, ...(remote ? { machine: remote } : {}) }, shell: ["bash", "-l"] },
    );
    // Recorded with its machine's name: the hub's own terminals have none, and a bare `t7` is one of the lead's machine.
    const createSession = runtime.create.bind(runtime);
    runtime.create = async (spec) => {
      const ref = await createSession(spec);
      return { ...ref, id: remote ? ref.id : `${machine}/${ref.id}`, hub: { hc, id: ref.id } };
    };
    // The final brief is written by launchLane just before start.
    const startAgent = runtime.start.bind(runtime);
    runtime.start = async (ref, command) => {
      if (outbox) await installOutbox(outbox, key);
      const copy = Bun.spawn([hc, "file", "write", ...on, agentBrief], {
        stdin: Bun.file(brief),
        stdout: "ignore",
        stderr: "pipe",
      });
      if ((await copy.exited) !== 0)
        throw new Error(`brief copy to ${machine} failed: ${(await new Response(copy.stderr).text()).trim()}`);
      return startAgent(ref, command);
    };
    const rts = new ChosenRuntimes(
      () => ({ kind: "hc", source: "config" }),
      () => runtime,
    );
    const result = await launchLane(
      { config: worker, rts, run, clock: realClock, registry: new Registry(config.stateDir) },
      {
        key,
        title,
        brief,
        agentBrief,
        done,
        ...(outbox ? { outbox } : {}),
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
  // Bare `iyen` and `iyen lead` open the lead; `iyen lead <action>` is an ops command below.
  if (command === undefined || (command === "lead" && rest.length === 0)) return lead();
  if (
    command === "help" ||
    command === "-h" ||
    command === "--help" ||
    (command === "lead" && rest.includes("--help"))
  ) {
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
