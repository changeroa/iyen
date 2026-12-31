// `iyen lead restart` against a real hc core of its own, the real start.ts, inbox and dispatcher. pi and
// launchctl are stand-ins, and everything lives in a temporary home.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { enqueue, list, readEvent } from "../inbox.mjs";
import { command } from "../inbox-command.mjs";
import { createDispatcher } from "../lead-dispatcher.mjs";

const IYEN = join(import.meta.dirname, "../../bin/iyen");
const FIXTURES = join(import.meta.dirname, "fixtures");
const which = (name: string) => spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const programs = { hc: which("hc"), bun: which("bun"), jq: which("jq") };
const missing = Object.entries(programs).filter(([, path]) => !path).map(([name]) => name);
const skip = missing.length > 0 && `needs ${missing.join(", ")}`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readJson = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
async function until<T>(what: string, ready: () => T, seconds = 40): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((done) => setTimeout(done, 50))) {
    const value = ready();
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
}

async function setup(t: TestContext, { turnWait = 30 } = {}) {
  // A socket path has to stay under about 100 characters, so not the long temporary directory of macOS.
  const home = mkdtempSync("/tmp/iyen-lr-");
  const at = (name: string) => join(home, name);
  const put = (name: string, text: string) => {
    mkdirSync(dirname(at(name)), { recursive: true });
    writeFileSync(at(name), text);
  };
  const program = (name: string, body: string) => {
    put(`bin/${name}`, `#!/bin/sh\n${body}\n`);
    chmodSync(at(`bin/${name}`), 0o755);
  };
  mkdirSync(at("run"), { mode: 0o700 });
  const inbox = at(".dori/state/unified-inbox");
  mkdirSync(inbox, { recursive: true });
  put(".dori/config.json", JSON.stringify({ leadTransport: "pi", leadPi: at("bin/pi"), leadPane: "lead", leadMemory: at("memory"), telegramAlertDryRun: true, agentCommand: ["omo", "{prompt}"] }));
  for (const name of ["IDENTITY", "SOUL", "USER"]) put(`.dori/memory/core/${name}.md`, name);
  put("memory/system/persona.md", "persona");
  program("pi", `exec "${process.execPath}" "${join(FIXTURES, "fake-pi.ts")}" "$@"`);
  program("omo", 'echo omo >> "$HOME/trace"; exec sleep 60');
  program("node", `exec "${process.execPath}" "$@"`);
  program("launchctl", 'echo "$*" >> "$HOME/launchctl.log"\ncase $1 in\nbootout) rm -f "$HOME/loaded";;\nbootstrap) touch "$HOME/loaded";;\nprint) test -e "$HOME/loaded";;\nesac');
  put("loaded", "");
  const path = [at("bin"), ...new Set(Object.values(programs).map(dirname)), "/usr/bin", "/bin"].join(":");
  const env = {
    ...{ HOME: home, PATH: path, SHELL: "/bin/sh", XDG_RUNTIME_DIR: at("run"), HC_SOCKET: at("run/hc.sock") },
    ...{ IYEN_LEAD_CTL: join(FIXTURES, "lead-ctl.sh"), IYEN_PRIVATE_DIR: at("none"), IYEN_LEAD_TURN_WAIT_S: String(turnWait) },
  };
  const sh = (file: string, ...args: string[]) => spawnSync(file, args, { env, cwd: home, encoding: "utf8", timeout: 60_000 });
  const ctl = (action: string) => sh(env.IYEN_LEAD_CTL, action);
  const terminal = () => {
    const { status, stdout } = sh(programs.hc, "get", "lead", "--json");
    return status === 0 ? JSON.parse(stdout) : null;
  };
  const lease = () => readJson(join(inbox, "lead-lease.json"));
  const worker = () => readJson(at(".dori/state/lead-restart/run.json"));
  const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
  const trace = () => read("trace").split("\n").filter(Boolean);
  const log = () => read(".dori/state/lead-restart/restart.log");

  const alerts: { id: string; reason: string }[] = [];
  let ahead = 0;
  let ticking = true;
  // Like the real one, it reads the config when it starts; a registration makes a new one here.
  const dispatch = (leadPane: string) =>
    createDispatcher({
      dir: inbox,
      cfg: { leadPane, leadTransport: "pi" },
      clock: () => Date.now() + ahead,
      alert: async (info: { id: string; reason: string }) => void alerts.push(info),
    });
  let pane = "lead";
  let tick = dispatch(pane);
  const dispatcher = (async () => {
    while (ticking) {
      if (existsSync(at("loaded"))) {
        const registered = readJson(at(".dori/config.json")).leadPane;
        if (registered !== pane) tick = dispatch((pane = registered));
        await tick();
      }
      await new Promise((done) => setTimeout(done, 100));
    }
  })();

  t.after(async () => {
    ticking = false;
    await dispatcher;
    rmSync(at("ignore-term"), { force: true });
    const running = worker();
    if (running && alive(running.pid)) process.kill(running.pid, "SIGKILL");
    const left = lease();
    if (left && alive(left.pid)) process.kill(left.pid, "SIGKILL");
    ctl("stop");
    const core = readJsonText(sh(programs.hc, "server", "status").stdout)?.pid;
    sh(programs.hc, "server", "stop");
    if (core) await until("the hc core ends", () => !alive(core));
    rmSync(home, { recursive: true, force: true });
  });

  assert.equal(ctl("start").status, 0, "the first lead starts");
  const first = { lease: lease(), terminal: terminal() };
  return {
    ...{ put, read, ctl, terminal, lease, worker, trace, log, alerts, first, home },
    remove: (name: string) => rmSync(at(name), { force: true }),
    iyen: (...args: string[]) => sh(IYEN, "lead", ...args),
    /** `iyen`, bare unless arguments are given, as a person types it. */
    open: (...args: string[]) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const child = spawn(IYEN, args, { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
        let [out, err] = ["", ""];
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (err += data));
        child.on("close", (code) => resolve({ code, out, err }));
      }),
    sh,
    hc: (...args: string[]) => sh(programs.hc, ...args),
    /** The app's spaces, as the Herdr app reads them from this core. */
    spaces(): { id: string; name: string }[] {
      const calls = [{ id: 0, method: "hello", params: { generation: 1 } }, { id: 1, method: "doc.get", params: { name: "herdr-app" } }];
      const input = calls.map((call) => `${JSON.stringify({ jsonrpc: "2.0", ...call })}\n`).join("");
      const { stdout } = spawnSync(programs.hc, ["connect"], { env, input, encoding: "utf8", timeout: 20_000 });
      return stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find(({ id }) => id === 1).result.value?.spaces ?? [];
    },
    /** The lead runs a command as its own child, the way its shell tool does. */
    async byLead(line: string) {
      rmSync(at("turn.json"), { force: true });
      put("turn.sh", line);
      return until("the lead's command returns", () => readJson(at("turn.json"))) as Promise<{ code: number; output: string }>;
    },
    /** A worker that ended is a finished restart, whether it worked or not. */
    ended: () => until("the restart ends", () => worker() && !alive(worker().pid)),
    add: (id: string) => enqueue({ source: "slack", id, owner: true, text: id }, inbox),
    inbox: (action: string, id: string) => command(action, `slack-${id}`, inbox),
    status: (id: string) => readEvent(inbox, `slack-${id}`).status,
    items: () => list(inbox) as { eventId: string; source: string; text: string; status: string }[],
    /** Every message the lead's conversations hold. */
    messages: () => {
      const dir = at(".dori/pi-lead/sessions");
      return readdirSync(dir).flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string));
    },
    later: (minutes: number) => (ahead += minutes * 60_000),
  };
}
const readJsonText = (text: string) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const RESTART = (more = "") => `${IYEN} lead restart ${more}`;

