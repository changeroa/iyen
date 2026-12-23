import { rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Delivery, Receipt } from "./mailbox.ts";

export type LeadState = "idle" | "busy";
type Request = { deliver: Delivery } | { state: true };
type Handlers = { deliver: (delivery: Delivery) => Receipt; state: () => LeadState };

export const socketPath = (dir: string): string => join(dir, "lead.sock");

/** The lead's side. The caller holds the lease, so a socket file already there was left by a dead lead. */
export async function serveLead(dir: string, handlers: Handlers): Promise<Server> {
  const path = socketPath(dir);
  await rm(path, { force: true });
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    linesOf(socket).on("line", (line) => {
      const request = JSON.parse(line) as Request;
      const answer = "deliver" in request ? handlers.deliver(request.deliver) : handlers.state();
      socket.end(`${JSON.stringify(answer)}\n`);
    });
  });
  const mask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  } finally {
    process.umask(mask);
  }
  return server;
}

/** readline reports the socket's errors a second time; the socket's own handler already deals with them. */
const linesOf = (socket: Socket) => createInterface({ input: socket }).on("error", () => {});

/** The dispatcher's side. "missing" means no lead is there. `unanswered` is the result once the request was sent. */
function ask<T extends string>(dir: string, request: Request, timeoutMs: number, unanswered: T | "missing"): Promise<T | "missing"> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath(dir));
    const finish = (answer: T | "missing") => {
      socket.destroy();
      resolve(answer);
    };
    let sent = false;
    const silent = () => finish(sent ? unanswered : "missing");
    socket.setTimeout(timeoutMs, silent);
    socket.on("error", silent);
    socket.on("close", silent);
    socket.on("connect", () => {
      sent = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    linesOf(socket).on("line", (line) => finish(JSON.parse(line) as T));
  });
}

export const leadLink = (dir: string, timeoutMs = 5_000) => ({
  deliver: (deliver: Delivery) => ask<Receipt>(dir, { deliver }, timeoutMs, "queued"),
  state: () => ask<LeadState>(dir, { state: true }, timeoutMs, "missing"),
});
export type LeadLink = ReturnType<typeof leadLink>;
