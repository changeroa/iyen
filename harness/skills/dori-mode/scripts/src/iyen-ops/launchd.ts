import { DISPATCHER_PLIST, LAUNCHD_DISPATCHER, LAUNCHD_DOMAIN, SERVICE_PREFIX } from "./config.ts";
import { sh } from "./io.ts";

export async function bootoutDispatcher(): Promise<number> {
  const r = await sh(["launchctl", "bootout", `${LAUNCHD_DOMAIN}/${LAUNCHD_DISPATCHER}`]);
  return r.code;
}

export async function bootstrapDispatcher(): Promise<number> {
  const r = await sh(["launchctl", "bootstrap", LAUNCHD_DOMAIN, DISPATCHER_PLIST]);
  return r.code;
}

export interface ServiceRow {
  pid: number | null;
  exit: number;
  label: string;
}

export async function launchdList(): Promise<ServiceRow[]> {
  const r = await sh(["launchctl", "list"]);
  const out: ServiceRow[] = [];
  const re = new RegExp(`^(\\S+)\\s+(\\S+)\\s+(${SERVICE_PREFIX.replace(/\./g, "\\.")}\\.[\\w.-]+)$`);
  for (const line of r.stdout.split("\n")) {
    const m = line.match(re);
    if (!m) continue;
    out.push({
      pid: m[1] === "-" ? null : Number(m[1]),
      exit: Number(m[2]),
      label: m[3]!,
    });
  }
  return out;
}
