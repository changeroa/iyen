import { loadConfig } from "../config.ts";
import { DEFAULT_LEAD_NAME, DISPATCHER_HEALTH, INBOX_BIN, LEAD_HALT, LEAD_LEASE } from "./config.ts";
import { hcGet } from "./hc.ts";
import { exists, parseJsonSafe, readText, sh } from "./io.ts";
import { launchdList } from "./launchd.ts";

export const name = "status";
export const summary = "One-screen summary of lead, dispatcher, services, inbox, halt";

interface InboxItem {
  eventId: string;
  status: string;
  priority?: string;
}
interface DispatcherHealth {
  pid: number;
  heartbeatAt: string;
  leadPane: string;
}
interface Lease {
  epoch: number;
  pid: number;
  sessionId: string;
  started: string;
  at: string;
}

function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

export async function run(): Promise<number> {
  const { leadPane } = await loadConfig();
  const registered = leadPane.startsWith("hc:") ? leadPane.slice(3) : DEFAULT_LEAD_NAME;
  const [lead, healthRaw, lease, halt, inboxOut, services] = await Promise.all([
    hcGet(registered),
    readText(DISPATCHER_HEALTH),
    readText(LEAD_LEASE),
    exists(LEAD_HALT),
    sh([INBOX_BIN, "list"]),
    launchdList(),
  ]);

  const health = parseJsonSafe<DispatcherHealth>(healthRaw);
  const leaseObj = parseJsonSafe<Lease>(lease);
  const items = parseJsonSafe<InboxItem[]>(inboxOut.stdout) ?? [];
  const byStatus: Record<string, number> = {};
  for (const i of items) byStatus[i.status] = (byStatus[i.status] ?? 0) + 1;

  const line = "─".repeat(72);
  console.log(`iyen status  @ ${new Date().toISOString()}`);
  console.log(line);

  if (lead) {
    const s = lead.status ?? {};
    console.log(
      `lead       ${lead.address}  ${lead.state ?? "?"}  ${s.app ?? "?"}:${s.state ?? "?"}  pid=${lead.foreground?.pid ?? "-"}  turn=${lead.turn ?? 0}`,
    );
    console.log(`           where=${lead.where ?? "(not anchored to a window)"}`);
    if (s.msg) console.log(`           msg=${s.msg}`);
  } else {
    console.log(`lead       (not running)`);
  }

  if (leaseObj) {
    console.log(
      `lease      epoch=${leaseObj.epoch}  pid=${leaseObj.pid}  since=${ago(leaseObj.at)}  session=${leaseObj.sessionId.slice(0, 8)}…`,
    );
  }

  if (health) {
    console.log(`dispatcher pid=${health.pid}  heartbeat=${ago(health.heartbeatAt)}  pane=${health.leadPane}`);
  } else {
    console.log(`dispatcher (no health file)`);
  }

  console.log(`halt       ${halt ? "⚠ present" : "none"}`);

  const stuck = items.filter(
    (i) => i.status === "dispatching" || i.status === "submitted" || i.status === "processing",
  ).length;
  const sumStr =
    Object.entries(byStatus)
      .map(([k, v]) => `${k}:${v}`)
      .join(", ") || "—";
  console.log(`inbox      ${items.length} items  (${sumStr})  stuck=${stuck}`);

  console.log(`services`);
  for (const s of services) {
    const tag = s.pid ? `pid=${s.pid}` : "(idle)";
    console.log(`  ${s.label.padEnd(36)} ${tag}`);
  }

  return 0;
}
