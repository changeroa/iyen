/** Where the `file` and `command` Done signals of a lane on another machine are looked at; signals.ts judges what is found. */
import { isAbsolute, join, normalize } from "node:path";

import type { Exec } from "../../../../src/runtime/exec.ts";
import { HcError, hcCall } from "../../../../src/runtime/hc/exec.ts";
import { HUB_LIMIT_MS } from "../../../../src/runtime/hc/index.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Lane } from "./registry.ts";
import { COMMAND_TIMEOUT_MS, type FileSeen, type SignalHost, Unreached } from "./signals.ts";

/** `hc exec` keeps this much of stdout. */
const KEPT_BYTES = 8 * 1024 * 1024;

/**
 * hc hands argv over as a list, but the hub's `hc` may be a wrapper around ssh, which gives its words to a shell. So
 * the text of a Done line travels in base64, a plain word however the wrapper quotes. The final "." keeps the line
 * breaks at the end, which `$(...)` drops. The scripts are one line without a single quote, as installOutbox's is: a
 * wrapper that spoils them could not have started the lane.
 */
const packed = (text: string): string => Buffer.from(`${text}.`).toString("base64");

/**
 * Runs argv in a folder. The login shell gives it the PATH the lane has; what a profile prints is dropped. STARTED comes
 * first on stderr: without it a profile ended the shell, whose exit code then says nothing about argv.
 */
const STARTED = "started";
const COMMAND = [
  'a=(); for w; do w=$(printf %s "$w" | base64 -d); a+=("${w%.}"); done',
  `exec >&3 2>&4 3>&- 4>&-; echo ${STARTED} >&2`,
  'cd -- "${a[0]}" || exit 127',
  'exec -- "${a[@]:1}"',
].join("; ");
const LOGIN = 'exec bash -lc "$0" bash "$@" 3>&1 4>&2 >/dev/null 2>&1';

const MISSING = 44;
/** Prints the sha256 line (`s`) and then the content (`t`), as asked. */
const FILE = [
  'p=$(printf %s "$1" | base64 -d); p=${p%.}',
  'case $p in "~") p=$HOME ;; "~/"*) p=$HOME/${p#??} ;; esac',
  `if [ ! -f "$p" ]; then e=$(LC_ALL=C ls -Ld -- "$p" 2>&1 >/dev/null) && exit ${MISSING}`,
  `case $e in *"No such file"* | *"Not a directory"*) exit ${MISSING} ;; esac; echo "$e" >&2; exit 1; fi`,
  'case $2 in *s*) sha256sum < "$p" || exit 1 ;; esac',
  'case $2 in *t*) cat < "$p" || exit 1 ;; esac',
].join("; ");

/** `killed` is why the program did not end by itself; its code is then 124, as run.ts has it. */
type Said = {
  readonly code: number;
  readonly out: Buffer;
  readonly err: string;
  readonly cut: boolean;
  readonly killed?: string;
};
const LATE = `killed after ${COMMAND_TIMEOUT_MS} ms (timeout)`;

/** What a program said on the lane's machine. Throws Unreached when there is no answer from there. */
const ask = async (deps: FlowDeps, outbox: NonNullable<Lane["outbox"]>, argv: readonly string[]): Promise<Said> => {
  const exec: Exec = async (_cmd, call) => {
    const r = await deps.run([outbox.hc, ...call], { timeoutMs: COMMAND_TIMEOUT_MS + HUB_LIMIT_MS });
    return { code: r.code, stdout: r.out, stderr: r.err };
  };
  const on = outbox.on ? ["--on", outbox.on] : [];
  const limit = ["--timeout", String(COMMAND_TIMEOUT_MS / 1000)];
  let said: Record<string, unknown>;
  try {
    // --json tells the program's exit code from hc's own, which use the same numbers.
    said = await hcCall(exec, ["exec", ...on, ...limit, "--", ...argv]);
  } catch (error) {
    throw new Unreached(error instanceof HcError ? error.reason : String(error));
  }
  const { code, signal, timed_out: late, truncated, stdout, stderr } = said;
  if (typeof stdout !== "string" || typeof stderr !== "string" || (typeof code !== "number" && !late && !signal))
    throw new Unreached("hc exec gave no result");
  const out = Buffer.from(stdout, "base64");
  const ended = { out, cut: truncated === true && out.length >= KEPT_BYTES };
  const err = Buffer.from(stderr, "base64").toString().trim();
  return {
    ...ended,
    err,
    ...(typeof code === "number" ? { code } : { code: 124, killed: late ? LATE : `killed by signal ${signal}` }),
  };
};

export const remoteHost = (deps: FlowDeps, outbox: NonNullable<Lane["outbox"]>, cwd: string): SignalHost => ({
  command: async (argv) => {
    const { code, out, err, cut, killed } = await ask(deps, outbox, [
      "sh",
      "-c",
      LOGIN,
      COMMAND,
      ...[cwd, ...argv].map(packed),
    ]);
    if (!err.startsWith(STARTED)) throw new Unreached(err || "the login shell there did not run the command");
    return { code, out: out.toString().trim(), err: killed ?? err.slice(STARTED.length).trim(), cut };
  },
  file: async (named, want): Promise<FileSeen> => {
    // Only the machine knows its home, so `~` is left to it.
    const home = named === "~" || named.startsWith("~/");
    const path = home
      ? `~${named === "~" ? "" : `/${normalize(named.slice(2))}`}`
      : isAbsolute(named)
        ? named
        : join(cwd, named);
    const seen = { path: `${path} (on the lane's machine)` };
    const what = `${want.sha256 ? "s" : ""}${want.text ? "t" : ""}-`;
    const { code, out, err, cut, killed } = await ask(deps, outbox, ["sh", "-c", FILE, "sh", packed(path), what]);
    if (code === MISSING) return { ...seen, state: "missing" };
    if (code !== 0) return { ...seen, state: "unreadable", why: killed ?? (err || `exit ${code}`) };
    if (want.text && cut) return { ...seen, state: "unreadable", why: "over the 8 MB that hc exec returns" };
    const text = want.sha256 ? out.subarray(out.indexOf("\n") + 1) : out;
    return {
      ...seen,
      state: "read",
      ...(want.sha256 ? { sha256: out.toString("latin1", 0, 64) } : {}),
      text: new TextDecoder().decode(text),
    };
  },
});
