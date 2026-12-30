import {iyenHome} from '../home.mjs';
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJson } from "../inbox.mjs";
import { memoryRepo } from "./memory.ts";

const FIELDS = ["command", "args", "env", "cwd", "url", "headers", "oauth"];
// Without a scope pi asks for every scope Skillar advertises, including ones that write.
const READ_ONLY = "skills:read offline_access";
// direct: declared to the model from the start. deferred: nothing is declared until tool_search loads it.
const SERVERS = {
  skillar: { exposure: "direct" },
  stylegallery: { exposure: "deferred", description: "Style Gallery: design style references and materials." },
  excalidraw: { exposure: "deferred", description: "Excalidraw: read and draw diagrams of the account's scenes." },
} as const;
const STYLEGALLERY = "stylegallery@0.1.20";

/**
 * The MCP servers the pi lead connects and the OmO lead's skills, read from where they already live.
 * A server without an entry in that file is not registered. Other servers in it are left out.
 */
export default function tools(pi: Pick<ExtensionAPI, "on" | "registerMcpServer" | "getAllTools">, wait = 120_000): void {
  const entries: Record<string, object | undefined> = readJson(join(homedir(), ".omo/agent/mcp.json"), {}).mcpServers ?? {};
  const names = Object.entries(SERVERS).flatMap(([name, ours]) => {
    const entry = entries[name];
    if (!entry) return [];
    const config: { args?: string[]; oauth?: object } = Object.fromEntries(Object.entries(entry).filter(([field]) => FIELDS.includes(field)));
    if (name === "skillar") {
      // OmO writes `scopes: []`; pi reads `scope`.
      const { scopes: _, ...oauth }: { scopes?: unknown } = config.oauth ?? {};
      config.oauth = { ...oauth, scope: READ_ONLY };
    }
    if (name === "stylegallery" && config.args) config.args = config.args.map((arg) => (/^stylegallery(@.*)?$/.test(arg) ? STYLEGALLERY : arg));
    pi.registerMcpServer(name, { ...config, ...ours });
    return [name];
  });
  let timer: NodeJS.Timeout | undefined;
  pi.on("session_start", () => record(names));
  pi.on("session_shutdown", () => clearTimeout(timer));
  pi.on("resources_discover", () => ({
    skillPaths: [join(homedir(), ".agents/skills"), join(memoryRepo(), "skills")],
  }));

  /** pi has no event for a connection, so the tools a server brings are what says it is up. */
  function record(servers: string[]): void {
    const file = join(iyenHome(), "state/pi-mcp.log");
    const end = Date.now() + wait;
    let left = servers;
    const write = (line: string) => {
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
      } catch (error) {
        console.error(`mcp: cannot write ${file} (${(error as Error).message})`);
      }
    };
    const look = () => {
      const all = pi.getAllTools();
      left = left.filter((name) => {
        const count = all.filter((tool) => tool.name.startsWith(`mcp__${name}__`)).length;
        if (count) write(`${name} connected, ${count} tools`);
        return !count;
      });
      if (!left.length) return;
      if (Date.now() < end) timer = setTimeout(look, 250).unref();
      else for (const name of left) write(`${name} failed, no tools after ${wait / 1000}s`);
    };
    clearTimeout(timer);
    look();
  }
}
