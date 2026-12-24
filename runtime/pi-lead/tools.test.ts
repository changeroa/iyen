import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  let discover: () => object = () => ({});
  tools({
    on: (_name: string, handler: typeof discover) => (discover = handler),
    registerMcpServer: (name: string, config: object) => (servers[name] = config),
  } as never);
  return { home, servers, discover: () => discover() };
}

test("the OmO lead's MCP servers are registered with only the fields pi knows", async (t) => {
  const { servers } = await load(t, {
    mcpServers: {
      remote: { type: "http", url: "https://example.com/mcp", auth: "oauth", oauth: { scopes: ["read"] } },
      local: { command: "server", args: ["--stdio"] },
    },
  });
  assert.deepEqual(servers, {
    remote: { url: "https://example.com/mcp", oauth: { scopes: ["read"] } },
    local: { command: "server", args: ["--stdio"] },
  });
});

test("a lead without an MCP file still finds the shared and the memory skills", async (t) => {
  const { home, servers, discover } = await load(t);
  assert.deepEqual(servers, {});
  assert.deepEqual(discover(), { skillPaths: [join(home, ".agents/skills"), join(home, "memory/skills")] });
});