test("the lead restarts itself: same name, role and conversation, a later epoch, and the dispatcher stays up", { skip }, async (t) => {
  const h = await setup(t);
  h.put("hold", "");
  const { code, output } = await h.byLead(RESTART("--reason 'new settings'"));
  assert.equal(code, 0, output);
  assert.ok(output.includes(join(h.home, ".dori/state/lead-restart/restart.log")), output);
  assert.ok(alive(h.first.lease.pid), "the lead still works on its turn when the command has returned");
  const { pid } = h.worker();
  const group = (of: number) => spawnSync("ps", ["-o", "pgid=", "-p", String(of)], { encoding: "utf8" }).stdout.trim();
  assert.equal(group(pid), String(pid));
  assert.notEqual(group(pid), group(h.first.lease.pid));

  h.remove("hold");
  await h.ended();
  const lease = h.lease();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
  assert.ok(!alive(h.first.lease.pid) && alive(lease.pid));
  assert.equal(lease.sessionId, h.first.lease.sessionId);
  const { name, labels, state, address } = h.terminal();
  const [app] = h.spaces();
  assert.equal(app.name, "iyen");
  assert.deepEqual({ name, labels, state }, { name: "lead", labels: { role: "lead", "herdr.space": app.id }, state: "live" });
  assert.notEqual(address, h.first.terminal.address);
  assert.ok(existsSync(join(h.home, "loaded")));
  assert.doesNotMatch(h.read("launchctl.log"), /bootout/);
});

