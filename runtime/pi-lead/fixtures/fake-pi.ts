// Stands in for the pi program under the real start.ts. The lease, the socket and the mailbox are the real ones.
//   turn.sh       a command the lead runs as its own child; the lead is busy until it ends and `hold` is gone
//   fail-starts   how many starts end before the lease is taken
//   ignore-term   the lead does not end on SIGTERM
//   other-session a start opens a new conversation instead of the last one
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inboxDir } from "../../inbox.mjs";
import { claimLease } from "../lease.ts";
import { serveLead } from "../link.ts";
import { LeadMailbox } from "../mailbox.ts";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.11.0");
  process.exit();
}
const at = (name: string) => join(homedir(), name);
const trace = (event: string) => appendFileSync(at("trace"), `${event}\n`);

const failures = existsSync(at("fail-starts")) ? Number(readFileSync(at("fail-starts"), "utf8")) : 0;
if (failures > 0) {
  writeFileSync(at("fail-starts"), String(failures - 1));
  trace("start-failed");
  console.error("pi lead not started: test");
  process.exit(1);
}

const sessions = args[args.indexOf("--session-dir") + 1];
mkdirSync(sessions, { recursive: true });
const last = args.includes("--continue") && !existsSync(at("other-session")) ? readdirSync(sessions).sort().at(-1) : undefined;
const file = last ?? `${Date.now()}_${randomUUID()}.jsonl`;
const session = join(sessions, file);
const log: string[] = existsSync(session) ? readFileSync(session, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
appendFileSync(session, "");

const lease = await claimLease(inboxDir(), { pid: process.pid, sessionId: file.slice(file.indexOf("_") + 1, -6) });
trace(`started ${lease.epoch}`);
let running = false;
const busy = () => running || existsSync(at("hold"));
const mailbox = new LeadMailbox({
  epoch: lease.epoch,
  send: (text) => {
    log.push(text);
    appendFileSync(session, `${JSON.stringify(text)}\n`);
  },
  userTexts: () => log,
  idle: () => !busy(),
});
await serveLead(inboxDir(), { deliver: (delivery) => mailbox.receive(delivery), state: () => (busy() ? "busy" : "idle") });

setInterval(() => {
  if (running || !existsSync(at("turn.sh"))) return;
  running = true;
  renameSync(at("turn.sh"), at("turn.running.sh"));
  const child = spawn("/bin/bash", [at("turn.running.sh")], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output += data));
  child.on("close", (code) => {
    writeFileSync(at("turn.json.next"), JSON.stringify({ code, output }));
    renameSync(at("turn.json.next"), at("turn.json"));
    running = false;
  });
}, 50);

process.on("SIGTERM", () => {
  trace(`stopped ${lease.epoch} ${busy() ? "busy" : "idle"}`);
  if (!existsSync(at("ignore-term"))) process.exit(0);
});
