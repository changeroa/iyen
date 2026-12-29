import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import tools from "./tools.ts";

async function load(t: TestContext, mcp?: object) {
  const home = await mkdtemp(join(tmpdir(), "pi-tools-"));
  const { HOME, DORI_CONFIG } = process.env;
  Object.assign(process.env, { HOME: home, DORI_CONFIG: join(home, "config.json") });
  t.after(async () => {
    process.env.HOME = HOME;
    if (DORI_CONFIG === undefined) delete process.env.DORI_CONFIG;
    else process.env.DORI_CONFIG = DORI_CONFIG;
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(join(home, "config.json"), JSON.stringify({ leadMemory: join(home, "memory") }));
  await mkdir(join(home, ".omo/agent"), { recursive: true });
  if (mcp) await writeFile(join(home, ".omo/agent/mcp.json"), JSON.stringify(mcp));
  const servers: Record<string, object> = {};
  const handlers: Record<string, () => object> = {};
  const connected: { name: string }[] = [];
  tools({
    on: (name: string, handler: () => object) => (handlers[name] = handler),
    registerMcpServer: (name: string, config: object) => (servers[name] = config),
    getAllTools: () => connected,
  } as never, 300);
  return { home, servers, connected, handlers, discover: () => handlers.resources_discover() };
}

test("Skillar is registered, read-only, with its tools declared to the model", async (t) => {
  const { servers } = await load(t, {
    mcpServers: {
      skillar: { type: "http", url: "https://example.com/mcp", auth: "oauth", oauth: { scopes: ["skills:read"] } },
      local: { command: "server", args: ["--stdio"] },
    },
  });
  assert.deepEqual(servers, {
    skillar: { url: "https://example.com/mcp", oauth: { scope: "skills:read offline_access" }, exposure: "direct" },
  });
});

test("a lead without an MCP file still finds the shared and the memory skills", async (t) => {
  const { home, servers, discover } = await load(t);
  assert.deepEqual(servers, {});
  assert.deepEqual(discover(), { skillPaths: [join(home, ".agents/skills"), join(home, "memory/skills")] });
});

test("stylegallery and excalidraw are loaded on demand, with stylegallery pinned", async (t) => {
  const { servers } = await load(t, {
    mcpServers: {
      stylegallery: { command: "npx", args: ["-y", "--package", "stylegallery", "stylegallery-mcp"] },
      excalidraw: { command: "/bin/bash", args: ["excalidraw"] },
    },
  });
  assert.deepEqual(Object.keys(servers), ["stylegallery", "excalidraw"]);
  const { stylegallery, excalidraw } = servers as Record<string, { args: string[]; exposure: string }>;
  assert.deepEqual(stylegallery.args, ["-y", "--package", "stylegallery@0.1.20", "stylegallery-mcp"]);
  assert.equal(stylegallery.exposure, "deferred");
  assert.equal(excalidraw.exposure, "deferred");
});

test("the record says which server connected and which did not", async (t) => {
  const { home, connected, handlers } = await load(t, { mcpServers: { stylegallery: { command: "a" }, excalidraw: { command: "b" } } });
  connected.push({ name: "mcp__stylegallery__list" });
  handlers.session_start();
  await new Promise((resolve) => setTimeout(resolve, 900));
  const lines = (await readFile(join(home, ".dori/state/pi-mcp.log"), "utf8")).trim().split("\n");
  assert.deepEqual(lines.map((line) => line.replace(/^\S+ /, "")), [
    "stylegallery connected, 1 tools",
    "excalidraw failed, no tools after 0.3s",
  ]);
});
