import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

test("dori send refuses a shadow lead on every messenger before any request", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const log = join(state.dir, "fetch.jsonl");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    const env = [`DORI_CONFIG=${config}`, `DORI_STATE_DIR=${state.dir}`, `DORI_TEST_FETCH_LOG=${log}`];
    const tokens = ["DORI_SLACK_TOKEN=xoxb-test", "DORI_TELEGRAM_TOKEN=test", "DORI_DISCORD_TOKEN=test"];
    const dori = [process.execPath, "--preload", join(import.meta.dir, "record-fetch.ts")];
    for (const platform of ["slack", "telegram", "discord"]) {
      const args = [join(import.meta.dir, "../src/cli.ts"), "send", platform, "--to", "1", "--text", "hello"];
      const r = await run(["env", ...env, ...tokens, "DORI_LEAD_MODE=shadow", ...dori, ...args]);
      expect({ platform, code: r.code, err: r.err.trim() }).toEqual({
        platform,
        code: 1,
        err: "shadow_lead_is_read_only",
      });
    }
    expect(existsSync(log)).toBe(false);
  } finally {
    state.done();
  }
});
