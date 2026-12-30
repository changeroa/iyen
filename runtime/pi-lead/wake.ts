import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inboxDir } from "../inbox.mjs";
import { type Job, JobStore } from "./jobs.ts";
import { type Alarm, enqueueWake, readRecords, WakeStore } from "./wake-store.ts";

const alarms = (dir: string, now?: () => number): WakeStore =>
  new WakeStore({ dir: join(dir, "alarms"), enqueue: (event) => enqueueWake(event, dir), now });

/** Run by the dispatcher, so alarms ring and lost commands are noticed while no lead is running. */
export async function tickWakes(dir: string, now: () => number): Promise<void> {
  await alarms(dir, now).tick();
  await new JobStore(dir).sweep(now());
}

/** What is still to come. A record that cannot be read is named, so that it is not taken for none. */
export async function armed(dir: string) {
  const [reminders, background] = [await readRecords<Alarm>(join(dir, "alarms")), await readRecords<Job>(join(dir, "jobs"))];
  const unreadable = [...reminders.unreadable, ...background.unreadable];
  return {
    reminders: reminders.records.filter(({ state }) => state === "armed"),
    background: background.records.filter(({ state }) => state === "running"),
    ...(unreadable.length ? { unconfirmed: unreadable } : {}),
  };
}

const string = (description: string) => ({ type: "string", description });
const object = (properties: object, required: string[] = []) => ({ type: "object", properties, required }) as never;
const answer = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });

export default function wake(pi: Pick<ExtensionAPI, "registerTool">): void {
  const dir = inboxDir();
  const jobs = new JobStore(dir);

  pi.registerTool({
    name: "remind",
    label: "Remind",
    description: "Wake yourself later with a note. The reminder is kept on disk and arrives through the inbox.",
    promptSnippet: "Wake yourself after some minutes or at a time",
    parameters: object(
      {
        note: string("What to check or do then"),
        minutes: { type: "number", minimum: 0, description: "Minutes from now" },
        at: string("Instead of minutes: an ISO time with its offset, such as 2026-01-31T09:00:00+09:00"),
      },
      ["note"],
    ),
    async execute(_id, { note, minutes, at }: { note: string; minutes?: number; at?: string }) {
      if ((minutes === undefined) === (at === undefined)) throw new Error("give either minutes or at");
      if (at !== undefined && !/(Z|[+-]\d\d:\d\d)$/.test(at)) throw new Error("at needs an offset, such as +09:00");
      const due = at === undefined ? Date.now() + (minutes as number) * 60_000 : Date.parse(at);
      return answer(await alarms(dir).arm(note, due));
    },
  });

  pi.registerTool({
    name: "background",
    label: "Background",
    description:
      "Run a shell command that outlives this turn. Its exit code and last output arrive through the inbox. " +
      "With filter, matching output lines arrive while it runs. To wait for a file or a state, loop inside the command.",
    promptSnippet: "Run a long command or a watch and be woken by its result",
    promptGuidelines: ["Use background instead of sleeping or polling in bash."],
    parameters: object(
      {
        command: string("Command for bash"),
        note: string("Why it runs and what to do with the result"),
        filter: string("Regular expression for output lines to report at once"),
        persistent: { type: "boolean", description: "Start again after a reboot. For standing watches" },
      },
      ["command", "note"],
    ),
    async execute(_id, request: { command: string; note: string }, _signal, _update, ctx) {
      const { id } = await jobs.start({ ...request, cwd: ctx.cwd });
      return answer({ id, log: jobs.logPath(id) });
    },
  });

  pi.registerTool({
    name: "wakes",
    label: "Wakes",
    description: "List armed reminders and running background commands, or cancel one by id.",
    parameters: object({ cancel: string("Id to cancel") }),
    async execute(_id, { cancel }: { cancel?: string }) {
      if (cancel) return answer({ cancelled: (await alarms(dir).cancel(cancel)) || (await jobs.cancel(cancel)) });
      return answer(await armed(dir));
    },
  });
}
