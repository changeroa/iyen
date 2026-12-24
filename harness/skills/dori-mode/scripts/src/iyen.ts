#!/usr/bin/env bun
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { HcRuntime } from "../../../../src/runtime/hc/index.ts";
import { admitWorker, AdmissionError } from "../../../../../runtime/launch/admission.mjs";
import { makeResourceProbes } from "../../../../../runtime/launch/netdata.mjs";
import { loadConfig } from "./config.ts";
import { underLock } from "./heavy-lock.ts";
import { ensureIyenSpace } from "./iyen-space.ts";
import { launchLane } from "./launch.ts";
import { Registry } from "./registry.ts";
import { ChosenRuntimes, realClock, run } from "./run.ts";

const routes = { macmini: { hcName: "mac-mini" }, jomarchy: { hcName: "jomarchy" }, "oracle-1": {} };
type Machine = keyof typeof routes;
const isMachine = (value: string): value is Machine => Object.hasOwn(routes, value);
const usage = `iyen [lead]
iyen launch <key> --task TASK --machine MACHINE --agent AGENT (--dry-run | --title TITLE --brief FILE --done DONE [--thread REF] [--cwd DIR] [--model MODEL])`;

const hcJson = async (argv: readonly string[]): Promise<Record<string, unknown>> => {
  const result = await run(["hc", ...argv]);
  if (result.code !== 0) throw new Error(`hc ${argv[0]} failed: ${result.err.trim().slice(0, 200)}`);
  return JSON.parse(result.out) as Record<string, unknown>;
};

/**
 * The lead is the hc terminal the config's leadPane names (`hc:lead`) on this machine's core: reused while it is live,
 * else started with the agent command in the home folder. Either way it is in this machine's iyen space, and a person at
 * a terminal is attached to it.
 */
async function lead() {
  const config = await loadConfig();
  const name = config.leadPane.startsWith("hc:") ? config.leadPane.slice(3) : "lead";
  const space = await ensureIyenSpace("hc");
  const terminals = (await hcJson(["ls", "--json"]))["terminals"];
  const live = (Array.isArray(terminals) ? terminals : []).find(
    (t) => t?.name === name && t.state === "live" && typeof t.address === "string" && !t.address.includes("/"),
  ) as { address: string } | undefined;
  let address: string;
  if (live) {
    address = live.address;
    const labels = (await hcJson(["get", address, "--json"]))["labels"] as Record<string, string> | undefined;
    if (!labels?.["herdr.space"]) await hcJson(["label", address, `herdr.space=${space.id}`, "--json"]);
  } else {
    const started = await hcJson([
      "run",
      "--bg",
      "--keep",
      "--no-parent",
      "--no-notify",
      "--json",
      "--cwd",
      homedir(),
      "--name",
      name,
      "--label",
      `herdr.space=${space.id}`,
      "--label",
      "dori.role=lead",
      "--",
      config.agentCommand[0] ?? "omo",
    ]);
    if (typeof started["address"] !== "string") throw new Error("hc run did not return an address");
    address = started["address"];
  }
  console.log(JSON.stringify({ lead: address, started: !live, space: space.id, spaceCreated: space.created }));
  if (process.stdin.isTTY && process.stdout.isTTY) {
    process.exitCode = await Bun.spawn(["hc", "attach", address], { stdio: ["inherit", "inherit", "inherit"] }).exited;
  }
}

async function main(args: string[]) {
  const [command, ...rest] = args;
  if (command === "--help" || ((command === "launch" || command === "lead") && rest.includes("--help"))) {
    console.log(usage);
    return;
  }
  if ((command === undefined || command === "lead") && rest.length === 0) return lead();
  if (command !== "launch") throw new Error(usage);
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
  if (!title || !brief || !done) throw new Error(usage);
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
    // The production config names the lead's own agent (omo). pi is started with its own command, so an admitted pi
    // worker needs no config of its own; any other agent must still be the configured command. The config may give that
    // command by a path that only the lead's machine has, so the worker is started by name from the target's login shell.
    const [configured = "", ...agentArgs] = config.agentCommand;
    // The space is chosen below, on any machine; hooks.laneLaunched places only the lead machine's own lanes.
    const { laneLaunched: _, ...hooks } = config.hooks;
    const worker = {
      ...config,
      hooks,
      agentCommand: agent === "pi" ? ["pi", "{prompt}"] : [basename(configured), ...agentArgs],
    };
    if (agent !== worker.agentCommand[0])
      throw new AdmissionError(
        "PLACEMENT_UNAVAILABLE",
        "Configured worker command does not match the admitted agent",
        evidence,
      );
    // Every lane runs on the hub's core or one it routes to (`--on`), never on the lead's machine: the agent reads the
    // brief by path, so it gets a copy under its machine's home, since the lead's path may not exist there (another OS,
    // another user). The footer's dori commands still run only on the lead.
    const on = remote ? ["--on", remote] : [];
    const home = await run([hc, "exec", ...on, "--", "printenv", "HOME"]);
    if (home.code !== 0 || !home.out.trim().startsWith("/"))
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", `Cannot read the home folder on ${machine}`, evidence);
    const agentBrief = `${home.out.trim()}/.dori/briefs/${key}.md`;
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
      async (_cmd, argv) => {
        const result = await run([hc, ...argv]);
        return { code: result.code, stdout: result.out, stderr: result.err };
      },
      // The lead's $SHELL may not exist on the target (oracle-1 has no zsh), and agents installed per user (mise, bun)
      // are on PATH only in a login shell there.
      { placement: { space, ...(remote ? { machine: remote } : {}) }, shell: ["bash", "-l"] },
    );
    // The final brief is written by launchLane just before start.
    const startAgent = runtime.start.bind(runtime);
    runtime.start = async (ref, command) => {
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