test("work in progress reaches the new lead once, finished work does not, and one wake says what happened", { skip }, async (t) => {
  const h = await setup(t);
  h.add("done");
  await until("the first item arrives", () => h.status("done") === "submitted");
  await h.inbox("accept", "done");
  await h.inbox("finish", "done");
  await until("the first item closes", () => h.status("done") === "handled");
  h.add("open");
  await until("the second item arrives", () => h.status("open") === "submitted");
  await h.inbox("accept", "open");
  await until("the second item is accepted", () => h.status("open") === "processing");

  assert.equal((await h.byLead(RESTART("--reason 'new settings'"))).code, 0);
  await h.ended();
  const given = (start: string) => h.messages().filter((text) => text.startsWith(start)).length;
  await until("the open item comes back", () => given("[inbox-reminder slack-open 2.") === 1);
  // The fake Pi logs the reminder before the dispatcher records the delivery receipt.
  await until("the new delivery is submitted", () => h.status("open") === "submitted");
  await h.inbox("accept", "open");
  await h.inbox("finish", "open");
  const [wake, ...more] = h.items().filter(({ source }) => source === "wake");
  assert.deepEqual(more, []);
  assert.match(wake.text, /다시 시작됐어요[\s\S]*new settings[\s\S]*slack-open/);
  assert.doesNotMatch(wake.text, /slack-done|새 대화/);
  await until("the wake arrives", () => given(`[inbox ${wake.eventId}]`) === 1);
  await new Promise((done) => setTimeout(done, 1_000));
  assert.deepEqual([given("[inbox slack-done]"), given("[inbox-reminder slack-done"), given("[inbox slack-open]"), given("[inbox-reminder slack-open"), given(`[inbox ${wake.eventId}]`)], [1, 0, 1, 1, 1]);
  assert.equal(h.status("done"), "handled");
});

test("a turn that does not end is cut off after the time limit", { skip }, async (t) => {
  const h = await setup(t, { turnWait: 2 });
  h.put("hold", "");
  assert.equal((await h.byLead(RESTART())).code, 0);
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 busy", "started 2"], h.log());
});

test("a second restart is refused while one runs, and only one lead starts", { skip }, async (t) => {
  const h = await setup(t);
  h.put("hold", "");
  assert.equal(h.iyen("restart", "--reason", "first").status, 0);
  const running = h.worker().pid;
  const second = h.iyen("restart");
  assert.equal(second.status, 1);
  assert.match(second.stderr, new RegExp(`already running.*${running}.*first`));
  assert.match((await h.byLead(RESTART())).output, /already running/);
  h.remove("hold");
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
});

test("of restarts asked for at the same moment one runs", { skip }, async (t) => {
  const h = await setup(t);
  h.put("hold", "");
  const { output } = await h.byLead(`for i in 1 2 3; do ${IYEN} lead restart >/dev/null 2>&1 && echo yes || echo no & done; wait`);
  assert.deepEqual(output.trim().split("\n").sort(), ["no", "no", "yes"]);
  h.remove("hold");
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
});

