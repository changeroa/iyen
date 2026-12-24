import { LEAD_CTL } from "./config.ts";
import { exists, sh } from "./io.ts";
import { bootoutDispatcher, bootstrapDispatcher } from "./launchd.ts";

export const name = "lead";
export const summary = "Lead ops: stop | start-pi | restart | preflight";

async function runPassthrough(subcmd: string): Promise<number> {
  if (!(await exists(LEAD_CTL))) {
    console.error(`iyen lead: control script not found at ${LEAD_CTL}`);
    console.error("set IYEN_LEAD_CTL to the path of your lead lifecycle script (stop | start-pi | preflight)");
    return 2;
  }
  const r = await sh(["bash", LEAD_CTL, subcmd]);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  return r.code;
}

async function restart(): Promise<number> {
  console.log("→ bootout dispatcher");
  await bootoutDispatcher();
  console.log("→ lead stop");
  await runPassthrough("stop");
  console.log("→ lead start-pi");
  const code = await runPassthrough("start-pi");
  if (code !== 0) {
    console.error("iyen lead restart: start-pi failed; dispatcher left down for inspection");
    return code;
  }
  console.log("→ bootstrap dispatcher");
  const dc = await bootstrapDispatcher();
  return dc;
}

export async function run(args: string[]): Promise<number> {
  const action = args[0];
  if (!action) {
    console.error("iyen lead <stop|start-pi|restart|preflight>");
    return 2;
  }
  switch (action) {
    case "stop":
      return runPassthrough("stop");
    case "start-pi":
      return runPassthrough("start-pi");
    case "preflight":
      return runPassthrough("preflight");
    case "restart":
      return restart();
    default:
      console.error(`iyen lead: unknown action "${action}"`);
      return 2;
  }
}
