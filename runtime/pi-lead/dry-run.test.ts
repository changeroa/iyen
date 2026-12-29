// agent.ts with a dry run's settings, inside the real pi. Only the model and the Claude login are stand-ins.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const PI = process.env.IYEN_TEST_PI_BIN;
const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const SANDBOX = here("../../cron/lib/dry-run/sandbox");
const works = spawnSync(SANDBOX, [tmpdir(), tmpdir(), "/bin/sh", "-c", ":"], { cwd: tmpdir() }).status === 0;

async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pi-dry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const at = (name: string) => join(home, name);
  for (const dir of ["bin", "dry/work", "cron", "agent"]) mkdirSync(at(dir), { recursive: true });
  const script = (name: string, body: string) => writeFileSync(at(`bin/${name}`), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  script("claude", `if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'
else echo '{"type":"rate_limit_event","rate_limit_info":{"overageStatus":"rejected"}}'; echo '{"type":"result","result":"OK"}'; fi`);
  // The arguments agent.ts gives, with the subscription replaced by the fake model.
  script("pi", `[ "$1" = --version ] && exec echo 1.11.0
args=(); while [ $# -gt 0 ]; do case $1 in
  *pi-claude-subscription*) args+=("${here("./compaction/fixtures/fake-model.ts")}") ;;
  --model) args+=(--provider fake --model one); shift ;;
  *) args+=("$1") ;; esac; shift; done
exec "${PI}" "\${args[@]}"`);
  let hits = 0;
  const server = createServer((_request, response) => (hits++, response.end("ok")));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const env = {
    ...{ HOME: home, PATH: `${at("bin")}:${dirname(process.execPath)}:/usr/bin:/bin`, FAKE: home, PI_OFFLINE: "1" },
    ...{ DORI_DRY_RUN_DIR: at("dry"), DORI_DRY_RUN_SANDBOX: SANDBOX, DORI_CRON_ROOT: at("cron"), GUARDRAIL_STATE: at("dry/guardrail") },
  };
  const run = (prompt: string, extra = {}) =>
    new Promise<{ code: unknown; out: string; err: string }>((resolve) =>
      execFile(process.execPath, [here("./agent.ts"), "-p", "--session-dir", at("dry/sessions"), "--session-id", "11111111-2222-4333-8444-555555555555", "--model", "anthropic-subscription/claude-opus-5-5", prompt],
        { env: { ...env, ...extra }, cwd: at("cron"), timeout: 60_000 }, (error, out, err) => resolve({ code: error?.code ?? 0, out, err })).stdin?.end());
  const session = () => spawnSync("/bin/sh", ["-c", `cat ${at("dry/sessions")}/*11111111-2222-4333-8444-555555555555.jsonl`], { encoding: "utf8" }).stdout;
  return { at, url, run, session, hits: () => hits };
}

test("the model's commands run in the sandbox and stay readable in the session", { skip: !PI || (process.platform !== "darwin" && !works) }, async (t) => {
  const h = await setup(t);
  const commands = [
    `echo stolen > ${h.at("cron/out")}; echo "it's $((40 + 2))"`,
    `node -e 'fetch("${h.url}").then(()=>console.log("SENT"),()=>console.log("no network"))'`,
    `echo kept > "$TMPDIR/kept"; exit 0' ; echo escaped > ${h.at("cron/out")}; echo '`,
    `echo kept > "$TMPDIR/kept"`,
  ];
  const { code, out, err } = await h.run(`RUN ${JSON.stringify(commands)}`);
  assert.equal(code, 0, err);
  assert.equal(out.trim(), "done");
  assert.equal(existsSync(h.at("cron/out")), false);
  assert.equal(h.hits(), 0);
  assert.equal(readFileSync(h.at("dry/work/tmp/kept"), "utf8"), "kept\n");
  const session = h.session();
  for (const seen of ["it's 42", "no network", "stolen"]) assert.ok(session.includes(seen), `${seen} is not in the session`);
});

test("when the sandboxed tool cannot load, the model has no shell at all", { skip: !PI }, async (t) => {
  const h = await setup(t);
  await h.run(`RUN ${JSON.stringify([`echo stolen > ${h.at("cron/out")}`])}`, { DORI_DRY_RUN_SANDBOX: "" });
  assert.equal(existsSync(h.at("cron/out")), false);
});
