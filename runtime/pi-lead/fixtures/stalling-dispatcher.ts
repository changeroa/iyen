// The real dispatcher with the real watch, as a process of its own that a test may lose. Once, or every time with
// `mode.always`, the named stage does not return: before its call goes out, or after it has answered.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDispatcher } from "../../lead-dispatcher.mjs";
import { createTickWatch } from "../../tick-watch.mjs";

const [dir, plan] = process.argv.slice(2);
const { stage, sync, after, nth = 1, limitMs, batch, slack } = JSON.parse(plan);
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

const stalling = {
  ...watch,
  run: (name: string, fn: () => unknown) =>
    watch.run(name, async () => {
      if (name !== stage || existsSync(used) || ++calls !== nth) return fn();
      if (after) await fn();
      return hang();
    }),
};

const tick = createDispatcher({
  dir,
  cfg: { leadPane: "lead", leadTransport: "pi", alertsEnabled: true, batch },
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
