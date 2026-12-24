import { loadConfig } from "./config.ts";
import { DEFAULT_LEAD_NAME } from "./iyen-ops/config.ts";
import { ensureLead } from "./iyen-ops/lead.ts";
import { ensureIyenSpace } from "./iyen-space.ts";
import { run } from "./run.ts";

const hcJson = async (argv: readonly string[]): Promise<Record<string, unknown>> => {
  const result = await run(["hc", ...argv]);
  if (result.code !== 0) throw new Error(`hc ${argv[0]} failed: ${result.err.trim().slice(0, 200)}`);
  return JSON.parse(result.out) as Record<string, unknown>;
};

/**
 * Opens this machine's lead: attached to when it runs, else started first. Only the pi lead is ever started, by the
 * same script as `iyen lead restart`; `agentCommand` is the workers' command and never the lead's. Its terminal is put
 * in this machine's iyen space, and a person at a terminal is attached to it.
 */
export async function lead() {
  const config = await loadConfig();
  const pi = config.leadTransport === "pi";
  const started = pi && (await ensureLead());
  const name = !pi && config.leadPane.startsWith("hc:") ? config.leadPane.slice(3) : DEFAULT_LEAD_NAME;
  const terminals = (await hcJson(["ls", "--json"]))["terminals"];
  const live = (Array.isArray(terminals) ? terminals : []).find(
    (t) => t?.name === name && t.state === "live" && typeof t.address === "string" && !t.address.includes("/"),
  ) as { address: string } | undefined;
  if (!live)
    throw new Error(
      pi
        ? `a lead is running, but not in an hc terminal named ${name}; not starting a second one`
        : `no hc terminal named ${name} is live, and iyen starts only the pi lead: set leadTransport to "pi" in the config`,
    );
  const { address } = live;
  const space = await ensureIyenSpace("hc");
  const labels = (await hcJson(["get", address, "--json"]))["labels"] as Record<string, string> | undefined;
  if (!labels?.["herdr.space"]) await hcJson(["label", address, `herdr.space=${space.id}`, "--json"]);
  console.log(JSON.stringify({ lead: address, started, space: space.id, spaceCreated: space.created }));
  if (process.stdin.isTTY && process.stdout.isTTY) {
    process.exitCode = await Bun.spawn(["hc", "attach", address], { stdio: ["inherit", "inherit", "inherit"] }).exited;
  }
}
