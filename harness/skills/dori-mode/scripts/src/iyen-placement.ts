/** Which machine `iyen launch` starts a lane on, and what it tells a lane there. */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { type AdmissionEvidence, AdmissionError, admitWorker } from "../../../../../runtime/launch/admission.mjs";
import { makeResourceProbes } from "../../../../../runtime/launch/netdata.mjs";
import type { DoriConfig } from "./config.ts";
import { run } from "./run.ts";

export const routes = { macmini: { hcName: "mac-mini" }, jomarchy: { hcName: "jomarchy" }, "oracle-1": {} };
export type Machine = keyof typeof routes;
export const isMachine = (value: string): value is Machine => Object.hasOwn(routes, value);

// The machines a launch without --machine may choose, the preferred one first. The Mac mini is only ever named.
const automatic: readonly Machine[] = ["jomarchy", "oracle-1"];

export const launchUsage =
  "iyen launch <key> --task TASK [--machine MACHINE | --jomarchy-only] --agent AGENT (--dry-run | --title TITLE --brief FILE --done DONE [--thread REF] [--cwd DIR] [--model MODEL])";

export const launchHelp = `${launchUsage}

Without --machine the lane goes to jomarchy or oracle-1: the one that passes every check of the spawn policy, and when
both do, the one with more free sessions (jomarchy when equal). A machine that cannot be measured does not pass. When
neither passes, nothing starts and the reasons of both are shown. macmini is used only with --machine macmini.
--cwd must exist on the chosen machine, or nothing starts; there a leading ~/ (quoted) is that machine's home.

--jomarchy-only never goes to oracle-1, even when jomarchy is full. Use it for work that must not go to oracle-1:
  - heavy tests
  - x86-only work
  - large repositories
  - work that needs a secret only one machine has (if that machine is not jomarchy, name it with --machine)
  - tests banned on oracle-1: t4, t4b, gate-regression
  - running code or documents that came from outside`;

/** Lines for the brief's footer of every lane on that machine. */
export const machineRules: { readonly [machine in Machine]?: readonly string[] } = {
  "oracle-1": [
    "- This lane runs on oracle-1. Never run these tests here: t4, t4b, gate-regression. If the work needs one, report a blocker instead.",
    "- 역할 봇의 토큰, 열쇠 파일을 열지 않는다 (never open the role bots' token or key files).",
  ],
};

type Refusal = { machine: Machine; code: string; reason: string; evidence?: unknown };

/** The admitted machine with the most free sessions; `admit` throws for a machine that cannot take the lane. */
const chooseMachine = async (
  admit: (machine: Machine) => Promise<AdmissionEvidence>,
): Promise<{ machine: Machine; evidence: AdmissionEvidence }> => {
  const refused: Refusal[] = [];
  const checked = await Promise.all(
    automatic.map(async (machine) => {
      try {
        const evidence = await admit(machine);
        return { machine, evidence, free: evidence.limits.maxSessions - evidence.metrics.sessions };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const known = error instanceof AdmissionError ? { code: error.code, evidence: error.evidence } : undefined;
        refused.push({ machine, reason, code: known?.code ?? "CHECK_FAILED", evidence: known?.evidence });
        return undefined;
      }
    }),
  );
  // The sort is stable, so equal machines keep the preferred order.
  const [best] = checked.filter((one) => one !== undefined).sort((a, b) => b.free - a.free);
  if (best) return { machine: best.machine, evidence: best.evidence };
  refused.sort((a, b) => automatic.indexOf(a.machine) - automatic.indexOf(b.machine));
  const reasons = refused.map(({ machine, code, reason }) => `${machine}: ${code} ${reason}`).join("; ");
  throw new AdmissionError("NO_MACHINE", `No machine can take this lane. ${reasons}`, { machines: refused });
};

export const readPolicy = async (): Promise<unknown> => {
  try {
    // policy-runtime/spawn-policy.json from the trusted agent-team checkout, generated from the machine limit table in
    // policies/iyen-operations.md (agent-team CI keeps them equal). The numbers are never copied here.
    const path = process.env["IYEN_SPAWN_POLICY"];
    if (!path) throw new Error("No policy path");
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new AdmissionError("POLICY_UNAVAILABLE", "Cannot read the configured agent-team spawn policy");
  }
};

