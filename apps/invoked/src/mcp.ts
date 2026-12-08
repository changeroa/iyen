import { sha256 } from "./protocol.ts";
import type { OfferedTool, Skill } from "./run-log.ts";

export type McpEnv = { SKILLAR_MCP_URL: string; SKILLAR_MCP_TOKEN?: string };

export class Mcp {
  private session: string | undefined;
  private id = 1;
  constructor(private readonly env: McpEnv) {}

  private async rpc(method: string, params: unknown, notification = false): Promise<any> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (this.env.SKILLAR_MCP_TOKEN) headers.authorization = `Bearer ${this.env.SKILLAR_MCP_TOKEN}`;
    if (this.session) headers["mcp-session-id"] = this.session;
    const body = notification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: this.id++, method, params };
    const res = await fetch(this.env.SKILLAR_MCP_URL, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`MCP ${method} HTTP ${res.status}`);
    this.session = res.headers.get("mcp-session-id") ?? this.session;
    const raw = await res.text();
    if (notification) return undefined;
    const payload = res.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(Boolean).at(-1) ?? ""
      : raw;
    const message = JSON.parse(payload);
    if (message.error) throw new Error(`MCP ${method}: ${message.error.message ?? "error"}`);
    return message.result;
  }

  static async open(env: McpEnv): Promise<Mcp> {
    const mcp = new Mcp(env);
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "iyen-invoked", version: "0.1.0" } });
    await mcp.rpc("notifications/initialized", {}, true);
    return mcp;
  }
  async tools(): Promise<{ name: string; description?: string }[]> {
    const result = await this.rpc("tools/list", {});
    return Array.isArray(result?.tools) ? result.tools : [];
  }
  call(name: string, args: unknown): Promise<any> { return this.rpc("tools/call", { name, arguments: args }); }
  async read(uri: string): Promise<string> {
    const result = await this.rpc("resources/read", { uri });
    const text = Array.isArray(result?.contents) ? result.contents.map((c: any) => typeof c?.text === "string" ? c.text : "").join("") : "";
    if (!text) throw new Error(`Skill ${uri} has no readable body`);
    return text;
  }
}

export const resultText = (result: any): string =>
  Array.isArray(result?.content) ? result.content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n") : "";

function firstSkillUri(result: any): string {
  const link = Array.isArray(result?.content) ? result.content.find((c: any) => c?.type === "resource_link" && typeof c.uri === "string") : undefined;
  if (link) return link.uri;
  const structured = result?.structuredContent?.skills?.[0]?.uri ?? result?.structuredContent?.results?.[0]?.uri;
  if (typeof structured === "string") return structured;
  const found = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/i.exec(resultText(result));
  if (!found) throw new Error("search_skills returned no skill URI");
  return found[0];
}

export async function findSkill(mcp: Mcp, query: string): Promise<Skill> {
  const uri = firstSkillUri(await mcp.call("search_skills", { query }));
  const text = await mcp.read(uri);
  return { uri, digest: await sha256(text), text };
}

export async function readDigest(mcp: Mcp, uri: string): Promise<string | null> {
  try { return await sha256(await mcp.read(uri)); } catch { return null; }
}

/** A run may use only tools in its request, in the server allowlist, and offered by the MCP server. */
export async function offeredTools(mcp: Mcp, requested: readonly string[], serverAllowlist: string): Promise<OfferedTool[]> {
  const server = new Set(serverAllowlist.split(",").map(name => name.trim()).filter(Boolean));
  return (await mcp.tools()).filter(tool => server.has(tool.name) && requested.includes(tool.name))
    .map(tool => ({ name: tool.name, description: tool.description ?? "" }));
}
