import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LaneEvent } from "./lane-events.ts";

/** A restart replays snapshots. Publish before advancing the local transition counter, using the same inbox id on retry. */
export function helperEvents(stateDir: string, inboxDir: string) {
  const folder = join(stateDir, "helper-events");
  return (event: LaneEvent) => {
    if (!event.helperParent) return;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(event.terminal).digest("hex").slice(0, 24),
      path = join(folder, key + ".txt");
    const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    if (event.kind === "created" && previous) return;
    const stop = ["lost", "finished", "removed"].includes(event.kind),
      state = stop ? "stopped" : event.kind === "status" ? event.status : event.kind;
    if (previous?.state === state) return;
    const revision = (previous?.revision ?? 0) + 1;
    const local = join(import.meta.dir, "../../../../../runtime/inbox.mjs");
    const installed = existsSync(join(homedir(), ".iyen", ".home")) ? "work/iyen-live" : ".dori";
    const inbox = require(existsSync(local) ? local : join(homedir(), installed, "runtime/inbox.mjs")) as {
      enqueue: (item: unknown, dir: string) => boolean;
    };
    inbox.enqueue(
      {
        source: "lane",
        id: `helper-${key}-${revision}`,
        ...event,
        kind: stop || event.kind === "orphaned" ? "halted" : event.kind,
        laneEvent: event,
        text: `[도우미 창] ${event.terminal} ${event.kind}${event.status ? " " + event.status : ""}${event.reason ? " " + event.reason : ""}`,
      },
      inboxDir,
    );
    writeFileSync(path + ".tmp", JSON.stringify({ state, revision }) + "\n", { mode: 0o600 });
    renameSync(path + ".tmp", path);
  };
}
