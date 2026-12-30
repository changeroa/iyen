import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { enqueue } from "../inbox.mjs";
import { atomic, json, locked, selectedConfigPath } from "../slack-common.mjs";

/** Settled alarms and commands stay this long, so a report's log can still be read. */
export const KEEP_MS = 30 * 24 * 3_600_000;

export type Alarm = {
  id: string;
  note: string;
  due: string;
  state: "armed" | "fired" | "cancelled";
  createdAt: string;
  settledAt?: string;
};
export type WakeEvent = { source: "wake"; id: string; text: string; at: string };

/** The lead set it itself, so it may act on it in Slack, as on the other monitor events. */
export const enqueueWake = (event: Omit<WakeEvent, "source" | "at"> & { at?: string; log?: string }, dir: string): boolean =>
  enqueue({ ...event, source: "wake", owner: true, config: selectedConfigPath() }, dir);

export type Unreadable = { file: string; reason: string };

export async function readRecords<T>(dir: string): Promise<{ records: T[]; unreadable: Unreadable[] }> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const records: T[] = [];
  const unreadable: Unreadable[] = [];
  for (const name of (await readdir(dir)).filter((name) => name.endsWith(".json"))) {
    try {
      const record = await json(join(dir, name), null);
      if (record) records.push(record as T);
    } catch (error) {
      unreadable.push({ file: join(dir, name), reason: (error as NodeJS.ErrnoException).code ?? "JSON이 깨져 있어요" });
    }
  }
  return { records, unreadable };
}

/** Alarms on disk. `enqueue` must refuse an id it already holds: that is what makes a repeated fire harmless. */
export class WakeStore {
  readonly dir: string;
  private readonly enqueue: (event: WakeEvent) => unknown;
  private readonly now: () => number;

  constructor(options: { dir: string; enqueue: (event: WakeEvent) => unknown; now?: () => number }) {
    this.dir = options.dir;
    this.enqueue = options.enqueue;
    this.now = options.now ?? Date.now;
  }

  private path(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("invalid_alarm");
    return join(this.dir, `${id}.json`);
  }

  async arm(note: string, due: number): Promise<Alarm> {
    if (!note.trim() || !Number.isFinite(due)) throw new Error("note_and_due_required");
    const alarm: Alarm = {
      id: randomUUID(),
      note,
      due: new Date(due).toISOString(),
      state: "armed",
      createdAt: new Date(this.now()).toISOString(),
    };
    await atomic(this.path(alarm.id), alarm);
    return alarm;
  }

  /** A damaged record is left out, so it cannot hold back the others; `unreadable` names it. */
  async list(): Promise<Alarm[]> {
    return (await readRecords<Alarm>(this.dir)).records.sort((a, b) => a.due.localeCompare(b.due));
  }

  cancel(id: string): Promise<boolean> {
    return this.settle(id, "cancelled");
  }

  /** Puts every due alarm in the inbox, then marks it. Stopping between the two repeats the put on the next tick. */
  async tick(): Promise<string[]> {
    const fired: string[] = [];
    for (const alarm of await this.list()) {
      if (this.now() - Date.parse(alarm.settledAt ?? "") > KEEP_MS) await rm(this.path(alarm.id), { force: true });
      if (alarm.state !== "armed" || Date.parse(alarm.due) > this.now()) continue;
      const put = () => this.enqueue({ source: "wake", id: alarm.id, text: alarm.note, at: alarm.due });
      if (await this.settle(alarm.id, "fired", put)) fired.push(alarm.id);
    }
    return fired;
  }

  private settle(id: string, state: "fired" | "cancelled", before?: () => unknown): Promise<boolean> {
    const path = this.path(id);
    return locked(path, async () => {
      const alarm: Alarm | null = await json(path, null);
      if (alarm?.state !== "armed") return false;
      await before?.();
      await atomic(path, { ...alarm, state, settledAt: new Date(this.now()).toISOString() });
      return true;
    });
  }
}