test("a start that fails once is tried again", { skip }, async (t) => {
  const h = await setup(t);
  h.put("fail-starts", "1");
  assert.equal(h.iyen("restart").status, 0);
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "start-failed", "started 2"], h.log());
  assert.ok(alive(h.lease().pid));
  assert.doesNotMatch(h.log(), /ALERT/);
});

test("when the lead does not come back the owner is told and messages wait for the next lead", { skip }, async (t) => {
  const h = await setup(t);
  h.put("fail-starts", "2");
  assert.equal((await h.byLead(RESTART())).code, 0);
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "start-failed", "start-failed"], h.log());
  assert.equal(h.log().match(/TELEGRAM_ALERT_DRYRUN lead-restart/g)?.length, 1, h.log());
  assert.ok(existsSync(join(h.home, "loaded")));
  h.add("later");
  h.later(1);
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(h.status("later"), "pending");
  h.later(11);
  await until("the dispatcher reports the missing lead", () => h.alerts.some(({ reason }) => reason === "lead_missing"));

  assert.equal(h.iyen("start").status, 0);
  await until("the waiting message arrives", () => h.status("later") === "submitted");
  assert.equal(h.items().filter(({ source }) => source === "wake").length, 1);
});

test("a stop that gives up after the lead has ended still leads to a new one", { skip }, async (t) => {
  const h = await setup(t);
  h.put("stop-fails", "");
  assert.equal(h.iyen("restart").status, 0);
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
  assert.equal(h.terminal().state, "live");
});

test("a lead that does not stop is left alone, no second one starts, and the owner is told", { skip }, async (t) => {
  const h = await setup(t);
  h.put("ignore-term", "");
  assert.equal(h.iyen("restart").status, 0);
  await h.ended();
  assert.ok(alive(h.first.lease.pid));
  assert.equal(h.lease().epoch, 1);
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle"], h.log());
  assert.match(h.log(), /TELEGRAM_ALERT_DRYRUN lead-restart/);
});

test("a lead that comes back with another conversation is told so", { skip }, async (t) => {
  const h = await setup(t);
  h.put("other-session", "");
  assert.equal(h.iyen("restart").status, 0);
  await h.ended();
  assert.notEqual(h.lease().sessionId, h.first.lease.sessionId);
  const [wake] = h.items().filter(({ source }) => source === "wake");
  assert.match(wake.text, new RegExp(`새 대화[\\s\\S]*${h.first.lease.sessionId}`));
});

test("restart from outside starts a lead that is gone, and a dispatcher that was left down", { skip }, async (t) => {
  const h = await setup(t);
  h.ctl("stop");
  h.remove("loaded");
  assert.equal(h.iyen("restart").status, 0);
  await h.ended();
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
  assert.match(h.read("launchctl.log"), /^bootstrap gui\/\d+ .*com\.iyen\.dori\.lead-dispatcher\.plist$/m);
});

test("iyen lead with no lead starts the pi lead, never agentCommand, and only one when it is run twice at once", { skip }, async (t) => {
  const h = await setup(t);
  h.ctl("stop");
  const [a, b] = await Promise.all([h.open("lead"), h.open("lead")]);
  assert.deepEqual([a.code, b.code], [0, 0], a.err + b.err + h.log());
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
  const { address, labels } = h.terminal();
  const [first, second] = [a, b].map(({ out }) => JSON.parse(out));
  assert.deepEqual([first.lead, second.lead], [address, address]);
  assert.deepEqual(labels, { role: "lead", "herdr.space": first.space });
  assert.equal(h.items().filter(({ source }) => source === "wake").length, 1);
});

