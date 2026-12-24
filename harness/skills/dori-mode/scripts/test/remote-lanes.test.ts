import { expect, test } from "bun:test";

import { startLaneEvents } from "../src/lane-bindings.ts";
import { remoteTick } from "../src/remote-lanes.ts";
import { MACHINES, MIN, remoteWorld, T0 } from "./remote-world.ts";

test("lanes on three machines are alive while their terminals live, and each death is reported once", async () => {
  const s = await remoteWorld();
  try {
    for (const [key, at] of Object.entries(MACHINES)) await s.deps.registry.write(s.open(key, at));
    // This machine's own hc knows none of them.
    const lines: string[] = [];
    const snapshot = async function* () {
      yield JSON.stringify({ id: 1, result: { seq: 0, terminals: [] } });
    };
    const events = () => ({ lines: snapshot(), write: () => {}, close: () => {} });
    (await startLaneEvents(s.deps.registry, events, (l) => lines.push(l))).stop();
    expect(lines).toEqual([]);
    expect(await s.tick()).toEqual([]);

    s.hub.finish("mac-mini/t1vf");
    s.hub.remove("jomarchy/t54");
    // Lanes come in the order of their directory, which differs between file systems.
    expect((await s.tick()).sort()).toEqual(["DEAD_PANE jom jomarchy/t54", "DEAD_PANE mini mac-mini/t1vf"]);
    s.hub.finish("t48");
    expect(await s.tick()).toEqual(["DEAD_PANE hub oracle-1/t48"]);
    expect(await s.tick()).toEqual([]);
  } finally {
    s.state.done();
  }
});

test("a hub that cannot be asked proves no death, is named once, and holds the silence alert", async () => {
  const s = await remoteWorld();
  try {
    await s.deps.registry.write(s.open("jom", MACHINES.jom));
    s.hub.down();
    const first = await s.tick(120);
    expect(first).toHaveLength(1);
    expect(first[0]).toStartWith("LANE_UNREACHABLE jom ");
    expect(await s.tick(121)).toEqual([]);
    expect((await s.lane("jom")).hcTerminal).toBe("jomarchy/t54");
    expect(s.notified()).toEqual([]);
    s.hub.up();
    expect((await s.tick(122))[0]).toStartWith("LANE_SILENT jom ");
  } finally {
    s.state.done();
  }
});

test("a record written before hubs were stored is asked for through IYEN_HC_BIN", async () => {
  const s = await remoteWorld();
  try {
    await s.deps.registry.write(s.open("old", MACHINES.jom, { sessionRef: { runtime: "hc", id: "jomarchy/t54" } }));
    const deps = { ...s.deps, env: { IYEN_HC_BIN: s.hub.hc } };
    expect(await remoteTick(deps, new Set())).toEqual([]);
    s.hub.finish("jomarchy/t54");
    expect(await remoteTick(deps, new Set())).toEqual(["DEAD_PANE old jomarchy/t54"]);
  } finally {
    s.state.done();
  }
});

test("closing a lane on the hub's own machine never touches this machine's terminal of the same number", async () => {
  const s = await remoteWorld();
  try {
    const at = new Date(T0 - 10 * MIN).toISOString();
    await s.deps.registry.write(
      s.open("hub-lane", MACHINES.hub, { status: "done-claimed", claim: { at, evidence: "e", emitted: true } }),
    );
    expect((await s.tick()).at(-1)).toStartWith("LANE_CLOSED hub-lane");
    expect(s.hub.calls("kill")).toEqual([["kill", "t48"]]);
    expect(s.localHc()).toEqual([]);
  } finally {
    s.state.done();
  }
});
