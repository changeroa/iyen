import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const START = fileURLToPath(new URL("./start.ts", import.meta.url));
const SUBSCRIBED = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" };

const answer = (overageStatus?: string, result: object = { is_error: false, result: "OK" }) =>
  [...(overageStatus ? [{ type: "rate_limit_event", rate_limit_info: { overageStatus } }] : []), { type: "result", ...result }]
    .map((event) => JSON.stringify(event))
    .join("\n");

async function setup(t: TestContext, status: object, leadTransport = "pi", call = answer("rejected"), config: object = {}) {
  const home = await mkdtemp(join(tmpdir(), "pi-start-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const put = async (path: string, text: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), text);
  };
  const program = async (name: string, body: string) => {
    await put(`bin/${name}`, `#!/bin/sh\n${body}\n`);
    await chmod(join(home, "bin", name), 0o755);
  };
  await put(".dori/config.json", JSON.stringify({ leadTransport, leadMemory: join(home, "memory"), ...config }));
  for (const name of ["IDENTITY", "SOUL", "USER"]) await put(`.dori/memory/core/${name}.md`, name);
  await put("memory/system/persona.md", "persona");
  await put("status.json", JSON.stringify(status));
  await put("call.jsonl", call);
  await put("version", "1.11.0\n");
  await program("claude", 'echo "$1 key=${ANTHROPIC_API_KEY-} bedrock=${CLAUDE_CODE_USE_BEDROCK-}" >> "$HOME/claude.calls"; if [ "$1" = auth ]; then cat "$HOME/status.json"; else cat "$HOME/call.jsonl"; fi');
  await program("pi", '[ "$1" = --version ] && exec cat "$HOME/version"; env > "$HOME/pi.env"; echo "$@" > "$HOME/pi.args"; exit 7');
  const env = {
    HOME: home,
    PATH: `${join(home, "bin")}:/usr/bin:/bin`,
    ANTHROPIC_API_KEY: "billed",
    CLAUDE_CODE_USE_BEDROCK: "1",
  };
  return {
    put,
    read: (path: string) => readFile(join(home, path), "utf8"),
    run: () =>
      new Promise<{ code: unknown; stderr: string }>((resolve) =>
        execFile(process.execPath, [START], { env }, (error, _out, stderr) => resolve({ code: error?.code ?? 0, stderr })),
      ),
  };
}

test("a subscribed lead starts without any billed credential and passes on pi's exit code", async (t) => {
  const h = await setup(t, SUBSCRIBED);
  const { code, stderr } = await h.run();
  assert.equal(code, 7, stderr);
  assert.equal(await h.read("claude.calls"), "auth key= bedrock=\n-p key= bedrock=\n");
  assert.doesNotMatch(await h.read("pi.env"), /ANTHROPIC_|CLAUDE_CODE_USE_/);
  assert.ok((await h.read("pi.env")).split("\n").includes(`LEAD_NODE=${process.execPath}`));
  const args = await h.read("pi.args");
  assert.match(args, /--provider claude-sdk --model claude-opus-5-6/);
  assert.match(args, /--no-approve/);
  assert.deepEqual(JSON.parse(await h.read(".dori/pi-lead/agent/settings.json")).retry, { enabled: false });
});

test("a conversation whose Claude transcript is gone is not resumed, the others are", async (t) => {
  const h = await setup(t, SUBSCRIBED);
  const anchors = ".pi/agent/claude-sdk/anchors.jsonl";
  const kept = JSON.stringify({ k: "a", s: "here", m: "msg_1", c: "/work" });
  await h.put(".claude/projects/-work/here.jsonl", "{}\n");
  await h.put(anchors, `${kept}\n${JSON.stringify({ k: "b", s: "gone", m: "msg_2", c: "/work" })}\n{"k":"c","s":"ke`);
  await h.put(".claude/projects/-work/gone/tool.txt", "");
  assert.equal((await h.run()).code, 7);
  assert.equal(await h.read(anchors), `${kept}\n`);
  await h.put(anchors, "");
  await h.run();
  assert.equal(await h.read(anchors), "");
});

for (const [name, status, reason] of [
  ["a missing login", { loggedIn: false }, /not logged in/],
  ["an API key login", { loggedIn: true, authMethod: "api_key", subscriptionType: null }, /without a subscription/],
] as const)
  test(`${name} stops the start and records why`, async (t) => {
    const h = await setup(t, status);
    assert.equal((await h.run()).code, 1);
    await assert.rejects(h.read("pi.args"), { code: "ENOENT" });
    assert.match(JSON.parse(await h.read(".dori/state/unified-inbox/lead-halt.json")).reason, reason);
  });

for (const [name, call, reason] of [
  ["extra usage that is allowed", answer("allowed"), /extra usage is not confirmed off \(allowed\)/],
  ["extra usage that is not reported", answer(), /not reported/],
  ["an expired login", answer("rejected", { is_error: true, result: "OAuth token has expired" }), /token has expired/],
] as const)
  test(`${name} stops the start and records why`, async (t) => {
    const h = await setup(t, SUBSCRIBED, "pi", call);
    assert.equal((await h.run()).code, 1);
    assert.equal(await h.read("claude.calls"), "auth key= bedrock=\n-p key= bedrock=\n");
    await assert.rejects(h.read("pi.args"), { code: "ENOENT" });
    assert.match(JSON.parse(await h.read(".dori/state/unified-inbox/lead-halt.json")).reason, reason);
  });

test("the lead does not start until the configuration turns it on", async (t) => {
  const h = await setup(t, SUBSCRIBED, "pane");
  const { code, stderr } = await h.run();
  assert.equal(code, 1);
  assert.match(stderr, /not enabled/);
  await assert.rejects(h.read("pi.args"), { code: "ENOENT" });
});

test("compaction defers to senpi defaults, with retry disabled", async (t) => {
  const h = await setup(t, SUBSCRIBED);
  await h.run();
  const settings = JSON.parse(await h.read(".dori/pi-lead/agent/settings.json"));
  assert.deepEqual(settings, { retry: { enabled: false }, steeringMode: "all", });
});

test("the staged compaction is loaded only when the configuration turns it on", async (t) => {
  for (const [config, loaded] of [[{}, false], [{ leadCompaction: false }, false], [{ leadCompaction: true }, true], [{ leadCompaction: { swapAt: 0.7 } }, true]] as const) {
    const h = await setup(t, SUBSCRIBED, "pi", answer("rejected"), config);
    await h.run();
    assert.equal(/-e \S*pi-lead\/compaction\/index\.ts/.test(await h.read("pi.args")), loaded, JSON.stringify(config));
  }
});

test("OmO's own engine, which is also called pi, is not started as the lead", async (t) => {
  const h = await setup(t, SUBSCRIBED);
  await h.put("version", "5.1.183\n");
  const { code, stderr } = await h.run();
  assert.equal(code, 1);
  assert.match(stderr, /not upstream pi 1\.11\.0 \(it says 5\.1\.183\)/);
  await assert.rejects(h.read("pi.args"), { code: "ENOENT" });
});

test("a weekly limit opens the existing session while the inbox waits for a probe", async (t) => {
  const reason = "You've hit your weekly limit · resets Jan 2, 2027 at 3am (Asia/Seoul)";
  const h = await setup(t, SUBSCRIBED, "pi", answer(undefined, { is_error: true, result: reason }));
  assert.equal((await h.run()).code, 7);
  assert.match(await h.read("pi.args"), /--continue/);
  const halt = JSON.parse(await h.read(".dori/state/unified-inbox/lead-halt.json"));
  assert.equal(halt.probeRequired, true);
  assert.ok(halt.reason.includes(reason));
  await h.put(".dori/pi-lead/fresh", "pending");
  assert.equal((await h.run()).code, 7);
  assert.doesNotMatch(await h.read("pi.args"), /--continue|ONBOARDING/);
  assert.equal(await h.read(".dori/pi-lead/fresh"), "pending");
  await h.put("call.jsonl", answer("rejected"));
  assert.equal((await h.run()).code, 7);
  assert.match(await h.read("pi.args"), /ONBOARDING/);
  await assert.rejects(h.read(".dori/state/unified-inbox/lead-halt.json"), { code: "ENOENT" });
});
