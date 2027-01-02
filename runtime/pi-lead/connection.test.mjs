import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const cli = join(root, "bin/iyen");
const bun = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
const skip = !bun && "Bun is required for the actual CLI";
const start = (pid) => spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).stdout.trim();

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "iyen-connection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "client");
  const host = join(dir, "host");
  const bin = join(dir, "bin");
  const put = (path, value) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  };
  const config = join(host, ".dori/config.json");
  const lease = join(host, ".dori/state/unified-inbox/lead-lease.json");
  const locator = join(home, ".config/iyen/connection.json");
  const terminal = join(dir, "terminal.json");
  put(config, { leadTransport: "pi", leadPane: "hc:custom-lead" });
  put(lease, { pid: process.pid, started: start(process.pid), epoch: 7 });
  put(locator, { machine: "mini" });
  put(terminal, { address: "t42", name: "custom-lead", state: "live", pid: process.pid });
  put(join(bin, "node"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
  chmodSync(join(bin, "node"), 0o755);
  // The hc boundary is a stand-in. The remote command really executes the shipped probe against a separate home.
  // Any unexpected operation fails, so the test cannot silently allow creation/kill/label/service changes.
  put(join(bin, "hc"), `#!${process.execPath}
const fs = require('node:fs');
const cp = require('node:child_process');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.TRACE, JSON.stringify({ side: process.env.SIDE || 'client', args: a }) + '\\n');
if (a[0] === 'exec') {
  if (process.env.HOST_FAIL) process.exit(12);
  if (a[2] !== 'mini') process.exit(13);
  const env = { ...process.env, HOME: process.env.HOST_HOME, SIDE: 'host' };
  delete env.DORI_CONFIG; delete env.IYEN_HOME;
  for (let i = 0; i < a.indexOf('--'); i++) if (a[i] === '--env') {
    const [key, ...value] = a[++i].split('='); env[key] = value.join('=');
  }
  const p = cp.spawnSync(a[a.indexOf('--') + 1], a.slice(a.indexOf('--') + 2), { env, encoding: 'utf8' });
  process.stdout.write(p.stdout || ''); process.stderr.write(p.stderr || ''); process.exit(p.status ?? 99);
}
if (a[0] === 'get') {
  if (process.env.GET_FAIL) process.exit(14);
  if (a[1] !== 'custom-lead') process.exit(15);
  process.stdout.write(fs.readFileSync(process.env.TERMINAL)); process.exit(0);
}
if (a[0] === 'attach') {
  if (process.env.ATTACH_FAIL) process.exit(16);
  process.stdout.write('attached ' + a[1]); process.exit(0);
}
process.exit(98);
`);
  chmodSync(join(bin, "hc"), 0o755);
  const trace = join(dir, "trace");
  const env = { HOME: home, PATH: `${bin}:${dirname(bun)}:/usr/bin:/bin`, HOST_HOME: host, TERMINAL: terminal, TRACE: trace };
  const run = (args = [], extra = {}) => spawnSync(cli, args, { env: { ...env, ...extra }, encoding: "utf8", timeout: 40_000 });
  const calls = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  return { dir, home, host, config, lease, locator, terminal, put, run, calls, env };
}

for (const args of [[], ["attach"]]) {
  const command = args.length ? "iyen attach" : "iyen";
  test(`${command} connects to the nonstandard remote registration, never a same-named local terminal`, { skip }, (t) => {
    const h = setup(t);
    const before = [h.config, h.lease, h.terminal].map((path) => readFileSync(path, "utf8"));
    const result = h.run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "attached mini/t42");
    assert.deepEqual(h.calls().map(({ side, args }) => [side, args[0]]), [["client", "exec"], ["host", "get"], ["client", "attach"]]);
    assert.equal(h.calls().at(-1).args[1], "mini/t42");
    assert.deepEqual([h.config, h.lease, h.terminal].map((path) => readFileSync(path, "utf8")), before);
    process.kill(process.pid, 0); // The lease holder is still running after attachment ends.
  });
  for (const kind of ["no-lease", "dead", "wrong-start", "other-terminal"]) {
    test(`${command} refuses ${kind} without changing a leftover shell or starting a lead`, { skip }, (t) => {
      const h = setup(t);
      if (kind === "no-lease") rmSync(h.lease);
      if (kind === "dead") h.put(h.lease, { pid: 2147483647, started: "gone" });
      if (kind === "wrong-start") h.put(h.lease, { pid: process.pid, started: "old process" });
      if (kind === "other-terminal") h.put(h.terminal, { address: "t42", state: "live", pid: 2147483647 });
      const before = readFileSync(h.terminal, "utf8");
      const result = h.run(args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /리드가 꺼져/);
      assert.ok(h.calls().every(({ args }) => ["exec", "get"].includes(args[0])));
      assert.equal(readFileSync(h.terminal, "utf8"), before);
    });
  }
  for (const failure of ["HOST_FAIL", "GET_FAIL", "ATTACH_FAIL"]) {
    test(`${command} distinguishes ${failure} from a stopped lead`, { skip }, (t) => {
      const h = setup(t);
      const result = h.run(args, { [failure]: "1" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, failure === "ATTACH_FAIL" ? /터미널 접속 실패/ : /연결·조회 실패/);
      assert.doesNotMatch(result.stderr, /리드가 꺼져/);
      assert.ok(h.calls().every(({ args }) => ["exec", "get", "attach"].includes(args[0])));
    });
  }
}

for (const args of [["lead"], ["lead", "attach"], ["lead", "attach", "--take-over"]]) {
  for (const off of [false, true]) {
    test(`client refuses ${args.join(" ")} with the lead ${off ? "off" : "on"}, before any changes`, { skip }, (t) => {
      const h = setup(t);
      if (off) rmSync(h.lease);
      const before = readFileSync(h.config, "utf8");
      const result = h.run(args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /iyen attach/);
      assert.deepEqual(h.calls(), []);
      assert.equal(readFileSync(h.config, "utf8"), before);
    });
  }
}

test("custom host home and live local registration use the same read-only probe", { skip }, (t) => {
  const h = setup(t);
  h.put(h.locator, { machine: "mini", home: join(h.host, ".dori") });
  assert.equal(h.run().status, 0);
  rmSync(h.locator);
  const result = h.run(["attach"], { HOME: h.host, IYEN_HOME: join(h.host, ".dori") });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "attached t42");
});

