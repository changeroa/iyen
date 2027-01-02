export type LaneEvent = {
  lane: string;
  terminal: string;
  kind: "created" | "status" | "lost" | "restarted" | "finished" | "removed" | "orphaned";
  status?: string | null;
  reason?: string | null;
  exitCode?: number | null;
  helperParent?: string;
  helperVerified?: boolean;
};
export type LaneEventSink = (event: LaneEvent) => void | Promise<void>;
export type LaneEventSource = {
  readonly live: boolean;
  tracks(terminal: string): boolean;
  start(sink: LaneEventSink): Promise<void>;
  stop(): void;
};
export type HcTransport = { lines: AsyncIterable<string>; write(line: string): void; close(): void };
type Terminal = {
  address: string;
  labels?: Record<string, string>;
  state: string;
  status?: string | null;
  reason?: string | null;
  exit_code?: number | null;
};
/** hc reports the root status as an object carrying its state word. */
const statusWord = (value: unknown): string | null =>
  value && typeof value === "object"
    ? ((value as { state?: string }).state ?? null)
    : ((value as string | null | undefined) ?? null);
type Known = {
  lane: string;
  finished: boolean;
  status: string | null;
  helperParent?: string;
  helperVerified?: boolean;
};

/** The label holds the parent's address as its own machine knows it; a hub lists another machine's as `machine/t7`. */
const parentAddress = (terminal: string, label: string | undefined): string | undefined =>
  label && !label.includes("/") ? terminal.slice(0, terminal.lastIndexOf("/") + 1) + label : label;

export const LANE_LABEL = "dori.lane";
export const PARENT_LABEL = "dori.parent";
const MANAGED_LABEL = "dori.managed";

/** Turns hc's snapshot + event stream into at-most-once lifecycle events per terminal transition. */
export class LaneEventTracker {
  private known = new Map<string, Known>();
  tracks(terminal: string): boolean {
    const k = this.known.get(terminal);
    return Boolean(k && !k.finished);
  }
  private seq = -1;
  /** seq restarts with each core process, and a snapshot supersedes everything before it. */
  reconcile(terminals: Terminal[], seq: number): LaneEvent[] {
    this.seq = seq;
    const out: LaneEvent[] = [],
      seen = new Set<string>();
    const parents = new Map(
      terminals.filter((t) => !t.labels?.[PARENT_LABEL]).map((t) => [t.address, t.labels?.[LANE_LABEL]]),
    );
    for (const t of terminals) {
      const lane = t.labels?.[LANE_LABEL];
      if (!lane) continue;
      seen.add(t.address);
      const prev = this.known.get(t.address),
        finished = t.state === "finished",
        status = statusWord(t.status);
      const helperParent = parentAddress(t.address, t.labels?.[PARENT_LABEL]);
      const helper = helperParent
        ? { helperParent, helperVerified: helperParent !== t.address && parents.get(helperParent) === lane }
        : {};
      const first = out.length;
      if (!prev && !finished) out.push({ lane, terminal: t.address, kind: "created" });
      if (finished && !prev?.finished)
        out.push({ lane, terminal: t.address, kind: "finished", reason: t.reason ?? null, exitCode: t.exit_code ?? null });
      else if (!finished && (prev ? prev.status !== status : status !== null))
        out.push({ lane, terminal: t.address, kind: "status", status });
      for (let i = first; i < out.length; i++) Object.assign(out[i]!, helper);
      this.known.set(t.address, { lane, finished, status, ...helper });
    }
    for (const [terminal, k] of this.known)
      if (!seen.has(terminal)) {
        this.known.delete(terminal);
        out.push({
          lane: k.lane,
          terminal,
          kind: "removed",
          ...(k.helperParent ? { helperParent: k.helperParent, helperVerified: k.helperVerified } : {}),
        });
      }
    // A helper whose parent is over, also when it ended while nobody was listening.
    for (const [terminal, k] of this.known)
      if (k.helperParent && !k.finished && (this.known.get(k.helperParent)?.finished ?? true))
        out.push(this.orphan(terminal, k));
    return out;
  }
  private orphan(terminal: string, k: Known): LaneEvent {
    return {
      lane: k.lane,
      terminal,
      kind: "orphaned",
      helperParent: k.helperParent,
      helperVerified: k.helperVerified,
    };
  }
  private orphansOf(parent: string): LaneEvent[] {
    return [...this.known]
      .filter(([, k]) => k.helperParent === parent && !k.finished)
      .map(([terminal, k]) => this.orphan(terminal, k));
  }
  /** Filtered subscribers legitimately see seq jumps, so only seq <= last is treated as a repeat; loss arrives as `missed`. */
  apply(p: {
    seq: number;
    type: string;
    terminal?: string;
    data?: { labels?: Record<string, string>; status?: unknown; reason?: string | null; exit_code?: number | null };
  }): LaneEvent[] {
    if (p.seq <= this.seq) return [];
    this.seq = p.seq;
    const terminal = p.terminal;
    if (!terminal) return [];
    if (p.type === "created" || p.type === "restarted") {
      const lane = p.data?.labels?.[LANE_LABEL];
      if (!lane) return [];
      const helperParent = parentAddress(terminal, p.data?.labels?.[PARENT_LABEL]);
      const parent = helperParent && this.known.get(helperParent);
      const helper = helperParent
        ? {
            helperParent,
            helperVerified:
              helperParent !== terminal &&
              Boolean(parent && !parent.helperParent && parent.lane === lane && !parent.finished),
          }
        : {};
      this.known.set(terminal, { lane, finished: false, status: statusWord(p.data?.status), ...helper });
      return [{ lane, terminal, kind: p.type, ...helper }];
    }
    const k = this.known.get(terminal);
    if (!k) return [];
    const base = {
      lane: k.lane,
      terminal,
      ...(k.helperParent ? { helperParent: k.helperParent, helperVerified: k.helperVerified } : {}),
    };
    switch (p.type) {
      case "status": {
        const status = statusWord(p.data?.status);
        if (status === k.status) return [];
        k.status = status;
        return [{ ...base, kind: "status", status }];
      }
      case "lost":
        return [{ ...base, kind: "lost", reason: p.data?.reason ?? null }];
      case "finished":
        if (k.finished) return [];
        k.finished = true;
        return [
          { ...base, kind: "finished", reason: p.data?.reason ?? null, exitCode: p.data?.exit_code ?? null },
          ...this.orphansOf(terminal),
        ];
      case "removed":
        this.known.delete(terminal);
        return [{ ...base, kind: "removed" }, ...(k.finished ? [] : this.orphansOf(terminal))];
      default:
        return [];
    }
  }
}

