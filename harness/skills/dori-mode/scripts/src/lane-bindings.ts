import {
  HcLaneEvents,
  type HcTransport,
  type LaneEventSink,
  type LaneEventSource,
  spawnHcTransport,
} from "./lane-events.ts";
import { LANE_KEY, type Registry, statusOf } from "./registry.ts";
import { helperEvents } from "./helper-events.ts";

/** A death is reported only while the lane is open and still bound to that terminal, then the binding clears: one report across finished+removed, reconnects and service restarts. */
export const laneEventSink =
  (registry: Registry, log: (line: string) => void, helper?: LaneEventSink): LaneEventSink =>
  async (e) => {
    if (!LANE_KEY.test(e.lane)) return;
    const lane = await registry.read(e.lane);
    if (e.helperParent && lane && (statusOf(lane) !== "closed" || e.kind === "orphaned")) {
      // The tracker label and the registry must agree: title and status never establish parentage.
      // The registry names a terminal by its machine (`box-1/t7`), the hc that sent this may name it otherwise.
      const bare = (id: string) => id.slice(id.lastIndexOf("/") + 1);
      await helper?.({
        ...e,
        helperVerified:
          e.helperVerified === true &&
          lane.sessionRef?.runtime === "hc" &&
          bare(lane.sessionRef.id) === bare(e.helperParent),
      });
      return;
    }
    if (
      !lane ||
      statusOf(lane) === "closed" ||
      (lane.sessionRef && (lane.sessionRef.runtime !== "hc" || lane.sessionRef.id !== e.terminal))
    )
      return;
    if (e.kind === "created" || e.kind === "restarted")
      await registry.update(e.lane, (l) => ({ ...l, pane: e.terminal, hcTerminal: e.terminal }));
    else if (e.kind === "lost") log(`LANE_LOST ${e.lane} ${e.terminal}`);
    else if (e.kind === "finished" || e.kind === "removed") {
      if (lane.hcTerminal !== e.terminal) return;
      await registry.update(e.lane, (l) => ({ ...l, hcTerminal: undefined }));
      log(`DEAD_PANE ${e.lane} ${e.terminal}`);
    } else if (e.status === "blocked" || e.status === "error") log(`LANE_STATUS ${e.lane} ${e.status}`);
  };

/** herdr-core is required: the service refuses to start without a working event subscription. */
export const startLaneEvents = async (
  registry: Registry,
  connect: () => HcTransport | Promise<HcTransport> = () => spawnHcTransport(),
  log: (line: string) => void = console.log,
  inboxDir?: string,
): Promise<LaneEventSource> => {
  const source: HcLaneEvents = new HcLaneEvents(connect, {
    onSync: async () => {
      // This core never lists another machine's terminals (`machine/t7`); remote-lanes.ts asks the hub for those.
      for (const lane of await registry.open())
        if (lane.hcTerminal && !lane.hcTerminal.includes("/") && !source.tracks(lane.hcTerminal)) {
          const dead = lane.hcTerminal;
          await registry.update(lane.key, (l) => ({ ...l, hcTerminal: undefined }));
          log(`DEAD_PANE ${lane.key} ${dead}`);
        }
    },
  });
  try {
    await source.start(laneEventSink(registry, log, inboxDir ? helperEvents(registry.dir, inboxDir) : undefined));
    return source;
  } catch (error) {
    throw new Error(
      `herdr-core is required for lane events and is unavailable: ${error instanceof Error ? error.message : String(error)}. Install it from https://herdr.dev/core/`,
    );
  }
};