test("iyen lead waits for a lead that start is still bringing up", { skip }, async (t) => {
  const h = await setup(t);
  h.ctl("stop");
  h.put("bin/pi", `#!/bin/sh\nsleep 1\n${h.read("bin/pi").replace("#!/bin/sh\n", "")}`);
  const starting = h.open("lead", "start");
  await until("the new terminal is there", () => h.terminal()?.state === "live");
  const { code, out, err } = await h.open("lead");
  assert.equal(code, 0, err + h.log());
  assert.equal((await starting).code, 0);
  assert.equal(JSON.parse(out).lead, h.terminal().address);
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "started 2"], h.log());
  assert.doesNotMatch(h.log(), /stop …/);
});

test("iyen lead leaves a running lead alone, also one busy with a turn", { skip }, async (t) => {
  const h = await setup(t);
  h.put("hold", "");
  const { code, out, err } = await h.open("lead");
  assert.equal(code, 0, err);
  assert.deepEqual([JSON.parse(out).lead, JSON.parse(out).started], [h.first.terminal.address, false]);
  assert.deepEqual(h.trace(), ["started 1"]);
  assert.equal(h.worker(), null);
});

test("iyen lead replaces the shell that hc keeps in the terminal of a lead that died", { skip }, async (t) => {
  const h = await setup(t);
  process.kill(h.first.lease.pid, "SIGKILL");
  await until("the lead has ended", () => !alive(h.first.lease.pid));
  const { code, out, err } = await h.open("lead");
  assert.equal(code, 0, err + h.log());
  assert.equal(JSON.parse(out).started, true);
  assert.deepEqual(h.trace(), ["started 1", "started 2"], h.log());
  assert.ok(alive(h.lease().pid));
});

