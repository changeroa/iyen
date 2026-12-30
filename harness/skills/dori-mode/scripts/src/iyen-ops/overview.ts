// What a lead that just took over has to look after: lanes, their reports it has not taken yet and open worklog items.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "../config.ts";
import { Registry, sessionOf, statusOf } from "../registry.ts";
import { Reports } from "../reports.ts";
import { realClock, run, runtimesOf } from "../run.ts";
import { Worklog } from "../worklog.ts";
import { INBOX_DIR } from "./config.ts";

const firstLine = (text: string): string => text.split("\n")[0] ?? "";

async function lanes(): Promise<string[]> {
  const config = await loadConfig();
  const { lanes: all, unreadable } = await new Registry(config.stateDir).scan();
  const rts = runtimesOf({ run, clock: realClock, config });
  const reports = new Reports(config.stateDir);
  const live: string[] = [];
  const stopped: string[] = [];
  for (const lane of all.filter((lane) => statusOf(lane) !== "closed")) {
    try {
      const progress = reports.read(lane.key);
      const ref = sessionOf(lane);
      const probe = ref && (await rts.for(ref).probe(ref));
      const status = statusOf(lane);
      // Why a pause or a not-done was recorded is in the note of that status change.
      const note = firstLine([...(lane.history ?? [])].reverse().find((entry) => entry.status === status)?.note ?? "");
      const held = status === "paused" || status === "not-done";
      const why = held ? ` (${status}${note ? `, ${note}` : ""})` : "";
      if (!probe || probe.status === "gone") stopped.push(`  ${lane.key}: 터미널이 없어요${why}`);
      else if (probe.status === "shell" || probe.shellInFront)
        stopped.push(`  ${lane.key}: 에이전트가 없고 셸만 남았어요${why}`);
      else if (progress && ["blocked", "halted", "stalled"].includes(progress.state))
        stopped.push(
          `  ${lane.key}: ${progress.state}, ${firstLine(progress.lastReport?.text ?? progress.lastEvent.text)}`,
        );
      else if (held) stopped.push(`  ${lane.key}: ${status}${note ? `, ${note}` : ""}`);
      else live.push(`  ${lane.key}: ${status}`);
    } catch (error) {
      stopped.push(`  ${lane.key}: 읽지 못함 (${firstLine((error as Error).message)})`);
    }
  }
  return [
    `살아 있는 레인 ${live.length}`,
    ...live,
    `멈춘 레인 ${stopped.length}`,
    ...stopped,
    ...unreadable.map((file) => `  읽지 못함: ${file}`),
  ];
}

async function pendingReports(): Promise<string[]> {
  // Lanes write where the config says; the default is where a lead without that setting takes them over.
  const dir = (await loadConfig()).inboxDir ?? INBOX_DIR;
  const items: string[] = [];
  const unreadable: string[] = [];
  for (const name of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    try {
      const item = (await Bun.file(join(dir, name)).json()) as {
        source?: string;
        status?: string;
        key?: string;
        kind?: string;
        text?: string;
      };
      if (item.source === "lane" && item.status !== "handled")
        items.push(`  ${item.key} | ${item.kind} | ${firstLine(item.text ?? "")}`);
    } catch {
      unreadable.push(`  읽지 못함: ${join(dir, name)}`);
    }
  }
  return [`받지 못한 레인 보고 ${items.length}`, ...items, ...unreadable];
}

async function openWorklog(): Promise<string[]> {
  const { items, problems } = new Worklog((await loadConfig()).stateDir).read();
  const open = items.filter((item) => item.closedAt === undefined);
  return [
    `열린 worklog ${open.length}`,
    ...open.map((item) => `  ${item.id} ${item.title}`),
    ...problems.map((problem) => `  읽지 못함: ${problem}`),
  ];
}

export async function overview(): Promise<string> {
  const part = async (name: string, read: () => Promise<string[]>): Promise<string[]> => {
    try {
      return await read();
    } catch (error) {
      return [`${name}: 읽지 못함 (${firstLine((error as Error).message)})`];
    }
  };
  return [
    ...(await part("레인", lanes)),
    ...(await part("레인 보고", pendingReports)),
    ...(await part("worklog", openWorklog)),
  ].join("\n");
}
