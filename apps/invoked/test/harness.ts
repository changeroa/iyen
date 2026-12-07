import { Miniflare } from "miniflare";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const MCP_URL = "https://mcp.test/mcp";
export const LITELLM_BASE_URL = "https://llm.test/v1";
const MODEL_URL = `${LITELLM_BASE_URL}/chat/completions`;
export const SKILL_URI = "skill://iyen/cf-demo";

const hex = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
export const tokens = (entries: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(entries).map(([token, lead]) => [hex(token), lead])));

// pi-ai loads its provider API lazily, so the bundle is split and every chunk is handed to Miniflare as a module.
let bundled: Promise<{ modulesRoot: string; modules: { type: "ESModule"; path: string }[] }> | undefined;
const bundle = () => bundled ??= (async () => {
  const modulesRoot = mkdtempSync(join(tmpdir(), "invoked-bundle-"));
  const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, "../src/index.ts")], outdir: modulesRoot, splitting: true, target: "browser",
    format: "esm", external: ["cloudflare:*", "node:*"], naming: { entry: "index.js", chunk: "[name]-[hash].js" } });
  if (!built.success) throw new AggregateError(built.logs, "Worker bundle failed");
  const paths = built.outputs.map(output => output.path).sort((a, b) => Number(b.endsWith("/index.js")) - Number(a.endsWith("/index.js")));
  return { modulesRoot, modules: paths.map(path => ({ type: "ESModule" as const, path })) };
})();

export type ToolCall = { name: string; args: Record<string, unknown> };
export type ModelTurn = { tool?: ToolCall; content?: string };
type Gate = { started: Promise<void>; release: () => void; markStarted: () => void; wait: Promise<void> };
export const gate = (): Gate => {
  let markStarted!: () => void, release!: () => void;
  const started = new Promise<void>(r => { markStarted = r; });
  const wait = new Promise<void>(r => { release = r; });
  return { started, release, markStarted, wait };
};

