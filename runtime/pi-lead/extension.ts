import type { Server } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inboxDir } from "../inbox.mjs";
import { claimLease } from "./lease.ts";
import { serveLead } from "./link.ts";
import { LeadMailbox } from "./mailbox.ts";
import { haltPath, recordSubscriptionFailures } from "./subscription.ts";

type Entry = ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number];

function* userTexts(entries: Iterable<Entry>): Iterable<string> {
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const { content } = entry.message;
    yield typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
}

/**
 * A resumed conversation brings back its tool set, and a tool once removed stays off. A bare pi that opened the lead's
 * conversation records the lead's tools as removed, so the lead turns its own back on.
 */
export function enableOwnTools(pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "setActiveTools">, here = import.meta.dirname): void {
  const own = pi.getAllTools().filter(({ sourceInfo }) => sourceInfo.path.startsWith(here)).map(({ name }) => name);
  pi.setActiveTools([...new Set([...pi.getActiveTools(), ...own])]);
}

/** Makes this pi session the lead: it takes the lease and receives inbox items until the session ends. */
export default function lead(pi: ExtensionAPI): void {
  const dir = inboxDir();
  let server: Server | undefined;
  recordSubscriptionFailures(pi, haltPath(dir));
  pi.on("session_start", async (_event, ctx) => {
    enableOwnTools(pi);
    const lease = await claimLease(dir, { pid: process.pid, sessionId: ctx.sessionManager.getSessionId() });
    const idle = () => ctx.isIdle() && !ctx.hasPendingMessages();
    const mailbox = new LeadMailbox({
      epoch: lease.epoch,
      send: (text) => pi.sendUserMessage(text, { deliverAs: "steer" }),
      userTexts: () => userTexts(ctx.sessionManager.getEntries()),
      idle,
    });
    server = await serveLead(dir, {
      deliver: (delivery) => mailbox.receive(delivery),
      state: () => (idle() ? "idle" : "busy"),
    });
  });
  pi.on("session_shutdown", () => {
    server?.close();
  });
}
