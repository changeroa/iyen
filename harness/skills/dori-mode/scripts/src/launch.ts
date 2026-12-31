import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { configPath, fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneGoalActive } from "./goal-record.ts";
import { BRIEF_START, cliCommand, footer, leadSendArgv, originalBrief, quoteForPane } from "./launch-footer.ts";
import { renderBrief } from "./brief-aspect.ts";
import type { Runtimes } from "../../../../src/runtime/registry.ts";
import { AGENT_SESSION_KINDS, type SessionRef } from "../../../../src/runtime/types.ts";
import { LANE_KEY, type Lane, RESERVED_LANE_KEY, sessionFields } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";
import { recordLaunch } from "./launch-record.ts";
import { doneSyntaxErrors } from "./signals.ts";
import type { BudgetLimits } from "./supervision-observe.ts";
import { Lessons, renderLessons } from "./lessons.ts";
import { laneLaunchEnv, TokenFileError } from "./slack-token.ts";
import { startupFailure } from "./startup-screen.ts";
import { launchFinished, launchScreen, launchStatus, goallessAgent } from "./launch-finished.ts";
import { closedMeanwhile } from "./sessions.ts";

export type LaunchInput = Pick<Lane, "outbox" | "task"> & {
  readonly key: string;
  readonly title: string;
  readonly brief: string;
  readonly agentBrief?: string;
  readonly agent?: string; // what placement chose; a wrapper such as lane-pi hides it
  readonly rules?: readonly string[]; // footer lines of the machine it runs on
  readonly done: string;
  readonly thread?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
};

export class LaunchError extends Error {}
// The first check is 20 s after start, then the screen and status are re-read every 10 s until `startupWaitSeconds`.
const FIRST_CHECK_MS = 20_000;
const RECHECK_MS = 10_000;
const unreported = (s: string | undefined): boolean => s === undefined || s === "unknown";
// `goalMarker` is the agent's status text while a goal is active (omo: `Pursuing goal`). A lane that starts but never
// sets its goal stops after its first turn, so a ready status alone is not a good start. The status line shares its row
// with other extensions' status text, so the marker is matched in the footer (the last lines), never in agent output
// that quotes it. An empty marker turns the check off. The footer is cut to the pane's width (a narrow pane shows
// "Pur..."), so omo's own goal record for the lane's session counts too, whatever the width (#122).
const goalShown = (screen: string, marker: string): boolean =>
  screen
    .split("\n")
    .filter((s) => s.trim())
    .slice(-3)
    .join("\n")
    .includes(marker);

export const validateLaunch = async (deps: FlowDeps, input: LaunchInput): Promise<void> => {
  if (!LANE_KEY.test(input.key)) throw new LaunchError(`key must match ${LANE_KEY}`);
  if (input.key === RESERVED_LANE_KEY)
    throw new LaunchError(`lane key "${RESERVED_LANE_KEY}" is reserved for the lead`);
  if (await deps.registry.read(input.key)) throw new LaunchError(`lane ${input.key} is already registered`);
  const errors = doneSyntaxErrors(input.done);
  if (errors.length) throw new LaunchError(`Done line is not checkable: ${errors.join("; ")}`);
  for (const [name, value] of Object.entries(input.budget ?? {})) {
    if (value != null && (!Number.isFinite(value) || value < 0)) throw new LaunchError(`invalid ${name} ceiling`);
  }
};

const laneEnv = (deps: FlowDeps): Record<string, string> => {
  try {
    const env = laneLaunchEnv(process.env, configPath());
    return deps.config.inboxDir ? { ...env, DORI_INBOX_DIR: resolve(deps.config.inboxDir) } : env;
  } catch (e) {
    throw e instanceof TokenFileError ? new LaunchError(`token file refused: ${e.message}`) : e;
  }
};
// An agent-session lane (omo-host) runs in the host's environment, so its env rides in its footer's dori commands.
const hostedCli = (deps: FlowDeps): string | undefined =>
  deps.config.laneRuntime !== undefined && AGENT_SESSION_KINDS.has(deps.config.laneRuntime)
    ? cliCommand(undefined, {
        ...laneEnv(deps),
        DORI_CONFIG: resolve(configPath()),
        DORI_STATE_DIR: resolve(deps.config.stateDir),
      })
    : undefined;

