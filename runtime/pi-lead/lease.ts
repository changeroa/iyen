import { execFile } from "node:child_process";
import { join } from "node:path";
import { assertLeadMay } from "../lead-mode.mjs";
import { atomic, json, locked } from "../slack-common.mjs";

/** `started` tells the holder from a later process that got the same pid, as after a reboot. */
export type Lease = { epoch: number; pid: number; started: string | null; sessionId: string; at: string };

export const leasePath = (dir: string): string => join(dir, "lead-lease.json");
export const readLease = (dir: string): Promise<Lease | null> => json(leasePath(dir), null);

/** `ps` prints local time, so the zone is fixed: a shell with another TZ must read the same start. */
export const startOf = (pid: number, zone: { TZ?: string } = { TZ: "UTC" }): Promise<string | null> =>
  new Promise((resolve, reject) =>
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", ...zone } }, (error, stdout) =>
      error && error.code !== 1 ? reject(error) : resolve(stdout.trim() || null),
    ),
  );

/** Whether the recorded process still runs. A record from before times were UTC holds local time, so that is read too. */
export const lives = async (held: { pid: number; started: string | null } | null, started = startOf): Promise<boolean> =>
  !!held?.started && (held.started === (await started(held.pid)) || held.started === (await started(held.pid, {})));

/** One lead receives messages. A second one is refused while the holder's process lives, however long it is silent. */
export async function claimLease(
  dir: string,
  self: { pid: number; sessionId: string },
  { started = startOf, now = Date.now }: { started?: typeof startOf; now?: () => number } = {},
): Promise<Lease> {
  assertLeadMay("lease", dir);
  return locked(leasePath(dir), async () => {
    const held = await readLease(dir);
    if (held && held.pid !== self.pid && (await lives(held, started))) throw new Error(`lead_already_running:${held.pid}`);
    const lease = { epoch: (held?.epoch ?? 0) + 1, ...self, started: await started(self.pid), at: new Date(now()).toISOString() };
    await atomic(leasePath(dir), lease);
    return lease;
  });
}