for (const kind of ["no-lease", "dead", "other-terminal"]) {
  test(`host iyen attach refuses ${kind} without entering host recovery`, { skip }, (t) => {
    const h = setup(t);
    rmSync(h.locator);
    if (kind === "no-lease") rmSync(h.lease);
    if (kind === "dead") h.put(h.lease, { pid: 2147483647, started: "gone" });
    if (kind === "other-terminal") h.put(h.terminal, { address: "t42", state: "live", pid: 2147483647 });
    const before = [h.config, h.terminal].map((path) => readFileSync(path, "utf8"));
    const result = h.run(["attach"], { HOME: h.host, IYEN_HOME: join(h.host, ".dori") });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /리드가 꺼져/);
    assert.ok(h.calls().every(({ args }) => args[0] === "get"));
    assert.deepEqual([h.config, h.terminal].map((path) => readFileSync(path, "utf8")), before);
  });
}

test("malformed client locators fail closed without exposing their contents, even for takeover", { skip }, (t) => {
  const h = setup(t);
  for (const value of ['{"machine": "--on"}', 'not-json-PRIVATE_SENTINEL']) {
    h.put(h.locator, value);
    for (const args of [[], ["attach"], ["lead", "attach", "--take-over"]]) {
      const result = h.run(args);
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(result.stderr, /PRIVATE_SENTINEL/);
    }
  }
  assert.deepEqual(h.calls(), []);
});

test("explicit terminal attachment remains available and rejects unexpected options", { skip }, (t) => {
  const h = setup(t);
  const result = h.run(["attach", "mini/t99"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "attached mini/t99");
  assert.deepEqual(h.calls().map(({ args }) => args), [["attach", "mini/t99"]]);
  assert.notEqual(h.run(["attach", "--take-over"]).status, 0);
});

test("malformed host state reports a lookup failure, not stopped, without exposing its contents", { skip }, (t) => {
  const h = setup(t);
  h.put(h.config, "not-json-PRIVATE_SENTINEL");
  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /호스트 설정·lease 읽기/);
  assert.doesNotMatch(result.stderr, /리드가 꺼져|PRIVATE_SENTINEL/);
  assert.ok(h.calls().every(({ args }) => args[0] === "exec"));
});

test("installer sets up only the command/locator, updates in place, and a new shell runs help", { skip }, (t) => {
  const h = setup(t);
  const result = spawnSync(join(root, "bin/install-client"), ["mini", join(h.host, ".dori")], { env: h.env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const help = spawnSync("sh", ["-c", 'PATH="$HOME/.local/bin:$PATH"; iyen --help'], { env: h.env, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /existing registered lead/);
  assert.match(help.stdout, /register this terminal, not connect/);
  const again = spawnSync(join(root, "bin/install-client"), ["mini"], { env: h.env, encoding: "utf8" });
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(readFileSync(h.locator, "utf8")), { machine: "mini" });
  assert.deepEqual(h.calls(), []);
  assert.ok(!existsSync(join(h.home, ".dori")));
});