// If the lead runtime is unknown, the fallback footer names no pane command.
export const leadKind = (deps: FlowDeps): string | undefined => {
  try {
    return runtimesOf(deps).lead.kind;
  } catch {
    return undefined;
  }
};

export const prepareLaunch = async (
  deps: FlowDeps,
  input: LaunchInput,
): Promise<{ readonly lane: Lane; readonly preamble: string; readonly warnings: string[] }> => {
  await validateLaunch(deps, input);
  const model = input.model ?? deps.config.defaultModel;
  const cwd = input.cwd ?? deps.config.defaultCwd;
  const briefFile = Bun.file(input.brief);
  if (!(await briefFile.exists())) throw new LaunchError(`brief not found: ${input.brief}`);
  const draft: Lane = {
    key: input.key,
    title: input.title,
    thread: input.thread ?? "none",
    brief: input.brief,
    done: input.done,
    cwd,
    model,
    openedAt: iso(deps.clock),
    reportProtocol: "jsonl-v1",
    ...(input.outbox ? { outbox: input.outbox } : {}),
    ...(input.task ? { task: input.task } : {}),
    budget: {
      ...deps.config.supervision.defaults,
      ...deps.config.supervision.lanes?.[input.key],
      // An undefined field is absent, so it keeps the configured ceiling; only null turns one off.
      ...Object.fromEntries(Object.entries(input.budget ?? {}).filter(([, value]) => value !== undefined)),
    },
    activityPaths: input.activityPaths ?? [],
  };
  // A damaged journal line is a warning: it must not keep a lane from starting or hide the lessons around it.
  const { lessons, problems } = new Lessons(deps.config.stateDir).forRepo(cwd);
  return {
    lane: draft,
    warnings: problems.map((problem) => `LESSON_WARNING ${problem}`),
    preamble: `${renderLessons(lessons)}${BRIEF_START}\n${await renderBrief(originalBrief(await briefFile.text()))}\n${footer(draft, deps.config.leadPane, deps.config.repoIdentities, hostedCli(deps), deps.config.inboxDir ? "inbox" : leadSendArgv(leadKind(deps), deps.config.leadPane), (input.agent ?? basename(deps.config.agentCommand[0] ?? "")) === "pi", input.rules)}`,
  };
};

export const launchLane = async (
  deps: FlowDeps,
  input: LaunchInput,
): Promise<{ readonly lane: Lane; readonly startup: string; readonly warnings: string[] }> => {
  const prepared = await prepareLaunch(deps, input);
  return { ...(await startLane(deps, input, prepared.lane, prepared.preamble)), warnings: prepared.warnings };
};