export class Doubles {
  skillText = "# CF demo skill\nWrite the note, then finish.";
  mcpTools = [{ name: "notes.write", description: "Write a note", inputSchema: { type: "object" } }];
  searches = 0;
  reads = 0;
  toolCalls: ToolCall[] = [];
  modelCalls: { tools: string[]; messages: any[] }[] = [];
  turns: ModelTurn[] = [];
  modelGates = new Map<number, Gate>();
  toolGates = new Map<number, Gate>();

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.url === MCP_URL) return this.mcp(await req.json() as any);
    if (req.url === MODEL_URL) return this.model(await req.json() as any);
    return new Response(`unexpected outbound ${url.host}`, { status: 502 });
  }

  private async mcp(msg: { id?: number; method: string; params?: any }): Promise<Response> {
    const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers: { "mcp-session-id": "double-session" } });
    if (msg.id === undefined) return new Response(null, { status: 202 });
    if (msg.method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "skillar-double", version: "0" } });
    if (msg.method === "tools/list") return ok({ tools: [{ name: "search_skills", inputSchema: { type: "object" } }, ...this.mcpTools] });
    if (msg.method === "resources/read") {
      this.reads++;
      if (msg.params.uri !== SKILL_URI) return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "not found" } });
      return ok({ contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: this.skillText }] });
    }
    if (msg.method === "tools/call" && msg.params.name === "search_skills") {
      this.searches++;
      return ok({ content: [{ type: "resource_link", uri: SKILL_URI, name: "cf-demo" }] });
    }
    if (msg.method === "tools/call") {
      const index = this.toolCalls.push({ name: msg.params.name, args: msg.params.arguments }) - 1;
      const g = this.toolGates.get(index);
      if (g) { g.markStarted(); await g.wait; }
      return ok({ content: [{ type: "text", text: `ok:${msg.params.name}` }] });
    }
    return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: msg.method } });
  }

  private async model(body: { messages: any[]; tools: { function: { name: string } }[] }): Promise<Response> {
    const index = this.modelCalls.push({ tools: body.tools.map(t => t.function.name), messages: body.messages }) - 1;
    const g = this.modelGates.get(index);
    if (g) { g.markStarted(); await g.wait; }
    const turn = this.turns[body.messages.filter(m => m.role === "assistant").length] ?? { content: "no scripted turn" };
    const delta = turn.tool
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${index}`, type: "function", function: { name: turn.tool.name, arguments: JSON.stringify(turn.tool.args) } }] }
      : { role: "assistant", content: turn.content ?? "" };
    const chunk = (choice: unknown) => `data: ${JSON.stringify({ id: `c${index}`, object: "chat.completion.chunk", choices: [choice] })}\n\n`;
    return new Response(chunk({ index: 0, delta, finish_reason: null }) + chunk({ index: 0, delta: {}, finish_reason: turn.tool ? "tool_calls" : "stop" }) + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  }
}

export const call = (name: string, args: Record<string, unknown> = {}): ModelTurn => ({ tool: { name, args } });
export const mcpCall = (name: string, args: Record<string, unknown> = {}): ModelTurn => call("mcp_tool", { name, arguments: args });

export type Bindings = { LEAD_TOKENS: string; ALLOWED_TOOLS?: string; MAX_TURNS?: string };
export class LocalWorker {
  readonly dir = mkdtempSync(join(tmpdir(), "invoked-do-"));
  mf: Miniflare | undefined;
  url = "";
  private port = 0;
  constructor(readonly doubles: Doubles, public bindings: Bindings) {}

  async start(bindings: Partial<Bindings> = {}): Promise<this> {
    this.bindings = { ...this.bindings, ...bindings };
    this.mf = new Miniflare({
      ...await bundle(), compatibilityDate: "2026-07-30", compatibilityFlags: ["nodejs_compat"], host: "127.0.0.1", port: this.port,
      durableObjects: { RUNS: { className: "RunAgent", useSQLite: true } }, durableObjectsPersist: this.dir,
      bindings: { ALLOWED_TOOLS: "notes.write", SKILLAR_MCP_URL: MCP_URL, LITELLM_BASE_URL, LITELLM_KEY: "test-key", MODEL_ID: "double", ...this.bindings },
      outboundService: req => this.doubles.handle(req as unknown as Request) as any,
    });
    const url = await this.mf.ready;
    this.port = Number(url.port);
    this.url = url.origin;
    return this;
  }
  /** Kills workerd (and any in-flight step) and starts a new process on the same persisted Durable Object storage. */
  async restart(bindings: Partial<Bindings> = {}): Promise<this> {
    await this.mf?.dispose();
    return this.start(bindings);
  }
  async stop(): Promise<void> { await this.mf?.dispose(); rmSync(this.dir, { recursive: true, force: true }); }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const res = await this.mf!.dispatchFetch(url, init as any);
    return new Response(await res.arrayBuffer(), { status: res.status, headers: Object.fromEntries(res.headers) });
  };
  client(token: string) {
    const auth = { authorization: `Bearer ${token}` };
    const base = "http://invoked.local";
    return {
      create: (body: unknown) => this.fetch(`${base}/runs`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) }),
      read: (id: string, after = 0) => this.fetch(`${base}/runs/${id}?after_seq=${after}`, { headers: auth }),
      cancel: (id: string) => this.fetch(`${base}/runs/${id}/cancel`, { method: "POST", headers: auth }),
    };
  }
}

export const request = (overrides: Record<string, unknown> = {}) => ({
  launch_id: "demo-lane#1", lane_id: "demo-lane", brief: "Write the demo note.", done_conditions: ["file /tmp/demo.json json:.ok=true"],
  reply_to: "dori:lead/demo-lane", allowed_tools: ["notes.write"], ...overrides,
});

export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs}ms: ${JSON.stringify(value).slice(0, 600)}`);
    await Bun.sleep(25);
  }
}
