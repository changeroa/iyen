// `iyen lead restart` runs this. `request` starts `work` in a session of its own, so it outlives the lead that asked.
// Explicit host `iyen lead` runs `ensure`: waited for, and only when no lead lives. Bare `iyen` only connects.
// The dispatcher keeps running: it holds messages while no lead is there, and gives open items to the next lease epoch.
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureIyenSpace } from "../../harness/skills/dori-mode/scripts/src/iyen-space.ts";
import { active, inboxDir, list, readJson, receipt, root, settings } from "../inbox.mjs";
import { ownerAlert } from "../lead-dispatcher.mjs";
import { atomic, json, locked } from "../slack-common.mjs";
import { type Lease, lives, readLease, startOf } from "./lease.ts";
import { leadLink } from "./link.ts";
import { leadTarget, registerPane, restartServices, warnOtherPi } from "./register.ts";
import { enqueueWake } from "./wake-store.ts";

const NAME = "lead";
const DIR = join(root, "state/lead-restart");
const LOG = join(DIR, "restart.log");
const RUN = join(DIR, "run.json");
const TURN_WAIT_MS = Number(process.env.IYEN_LEAD_TURN_WAIT_S ?? 300) * 1_000;
/** The control script has its own, shorter limits; these end one that hangs. */
const STOP_MS = 120_000;
const START_MS = 180_000;

type Run = { pid: number; started: string | null; at: string; reason: string };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text: string) => console.log(`${new Date().toISOString()} ${text}`);

function hc(...args: string[]): Promise<string | null> {
  return new Promise((resolve) => execFile("hc", args, { timeout: 20_000 }, (error, stdout) => resolve(error ? null : stdout)));
}
async function terminal(name = NAME): Promise<{ address: string; state: string; pid?: number; labels?: Record<string, string> } | null> {
  const found = await hc("get", name, "--json");
  return found && JSON.parse(found);
}