const startLane = async (
  deps: FlowDeps,
  input: LaunchInput,
  draft: Lane,
  preamble: string,
): Promise<{ readonly lane: Lane; readonly startup: string }> => {
  const { model = deps.config.defaultModel, cwd = deps.config.defaultCwd } = input;
  await Bun.write(input.brief, preamble);
  const rts = runtimesOf(deps);
  const group = deps.config.laneWorkspace || undefined;
  const piLaunch = input.agent === "pi" || ["pi", "lane-pi"].includes(basename(deps.config.agentCommand[0] ?? ""));
  const runId = piLaunch ? randomUUID() : undefined;
  let hosted: boolean;
  let ref: SessionRef;
  try {
    hosted = AGENT_SESSION_KINDS.has(rts.lane.kind);
    // #197: the state dir may come from the config file, so the lane gets it absolute (DORI_CONFIG: laneLaunchEnv).
    const env = hosted
      ? {}
      : {
          ...laneEnv(deps),
          DORI_STATE_DIR: resolve(deps.config.stateDir),
          ...(runId
            ? {
                IYEN_SUBSCRIPTION_RUN_ID: runId,
                IYEN_SUBSCRIPTION_MODEL: model,
                IYEN_SUBSCRIPTION_STARTUP_MS: String(deps.config.startupWaitSeconds * 1000),
              }
            : {}),
        };
    const spec = { name: input.key, role: "lane", container: "tab", cwd, env, model } as const;
    ref = await rts.lane.create(group === undefined ? spec : { ...spec, group });
  } catch (e) {
    if (e instanceof LaunchError) throw e;
    throw new LaunchError(`session create failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  const pane = ref.id;
  // Registered before the agent starts: dori report refuses an unknown key, so a fast lane's first report would be lost.
  const lane: Lane = { ...draft, ...sessionFields(ref), ...(ref.runtime === "hc" ? { hcTerminal: ref.id } : {}) };
  const shown = await recordLaunch(deps, lane, pane);
  const prompt = `${deps.config.launchKeywords}. Read and execute the lane brief at ${input.agentBrief ?? input.brief} in full. You are the ${input.key} lane; report as the brief's footer says.`;
  try {
    const command = fill(deps.config.agentCommand, { model, prompt }).map(quoteForPane).join(" ");
    await rts.for(ref).start(ref, hosted ? prompt : ref.runtime === "hc" ? "exec " + command : command);
  } catch (e) {
    return { lane, startup: `STARTUP_ERROR ${input.key} ${pane}: start failed: ${lastLines(String(e))}` };
  }
  const startup = runId
    ? await piStartupCheck(deps, ref, input.key, runId, model)
    : await startupCheck(deps, rts, ref, input.key, cwd);
  const outcome = !runId && (await closedMeanwhile(deps, rts, ref, input.key)) ? `STARTUP_DONE ${input.key}` : startup;
  return { lane, startup: outcome + shown };
};

const piStartupCheck = async (
  deps: FlowDeps,
  ref: SessionRef,
  key: string,
  runId: string,
  model: string,
): Promise<string> => {
  if (!deps.subscriptionState) return `STARTUP_UNCONFIRMED ${key} ${ref.id}: first-response observer unavailable`;
  const end = deps.clock.now() + deps.config.startupWaitSeconds * 1000;
  const requested = model.replace(/^anthropic-subscription\//, "claude-sdk/");
  while (deps.clock.now() <= end) {
    const state = await deps.subscriptionState(ref, runId);
    if (state?.runId === runId) {
      if (state.errorKind) return `STARTUP_ERROR ${key} ${ref.id}: ${state.errorKind}; run ${runId}`;
      if (state.responseAt) {
        if (!state.actualModel || state.actualModel === "확인 불가")
          return `STARTUP_UNCONFIRMED ${key} ${ref.id}: first response observed; actual model unavailable; run ${runId}`;
        if (state.actualModel !== requested) return `STARTUP_ERROR ${key} ${ref.id}: model_mismatch; run ${runId}`;
        return `STARTUP_OK ${key} ${ref.id}: first response and provider model confirmed; run ${runId}`;
      }
    }
    if (deps.clock.now() >= end) break;
    await deps.clock.sleep(Math.min(1000, end - deps.clock.now()));
  }
  return `STARTUP_UNCONFIRMED ${key} ${ref.id}: no first model response within ${deps.config.startupWaitSeconds} s; run ${runId}`;
};

const startupCheck = async (
  deps: FlowDeps,
  rts: Runtimes,
  ref: SessionRef,
  key: string,
  cwd: string,
): Promise<string> => {
  const pane = ref.id;
  // `done` is hc's word for an agent that ended a turn and waits.
  const ready = (s: string | undefined): boolean =>
    s === "idle" || s === "working" || (ref.runtime === "hc" && s === "done");
  const started = deps.clock.now();
  await deps.clock.sleep(FIRST_CHECK_MS);
  if (await closedMeanwhile(deps, rts, ref, key)) return `STARTUP_DONE ${key}`;
  const screen = await launchScreen(deps, rts, ref, key);
  if (screen === null) return `STARTUP_DONE ${key}`;
  const bad = startupFailure(screen);
  if (bad) return `STARTUP_ERROR ${key} ${pane}: ${bad}`;
  const { status, error } = await launchStatus(rts, ref);
  if (status === "gone" && (await launchFinished(deps, key))) return `STARTUP_DONE ${key}`;
  // No status and no lookup error is an agent still starting (a slow host can take minutes, #202): it is waited for in
  // the goal wait. A lookup error, a `shell` or any other status ends the launch below at once.
  if (ready(status) || (unreported(status) && !error)) {
    const marker = deps.config.goalMarker;
    const hasGoal = async (shown: string): Promise<boolean> =>
      goalShown(shown, marker) ||
      laneGoalActive(deps.config.sessionsDir, cwd, key, started) ||
      (await goallessAgent(rts, ref)) !== undefined;
    const rechecks = Math.max(0, Math.ceil((deps.config.startupWaitSeconds * 1000 - FIRST_CHECK_MS) / RECHECK_MS));
    let shown = screen;
    let current = status;
    for (let check = 0; !ready(current) || (marker && !(await hasGoal(shown))); check++) {
      if (check >= rechecks) {
        const waited = Math.round((deps.clock.now() - started) / 1000);
        return ready(current)
          ? `STARTUP_NO_GOAL ${key} ${pane}: the agent is running but shows no goal after ${waited} s; last lines: ${lastLines(shown)}`
          : `STARTUP_UNCONFIRMED ${key} ${pane}: no ready agent status (${current ?? "none"}) after ${waited} s; last lines: ${lastLines(shown)}`;
      }
      await deps.clock.sleep(RECHECK_MS);
      if (await closedMeanwhile(deps, rts, ref, key)) return `STARTUP_DONE ${key}`;
      const nextScreen = await launchScreen(deps, rts, ref, key);
      if (nextScreen === null) return `STARTUP_DONE ${key}`;
      shown = nextScreen;
      // The goal is only good news while the agent is still running: re-check the status on every re-read.
      const again = await launchStatus(rts, ref);
      current = again.status;
      if (current === "gone" && (await launchFinished(deps, key))) return `STARTUP_DONE ${key}`;
      if (again.error || !(ready(current) || unreported(current))) {
        const lost = again.error
          ? `status lookup failed: ${again.error}`
          : `agent status became ${again.status ?? "none"}`;
        return `STARTUP_UNCONFIRMED ${key} ${pane}: ${lost} while waiting for its goal; last lines: ${lastLines(shown)}`;
      }
      // A late failure stops the agent. A working agent's own output may quote these phrases (a file or log it reads),
      // so only an idle agent with no goal is checked for one; agy never has one, so an idle agy is always checked.
      const checked =
        current !== "working" && (!(await hasGoal(shown)) || (await goallessAgent(rts, ref)) === "antigravity");
      const failed = checked ? startupFailure(shown) : null;
      if (failed) return `STARTUP_ERROR ${key} ${pane}: ${failed}`;
    }
    return `STARTUP_OK ${key} ${pane}`;
  }
  const why = error ? `status lookup failed: ${error}` : `no ready agent status (${status ?? "none"})`;
  return `STARTUP_UNCONFIRMED ${key} ${pane}: ${why}; last lines: ${lastLines(screen)}`;
};

const lastLines = (screen: string): string =>
  screen
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" / ")
    .replace(/\/(Users|home|Volumes|private)\/\S+/g, "(local path)")
    .slice(0, 240) || "(blank)";
