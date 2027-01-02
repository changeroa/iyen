// Read-only, self-contained: the client sends this source through the existing hc exec connection.
// Never import the lead runtime here: imports must not create state or start services on the host.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const json = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("설정·lease 파일을 읽거나 해석하지 못했어요"); }
};
const run = (program, args, env = process.env) => {
  const result = spawnSync(program, args, { env, encoding: "utf8", timeout: 10_000 });
  if (result.error || (result.status !== 0 && !(program === "ps" && result.status === 1)))
    throw new Error(`${program} 조회 실패`);
  return result.stdout.trim();
};
const started = (pid, utc = true) => run("ps", ["-o", "lstart=", "-p", String(pid)], { ...process.env, LC_ALL: "C", ...(utc ? { TZ: "UTC" } : {}) });

export function probe() {
  const root = process.env.IYEN_HOME || join(homedir(), existsSync(join(homedir(), ".iyen/.home")) ? ".iyen" : ".dori");
  const config = json(process.env.DORI_CONFIG || join(root, "config.json"));
  if (config.leadTransport !== "pi") throw new Error("기존 리드 접속은 leadTransport=pi 등록이 필요해요");
  if (typeof config.leadPane !== "string" || !config.leadPane.startsWith("hc:"))
    throw new Error("등록된 hc leadPane을 찾지 못했어요");
  const target = config.leadPane.slice(3);
  if (!target || target.startsWith("-")) throw new Error("잘못된 leadPane 등록이에요");
  const expand = (path) => path.replace(/^~(?=\/|$)/, homedir());
  const dir = expand(process.env.DORI_INBOX_DIR || config.inboxDir || join(root, "state/unified-inbox"));
  const path = join(dir, "lead-lease.json");
  if (!existsSync(path)) return { state: "off" };
  const lease = json(path);
  if (!Number.isSafeInteger(lease.pid) || lease.pid < 1 || !lease.started) return { state: "off" };
  if (lease.started !== started(lease.pid) && lease.started !== started(lease.pid, false)) return { state: "off" };
  // hc get failure is not evidence that the lead is off: retain lookup/transport failures.
  let terminal;
  try { terminal = JSON.parse(run("hc", ["get", target, "--json"])); }
  catch { throw new Error("hc 터미널 조회 실패"); }
  if (terminal.state !== "live") return { state: "off" };
  if (typeof terminal.address !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(terminal.address) || !Number.isSafeInteger(terminal.pid))
    throw new Error("hc 터미널 응답에서 주소·프로세스를 확인하지 못했어요");
  // A live lease elsewhere must not make an unrelated shell look like the lead.
  for (let pid = lease.pid, count = 0; pid > 1 && count < 64; count++) {
    if (pid === terminal.pid) return { state: "live", address: terminal.address, pid: lease.pid, leadPane: config.leadPane };
    pid = Number(run("ps", ["-o", "ppid=", "-p", String(pid)]));
  }
  return { state: "off" };
}

try {
  console.log(JSON.stringify(probe()));
} catch (error) {
  // Do not emit raw config, lease or arbitrary subprocess output (they may contain private data).
  const reason = /hc/.test(error.message) ? "hc" : /ps/.test(error.message) ? "process" : /파일/.test(error.message) ? "config" : "registration";
  console.log(JSON.stringify({ state: "error", reason }));
  process.exitCode = 2;
}
