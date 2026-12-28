import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJson } from "../inbox.mjs";
import { memoryRepo } from "./memory.ts";

const FIELDS = ["command", "args", "env", "cwd", "url", "headers", "oauth"];
// Without a scope pi asks for every scope Skillar advertises, including ones that write.
const READ_ONLY = "skills:read offline_access";

/**
 * Skillar, the one MCP server the pi lead connects, and the OmO lead's skills, read from where they already live.
 * The other servers in that file are left out until their migration (IYEN-168).
 */
export default function tools(pi: Pick<ExtensionAPI, "on" | "registerMcpServer">): void {
  const skillar: object | undefined = readJson(join(homedir(), ".omo/agent/mcp.json"), {}).mcpServers?.skillar;
  if (skillar) {
    const config: { oauth?: object } = Object.fromEntries(Object.entries(skillar).filter(([field]) => FIELDS.includes(field)));
    // OmO writes `scopes: []`; pi reads `scope`.
    const { scopes: _, ...oauth }: { scopes?: unknown } = config.oauth ?? {};
    // direct: the tools are declared to the model, so no codemode or tool_search extension is needed.
    pi.registerMcpServer("skillar", { ...config, oauth: { ...oauth, scope: READ_ONLY }, exposure: "direct" });
  }
  pi.on("resources_discover", () => ({
    skillPaths: [join(homedir(), ".agents/skills"), join(memoryRepo(), "skills")],
  }));
}
