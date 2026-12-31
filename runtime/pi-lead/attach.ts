// The part of `iyen lead attach` that makes the calling terminal the lead: registers it, restarts what reads the
// registration and hands the unfinished inbox items to the new lead. Exit 10: this terminal already is the lead.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { active, enqueue, inboxDir, list, readJson, receipt, root, save, settings } from "../inbox.mjs";
import { leadState } from "../lead-pane.mjs";
import { lives, readLease } from "./lease.ts";
import { armed } from "./wake.ts";
import { DISPATCHER, leadTarget, registerPane, restartServices, startService, stopService, warnOtherPi, writeConfigs } from "./register.ts";

export const ALREADY = 10;
const HEARTBEAT_MS = Number(process.env.IYEN_LEAD_HEARTBEAT_S ?? 30) * 1_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hc = (...args: string[]): Promise<string | null> =>
  new Promise((resolve) => execFile("hc", args, { timeout: 20_000 }, (error, stdout) => resolve(error ? null : stdout)));

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new Error(`${name} 단계 실패: ${(error as Error).message}`);
  }
}

/** Reports that a lane could only paste to the old lead, put in the inbox once each. */
function replayReports(dir: string, since: number): number {
  const state: string = settings().stateDir ?? join(root, "state");
  const lanes = join(state.replace(/^~(?=\/)/, homedir()), "lanes");
  if (!existsSync(lanes)) return 0;
  let count = 0;
  for (const key of readdirSync(lanes)) {
    const journal = join(lanes, key, "reports.jsonl");
    if (!existsSync(journal) || readJson(join(lanes, `${key}.json`))?.closedAt) continue;
    for (const line of readFileSync(journal, "utf8").split("\n")) {
      let event: { type?: string; at?: string; kind?: string; text?: string };
      try {
        event = JSON.parse(line);
      } catch {
        continue; // The overview names a damaged journal.
      }
      if (event.type !== "report" || Date.parse(event.at as string) < since) continue;
      if (enqueue({ ...event, key, source: "lane", id: `replay-${key}-${Date.parse(event.at as string)}` }, dir)) count++;
    }
  }
  return count;
}

const reload = () =>
  step("서비스 재시작", async () => {
    const failed = await restartServices();
    if (failed.length) throw new Error(failed.join(", "));
  });

const confirm = (dir: string, pane: string, since: number) =>
  step("등록 확인", async () => {
    const health = join(dir, "dispatcher-health.json");
    for (const end = Date.now() + HEARTBEAT_MS; Date.now() < end; await pause(250)) {
      const beat = readJson(health);
      if (beat?.leadPane === pane && Date.parse(beat.heartbeatAt) >= since) return console.log(`디스패처 heartbeat leadPane=${pane} 확인`);
    }
    throw new Error(`${HEARTBEAT_MS / 1_000}초 안에 디스패처 heartbeat의 leadPane이 ${pane}이 되지 않았어요`);
  });

async function showWakes(dir: string): Promise<void> {
  try {
    const { reminders, background, unconfirmed = [] } = await armed(dir);
    console.log(`알림 ${reminders.length}건, 실행 중인 감시 ${background.length}건 (새 리드의 wakes에서 취소)`);
    for (const { id, due, note } of reminders) console.log(`  알림 ${id} ${due} ${note.split("\n")[0]}`);
    for (const { id, note } of background) console.log(`  감시 ${id} ${note.split("\n")[0]}`);
    for (const { file, reason } of unconfirmed) console.log(`  확인 못 함: ${file} (${reason})`);
  } catch (error) {
    console.log(`알림·감시: 확인 못 함 (${(error as Error).message})`);
  }
}

