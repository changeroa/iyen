/**
 * How a lane on another machine reports. That machine has neither this CLI nor the registry and cannot call the lead's
 * machine, so `iyen launch` puts a small shell script beside the brief. The script appends each report or done claim
 * to a file there, and `dori watch` fetches the file through the hub and records what is new.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { HUB_LIMIT_MS } from "../../../../src/runtime/hc/index.ts";
import { claimDone, type FlowDeps } from "./done-flow.ts";
import { hostRunner } from "./lane-host.ts";
import { shellQuote } from "./launch-footer.ts";
import { type Lane, statusOf } from "./registry.ts";
import { isReportKind, reportLine, Reports } from "./reports.ts";

type Outbox = NonNullable<Lane["outbox"]>;

/** The script and the file it writes, in a directory of the lane's machine. */
export const outboxPaths = (dir: string, key: string): Pick<Outbox, "tool" | "path"> => ({
  tool: `${dir}/${key}.sh`,
  path: `${dir}/${key}.outbox`,
});

/** One line per event: `report <time> <kind> <text>` or `claim-done <time> - <evidence>`, the last word in base64. */
export const outboxScript = (key: string, path: string, closeAfterMin: number): string => `#!/bin/sh
# Written by iyen launch for lane ${key}. What it records here is fetched by the lead's dori watch.
set -eu
key=${shellQuote(key)}
out=${shellQuote(path)}
die() { echo "$1" >&2; exit 1; }
cmd=\${1-}
[ $# -eq 0 ] || shift
[ "\${1-}" != "$key" ] || shift
kind=-
text=
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case $cmd$1 in
    report--kind) kind=$2 ;;
    report--text | claim-done--evidence) text=$2 ;;
    *) die "unexpected argument: $1" ;;
  esac
  shift 2
done
case $cmd in
  report) case $kind in milestone | blocker | question | halted | done) ;; *) die "--kind must be milestone, blocker, question, halted or done" ;; esac ;;
  claim-done) ;;
  *) die "usage: report --kind KIND --text TEXT | claim-done --evidence TEXT" ;;
esac
[ -n "$(printf %s "$text" | tr -d '[:space:]')" ] || die "the text is empty"
line="$cmd $(date -u +%Y-%m-%dT%H:%M:%SZ) $kind $(printf %s "$text" | base64 | tr -d '\\n')"
printf '%s\\n' "$line" >> "$out"
echo "RECORDED $key $cmd; the lead fetches it within a minute"
if [ "$cmd" = claim-done ]; then
  t=$(( ($(date -u +%s) + ${Math.round(closeAfterMin * 60)}) % 86400 ))
  printf 'closes after %02d:%02dZ unless the lead objects; wait until then, an objection arrives here as [LEAD] not done.\\n' $((t / 3600)) $((t % 3600 / 60))
fi
`;

/** Puts the script and an empty outbox on the lane's machine. */
export const installOutbox = async (outbox: Outbox, key: string, closeAfterMin: number): Promise<void> => {
  const on = outbox.on ? ["--on", outbox.on] : [];
  const write = 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1" && : > "$2"';
  const child = Bun.spawn([outbox.hc, "exec", "-i", ...on, "--", "sh", "-c", write, "sh", outbox.tool, outbox.path], {
    stdin: new TextEncoder().encode(outboxScript(key, outbox.path, closeAfterMin)),
    stdout: "ignore",
    stderr: "pipe",
  });
  const err = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(`report script not written: ${err.trim().slice(0, 200)}`);
};

/** How many lines of the outbox were recorded, for this launch of the key. Only `dori watch` writes it. */
const cursor = (deps: FlowDeps, lane: Lane) => {
  const path = join(deps.config.stateDir, "lanes", lane.key, "outbox-read.json");
  return {
    read: (): number => {
      try {
        const saved = JSON.parse(readFileSync(path, "utf8")) as { openedAt: string; lines: number };
        return saved.openedAt === lane.openedAt ? saved.lines : 0;
      } catch {
        return 0;
      }
    },
    write: (lines: number): void => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, JSON.stringify({ openedAt: lane.openedAt, lines }), { mode: 0o600 });
    },
  };
};

/** A line that can never be recorded. Any other failure to record one is tried again on the next pass. */
class BadLine extends Error {}

/** Recording a line again, after a failure or a restart in between, leaves one report or claim. */
const record = async (deps: FlowDeps, { key, openedAt }: Lane, line: string): Promise<string[]> => {
  const [cmd, at = "", kind, body = ""] = line.split(" ");
  const text = Buffer.from(body, "base64").toString("utf8").trim();
  if (!text) throw new BadLine("no text");
  if (cmd === "report" && isReportKind(kind)) {
    // The lane's clock may run ahead; a report from the future would hide a silence.
    const now = deps.clock.now();
    const report = new Reports(deps.config.stateDir, deps.config.inboxDir).report(
      ...([key, kind, text, Math.min(Date.parse(at) || now, now)] as const),
      `${key}-${Bun.hash(`${openedAt} ${line}`).toString(36)}`,
    );
    // Without the inbox nothing else tells the lead.
    return deps.config.inboxDir ? [] : [`LANE_REPORT ${reportLine(report)}`];
  }
  if (cmd !== "claim-done") throw new BadLine("unknown record");
  const lane = await deps.registry.read(key);
  // watchTick, which runs next, prints the claim.
  if (lane && statusOf(lane) !== "closed" && lane.claim?.sentAt !== at) await claimDone(deps, lane, text, at);
  return [];
};

/** `pending`: lines are left for the next pass. `unread`: the file could not be read, which may be its machine's fault. */
export type Fetched = { readonly state: "heard" } | { readonly state: "pending" | "unread"; readonly why: string };

/** Records what the lane wrote since the last fetch, and adds lines to print to `out`. */
export const fetchOutbox = async (deps: FlowDeps, lane: Lane, outbox: Outbox, out: string[]): Promise<Fetched> => {
  const got = await hostRunner(deps, lane)(["cat", outbox.path], { preserveOutput: true, timeoutMs: HUB_LIMIT_MS });
  if (got.code !== 0) return { state: "unread", why: got.err || `cat exited ${got.code}` };
  // A line still being written has no newline yet; it is left for the next fetch.
  const lines = got.out.split("\n").slice(0, -1);
  const seen = cursor(deps, lane);
  const done = seen.read();
  // Fewer lines than were recorded: the file was started again.
  for (let i = lines.length < done ? 0 : done; i < lines.length; i++) {
    try {
      out.push(...(await record(deps, lane, lines[i] ?? "")));
    } catch (error) {
      if (!(error instanceof BadLine)) return { state: "pending", why: `outbox line ${i + 1}: ${String(error)}` };
      out.push(`LANE_REMOTE_WARN ${lane.key} outbox line ${i + 1} skipped: ${error.message}`);
    }
    // After each line, also a bad one: repeating it on every tick would record a report again and again.
    seen.write(i + 1);
  }
  return { state: "heard" };
};
