// One injectable process runner shared by every runtime adapter, so tests replace the runtime binary with a recorder
// and end-to-end tests point it at an isolated session.

export type ExecResult = { readonly code: number; readonly stdout: string; readonly stderr: string };
/** `onSpawn` gets the running process, so a caller that gives up on it can kill it. */
export type ExecOptions = {
  readonly onSpawn?: (proc: { kill(): void }) => void;
  readonly stdin?: string;
  readonly cwd?: string;
  /** The call ends with code 124 after this long, see `finish`. */
  readonly timeoutMs?: number;
};
export type Exec = (cmd: string, argv: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** Exit code of a program that was stopped at its time limit (as `timeout` reports it). */
const TIMED_OUT = 124;

/**
 * What a program printed, and its exit code. `limitMs` also ends the wait for a child that keeps the output open after
 * the program: its process group is killed (spawn it `detached`) and the output is no longer read. A program that had
 * already exited keeps its own exit code.
 */
export const finish = async (
  proc: Bun.Subprocess<Bun.SpawnOptions.Writable, "pipe", "pipe">,
  limitMs?: number,
): Promise<ExecResult> => {
  const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
  const texts = ["", ""];
  const drained = readers.map(async (reader, i) => {
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      texts[i] += decoder.decode(value, { stream: !done });
      if (done) return;
    }
  });
  const ended = Promise.all([...drained, proc.exited]).then(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => {
    if (limitMs) timer = setTimeout(() => resolve(true), limitMs);
  });
  const late = await Promise.race([ended, limit]).finally(() => clearTimeout(timer));
  const [stdout = "", stderr = ""] = texts;
  if (!late) return { code: await proc.exited, stdout, stderr };
  const { exitCode } = proc;
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    // The group has ended: whatever holds the output left it.
  }
  for (const reader of readers) void reader.cancel().catch(() => undefined);
  return exitCode === null
    ? { code: TIMED_OUT, stdout, stderr: `killed after ${limitMs} ms (timeout)` }
    : { code: exitCode, stdout, stderr };
};

export const spawnExec: Exec = async (cmd, argv, options) => {
  const proc = Bun.spawn([cmd, ...argv], {
    env: process.env,
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options?.timeoutMs ? { detached: true } : {}),
    stdout: "pipe",
    stderr: "pipe",
    stdin: options?.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
  });
  options?.onSpawn?.(proc);
  return finish(proc, options?.timeoutMs);
};

/** A runtime CLI call that exited non-zero; the message carries the tool, its argv and the tool's own reason. */
export class ToolError extends Error {
  constructor(
    readonly argv: readonly string[],
    readonly result: ExecResult,
    tool: string,
  ) {
    super(`${tool} ${argv.join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim()}`);
  }
}
