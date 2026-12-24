import { parseArgs } from "node:util";
import { LEAD_CTL, LEAD_RESTART } from "./config.ts";
import { exists, sh, shInherit } from "./io.ts";
import { bootstrapDispatcher, dispatcherLoaded } from "./launchd.ts";

export const name = "lead";
export const summary = "Lead ops: stop | start-pi | restart [--reason TEXT] | preflight";

async function hasControlScript(): Promise<boolean> {
  if (await exists(LEAD_CTL)) return true;
  console.error(`iyen lead: control script not found at ${LEAD_CTL}`);
  console.error("set IYEN_LEAD_CTL to the path of your lead lifecycle script (stop | start-pi | preflight)");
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
  if (!(await hasControlScript())) return 2;
  await bringUpDispatcher();
  return await shInherit([process.execPath, LEAD_RESTART, "request", LEAD_CTL, reason]);
}

async function bringUpDispatcher(): Promise<void> {
  if (!(await dispatcherLoaded()) && (await bootstrapDispatcher()) !== 0)
    console.error("iyen lead: the dispatcher is not running and did not start; messages stay in the inbox");
}

/** With no lead running, starts the pi lead the way `restart` does and waits for it. Returns whether it had to. */
export async function ensureLead(): Promise<boolean> {
  if ((await sh([process.execPath, LEAD_RESTART, "alive"])).code === 0) return false;
  if (!(await hasControlScript())) throw new Error("no lead is running and it cannot be started without its script");
  await bringUpDispatcher();
  if ((await shInherit([process.execPath, LEAD_RESTART, "ensure", LEAD_CTL])) !== 0)
    throw new Error("the lead did not start; nothing else was started in its place");
  return true;
}

export async function run(args: string[]): Promise<number> {
  const action = args[0];
  if (!action) {
    console.error("iyen lead <stop|start-pi|restart [--reason TEXT]|preflight>");
    return 2;
  }
  switch (action) {
    case "stop":
      return runPassthrough("stop");
    case "start-pi":
      if (!(await hasControlScript())) return 2;
      return await shInherit([process.execPath, LEAD_RESTART, "start-pi", LEAD_CTL]);
    case "preflight":
      return runPassthrough("preflight");
    case "restart":
      return restart(args.slice(1));
    default:
      console.error(`iyen lead: unknown action "${action}"`);
      return 2;
  }
}
