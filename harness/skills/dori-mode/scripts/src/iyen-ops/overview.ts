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
      const gone = !ref || (await rts.for(ref).probe(ref)).status === "gone";
      if (gone) stopped.push(`  ${lane.key}: 터미널이 없어요`);
      else if (progress && ["blocked", "halted", "stalled"].includes(progress.state))
        stopped.push(
          `  ${lane.key}: ${progress.state}, ${firstLine(progress.lastReport?.text ?? progress.lastEvent.text)}`,
        );
      else if (statusOf(lane) === "paused" || statusOf(lane) === "not-done")
        stopped.push(`  ${lane.key}: ${statusOf(lane)}`);
      else live.push(`  ${lane.key}: ${statusOf(lane)}`);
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
  const items: string[] = [];
  const unreadable: string[] = [];
  for (const name of readdirSync(INBOX_DIR).filter((name) => name.endsWith(".json"))) {
    try {
      const item = (await Bun.file(join(INBOX_DIR, name)).json()) as {
        source?: string;
        status?: string;
        key?: string;
        kind?: string;
        text?: string;
      };
      if (item.source === "lane" && item.status !== "handled")
        items.push(`  ${item.key} | ${item.kind} | ${firstLine(item.text ?? "")}`);
    } catch {
      unreadable.push(`  읽지 못함: ${join(INBOX_DIR, name)}`);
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
