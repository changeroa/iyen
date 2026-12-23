import { join } from "node:path";
import { assertLeadMay } from "../lead-mode.mjs";
import { atomic, json, locked } from "../slack-common.mjs";

export type Lease = { epoch: number; pid: number; sessionId: string; at: string };

export const leasePath = (dir: string): string => join(dir, "lead-lease.json");
export const readLease = (dir: string): Promise<Lease | null> => json(leasePath(dir), null);

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** One lead receives messages. A second one is refused while the holder's process lives, however long it is silent. */
export async function claimLease(
  dir: string,
  self: { pid: number; sessionId: string },
  { alive = running, now = Date.now }: { alive?: (pid: number) => boolean; now?: () => number } = {},
): Promise<Lease> {
  assertLeadMay("lease");
  return locked(leasePath(dir), async () => {
    const held = await readLease(dir);
    if (held && held.pid !== self.pid && alive(held.pid)) throw new Error(`lead_already_running:${held.pid}`);
    const lease = { epoch: (held?.epoch ?? 0) + 1, ...self, at: new Date(now()).toISOString() };
    await atomic(leasePath(dir), lease);
    return lease;
  });
}
