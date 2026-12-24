import { execFile } from "node:child_process";
import { join } from "node:path";
import { assertLeadMay } from "../lead-mode.mjs";
import { atomic, json, locked } from "../slack-common.mjs";

/** `started` tells the holder from a later process that got the same pid, as after a reboot. */
export type Lease = { epoch: number; pid: number; started: string | null; sessionId: string; at: string };

export const leasePath = (dir: string): string => join(dir, "lead-lease.json");
export const readLease = (dir: string): Promise<Lease | null> => json(leasePath(dir), null);

export const startOf = (pid: number): Promise<string | null> =>
  new Promise((resolve, reject) =>
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }, (error, stdout) =>
      error && error.code !== 1 ? reject(error) : resolve(stdout.trim() || null),
    ),
  );

/** One lead receives messages. A second one is refused while the holder's process lives, however long it is silent. */
export async function claimLease(
  dir: string,
  self: { pid: number; sessionId: string },
  { started = startOf, now = Date.now }: { started?: (pid: number) => Promise<string | null>; now?: () => number } = {},
): Promise<Lease> {
  assertLeadMay("lease", dir);
  return locked(leasePath(dir), async () => {
    const held = await readLease(dir);
    const holder = held && held.pid !== self.pid ? await started(held.pid) : null;
    if (held && holder && holder === held.started) throw new Error(`lead_already_running:${held.pid}`);
    const lease = { epoch: (held?.epoch ?? 0) + 1, ...self, started: await started(self.pid), at: new Date(now()).toISOString() };
    await atomic(leasePath(dir), lease);
    return lease;
  });
}
