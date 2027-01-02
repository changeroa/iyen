import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.ts";
import { readConnection } from "./connection.ts";
import { LEAD_ATTACH, LEAD_CTL, LEAD_DEPENDENCY, LEAD_RESTART, LEAD_START } from "./config.ts";
import { exists, sh, shInherit } from "./io.ts";
import { bootstrapDispatcher, dispatcherLoaded } from "./launchd.ts";
import { overview } from "./overview.ts";

export const name = "lead";
export const summary =
  "Host-only lead registration/control: start | attach [--take-over] (register this terminal, not connect) | stop | restart | preflight";
const USAGE = "iyen lead <start|attach [--take-over]|stop|restart [--reason TEXT]|preflight>";

/** Asked before anything is stopped: a lead started from a checkout without its dependencies would not come up. */
async function canStartHere(): Promise<boolean> {
  // Another control script starts its own copy of the lead.
  if (process.env["IYEN_LEAD_CTL"] || (await exists(LEAD_DEPENDENCY))) return true;
  console.error("iyen lead: the lead's dependencies are not installed in this checkout; nothing was changed");
  console.error(`run \`bun install --frozen-lockfile\` in ${dirname(LEAD_RESTART)}`);
  return false;
}

async function hasControlScript(): Promise<boolean> {
  if (await exists(LEAD_CTL)) return true;
  console.error(`iyen lead: control script not found at ${LEAD_CTL}`);
  console.error("set IYEN_LEAD_CTL to the path of your lead lifecycle script (start | stop | preflight)");
  return false;
}

async function runPassthrough(subcmd: string): Promise<number> {
  if (!(await hasControlScript())) return 2;
  const r = await sh(["bash", LEAD_CTL, subcmd]);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  return r.code;
}

async function restart(args: string[]): Promise<number> {
  let reason: string;
  try {
    reason = parseArgs({ args, options: { reason: { type: "string" } } }).values.reason ?? "not given";
  } catch (error) {
    console.error(`${(error as Error).message}\niyen lead restart [--reason TEXT]`);
    return 2;
  }
  if (!(await hasControlScript()) || !(await canStartHere())) return 2;
  await bringUpDispatcher();
  return await shInherit([process.execPath, LEAD_RESTART, "request", LEAD_CTL, reason]);
}

/** Makes this terminal the lead, shows what it takes over, then runs the pi lead here unless it already does. */
async function attach(args: string[]): Promise<number> {
  if (args.some((arg) => arg !== "--take-over")) {
    console.error("iyen lead attach [--take-over]");
    return 2;
  }
  if ((await loadConfig()).leadTransport === "pi" && !(await canStartHere())) return 2;
  const code = await shInherit([process.execPath, LEAD_ATTACH, ...args]);
  // 10: this terminal already is the lead.
  if (code !== 0 && code !== 10) return code;
  console.log(await overview());
  if (code === 10 || (await loadConfig()).leadTransport !== "pi") return 0;
  // An hc terminal may have no node on its PATH, and pi starts through `env node`.
  const node = Bun.which("node") ?? "/opt/homebrew/opt/node@24/bin/node";
  process.env["PATH"] = `${dirname(node)}:${process.env["PATH"]}`;
  return await shInherit([process.execPath, LEAD_RESTART, "here", node, LEAD_START]);
}

async function bringUpDispatcher(): Promise<void> {
  if (!(await dispatcherLoaded()) && (await bootstrapDispatcher()) !== 0)
    console.error("iyen lead: the dispatcher is not running and did not start; messages stay in the inbox");
}

/** With no lead running, starts the pi lead the way `restart` does and waits for it. Returns whether it had to. */
export async function ensureLead(): Promise<boolean> {
  if ((await sh([process.execPath, LEAD_RESTART, "alive"])).code === 0) return false;
  if (!(await hasControlScript()) || !(await canStartHere()))
    throw new Error("no lead is running and it cannot be started from here");
  await bringUpDispatcher();
  if ((await shInherit([process.execPath, LEAD_RESTART, "ensure", LEAD_CTL])) !== 0)
    throw new Error("the lead did not start; nothing else was started in its place");
  return true;
}

export async function run(args: string[]): Promise<number> {
  if (await readConnection()) {
    console.error("이 기기는 접속용이에요. 아무것도 바꾸지 않았어요. 기존 리드는 iyen attach로 접속해 주세요");
    return 2;
  }
  const action = args[0];
  if (!action) {
    console.error(USAGE);
    return 2;
  }
  switch (action) {
    case "stop":
      if (!(await hasControlScript())) return 2;
      return await shInherit([process.execPath, LEAD_RESTART, "stop", LEAD_CTL]);
    case "start":
      if (!(await hasControlScript()) || !(await canStartHere())) return 2;
      return await shInherit([process.execPath, LEAD_RESTART, "start", LEAD_CTL]);
    case "attach":
      return attach(args.slice(1));
    case "preflight":
      return runPassthrough("preflight");
    case "restart":
      return restart(args.slice(1));
    default:
      console.error(`iyen lead: unknown action "${action}"`);
      return 2;
  }
}
