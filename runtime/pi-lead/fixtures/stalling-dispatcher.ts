// The real dispatcher with the real watch, as a process of its own that a test may lose. Once, or every time with
// `mode.always`, the named stage does not return: before its call goes out, or after it has answered.
import { existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createDispatcher } from "../../lead-dispatcher.mjs";
import { createTickWatch } from "../../tick-watch.mjs";

const [dir, plan] = process.argv.slice(2);
const { stage, sync, late, after, always, nth = 1, limitMs, batch, slack } = JSON.parse(plan);
const used = join(dir, "stalled-once");
const watch = createTickWatch({ limitMs });
let calls = 0;

function hang(): Promise<never> {
  writeFileSync(used, "");
  process.stdout.write("stalled\n");
  if (sync) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  // Holds the process open, as the call that never answered in production did.
  return new Promise(() => setInterval(() => {}, 1000));
}

const wrapped = (name: string, fn: () => unknown) => () => {
  if (name !== stage || (!always && (existsSync(used) || ++calls !== nth))) return fn();
  // `late`: only once the work has waited on something, as reading a file or taking a lock makes it.
  if (late) return readFile(import.meta.filename).then(hang);
  return after ? Promise.resolve(fn()).then(hang) : hang();
};
const stalling = {
  ...watch,
  run: (name: string, fn: () => unknown) => watch.run(name, wrapped(name, fn)),
  side: (name: string, fn: () => unknown) => watch.side(name, wrapped(name, fn)),
};

const tick = createDispatcher({
  dir,
  cfg: { leadPane: "lead", leadTransport: "pi", alertsEnabled: true, batch, sideLimitMs: limitMs, sideGraceMs: 200 },
  slack,
  watch: stalling,
  alert: async ({ id, reason }: { id: string; reason: string }) => writeFileSync(join(dir, "alerts"), `${reason} ${id}\n`, { flag: "a" }),
  workWakeQuery: async () => ({ healthy: false }),
  workWakeConfig: () => ({ mode: "on" }),
});
const loop = async () => {
  await tick().catch((error: Error) => console.error("dispatcher_failed", error.message));
  setTimeout(loop, 50);
};
await loop();
