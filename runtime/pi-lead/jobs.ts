import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { atomic, json, locked } from "../slack-common.mjs";
import { nodePath } from "./node-path.ts";
import { enqueueWake, KEEP_MS } from "./wake-store.ts";

export type Job = {
  id: string;
  command: string;
  cwd: string;
  /** The lead's PATH: a restart comes from the dispatcher, which launchd gives a shorter one. */
  path?: string;
  note: string;
  /** Report every output line that matches, not only the end. */
  filter?: string;
  /** Start again when the runner disappears, as after a reboot. */
  persistent: boolean;
  state: "running" | "done" | "cancelled";
  run: number;
  pid?: number;
  createdAt: string;
  settledAt?: string;
};
export type JobRequest = Pick<Job, "command" | "cwd" | "note" | "filter"> & { persistent?: boolean };

const RUNNER = fileURLToPath(import.meta.url);
const TAIL = 2_000;
const FLUSH_MS = 5_000;
const LAUNCH_MS = 30_000;

/** Commands that outlive the lead. Each runs under its own runner process, which reports to the inbox `dir`. */
export class JobStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  private path(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("invalid_job");
    return join(this.dir, "jobs", `${id}.json`);
  }
  logPath = (id: string): string => this.path(id).replace(/json$/, "log");
  read = (id: string): Promise<Job | null> => json(this.path(id), null);

  async list(): Promise<Job[]> {
    const dir = join(this.dir, "jobs");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    return Promise.all(names.map((name) => json(join(dir, name))));
  }

  async start({ command, cwd, note, filter, persistent = false }: JobRequest): Promise<Job> {
    if (!command.trim()) throw new Error("command_required");
    if (filter) new RegExp(filter);
    const createdAt = new Date().toISOString();
    const { PATH: path } = process.env;
    const job: Job = { id: randomUUID(), command, cwd, path, note, filter, persistent, state: "running", run: 1, createdAt };
    await atomic(this.path(job.id), job);
    return this.launch(job);
  }

  async cancel(id: string): Promise<boolean> {
    const job = await this.read(id);
    if (job?.state !== "running") return false;
    const alive = await this.alive(job);
    if (!(await this.settle(id, "cancelled"))) return false;
    if (alive) process.kill(-(job.pid as number), "SIGTERM");
    return true;
  }

  /** Handles jobs whose runner is gone without a report: a persistent one starts again, any other is reported lost. */
  async sweep(now = Date.now()): Promise<void> {
    for (const seen of await this.list()) {
      if (seen.state !== "running" && now - Date.parse(seen.settledAt ?? seen.createdAt) > KEEP_MS)
        await Promise.all([this.path(seen.id), this.logPath(seen.id)].map((file) => rm(file, { force: true })));
      if (seen.state !== "running" || (await this.alive(seen))) continue;
      if (!seen.pid && now - Date.parse(seen.createdAt) < LAUNCH_MS) continue;
      if (!seen.persistent) {
        await this.settle(seen.id, "done", (job) => this.report(job, "lost", "실행기가 사라져 결과를 알 수 없어요."));
        continue;
      }
      const again = await this.update(seen.id, (job) =>
        job.state === "running" && job.run === seen.run ? { ...job, run: job.run + 1, pid: undefined } : null,
      );
      if (again) await this.launch(again);
    }
  }

  /** The runner names itself, so it is known even if whoever launched it stopped before writing that down. */
  begin(id: string, pid: number): Promise<Job | null> {
    return this.update(id, (job) => (job.state === "running" ? { ...job, pid } : null));
  }

  report(job: Job, part: string, text: string): void {
    const body = `${job.note}\n$ ${job.command}\n${text}`;
    enqueueWake({ id: `${job.id}-${job.run}-${part}`, text: body, log: this.logPath(job.id) }, this.dir);
  }

  /** The report goes in before the mark: stopping between them repeats a report the inbox already holds and refuses. */
  settle(id: string, state: "done" | "cancelled", before?: (job: Job) => void): Promise<Job | null> {
    return this.update(id, (job) => {
      if (job.state !== "running") return null;
      before?.(job);
      return { ...job, state, settledAt: new Date().toISOString() };
    });
  }

  private update(id: string, change: (job: Job) => Job | null): Promise<Job | null> {
    return locked(this.path(id), async () => {
      const job = await this.read(id);
      const next = job && change(job);
      if (next) await atomic(this.path(id), next);
      return next;
    });
  }

  private async launch({ id, path = process.env.PATH }: Job): Promise<Job> {
    const env = { ...process.env, PATH: path };
    const runner = spawn(nodePath(), [RUNNER, this.dir, id], { env, detached: true, stdio: "ignore" });
    await new Promise((resolve, reject) => runner.once("spawn", resolve).once("error", reject));
    runner.unref();
    return (await this.update(id, (job) => ({ ...job, pid: runner.pid }))) as Job;
  }

  /** A pid can be reused, so the process must also carry the job id in its arguments. */
  private alive({ pid, id }: Job): Promise<boolean> {
    if (!pid) return Promise.resolve(false);
    return new Promise((resolve, reject) =>
      execFile("ps", ["-ww", "-o", "command=", "-p", String(pid)], (error, stdout) =>
        error && error.code !== 1 ? reject(error) : resolve(stdout.includes(id)),
      ),
    );
  }
}

async function run(dir: string, id: string): Promise<void> {
  const store = new JobStore(dir);
  const job = await store.begin(id, process.pid);
  if (!job) return;
  const log = createWriteStream(store.logPath(id), { flags: "a", mode: 0o600 });
  const filter = job.filter ? new RegExp(job.filter) : null;
  let tail = "";
  let matched: string[] = [];
  let reports = 0;
  const flush = () => {
    if (matched.length) store.report(job, String(++reports), matched.splice(0).join("\n").slice(-TAIL));
  };
  const timer = setInterval(flush, FLUSH_MS);
  const child = spawn("/bin/bash", ["-c", job.command], { cwd: job.cwd, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => {
      log.write(text);
      tail = (tail + text).slice(-TAIL);
    });
    if (filter) createInterface({ input: stream }).on("line", (line) => filter.test(line) && matched.push(line));
  }
  const end = await new Promise<string>((resolve) =>
    child
      .once("error", (error) => resolve(`시작하지 못했어요: ${error.message}`))
      .once("close", (code, signal) => resolve(signal ? `신호 ${signal}로 끝났어요.` : `종료 코드 ${code}`)),
  );
  clearInterval(timer);
  flush();
  await store.settle(id, "done", (current) => store.report(current, "end", `${end}\n${tail}`));
  log.end();
}

if (import.meta.main) await run(process.argv[2], process.argv[3]);
