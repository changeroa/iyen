import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { inboxDir, list, readEvent, receipt, root, settings } from "../../inbox.mjs";
import { textOf, type Message } from "./conversation.ts";

export type Task = { id: string; line: string };
export type OwnerRequest = { text: string; source: string };

/** Where the lead's open work and the owner's words are kept outside the conversation. */
export type LeadWork = {
  openTasks(): Task[];
  /** The owner's last words in these messages, oldest first. */
  ownerRequest(messages: Message[]): OwnerRequest | null;
};

type WorklogEvent = { op: string; id: string; title?: string; source?: string; text?: string };

/** `dori worklog list --open`, read from its journal. A cut-off line is skipped, as the worklog itself does. */
export function openWorklog(path: string): Task[] {
  if (!existsSync(path)) return [];
  const open = new Map<string, { title: string; source: string; next?: string }>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    let event: WorklogEvent | null;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event) continue;
    const item = open.get(event.id);
    if (event.op === "add") open.set(event.id, { title: event.title ?? "", source: event.source ?? "" });
    else if (event.op === "next" && item) item.next = event.text;
    else if (event.op === "close") open.delete(event.id);
  }
  return [...open].map(([id, { title, source, next }]) => ({ id, line: `worklog ${id}: ${title} (${source})${next ? `. 다음: ${next}` : ""}` }));
}

const stateDir = (): string => {
  const path: string = process.env.DORI_STATE_DIR ?? settings().stateDir ?? join(root, "state");
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
};

/** Items the lead has taken and not finished. Someone else's text stays out: here it would read like an instruction. */
function openInbox(): Task[] {
  const dir = inboxDir();
  // The receipt comes first, the dispatcher writes it into the item later. One for a digest counts for its members.
  const finished = (id?: string) => id !== undefined && existsSync(receipt(dir, id, "finish"));
  return list(dir)
    .filter(({ eventId, digestId, status, owed }) => (status === "processing" || (owed && status !== "handled")) && !finished(eventId) && !finished(digestId))
    .map(({ eventId, status, owner, text, owed }) => ({
      id: eventId,
      line: `inbox ${eventId}: ${owed ? `보고가 빚으로 남음(${owed.missing})` : status}${owner === true && text ? `. 회장님 말씀: ${JSON.stringify(text.slice(0, 200))}` : ""}`,
    }));
}

const INBOX = /^\[inbox ([\w.-]+)\]\n/;
const REMINDER = /^\[inbox-reminder /;

function ownerRequest(messages: Message[]): OwnerRequest | null {
  for (const message of [...messages].reverse()) {
    if (message.role !== "user") continue;
    const text = textOf(message).trim();
    if (!text || REMINDER.test(text)) continue;
    const id = INBOX.exec(text)?.[1];
    if (!id) return { text, source: "리드 창에 직접 입력" };
    const item = readEvent(inboxDir(), id);
    if (item?.owner === true && item.text) return { text: item.text, source: `inbox ${id}` };
  }
  return null;
}

export const dori: LeadWork = { openTasks: () => [...openWorklog(join(stateDir(), "worklog.jsonl")), ...openInbox()], ownerRequest };