/** A lead this command started runs in the terminal named `lead`, whatever `lead attach` registered before. */
async function register(): Promise<void> {
  try {
    if (!(await registerPane(`hc:${NAME}`)).length) return;
    const failed = await restartServices();
    if (failed.length) throw new Error(`did not restart: ${failed.join(", ")}`);
  } catch (error) {
    say(`the lead runs, but it could not be registered everywhere: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

/** The Herdr app on the owner's machine shows a terminal only when it is labelled with one of the app's spaces. */
async function showInApp(): Promise<void> {
  try {
    const place = await terminal();
    if (!place || place.labels?.["herdr.space"]) return;
    const space = await ensureIyenSpace("hc");
    if ((await hc("label", place.address, `herdr.space=${space.id}`, "--json")) === null) throw new Error("hc label failed");
  } catch (error) {
    say(`the lead runs, but it could not be put in the iyen space of the app: ${(error as Error).message}`);
  }
}

const refuseSecond = async (): Promise<void> => {
  const running: Run | null = await json(RUN, null);
  if (await lives(running)) throw new Error(`a restart is already running (pid ${running?.pid}, since ${running?.at}, reason: ${running?.reason}); see ${LOG}`);
};
const recordRun = async (pid: number, reason: string): Promise<void> =>
  atomic(RUN, { pid, started: await startOf(pid), at: new Date().toISOString(), reason } satisfies Run);

const leadLives = async (): Promise<boolean> => lives(await readLease(inboxDir()));

/** `onlyIfGone` never stops a lead, and is content with a restart that already runs. */
async function request(ctl: string, reason: string, onlyIfGone = false): Promise<void> {
  if (settings().leadTransport !== "pi") throw new Error("leadTransport is not pi, so the lead could not start again");
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  await locked(RUN, async () => {
    if (onlyIfGone && ((await lives(await json(RUN, null))) || (await leadLives()))) return;
    await refuseSecond();
    // Without these hc would take the worker for a program of the terminal it is about to close.
    const { HC_TERMINAL_ID: _terminal, HC_SCOPE: _scope, ...env } = process.env;
    const log = await open(LOG, "a", 0o600);
    const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), "work", ctl, reason, ...(onlyIfGone ? ["only-if-gone"] : [])], {
      ...{ cwd: root, env, detached: true, stdio: ["ignore", log.fd, log.fd] },
    });
    await new Promise((resolve, reject) => worker.once("spawn", resolve).once("error", reject));
    worker.unref();
    await log.close();
    await recordRun(worker.pid as number, reason);
  });
  if (!onlyIfGone) console.log(`The lead restarts when its current turn ends, at the latest in ${TURN_WAIT_MS / 1_000}s. Log: ${LOG}`);
}

/** Recorded like a restart: until this lead has its lease, `iyen lead` waits instead of starting its own. */
async function startLead(ctl: string): Promise<void> {
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  await locked(RUN, async () => {
    await refuseSecond();
    await recordRun(process.pid, "iyen lead start");
  });
  process.exitCode = spawnSync("bash", [ctl, "start"], { stdio: "inherit" }).status ?? 1;
  if (process.exitCode !== 0) return;
  await register();
  await showInApp();
  await warnOtherPi([(await terminal())?.address]);
}

/**
 * Starts the lead in this terminal, for `lead attach`. Recorded until it has its lease, so that `iyen lead` waits for it
 * instead of starting another.
 */
async function here(command: string[]): Promise<void> {
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  await locked(RUN, async () => {
    await refuseSecond();
    await recordRun(process.pid, "iyen lead attach");
  });
  const [program, ...args] = command;
  const child = spawn(program, args, { stdio: "inherit" });
  let ended: number | null = null;
  const exit = new Promise<number>((resolve) => {
    const done = (code: number) => resolve((ended = code));
    child.once("error", () => done(1)).once("exit", (code) => done(code ?? 1));
  });
  while (ended === null && !(await leadLives())) await pause(500);
  await rm(RUN, { force: true });
  process.exitCode = await exit;
  if (process.exitCode !== 0) console.error("iyen lead attach: 리드 시작 단계 실패");
}

/** The work goes on if this is interrupted, and a second `iyen lead` waits for the same one. */
async function ensure(ctl: string): Promise<void> {
  if (await leadLives()) return;
  console.error(`No lead is running; starting it. Log: ${LOG}`);
  await request(ctl, "리드가 꺼져 있어 iyen으로 시작", true);
  while (await lives(await json(RUN, null))) await pause(500);
  if (!(await leadLives())) throw new Error(`the lead did not start; see ${LOG}`);
}

function control(ctl: string, action: string, limit: number, env: Record<string, string> = {}): Promise<void> {
  say(`${action} …`);
  return new Promise((resolve) => {
    const child = spawn("bash", [ctl, action], { env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "inherit", "inherit"] });
    const timer = setTimeout(() => process.kill(-(child.pid as number), "SIGKILL"), limit);
    const finish = (ended: string) => {
      clearTimeout(timer);
      say(`${action}: ${ended}`);
      resolve();
    };
    child.once("error", (error) => finish(error.message)).once("close", (code, signal) => finish(signal ?? `exit ${code}`));
  });
}

async function turnEnd(inbox: string): Promise<void> {
  const link = leadLink(inbox);
  for (const end = Date.now() + TURN_WAIT_MS; Date.now() < end; await pause(1_000)) {
    if (!(await lives(await readLease(inbox)))) return say("no lead is running");
    if ((await link.state()) === "idle") return say("the turn has ended");
  }
  say("the turn did not end in time; stopping anyway");
}

/** Whether process `pid` runs under `top`, the first process of a terminal. */
function runsUnder(pid: number, top: number): boolean {
  for (let at = pid, i = 0; at > 1 && i < 32; i++) {
    if (at === top) return true;
    at = Number(spawnSync("ps", ["-o", "ppid=", "-p", String(at)], { encoding: "utf8" }).stdout);
  }
  return false;
}

/**
 * The terminal the control script is told to stop, which it also closes. An attached lead runs in a terminal of another
 * name. The registration can outlive it, so that terminal is named only while the living lead runs in it: otherwise it
 * may hold nothing but the owner's shell.
 */
async function stopTarget(): Promise<{ name: string; address?: string }> {
  const attached = leadTarget();
  const found = attached === NAME ? null : await terminal(attached);
  if (found?.state !== "live") return { name: NAME };
  if (settings().leadTransport === "pi") {
    const lease = await readLease(inboxDir());
    if (!(await lives(lease)) || !found.pid || !runsUnder((lease as Lease).pid, found.pid)) return { name: NAME };
  }
  return { name: attached, address: found.address };
}

/** Returns what is in the way of a new lead. The script may give up after the lead has ended; then it is asked once more. */
async function stop(ctl: string, inbox: string): Promise<string | null> {
  const { name: target } = await stopTarget();
  for (let i = 0; i < 2; i++) {
    await control(ctl, "stop", STOP_MS, { LEAD_NAME: target });
    if (await lives(await readLease(inbox))) return "리드가 멈추지 않아 새로 시작하지 않았어요";
    if ((await terminal(target))?.state !== "live") return null;
  }
  return `리드는 끝났지만 hc 창 ${NAME}이 닫히지 않아 새로 시작하지 못했어요`;
}

/** `iyen lead stop`: the script stops and closes the terminal it is told, so an attached lead's has to be named. */
async function stopLead(ctl: string): Promise<void> {
  const { name: target, address } = await stopTarget();
  if (target !== NAME) console.log(`attach한 리드 창 hc:${address}의 리드를 멈추고 창을 닫아요`);
  process.exitCode = spawnSync("bash", [ctl, "stop"], { env: { ...process.env, LEAD_NAME: target }, stdio: "inherit" }).status ?? 1;
  if (process.exitCode === 0 && settings().leadTransport === "pi" && (await leadLives())) throw new Error("리드가 아직 돌고 있어요");
}

async function start(ctl: string, inbox: string, after: number): Promise<Lease | null> {
  await control(ctl, "start", START_MS);
  const [lease, place, state] = [await readLease(inbox), await terminal(), await leadLink(inbox).state()];
  const up = lease && lease.epoch > after && (await lives(lease)) && state !== "missing" && place?.state === "live" && place.labels?.role === "lead";
  if (up) say(`the lead runs: ${place.address}, pid ${lease.pid}, epoch ${lease.epoch}, session ${lease.sessionId}`);
  return up ? lease : null;
}

/** What a failed start left in the terminal may still be starting, which the control script does not take for a lead. */
async function clearFailedStart(): Promise<void> {
  await hc("keep", NAME, "--off");
  await hc("kill", NAME);
  for (let i = 0; i < 10 && (await terminal())?.state === "live"; i++) await pause(1_000);
}

function wake(inbox: string, reason: string, open: string[], before: Lease | null, lease: Lease | null): void {
  const text = [
    `리드가 다시 시작됐어요. 이유: ${reason}`,
    open.length ? `멈출 때 하던 항목: ${open.join(", ")}. 수신함이 한 번씩 다시 건네니 따로 시작하지 마세요.` : "멈출 때 하던 항목은 없었어요.",
    ...(before && lease && before.sessionId !== lease.sessionId ? [`이전 대화가 아니라 새 대화로 시작됐어요. 이전 세션은 ${before.sessionId}이고 ${join(root, "pi-lead/sessions")}에 있어요.`] : []),
  ].join("\n");
  enqueueWake({ id: `restart-${randomUUID()}`, text }, inbox);
}

async function alertOwner(detail: string): Promise<void> {
  say(`FAILED: ${detail}`);
  const slack = readJson(process.env.DORI_SLACK_CONFIG ?? join(root, "slack-runtime.json"), {});
  await ownerAlert({ ...slack, ...settings() }, slack)({ id: "lead-restart", reason: "lead_restart_failed", detail: `${detail} (기록: ${LOG})` });
}

async function work(ctl: string, reason: string, onlyIfGone: boolean): Promise<void> {
  say(`restart: ${reason}`);
  const inbox = inboxDir();
  if (onlyIfGone && (await leadLives())) return say("a lead is running; nothing to start");
  await turnEnd(inbox);
  const before = await readLease(inbox);
  const obstacle = await stop(ctl, inbox);
  if (obstacle) return alertOwner(obstacle);
  const open = list(inbox).filter((item) => active(item) && !readJson(receipt(inbox, item.eventId, "finish"))).map(({ eventId }) => eventId);
  let lease = await start(ctl, inbox, before?.epoch ?? 0);
  if (!lease) {
    say("the lead did not come up; one more try");
    await clearFailedStart();
    if (!(await stop(ctl, inbox))) lease = await start(ctl, inbox, before?.epoch ?? 0);
  }
  wake(inbox, reason, open, before, lease);
  if (lease) await register();
  // After the wake, so an app document that hangs cannot hold it back.
  if (lease) await showInApp();
  if (!lease) await alertOwner("리드가 두 번 시도해도 올라오지 않았어요");
}

if (import.meta.main) {
  const [action, ctl, reason, mode] = process.argv.slice(2);
  try {
    if (action === "work") await work(ctl, reason, mode === "only-if-gone");
    else if (action === "alive") process.exitCode = (await leadLives()) ? 0 : 1;
    else if (action === "ensure") await ensure(ctl);
    else if (action === "start") await startLead(ctl);
    else if (action === "stop") await stopLead(ctl);
    else if (action === "here") await here(process.argv.slice(3));
    else await request(ctl, reason);
  } catch (error) {
    if (action === "work") await alertOwner((error as Error).message);
    else console.error(`iyen lead ${action === "request" ? "restart" : action}: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