type Request = {
  readonly task: string;
  readonly agent: string;
  readonly named: Machine | undefined; // undefined: choose one
  readonly policy: unknown;
  readonly config: DoriConfig;
  readonly hc: string;
};

/** `place` checks the named machine, or chooses one, and returns it with the worker command configured there. */
export const placement = ({ task, agent, named, policy, config, hc }: Request) => {
  const commandOn = (machine: Machine) => config.workerCommands?.[machine]?.[agent];
  // Without a workerCommands entry, pi is started with its own command, since the production config names the lead's
  // own agent (omo); any other agent must still be the configured command. The config may give that
  // command by a path that only the lead's machine has, so the worker is started by name from the target's login shell.
  const [configured = "", ...agentArgs] = config.agentCommand;
  const agentCommand = agent === "pi" ? ["pi", "--model", "{model}", "{prompt}"] : [basename(configured), ...agentArgs];
  const checkCommand = (machine: Machine, evidence: unknown): void => {
    if (!commandOn(machine) && agent !== agentCommand[0])
      throw new AdmissionError(
        "PLACEMENT_UNAVAILABLE",
        "Configured worker command does not match the admitted agent",
        evidence,
      );
  };
  const admit = async (machine: Machine): Promise<AdmissionEvidence> => {
    const evidence = await admitWorker({ task, machine, agent }, policy, makeResourceProbes({ hc, routes }));
    if (commandOn(machine) === false)
      throw new AdmissionError("PLACEMENT_UNAVAILABLE", `workerCommands forbids ${agent} on ${machine}`, evidence);
    return evidence;
  };
  const place = async () => {
    const chosen = named
      ? { machine: named, evidence: await admit(named) }
      : await chooseMachine(async (machine) => {
          const evidence = await admit(machine);
          checkCommand(machine, evidence);
          return evidence;
        });
    return { ...chosen, command: commandOn(chosen.machine) };
  };
  return { place, agentCommand, checkCommand };
};

/** A configured pi wrapper must receive the requested model too; never leave it to its saved default. */
export function piModelCommand(command: readonly string[]): string[] {
  const selectors = command
    .map((part, index) => ({ part, index }))
    .filter(({ part }) => part === "--model" || part.startsWith("--model="));
  if (selectors.length === 1) {
    const { part, index } = selectors[0]!;
    if (part === "--model={model}" || (part === "--model" && command[index + 1] === "{model}")) return [...command];
  }
  if (selectors.length)
    throw new AdmissionError("PLACEMENT_UNAVAILABLE", "The pi worker command must contain exactly one --model {model}");
  const prompt = command.indexOf("{prompt}");
  if (prompt < 0) throw new AdmissionError("PLACEMENT_UNAVAILABLE", "The pi worker command has no {prompt}");
  return [...command.slice(0, prompt), "--model", "{model}", ...command.slice(prompt)];
}

/** The caller did not name the machine, so its folder may be one of the other machine. */
export const checkFolder = async (hc: string, machine: Machine, cwd: string, evidence: unknown): Promise<void> => {
  if (!cwd.startsWith("/"))
    throw new AdmissionError("PLACEMENT_UNAVAILABLE", `--cwd must be absolute or start with ~/: ${cwd}`, evidence);
  const route = routes[machine];
  const on = "hcName" in route ? ["--on", route.hcName] : [];
  const { code } = await run([hc, "exec", ...on, "--", "test", "-d", cwd]);
  if (code === 0) return;
  // `test` exits 1 for a missing folder; hc has its own codes for a machine it cannot reach.
  const why =
    code === 1 ? `The folder ${cwd} does not exist on ${machine}` : `Cannot check the folder ${cwd} on ${machine}`;
  throw new AdmissionError(
    "PLACEMENT_UNAVAILABLE",
    `${why}, the machine chosen for this lane; give a --cwd that exists there or name the machine with --machine`,
    evidence,
  );
};
