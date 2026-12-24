// hc is the terminal multiplexer that owns the live terminals the lead and the workers run under.
import { parseJsonSafe, sh, shInherit } from "./io.ts";

export interface HcTerminal {
  address: string;
  name?: string | null;
  state?: string;
  status?: { app?: string; state?: string; msg?: string };
  foreground?: { name?: string; pid?: number };
  where?: string | null;
  turn?: number;
  labels?: Record<string, string>;
}

export interface HcLs {
  terminals: HcTerminal[];
  machines?: Array<{ name: string; state: string }>;
}

export async function hcGet(target: string): Promise<HcTerminal | null> {
  const r = await sh(["hc", "get", target, "--json"]);
  if (r.code !== 0) return null;
  return parseJsonSafe<HcTerminal>(r.stdout);
}

export async function hcLs(): Promise<HcTerminal[]> {
  const r = await sh(["hc", "ls", "--json"]);
  const data = parseJsonSafe<HcLs>(r.stdout);
  return data?.terminals ?? [];
}

export async function hcAttach(target: string): Promise<number> {
  return await shInherit(["hc", "attach", target]);
}
