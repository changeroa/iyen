/** One pass of `dori watch`, and what the watch remembers between passes. */
import { type FlowDeps, watchTick } from "./done-flow.ts";
import { remoteTick } from "./remote-lanes.ts";
import { oneLine } from "./reports.ts";
import { silenceTick } from "./silence.ts";

/** Each printed line is one event for whoever reads watch.log, so text from a lane never starts a line of its own. */
export const watchPass = (deps: FlowDeps, print: (line: string) => void): (() => Promise<void>) => {
  const unheard = new Set<string>();
  const named = new Map<string, string>();
  const warned = new Map<string, string>();
  const told = new Map<string, string>();
  const sent = new Map<string, string>();
  return async () => {
    for (const tick of [
      () => remoteTick(deps, unheard, named),
      () => watchTick(deps, unheard, warned),
      () => silenceTick(deps, told, sent, unheard),
    ])
      for (const line of await tick().catch((e: unknown) => [`LANE_WATCH_WARN ${String(e).slice(0, 200)}`]))
        print(oneLine(line));
  };
};
