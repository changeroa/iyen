import { homedir } from "node:os";
import { loadConfig } from "./config.ts";
import { ensureIyenSpace } from "./iyen-space.ts";
import { run } from "./run.ts";

const hcJson = async (argv: readonly string[]): Promise<Record<string, unknown>> => {
  const result = await run(["hc", ...argv]);
  if (result.code !== 0) throw new Error(`hc ${argv[0]} failed: ${result.err.trim().slice(0, 200)}`);
  return JSON.parse(result.out) as Record<string, unknown>;
};

/**
 * The lead is the hc terminal the config's leadPane names (`hc:lead`) on this machine's core: reused while it is live,
 * else started with the agent command in the home folder. Either way it is in this machine's iyen space, and a person at
 * a terminal is attached to it.
 */
export async function lead() {
  const config = await loadConfig();
  const name = config.leadPane.startsWith("hc:") ? config.leadPane.slice(3) : "lead";
  const space = await ensureIyenSpace("hc");
  const terminals = (await hcJson(["ls", "--json"]))["terminals"];
  const live = (Array.isArray(terminals) ? terminals : []).find(
    (t) => t?.name === name && t.state === "live" && typeof t.address === "string" && !t.address.includes("/"),
  ) as { address: string } | undefined;
  let address: string;
  if (live) {
    address = live.address;
    const labels = (await hcJson(["get", address, "--json"]))["labels"] as Record<string, string> | undefined;
    if (!labels?.["herdr.space"]) await hcJson(["label", address, `herdr.space=${space.id}`, "--json"]);
  } else {
    const started = await hcJson([
      "run",
      "--bg",
      "--keep",
      "--no-parent",
      "--no-notify",
      "--json",
      "--cwd",
      homedir(),
      "--name",
      name,
      "--label",
      `herdr.space=${space.id}`,
      "--label",
      "dori.role=lead",
      "--",
      config.agentCommand[0] ?? "omo",
    ]);
    if (typeof started["address"] !== "string") throw new Error("hc run did not return an address");
    address = started["address"];
  }
  console.log(JSON.stringify({ lead: address, started: !live, space: space.id, spaceCreated: space.created }));
  if (process.stdin.isTTY && process.stdout.isTTY) {
    process.exitCode = await Bun.spawn(["hc", "attach", address], { stdio: ["inherit", "inherit", "inherit"] }).exited;
  }
}
