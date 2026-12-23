import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJson } from "../inbox.mjs";
import { memoryRepo } from "./memory.ts";

const FIELDS = ["command", "args", "env", "cwd", "url", "headers", "oauth"];

/** The OmO lead's MCP servers and skills, read from where they already live. */
export default function tools(pi: Pick<ExtensionAPI, "on" | "registerMcpServer">): void {
  const { mcpServers = {} } = readJson(join(homedir(), ".omo/agent/mcp.json"), {});
  for (const [name, server] of Object.entries<object>(mcpServers))
    pi.registerMcpServer(name, Object.fromEntries(Object.entries(server).filter(([field]) => FIELDS.includes(field))));
  pi.on("resources_discover", () => ({
    skillPaths: [join(homedir(), ".agents/skills"), join(memoryRepo(), "skills")],
  }));
}
