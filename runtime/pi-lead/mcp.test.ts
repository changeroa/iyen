// The lead's own command line, in the real pi against a stand-in Skillar. No model is called.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const PI = process.env.IYEN_TEST_PI_BIN;
const START = new URL("./start.ts", import.meta.url).href;
const RESULTS: Record<string, object> = {
  "tools/list": { tools: [{ name: "search_skills", inputSchema: { type: "object", properties: {} } }] },
  "resources/list": { resources: [] },
};

async function skillar() {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => (body += data));
    request.on("end", () => {
      if (request.method !== "POST") return void response.writeHead(405).end();
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) return void response.writeHead(202).end();
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "stand-in", version: "1" } }
        : RESULTS[method];
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: method } }) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp` };
}

// Waits for the background connections, then reports what the model would be given and what it could load.
const REPORT = `export default (pi) => pi.on("session_start", () => {
  const end = Date.now() + 15000;
  const look = () => {
    const tools = pi.getActiveTools();
    const all = pi.getAllTools().map((tool) => "ALL:" + tool.name);
    if ((tools.includes("read_mcp_resource") && all.includes("ALL:mcp__stylegallery__search_skills")) || Date.now() > end) console.error("TOOLS " + JSON.stringify([...tools, ...all]));
    else setTimeout(look, 100);
  };
  look();
});`;

test("the lead declares Skillar's tools, keeps the other servers' for tool_search and starts without a broken one", { skip: !PI, timeout: 60_000 }, async (t) => {
  const { server, url } = await skillar();
  const home = await mkdtemp(join(tmpdir(), "pi-lead-mcp-"));
  t.after(async () => {
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  const put = async (path: string, text: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), text);
  };
  await put(".dori/config.json", JSON.stringify({ leadTransport: "pi", leadMemory: join(home, "memory") }));
  await put(".omo/agent/mcp.json", JSON.stringify({ mcpServers: { skillar: { type: "http", url }, stylegallery: { url }, excalidraw: { command: "/nonexistent" }, other: { url } } }));
  await put("report.js", REPORT);
  const env = { PATH: process.env.PATH, HOME: home, PI_OFFLINE: "1" };
  const script = `import(${JSON.stringify(START)}).then((m) => console.log(JSON.stringify(m.leadArgs())))`;
  const args: string[] = JSON.parse((await promisify(execFile)(process.execPath, ["-e", script], { env })).stdout);
  // The subscription provider and its model need the real login, so this run does without them.
  const provider = args.findIndex((arg) => arg.includes("pi-claude-subscription"));
  args.splice(provider - 1, 2);
  args.splice(args.indexOf("--provider"), 4);
  const pi = spawn(PI as string, [...args, "-e", join(home, "report.js"), "--mode", "rpc"], { env, cwd: home });
  t.after(() => void pi.kill("SIGKILL"));
  let errors = "";
  const tools = await new Promise<string[]>((resolve, reject) => {
    pi.stderr.on("data", (data) => {
      errors += data;
      const line = /TOOLS (\[.*\])/.exec(errors);
      if (line) resolve(JSON.parse(line[1]));
    });
    pi.once("exit", () => reject(new Error(errors)));
  });
  assert.ok(tools.includes("mcp__skillar__search_skills"), `${tools} ${errors}`);
  assert.ok(tools.includes("read_mcp_resource"), `${tools}`);
  assert.ok(tools.includes("tool_search"), `${tools} ${errors}`);
  assert.ok(tools.includes("ALL:mcp__stylegallery__search_skills"), `${tools} ${errors}`);
  assert.ok(!tools.includes("mcp__stylegallery__search_skills"), `${tools}`);
  assert.deepEqual(tools.filter((name) => name.includes("mcp__other")), []);
});
