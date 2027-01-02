import { LaneEventTracker, MANAGED_LABEL } from "./lane-tracker.ts";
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
export { LaneEventTracker } from "./lane-tracker.ts";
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