export type HcOptions = { heartbeatTimeoutMs?: number; retryMs?: number; onSync?: () => void | Promise<void> };
export class HcLaneEvents implements LaneEventSource {
  live = false;
  private stopped = false;
  private transport?: HcTransport;
  private tracker = new LaneEventTracker();
  constructor(
    private connect: () => HcTransport | Promise<HcTransport>,
    private opts: HcOptions = {},
  ) {}
  /** Rejects when the first subscription cannot be established, so the service can fail fast. */
  start(sink: LaneEventSink): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      void (async () => {
        let first = true;
        while (!this.stopped) {
          try {
            await this.session(sink, () => {
              if (first) {
                first = false;
                resolve();
              }
            });
          } catch (error) {
            if (first) {
              this.stopped = true;
              reject(error);
              return;
            }
          }
          this.live = false;
          if (first) {
            this.stopped = true;
            reject(new Error("hc closed before subscribing"));
            return;
          }
          if (!this.stopped) await new Promise((r) => setTimeout(r, this.opts.retryMs ?? 5000));
        }
      })();
    });
  }
  tracks(terminal: string): boolean {
    return this.live && this.tracker.tracks(terminal);
  }
  stop(): void {
    this.stopped = true;
    this.live = false;
    this.transport?.close();
  }
  private async session(sink: LaneEventSink, ready: () => void): Promise<void> {
    const transport = await this.connect();
    this.transport = transport;
    const emit = async (events: LaneEvent[]) => {
      for (const e of events) {
        try {
          await sink(e);
        } catch {
          console.error(`LANE_EVENT_ERROR ${e.lane} ${e.kind}`);
        }
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => transport.close(), this.opts.heartbeatTimeoutMs ?? 45_000);
    };
    try {
      arm();
      transport.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "events.subscribe",
          params: { labels: { [MANAGED_LABEL]: "1" } },
        }) + "\n",
      );
      for await (const line of transport.lines) {
        arm();
        const message = JSON.parse(line);
        if (message.id === 1) {
          if (message.error) throw new Error("hc events.subscribe failed");
          await emit(this.tracker.reconcile(message.result.terminals, message.result.seq));
          this.live = true;
          await this.opts.onSync?.();
          ready();
        } else if (message.method === "event") await emit(this.tracker.apply(message.params));
        else if (message.method === "missed") {
          await emit(this.tracker.reconcile(message.params.terminals, message.params.seq));
          await this.opts.onSync?.();
        }
      }
    } finally {
      clearTimeout(timer);
      transport.close();
    }
  }
}

export { spawnHcTransport } from "./lane-event-transport.ts";