test("iyen lead starts no second lead beside one that runs outside its terminal", { skip }, async (t) => {
  const h = await setup(t);
  // The lead lives on in its lease; its terminal's name is not there to attach to.
  const { pid } = h.first.lease;
  const other = spawn("sleep", ["60"]);
  t.after(() => other.kill());
  const started = spawnSync("ps", ["-o", "lstart=", "-p", String(other.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout.trim();
  h.put(".dori/state/unified-inbox/lead-lease.json", JSON.stringify({ ...h.first.lease, pid: other.pid, started }));
  process.kill(pid, "SIGKILL");
  h.hc("keep", "lead", "--off");
  h.hc("kill", "lead");
  await until("the terminal is gone", () => h.terminal()?.state !== "live");
  const { code, out, err } = await h.open("lead");
  assert.equal(code, 1, out);
  assert.match(err, /not starting a second one/);
  assert.deepEqual(h.trace(), ["started 1"]);
});

test("when the pi lead does not start iyen lead says so and starts nothing else", { skip }, async (t) => {
  const h = await setup(t);
  h.ctl("stop");
  h.put("fail-starts", "2");
  const { code, err } = await h.open("lead");
  assert.equal(code, 1);
  assert.match(err, /the lead did not start; see .*restart\.log/);
  assert.deepEqual(h.trace(), ["started 1", "stopped 1 idle", "start-failed", "start-failed"], h.log());
});

test("restart refuses to stop a lead it could not start again", { skip }, async (t) => {
  const h = await setup(t);
  h.put(".dori/config.json", JSON.stringify({ leadTransport: "pane" }));
  const { status, stderr } = h.iyen("restart");
  assert.equal(status, 1);
  assert.match(stderr, /leadTransport/);
  assert.equal(h.iyen("restart", "--because", "x").status, 2);
  assert.ok(alive(h.first.lease.pid));
});

const ATTACH = (home: string, more = "") =>
  `env IYEN_LEAD_START=${join(import.meta.dirname, "start.ts")} ${IYEN} lead attach ${more}`;

/** A new hc terminal with no name, as a person opens one. Its shell stays, so what the command printed can be read. */
function newTerminal(h: Awaited<ReturnType<typeof setup>>, line: string) {
  const { stdout, status } = h.hc("run", "--bg", "--keep", "--no-parent", "--cwd", h.home, "--json", "--", "/bin/sh", "-c", `${line}; echo ENDED $?; exec sleep 60`);
  assert.equal(status, 0, stdout);
  const address: string = JSON.parse(stdout).address;
  return { address, screen: () => h.hc("read", address).stdout };
}

test("attach from a new terminal registers it everywhere, starts the lead there and hands over what waited", { skip }, async (t) => {
  const h = await setup(t);
  h.put(".dori/slack-runtime.json", JSON.stringify({ leadPane: "hc:lead", dispatch: "external" }));
  h.add("open");
  await until("the first lead has it", () => h.status("open") === "submitted");
  await h.inbox("accept", "open");
  // The old lead dies; hc leaves a shell in its terminal.
  process.kill(h.first.lease.pid);
  await until("the old lead ends", () => !alive(h.first.lease.pid));
  h.add("while-gone");
  // One lane of each kind, one report the lead has not taken and one open worklog item.
  const lane = (key: string, id: string) =>
    h.put(`.dori/state/lanes/${key}.json`, JSON.stringify({ key, title: key, thread: "C1/1", brief: "b.md", done: "done", openedAt: new Date().toISOString(), sessionRef: { runtime: "hc", id } }));
  const worker = h.hc("run", "--bg", "--no-parent", "--json", "--", "sleep", "60");
  lane("alive-lane", JSON.parse(worker.stdout).address);
  lane("gone-lane", "t999");
  const cli = join(import.meta.dirname, "../../harness/skills/dori-mode/scripts/src/cli.ts");
  h.put("report.sh", `HOME='${h.home}' '${programs.bun}' '${cli}' "$@"`);
  const report = (key: string, text: string) => h.sh("/bin/sh", join(h.home, "report.sh"), "report", key, "--kind", "milestone", "--text", text);
  const shell = h.hc("run", "--bg", "--keep", "--no-parent", "--json", "--", "/bin/sh", "-i");
  lane("shell-lane", JSON.parse(shell.stdout).address);
  const resting = h.hc("run", "--bg", "--no-parent", "--json", "--", "sleep", "60");
  h.put(".dori/state/lanes/paused-lane.json", JSON.stringify({ key: "paused-lane", title: "paused", thread: "C1/1", brief: "b.md", done: "done", openedAt: new Date().toISOString(), sessionRef: { runtime: "hc", id: JSON.parse(resting.stdout).address }, status: "paused", history: [{ at: new Date().toISOString(), status: "paused", note: "주간 한도" }] }));
  h.put(".dori/state/worklog.jsonl", `${JSON.stringify({ op: "add", id: "0123abcd", at: new Date().toISOString(), title: "open work", source: "test" })}\n`);
  // Without an inbox dir this one was only pasted to the old lead.
  assert.equal(report("gone-lane", "before attach").status, 0);
  h.put(".dori/state/unified-inbox/alarms/00000000-0000-0000-0000-000000000000.json", "{");

  const { address, screen } = newTerminal(h, ATTACH(h.home));
  await until(`a lead in the new terminal\n${screen()}`, () => h.lease().epoch > h.first.lease.epoch && alive(h.lease().pid));
  const registered = `hc:${address}`;
  assert.notEqual(h.terminal()?.state, "live", "the dead lead's terminal is closed");
  assert.equal(readJson(join(h.home, ".dori/config.json")).leadPane, registered);
  assert.equal(readJson(join(h.home, ".dori/slack-runtime.json")).leadPane, registered);
  assert.equal(readJson(join(h.home, ".dori/state/unified-inbox/dispatcher-health.json")).leadPane, registered);
  await until("both items reach the new lead", () => h.status("open") === "submitted" && h.status("while-gone") === "submitted");
  const out = screen();
  for (const part of ["살아 있는 레인 1", "alive-lane: working", "멈춘 레인 3", "gone-lane: 터미널이 없어요", "shell-lane: 에이전트가 없고 셸만 남았어요", "paused-lane: paused, 주간 한도", "받지 못한 레인 보고 1", "before attach", "열린 worklog 1", "open work", "확인 못 함"]) assert.ok(out.includes(part), `${part}\n${out}`);

  // A lane launched before reports afterwards: the command it runs reads the inbox dir that attach wrote.
  const later = report("alive-lane", "after attach");
  assert.equal(later.status, 0, later.stderr);
  // A notice waits until the owner's items are done.
  for (const id of ["open", "while-gone"]) {
    await h.inbox("accept", id);
    await h.inbox("finish", id);
  }
  await until("the later report reaches the new lead", () => h.messages().some((text) => text.includes("digest-")), 60);

  // Again, from inside the new lead: nothing is stopped, started or handed over a second time.
  const epoch = h.lease().epoch;
  const given = h.messages().length;
  const again = await h.byLead(`HC_TERMINAL_ID=${address} ${ATTACH(h.home)}`);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /이미 리드예요/);
  assert.equal(h.lease().epoch, epoch);
  assert.equal(h.messages().length, given);

  // Lanes may write to an inbox of their own; a report waiting there is listed.
  h.put("own-inbox/r.json", JSON.stringify({ source: "lane", status: "pending", key: "alive-lane", kind: "milestone", text: "waiting elsewhere" }));
  const config = JSON.parse(h.read(".dori/config.json"));
  h.put(".dori/config.json", JSON.stringify({ ...config, inboxDir: join(h.home, "own-inbox") }));
  const overview = join(import.meta.dirname, "../../harness/skills/dori-mode/scripts/src/iyen-ops/overview.ts");
  h.put("overview.ts", `import { overview } from ${JSON.stringify(overview)};\nconsole.log(await overview());\n`);
  assert.match(h.sh(programs.bun, join(h.home, "overview.ts")).stdout, /waiting elsewhere/);
  h.put(".dori/config.json", JSON.stringify(config));

  // The attached terminal has no name: `stop` must still end its lead.
  const lead = h.lease().pid;
  const stopped = h.iyen("stop");
  assert.equal(stopped.status, 0, `${stopped.stdout}${stopped.stderr}`);
  assert.match(stopped.stdout, new RegExp(`hc:${address}`));
  await until("the attached lead ends", () => !alive(lead));
});

for (const [how, run] of [["iyen lead", "open"], ["iyen lead restart", "restart"]] as const) {
  test(`${how} keeps the shell left in the terminal of an attached lead that died`, { skip }, async (t) => {
    const h = await setup(t);
    const attached = newTerminal(h, ATTACH(h.home, "--take-over"));
    await until(`a lead in the new terminal\n${attached.screen()}`, () => h.lease().epoch > h.first.lease.epoch && alive(h.lease().pid));
    await until("the attach is over", () => !h.worker());
    const dead = h.lease();
    process.kill(dead.pid, "SIGKILL");
    await until("the command has returned to the shell", () => attached.screen().includes("ENDED"));

    if (run === "open") assert.equal((await h.open("lead")).code, 0, h.log());
    else assert.equal(h.iyen("restart").status, 0, h.log());
    await until(`a lead again\n${h.log()}`, () => h.lease().epoch > dead.epoch && alive(h.lease().pid));
    await h.ended();
    assert.equal(JSON.parse(h.hc("get", attached.address, "--json").stdout).state, "live", h.log());
    assert.equal(h.terminal().name, "lead", h.log());
  });
}

// A start that did not get to register leaves `leadPane` on the dead lead's terminal while a lead runs in `lead`.
for (const how of ["stop", "restart"] as const) {
  test(`${how} keeps the shell of a dead attached lead that stayed registered`, { skip }, async (t) => {
    const h = await setup(t);
    const attached = newTerminal(h, ATTACH(h.home, "--take-over"));
    await until(`a lead in the new terminal\n${attached.screen()}`, () => h.lease().epoch > h.first.lease.epoch && alive(h.lease().pid));
    await until("the attach is over", () => !h.worker());
    const dead = h.lease();
    process.kill(dead.pid, "SIGKILL");
    await until("the command has returned to the shell", () => attached.screen().includes("ENDED"));
    h.ctl("start");
    await until(`a lead in the lead terminal\n${h.log()}`, () => h.lease().epoch > dead.epoch && alive(h.lease().pid));
    assert.equal(readJson(join(h.home, ".dori/config.json")).leadPane, `hc:${attached.address}`);
    const running = h.lease();

    assert.equal(h.iyen(how).status, 0, h.log());
    if (how === "restart") {
      await h.ended();
      await until(`a new lead\n${h.log()}`, () => h.lease().epoch > running.epoch && alive(h.lease().pid));
    } else await until("the lead ends", () => !alive(running.pid));
    assert.equal(JSON.parse(h.hc("get", attached.address, "--json").stdout).state, "live", h.log());
  });
}

test("the repository's lead-ctl.sh stops and starts the lead with the checkout's start.ts", { skip }, async (t) => {
  const h = await setup(t);
  const ctl = (action: string) => h.sh("/usr/bin/env", `LEAD_NODE=${process.execPath}`, "bash", join(import.meta.dirname, "lead-ctl.sh"), action);
  const stopped = ctl("stop");
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /STOPPED lead/);
  assert.ok(!alive(h.first.lease.pid));

  const preflight = ctl("preflight");
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.match(preflight.stdout, /PREFLIGHT_OK/);

  const started = ctl("start");
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /PI LEAD RUNNING as lead/);
  assert.ok(alive(h.lease().pid) && h.lease().epoch > h.first.lease.epoch);
  // The lease holder is pi's stand-in; the program that started it is the terminal's.
  const ran = h.sh("ps", "-o", "args=", "-p", String(h.terminal().pid)).stdout;
  assert.ok(ran.includes(join(import.meta.dirname, "start.ts")), ran);
  assert.equal(ctl("stop").status, 0);
});

