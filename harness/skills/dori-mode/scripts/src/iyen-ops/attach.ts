import { DEFAULT_LEAD_NAME } from "./config.ts";
import { hcAttach } from "./hc.ts";

export const name = "attach";
export const summary = "Attach to an hc terminal (default: lead)";

export async function run(args: string[]): Promise<number> {
  const target = args[0] ?? DEFAULT_LEAD_NAME;
  return await hcAttach(target);
}
