import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HerdrRuntime } from "../../../../src/runtime/herdr/index.ts";
import type { SessionRef } from "../../../../src/runtime/types.ts";
import { LockBusyError, takeLock } from "./checkpoint-lock.ts";
import type { Lane, LaneStatus } from "./lane-types.ts";

export type { Lane, LaneStatus } from "./lane-types.ts";

export const LANE_KEY = /^[a-z0-9][a-z0-9._-]{1,60}$/;
/**
 * `lead` names the lead, never a lane: records the lead writes (lessons with `lane: "lead"`) and lead-only checks tell
 * the two apart by this key, so launch and adopt refuse it. LANE_KEY stays as it is because those records still carry it,
 * and keys are lowercase-only, so the exact match is the whole check.
 */
export const RESERVED_LANE_KEY = "lead";

/** Records written before runtimes existed name a herdr pane (and tab): the only runtime the skill spoke then. */
const LEGACY_RUNTIME = new HerdrRuntime().kind;

/** A record as read: an older one gains `sessionRef` from its `pane`/`tab`; a newer one keeps what it stored. */
export const upgradeLane = (lane: Lane): Lane =>
  lane.sessionRef || !lane.pane
    ? lane
    : {
        ...lane,
        sessionRef: {
          runtime: /^t\d+[a-z0-9]*$/.test(lane.pane) ? "hc" : LEGACY_RUNTIME,
          id: lane.pane,
          ...(lane.tab ? { container: lane.tab } : {}),
        },
      };

/** The lane's session, whichever way the record was written (or built in memory). */
export const sessionOf = (lane: Lane): SessionRef | undefined => upgradeLane(lane).sessionRef;

/** The fields a lane record stores for a session: the ref itself and the `pane`/`tab` mirror. */
export const sessionFields = (ref: SessionRef): Pick<Lane, "sessionRef" | "pane" | "tab"> => ({
  sessionRef: ref,
  pane: ref.id,
  ...(ref.container ? { tab: ref.container } : {}),
});

const sameSession = (a: SessionRef | undefined, b: SessionRef): boolean =>
  a !== undefined && a.runtime === b.runtime && a.id === b.id;

export const statusOf = (lane: Lane): LaneStatus => (lane.closedAt ? "closed" : (lane.status ?? "working"));

export const withStatus = (
  lane: Lane,
  status: LaneStatus,
  note: string,
  at: string,
  patch: Partial<Lane> = {},
): Lane => ({
  ...lane,
  ...patch,
  status,
  history: [...(lane.history ?? []), { at, status, note }],
});

const LOCK_WAIT_MS = 5_000;

export class StaleLaneError extends Error {
  constructor(key: string, status: LaneStatus) {
    super(`lane ${key} changed since it was read (now ${status}); read it again and retry`);
  }
}

export const ignoreStale = (error: unknown): void => {
  if (!(error instanceof StaleLaneError)) throw error;
};

const follows = (stored: Lane, next: Lane): boolean => {
  // A closed key may be launched again: that record starts its own history with a new openedAt.
  // A cancelled record is final: a close that read the lane before the cancel must not turn it into a completion.
  if (statusOf(stored) === "closed")
    return next.openedAt !== stored.openedAt || (!stored.cancelled && statusOf(next) === "closed");
  return (stored.history ?? []).every((entry, i) => {
    const same = next.history?.[i];
    return same?.at === entry.at && same.status === entry.status && same.note === entry.note;
  });
};

export class Registry {
  readonly dir: string;
  constructor(stateDir: string) {
    this.dir = join(stateDir, "lanes");
  }

  path(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  async read(key: string): Promise<Lane | null> {
    const f = Bun.file(this.path(key));
    return (await f.exists()) ? upgradeLane((await f.json()) as Lane) : null;
  }

  async update(key: string, patch: (lane: Lane) => Lane): Promise<void> {
    await this.exclusive(key, () => {
      const stored = this.stored(key);
      if (stored) this.replace(patch(stored));
    });
  }

  /**
   * Refuses a record built from an old read: every status change appends to `history`, so the stored history must be
   * the start of the new one. Without this a slow reader erases a claim or an objection made while it worked.
   */
  async write(lane: Lane): Promise<void> {
    await this.exclusive(lane.key, () => {
      const stored = this.stored(lane.key);
      if (stored && !follows(stored, lane)) throw new StaleLaneError(lane.key, statusOf(stored));
      // Set only through update(): a caller that read the lane before the change must not undo it.
      const kept = stored ? { ...lane, silenceAlertedFor: stored.silenceAlertedFor } : lane;
      this.replace(stored && lane.sessionRef?.runtime === "hc" ? { ...kept, hcTerminal: stored.hcTerminal } : kept);
    });
  }

  private stored(key: string): Lane | null {
    try {
      return upgradeLane(JSON.parse(readFileSync(this.path(key), "utf8")) as Lane);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  // temp file + rename so a concurrent reader never sees a half-written lane
  private replace(lane: Lane): void {
    const tmp = `${this.path(lane.key)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(lane, null, 1));
    renameSync(tmp, this.path(lane.key));
  }

  /** `change` is synchronous, so the lock is held for one read and one rename. */
  private async exclusive(key: string, change: () => void): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      let release: () => void;
      try {
        release = takeLock(this.path(key), "lane record", key, Date.now());
      } catch (error) {
        if (!(error instanceof LockBusyError) || Date.now() >= deadline) throw error;
        await Bun.sleep(10);
        continue;
      }
      try {
        return change();
      } finally {
        release();
      }
    }
  }

  // Reading never creates the lanes directory (dori boot is read-only); write() creates it.
  private files(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => join(this.dir, f));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }

  async list(): Promise<Lane[]> {
    const lanes: Lane[] = [];
    for (const f of this.files()) lanes.push(upgradeLane((await Bun.file(f).json()) as Lane));
    return lanes;
  }

  /** Like list(), but a lane file that cannot be read, parsed, or holds no lane key is returned in `unreadable` instead of throwing. */
  async scan(): Promise<{ lanes: Lane[]; unreadable: string[] }> {
    const lanes: Lane[] = [];
    const unreadable: string[] = [];
    for (const f of this.files()) {
      try {
        const lane: unknown = await Bun.file(f).json();
        if (typeof lane !== "object" || lane === null || !("key" in lane) || typeof lane.key !== "string")
          throw new Error("not a lane record");
        lanes.push(upgradeLane(lane as Lane));
      } catch {
        unreadable.push(f);
      }
    }
    return { lanes, unreadable };
  }

  async open(): Promise<Lane[]> {
    return (await this.list()).filter((l) => statusOf(l) !== "closed");
  }

  /**
   * The open lane in session `ref`. A record keyed `lead` (registered before the key was reserved) is never returned, so a
   * session lookup cannot mistake the lead for a lane; that record is still read by its key, listed, and closed by hand.
   */
  async bySession(ref: SessionRef | undefined): Promise<Lane | null> {
    if (!ref) return null;
    return (await this.open()).find((l) => sameSession(l.sessionRef, ref) && l.key !== RESERVED_LANE_KEY) ?? null;
  }
}