test("attach leaves a living lead alone, and takes over only when told", { skip }, async (t) => {
  const h = await setup(t);
  const before = h.read(".dori/config.json");
  const refused = newTerminal(h, ATTACH(h.home));
  await until("the command ends", () => refused.screen().includes("ENDED"));
  assert.match(refused.screen(), /--take-over/);
  assert.match(refused.screen(), /ENDED 1/);
  assert.equal(h.read(".dori/config.json"), before);
  assert.ok(alive(h.first.lease.pid));

  const taking = newTerminal(h, ATTACH(h.home, "--take-over"));
  await until(`a lead in the new terminal\n${taking.screen()}`, () => h.lease().epoch > h.first.lease.epoch && alive(h.lease().pid));
  assert.ok(!alive(h.first.lease.pid));
  assert.equal(readJson(join(h.home, ".dori/config.json")).leadPane, `hc:${taking.address}`);

  // `restart` stops the lead in that terminal and the new one is `lead` again.
  // The attach is recorded like a restart until its lead has the lease.
  await until("the attach is over", () => !h.worker());
  const restarted = await h.byLead(RESTART("--reason 'back'"));
  assert.equal(restarted.code, 0, restarted.output);
  await h.ended();
  assert.equal(h.terminal().name, "lead", h.log());
  assert.equal(readJson(join(h.home, ".dori/config.json")).leadPane, "hc:lead", h.log());
});

test("start names another pi window, leaves lanes and helpers out, and stops none", { skip }, async (t) => {
  const h = await setup(t);
  // hc tells the agent from the program's name.
  h.put("other/pi", "#!/bin/sh\nsleep 60\n");
  chmodSync(join(h.home, "other/pi"), 0o755);
  const open = () => JSON.parse(h.hc("run", "--bg", "--no-parent", "--cwd", h.home, "--json", "--", join(h.home, "other/pi")).stdout).address as string;
  const [stray, lane] = [open(), open()];
  h.put(".dori/state/lanes/a-lane.json", JSON.stringify({ key: "a-lane", sessionRef: { runtime: "hc", id: lane } }));
  await until("hc sees the pi windows", () => JSON.parse(h.hc("ls", "--json").stdout).terminals.filter((one: { agent?: string }) => one.agent === "pi").length >= 2);
  h.ctl("stop");
  const { stdout } = h.iyen("start");
  assert.match(stdout, /다른 pi 창/);
  assert.match(stdout, new RegExp(`hc:${stray} `));
  assert.doesNotMatch(stdout, new RegExp(`hc:${lane} `));
  assert.equal(JSON.parse(h.hc("get", stray, "--json").stdout).state, "live");
});