export async function attach(takeOver: boolean): Promise<number> {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal) throw new Error("hc 터미널 안에서 실행해 주세요 (HC_TERMINAL_ID가 없어요)");
  const pane = `hc:${terminal}`;
  const config = settings();
  const pi = config.leadTransport === "pi";
  const dir = inboxDir();
  const lease = pi ? await readLease(dir) : null;
  const found = config.leadPane?.startsWith("hc:") ? await hc("get", leadTarget(config.leadPane), "--json") : null;
  const place: { address?: string; state?: string } | null = found ? JSON.parse(found) : null;
  const alive = pi
    ? await lives(lease)
    : config.leadPane?.startsWith("hc:")
      ? place?.state === "live"
      : !!config.leadPane && (await leadState(config.leadPane)) !== "missing";

  // The lead runs in this terminal: nothing is stopped or handed over, only a registration that fell behind is repaired.
  if (alive && (config.leadPane === pane || place?.address === terminal)) {
    const changed = await step("설정 등록", () => registerPane(pane));
    const stale = readJson(join(dir, "dispatcher-health.json"))?.leadPane !== pane;
    if (changed.length || stale) await reload();
    if (stale) await confirm(dir, pane, Date.now());
    console.log(`이 터미널(${pane})은 이미 리드예요.`);
    await showWakes(dir);
    await warnOtherPi([terminal]);
    return ALREADY;
  }
  if (alive && !takeOver)
    throw new Error(`리드가 살아 있어요 (${pi ? `pid ${lease?.pid}` : config.leadPane}). 아무것도 바꾸지 않았어요. 넘겨받으려면 --take-over`);
  if (pi && !(process.stdin.isTTY && process.stdout.isTTY) && !process.env.IYEN_LEAD_ATTACH_NO_TTY)
    throw new Error("pi 리드는 이 터미널에서 새로 띄워야 해요. 에이전트 세션 안이 아니라 hc 셸 터미널에서 실행해 주세요. 아무것도 바꾸지 않았어요");

  if (pi && alive && lease)
    await step("옛 리드 종료", async () => {
      process.kill(lease.pid, "SIGTERM");
      for (let i = 0; i < 100 && (await lives(lease)); i++) await pause(100);
      if (await lives(lease)) throw new Error(`pid ${lease.pid}가 끝나지 않았어요`);
    });
  // hc leaves a shell, and the name, where a lead was: it would be taken for the lead and `restart` could not start one.
  // After a take over the terminal is the old lead's whatever it shows; otherwise only an idle shell is closed.
  if (pi) {
    const old = leadTarget(config.leadPane);
    const left = await hc("get", old, "--json");
    const terminalLeft: { address: string; foreground?: { name?: string } } | null = left ? JSON.parse(left) : null;
    if (terminalLeft && terminalLeft.address !== terminal && (alive || /^-?(ba|z|da)?sh$/.test(terminalLeft.foreground?.name ?? ""))) {
      await hc("keep", old, "--off");
      await hc("kill", old);
      await hc("rm", old);
    }
  }

  // Stopped, so it does not write the items while they are handed over.
  await stopService(DISPATCHER);
  let failure: Error | undefined;
  try {
    await step("설정 등록", async () => {
      const changed = await registerPane(pane);
      console.log(`leadPane=${pane} 등록: ${changed.length}개 설정`);
    });
    await step("끝나지 않은 항목 넘기기", async () => {
      // Without an inbox dir a lane pastes its report to the pane it was launched with.
      if (!config.inboxDir) {
        await writeConfigs((path) => (path.endsWith("config.json") ? { inboxDir: dir } : {}));
        const count = replayReports(dir, Date.parse(lease?.at ?? readJson(join(dir, "dispatcher-health.json"))?.heartbeatAt ?? "") || Date.now() - 86_400_000);
        console.log(`레인 보고 ${count}건을 수신함에 넣었어요 (옛 리드가 이미 받았을 수 있어요)`);
      }
      const open = list(dir).filter((item) => active(item) && !readJson(receipt(dir, item.eventId, "finish")));
      for (const item of open) {
        rmSync(receipt(dir, item.eventId, "accept"), { force: true });
        rmSync(receipt(dir, item.eventId, "resend"), { force: true });
        save(dir, { ...item, status: "pending", reason: undefined, restarted: true, redispatchCount: 0, nudgeCount: 0, nudgedAt: undefined, alertedAt: undefined, epoch: undefined });
      }
      if (open.length) console.log(`끝나지 않은 항목 ${open.length}건을 새 리드에 다시 건네요: ${open.map(({ eventId }) => eventId).join(", ")}`);
    });
  } catch (error) {
    failure = error as Error;
  }
  const since = Date.now();
  // Also after a failure: the messages must not stay without a dispatcher.
  const started = await startService(DISPATCHER);
  if (failure) throw failure;
  if (!started) throw new Error("디스패처 시작 단계 실패");
  await reload();
  await confirm(dir, pane, since);
  await hc("label", terminal, "role=lead", "--json");
  await showWakes(dir);
  await warnOtherPi([terminal]);
  return 0;
}

if (import.meta.main)
  attach(process.argv.includes("--take-over")).then(
    (code) => (process.exitCode = code),
    (error: Error) => {
      console.error(`iyen lead attach: ${error.message}`);
      process.exitCode = 1;
    },
  );
