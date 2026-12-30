// Which terminal is the lead's: the `leadPane` of the dispatcher and messenger configs, and the services that read it.
import { execFile } from "node:child_process";
import { chmod, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { root, settings } from "../inbox.mjs";
import { atomic, json } from "../slack-common.mjs";

const CONFIGS = ["slack-runtime.json", "slack-dat-runtime.json", "telegram-runtime.json", "discord-runtime.json", "kakao-runtime.json"];
/** Long-running jobs that keep the `leadPane` they read at start. */
const SERVICES = ["lead-dispatcher", "slack", "slack-dat", "telegram", "discord", "kakao", "watch"].map((name) => `com.iyen.dori.${name}`);
export const DISPATCHER = SERVICES[0];

export const configFiles = (): string[] => [process.env.DORI_CONFIG ?? join(root, "config.json"), ...CONFIGS.map((name) => join(root, name))];

/** The hc name or address the configs give for the lead. */
export const leadTarget = (pane: string | undefined = settings().leadPane): string => (pane?.startsWith("hc:") ? pane.slice(3) : "lead");

/** Writes `patch` into every config that exists and differs, keeping its permissions. Returns the changed files. */
export async function writeConfigs(patch: (path: string, value: Record<string, unknown>) => Record<string, unknown>): Promise<string[]> {
  const changed: string[] = [];
  for (const path of configFiles()) {
    let value: Record<string, unknown> | null;
    try {
      value = await json(path, null);
    } catch {
      // A parse error quotes the file, which may hold what must not be printed.
      throw new Error(`cannot read ${path}`);
    }
    if (!value) continue;
    const next = { ...value, ...patch(path, value) };
    if (JSON.stringify(next) === JSON.stringify(value)) continue;
    const { mode } = await stat(path);
    await atomic(path, next);
    await chmod(path, mode & 0o777);
    changed.push(path);
  }
  return changed;
}

export const registerPane = (pane: string): Promise<string[]> => writeConfigs(() => ({ leadPane: pane }));

const launchctl = (...args: string[]): Promise<boolean> =>
  new Promise((resolve) => execFile("launchctl", args, { timeout: 30_000 }, (error) => resolve(!error)));
const domain = `gui/${process.getuid?.() ?? 501}`;

export const stopService = (label: string): Promise<boolean> => launchctl("bootout", `${domain}/${label}`);
/** A service that was just booted out can refuse for a moment. */
export async function startService(label: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    if (await launchctl("print", `${domain}/${label}`)) return true;
    if (await launchctl("bootstrap", domain, join(homedir(), "Library/LaunchAgents", `${label}.plist`))) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/** Restarts the loaded services, so that they read the configs again. Returns those that did not restart. */
export async function restartServices(labels: readonly string[] = SERVICES): Promise<string[]> {
  const failed: string[] = [];
  for (const label of labels)
    if ((await launchctl("print", `${domain}/${label}`)) && !(await launchctl("kickstart", "-k", `${domain}/${label}`))) failed.push(label);
  return failed;
}

type Terminal = { address: string; agent?: string; cwd?: string; parent?: string };

/**
 * pi does not keep its conversation file open and may rewrite its arguments, so which conversation a window writes
 * cannot be seen. Every local pi window that is neither a lane nor another's helper is named instead; none is stopped.
 */
export async function warnOtherPi(own: (string | undefined)[]): Promise<void> {
  const found = await new Promise<string | null>((resolve) =>
    execFile("hc", ["ls", "--json"], { timeout: 20_000 }, (error, stdout) => resolve(error ? null : stdout)),
  );
  if (found === null) return console.log("다른 pi 창: 확인 못 함 (hc ls 실패)");
  const state: string = settings().stateDir ?? join(root, "state");
  const lanes = join(state.replace(/^~(?=\/)/, homedir()), "lanes");
  const taken = new Set(own);
  for (const file of await readdir(lanes).catch(() => [])) {
    if (file.endsWith(".json")) taken.add((await json(join(lanes, file), null).catch(() => null))?.sessionRef?.id);
  }
  const others = (JSON.parse(found).terminals as Terminal[]).filter(
    ({ address, agent, parent }) => agent === "pi" && !parent && !address.includes("/") && !taken.has(address),
  );
  if (!others.length) return;
  console.log("다른 pi 창이 있어요. 리드와 같은 대화 파일을 쓰고 있는지는 확인할 수 없어요. 그렇다면 직접 닫아 주세요 (끄지 않았어요).");
  for (const { address, cwd } of others) console.log(`  hc:${address} ${cwd ?? ""}`);
}
